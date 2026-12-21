/*
 * Loon 流量统计 · traffic.js  v1.2.0
 * ------------------------------------------------------------------
 * 一个脚本承担三种角色（由 Loon 的触发方式决定）：
 *   1) http-response ：本机 HTTP 分域名流量统计（按 Content-Length 计量）
 *   2) cron / generic：拉取机场订阅的 subscription-userinfo，记录趋势 + 阈值预警
 *   3) http-request  ：访问 http://loon.traffic.stats 时直接返回面板页面
 * 数据仅保存在 Loon 本地 $persistentStore，不上传任何第三方。本机统计与订阅
 * 数据分键存储（.local.v2 / .sub.v2），高频的响应路径只读写本机统计那一份，
 * 不再每次解析、回写订阅采样点；旧版单键（.v1）数据首次运行时自动迁移。
 * 依赖的 Loon API：$request/$response、$persistentStore、$httpClient、$notification、$done
 */
(function () {
  'use strict';

  var VERSION = '1.2.0';
  var KEY = 'loon.traffic.stats.v1';            // 旧版单键，仅作迁移来源保留
  var LOCAL_KEY = 'loon.traffic.stats.local.v2'; // 本机分域名统计 + 自检元数据
  var SUB_KEY = 'loon.traffic.stats.sub.v2';     // 机场订阅采样与预警状态
  var KEEP_DAYS = 31;          // 日汇总保留天数
  var TOP_HOSTS = 100;         // 每天最多保留多少个域名的明细，其余并入「其他」
  var HOST_DETAIL_DAYS = 2;    // 域名明细只保留最近 N 天，更早的只留日汇总
  var KEEP_POINTS = 2000;      // 订阅采样点上限（30 分钟一次 ≈ 41 天）
  var ALERT_STEPS = [50, 80, 95, 100];
  var PANEL_HOST = 'loon.traffic.stats';
  var PANEL_URL = 'http://' + PANEL_HOST + '/';
  var OTHER = '其他';

  /* ---------------- 基础工具 ---------------- */

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function dayKey(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function dayStart(ts) {
    var d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  function fmtDate(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function fmtDateTime(ts) {
    var d = new Date(ts);
    return fmtDate(ts) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function fmtBytes(n, digits) {
    n = Number(n) || 0;
    if (!isFinite(n) || n < 0) return '-';
    var units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    var i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    if (i === 0) return Math.round(n) + ' B';
    var fixed = (digits != null) ? digits : (n >= 100 ? 0 : n >= 10 ? 1 : 2);
    return n.toFixed(fixed) + ' ' + units[i];
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Header 名不区分大小写地取值，取不到返回 null。
  // 响应路径每个请求要查两次，先试常见写法直达， miss 了再全表扫描。
  function headerValue(headers, name) {
    if (!headers) return null;
    var direct = headers[name];
    if (direct == null) direct = headers[String(name).toLowerCase()];
    if (direct != null) return String(direct).trim();
    var target = String(name).toLowerCase();
    for (var k in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, k) && String(k).toLowerCase() === target) {
        var v = headers[k];
        if (v == null) return null;
        return String(v).trim();
      }
    }
    return null;
  }

  function clampInt(s) {
    var n = parseInt(s, 10);
    return (isNaN(n) || n < 0) ? 0 : Math.min(n, 9007199254740991);
  }

  function hostOf(url) {
    var m = /^https?:\/\/([^\/:?#]+)/i.exec(url || '');
    if (!m) return 'unknown';
    var h = m[1].toLowerCase();
    if (h.charAt(0) !== '[' && h.indexOf(':') >= 0) h = h.split(':')[0];
    return h;
  }

  function argSwitch(v) {
    if (v === undefined || v === null) return null; // 旧版插件配置没传这个参数
    return v === true || v === 'true';
  }

  function readArgs() {
    var a = (typeof $argument === 'undefined') ? null : $argument;
    var o = { subUrl: '', subAlert: true, subEnabled: null, statLocal: null };
    if (a && typeof a === 'object') {
      o.subUrl = a.sub_url ? String(a.sub_url).trim() : '';
      var alert = argSwitch(a.sub_alert);
      o.subAlert = alert === null ? true : alert;
      o.subEnabled = argSwitch(a.sub_enabled);
      o.statLocal = argSwitch(a.stat_local);
    } else if (typeof a === 'string' && a.trim()) {
      o.subUrl = a.trim(); // 兼容字符串参数
    }
    return o;
  }

  /* ---------------- 本地存储 ---------------- */

  function emptySub() {
    return { last: null, points: [], alertLevel: 0, ok: 0, fail: 0, lastError: '', diag: null };
  }

  function emptyStore() {
    return { v: 2, days: {}, sub: emptySub(), meta: { lastSeenAt: 0, lastRollDay: '' } };
  }

  function readJson(key) {
    try {
      var raw = $persistentStore.read(key);
      if (!raw) return null;
      var d = JSON.parse(raw);
      return (d && typeof d === 'object') ? d : null;
    } catch (e) {
      console.log('[traffic] 本地数据解析失败（' + key + '）: ' + e);
      return null;
    }
  }

  function cleanSub(sub) {
    if (!sub || typeof sub !== 'object') return emptySub();
    if (!Array.isArray(sub.points)) sub.points = [];
    // 旧版本曾把订阅正文开头存进诊断信息，可能含节点凭据，读到就清掉。
    if (sub.diag && typeof sub.diag === 'object') {
      delete sub.diag.bodyHead;
      if (Array.isArray(sub.diag.attempts)) {
        sub.diag.attempts.forEach(function (a) { if (a) delete a.bodyHead; });
      }
    }
    return sub;
  }

  // 只读本机统计那一份（响应热路径用）。新键还没有时从旧单键迁移，
  // 旧键原样保留作备份，订阅那份等面板/cron 需要时再迁。
  function loadLocal() {
    var d = emptyStore();
    var local = readJson(LOCAL_KEY);
    if (!local) {
      var legacy = readJson(KEY);
      if (legacy) local = { days: legacy.days, panelToken: legacy.panelToken, meta: legacy.meta };
    }
    if (local) {
      if (local.days && typeof local.days === 'object') d.days = local.days;
      if (local.panelToken) d.panelToken = local.panelToken;
      if (local.meta && typeof local.meta === 'object') d.meta = local.meta;
    }
    if (!d.meta || typeof d.meta !== 'object') d.meta = { lastSeenAt: 0, lastRollDay: '' };
    return d;
  }

  function loadSubInto(d) {
    var box = readJson(SUB_KEY);
    if (!box) {
      var legacy = readJson(KEY);
      if (legacy) box = { sub: legacy.sub };
    }
    d.sub = cleanSub(box && box.sub);
    return d;
  }

  // 面板 / cron 用：两份都读。响应路径不要用这个，会把订阅采样点也解析一遍。
  function load() {
    return loadSubInto(loadLocal());
  }

  function writeJson(key, value) {
    try {
      $persistentStore.write(JSON.stringify(value), key);
    } catch (e) {
      console.log('[traffic] 本地数据写入失败（' + key + '）: ' + e);
    }
  }

  function saveLocal(d) {
    writeJson(LOCAL_KEY, { v: 2, days: d.days, panelToken: d.panelToken, meta: d.meta });
  }

  function saveSub(d) {
    writeJson(SUB_KEY, { v: 2, sub: d.sub });
  }

  // 面板写操作（清空 / 拉取订阅）的随机令牌，只出现在面板自己生成的链接里，
  // 避免外部网页用一个 GET 请求就触发清空。令牌随数据一起存本机。
  function ensurePanelToken(d) {
    if (d.panelToken && typeof d.panelToken === 'string' && d.panelToken.length >= 16) {
      return d.panelToken;
    }
    var t = '';
    for (var i = 0; i < 4; i++) {
      t += Math.floor(Math.random() * 0xffffffff).toString(16);
    }
    d.panelToken = (t + Date.now().toString(16)).slice(0, 32);
    return d.panelToken;
  }

  // 确保今天的桶存在，并清理过期数据。清理每天只做一次：
  // 响应路径每请求都排序扫描全部日期纯属浪费，跨天后第一次才需要。
  function roll(d, now) {
    var k = dayKey(now);
    if (!d.meta) d.meta = { lastSeenAt: 0, lastRollDay: '' };
    if (d.meta.lastRollDay !== k) {
      var cutoff = dayKey(dayStart(now) - (KEEP_DAYS - 1) * 864e5);
      var detailCutoff = dayKey(dayStart(now) - (HOST_DETAIL_DAYS - 1) * 864e5);
      Object.keys(d.days).forEach(function (day) {
        if (day < cutoff) { delete d.days[day]; return; }
        if (day < detailCutoff && d.days[day].hosts) {
          delete d.days[day].hosts;
          delete d.days[day].hc;
        }
      });
      d.meta.lastRollDay = k;
    }
    if (!d.days[k]) d.days[k] = { up: 0, down: 0, req: 0, unknown: 0, hosts: {}, hc: 0 };
    return d.days[k];
  }

  /* ---------------- 角色 1：本机 HTTP 统计 ---------------- */

  function onResponse() {
    var url = String($request.url || '');
    if (hostOf(url) === PANEL_HOST) { $done({}); return; }

    // 热路径：只读本机统计那一份，不碰订阅采样点。
    var d = loadLocal();
    var now = Date.now();
    var day = roll(d, now);
    d.meta.lastSeenAt = now; // 自检用：面板据此判断统计脚本还在不在触发

    var up = clampInt(headerValue($request.headers, 'content-length'));
    var status = Number($response.status) || 0;
    var method = String($request.method || 'GET').toUpperCase();
    var down = 0;
    var known = true;
    if (status === 204 || status === 304 || method === 'HEAD') {
      down = 0;
    } else {
      var cl = headerValue($response.headers, 'content-length');
      if (cl !== null && /^\d+$/.test(cl)) down = clampInt(cl);
      else { down = 0; known = false; } // chunked / 流式响应：没有长度，只计请求数
    }

    day.up += up;
    day.down += down;
    day.req += 1;
    if (!known) day.unknown += 1;

    if (!day.hosts) day.hosts = {};
    if (typeof day.hc !== 'number') day.hc = Object.keys(day.hosts).length;
    var key = hostOf(url);
    if (!day.hosts[key] && day.hc >= TOP_HOSTS) key = OTHER;
    var b = day.hosts[key];
    if (!b) {
      b = day.hosts[key] = { up: 0, down: 0, req: 0 };
      day.hc += 1;
    }
    b.up += up;
    b.down += down;
    b.req += 1;

    saveLocal(d);
    $done({});
  }

  /* ---------------- 角色 2：机场订阅流量 ---------------- */

  // subscription-userinfo: upload=1; download=2; total=3; expire=1735689600
  function parseUserInfo(text, src) {
    if (!text) return null;
    var o = { upload: 0, download: 0, total: 0, expire: 0 };
    var hit = false;
    String(text).split(';').forEach(function (part) {
      var kv = part.trim().split('=');
      if (kv.length !== 2) return;
      var k = kv[0].trim().toLowerCase();
      var v = parseInt(kv[1].trim(), 10);
      if (Object.prototype.hasOwnProperty.call(o, k)) {
        o[k] = (k === 'expire') ? (isNaN(v) ? 0 : v) : clampInt(kv[1].trim());
        hit = true;
      }
    });
    if (hit) o.src = src || 'header';
    return hit ? o : null;
  }

  // 兜底一：不少机场不在响应头放 subscription-userinfo，而是把
  // upload=…; download=…; total=… 写在订阅正文的注释里（Clash 系订阅常见）。
  function parseBodyUserInfo(body) {
    if (!body) return null;
    var s = String(body);
    if (s.length > 200000) s = s.slice(0, 200000);
    var m = /upload\s*=\s*(\d+)[\s\S]{0,160}?download\s*=\s*(\d+)[\s\S]{0,160}?total\s*=\s*(\d+)/i.exec(s);
    if (!m) return null;
    var em = /expire\s*=\s*(\d+)/i.exec(s);
    return {
      upload: clampInt(m[1]),
      download: clampInt(m[2]),
      total: clampInt(m[3]),
      expire: em ? (parseInt(em[1], 10) || 0) : 0,
      src: 'body'
    };
  }

  // 依次尝试「Loon 默认 UA」与「Clash UA」：部分机场按 UA 决定是否附带流量头。
  // 全部失败时返回诊断信息（每次尝试的结果、响应头名、正文长度），便于定位原因。
  var SUB_UA_LIST = ['', 'Clash/1.18.0'];

  function fetchSub(url, cb) {
    var attempts = [];

    function snapshot(ua, response, body) {
      // 只记响应头名称和正文长度，不保存正文内容：订阅正文可能含节点凭据。
      var d = { ua: ua || 'default', status: response ? response.status : null, headers: [], bodyBytes: 0 };
      var hs = response && response.headers;
      if (hs) Object.keys(hs).forEach(function (k) { d.headers.push(String(k)); });
      var b = body || (response && response.body);
      if (b) d.bodyBytes = String(b).length;
      return d;
    }

    function next(i) {
      if (i >= SUB_UA_LIST.length) {
        var last = attempts.length ? attempts[attempts.length - 1] : {};
        var msg = last.error
          ? String(last.error) + (attempts.length > 1 ? '（已尝试 ' + attempts.length + ' 种 UA）' : '')
          : '响应中没有 subscription-userinfo，正文也没有 upload/total 字段（机场未适配）';
        return cb({ msg: msg, diag: { attempts: attempts } });
      }
      var ua = SUB_UA_LIST[i];
      var opts = { url: url, timeout: 15000 };
      if (ua) opts.headers = { 'User-Agent': ua };

      var settled = false;
      function giveUp(rec) {
        if (settled) return;
        settled = true;
        attempts.push(rec);
        next(i + 1);
      }

      try {
        $httpClient.get(opts, function (error, response, data) {
          if (settled) return;
          if (error) return giveUp({ ua: ua || 'default', error: String(error) });
          if (!response) return giveUp({ ua: ua || 'default', error: '空响应' });
          if (response.status >= 400) return giveUp({ ua: ua || 'default', error: 'HTTP ' + response.status });

          var body = (data !== undefined && data !== null && data !== '') ? data : response.body;
          var info = parseUserInfo(headerValue(response.headers, 'subscription-userinfo'), 'header') ||
                     parseBodyUserInfo(body);
          if (info) {
            settled = true;
            return cb(null, info);
          }
          giveUp(snapshot(ua, response, body));
        });
      } catch (e) {
        giveUp({ ua: ua || 'default', error: String(e) });
      }
    }

    next(0);
  }

  function record(d, now, info) {
    d.sub.points.push([now, info.upload, info.download]);
    if (d.sub.points.length > KEEP_POINTS) d.sub.points.splice(0, d.sub.points.length - KEEP_POINTS);
    d.sub.last = {
      t: now, upload: info.upload, download: info.download,
      total: info.total, expire: info.expire, src: info.src || 'header'
    };
  }

  // 把采样点换算成「每一天用了多少」
  function dailyDeltas(points) {
    var map = {}, order = [], prev = null;
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      var used = p[1] + p[2];
      var k = dayKey(p[0]);
      if (!map[k]) {
        map[k] = { day: k, start: prev === null ? used : prev, end: used };
        order.push(k);
      }
      map[k].end = used;
      prev = used;
    }
    return order.map(function (k) {
      var o = map[k];
      o.used = o.end >= o.start ? o.end - o.start : o.end; // 计数回落（套餐重置）时按当日末值算
      return o;
    });
  }

  function summarize(d, now) {
    var last = d.sub.last;
    if (!last) return { configured: false, daily: dailyDeltas(d.sub.points) };
    var s = { configured: true, last: last };
    s.used = last.upload + last.download;
    s.total = last.total || 0;
    s.remain = Math.max(0, s.total - s.used);
    s.pct = s.total > 0 ? Math.min(1, s.used / s.total) : 0;
    s.expire = last.expire || 0;
    s.expireLeftDays = s.expire ? (s.expire * 1000 - now) / 864e5 : null;
    s.daily = dailyDeltas(d.sub.points);

    // 近 7 天日均：用采样点首尾差除以实际跨度，避免首日不完整、
    // 中间缺采样时把日均算低。窗口截止到今天开始之前（今天未结束不计）。
    s.avg7 = null;
    var pts = d.sub.points;
    var todayStart = dayStart(now);
    var endPt = null, startPt = null;
    for (var i = pts.length - 1; i >= 0; i--) {
      if (!endPt && pts[i][0] < todayStart) endPt = pts[i];
      if (endPt && pts[i][0] <= todayStart - 7 * 864e5) { startPt = pts[i]; break; }
    }
    if (endPt && !startPt && pts.length && pts[0][0] < endPt[0]) startPt = pts[0];
    if (endPt && startPt && endPt[0] > startPt[0]) {
      var delta = (endPt[1] + endPt[2]) - (startPt[1] + startPt[2]);
      var spanDays = (endPt[0] - startPt[0]) / 864e5;
      if (delta >= 0 && spanDays >= 0.5) s.avg7 = delta / spanDays;
    }

    s.level = 0;
    ALERT_STEPS.forEach(function (st) { if (s.pct * 100 >= st - 1e-9) s.level = st; });

    s.expired = !!(s.expire && s.expire * 1000 <= now);
    s.emptyAt = null;
    s.paceOK = null;
    if (s.total > 0 && s.avg7 > 0 && !s.expired) {
      s.emptyAt = now + (s.remain / s.avg7) * 864e5;
      s.paceOK = !s.expire || s.emptyAt >= s.expire * 1000;
    }
    return s;
  }

  function textSummary(s) {
    if (!s || !s.configured) return '暂无订阅数据';
    var lines = [];
    if (s.total) {
      lines.push('已用 ' + fmtBytes(s.used) + ' / ' + fmtBytes(s.total) + '（' + (s.pct * 100).toFixed(1) + '%），剩余 ' + fmtBytes(s.remain));
    } else {
      lines.push('已用 ↑ ' + fmtBytes(s.last.upload) + ' + ↓ ' + fmtBytes(s.last.download) + '（机场未提供总量）');
    }
    if (s.expire) {
      lines.push('到期 ' + fmtDate(s.expire * 1000) +
        (s.expired ? '（已到期）' :
          s.expireLeftDays != null ? '（还剩 ' + Math.ceil(s.expireLeftDays) + ' 天）' : ''));
    }
    if (s.avg7 != null) {
      lines.push('近 7 天日均 ' + fmtBytes(s.avg7) +
        (s.total && s.avg7 > 0 && !s.expired ?
          (s.paceOK ? '，按当前节奏可撑到到期' : '，预计 ' + fmtDate(s.emptyAt) + ' 用完') : ''));
    }
    return lines.join('\n');
  }

  function maybeNotify(d, s) {
    if (!s.configured || !s.total) return;
    var lvl = s.level;
    var prevLvl = d.sub.alertLevel || 0;
    if (lvl > prevLvl) {
      $notification.post(
        '[Loon] 机场流量已用 ' + Math.round(s.pct * 100) + '%',
        '剩余 ' + fmtBytes(s.remain) + ' / ' + fmtBytes(s.total),
        textSummary(s) + '\n点击打开流量面板',
        { openUrl: PANEL_URL }
      );
    }
    d.sub.alertLevel = lvl; // 用量回落（套餐重置）时同步下调，下一轮预警重新计数
  }

  function onCron(args, manual) {
    if (!args.subUrl) {
      console.log('[traffic] 未配置机场订阅链接，跳过订阅统计');
      $done(manual ? { title: '流量统计', content: '未配置机场订阅链接。请在插件参数「机场订阅链接」中填写后重试。' } : undefined);
      return;
    }
    fetchSub(args.subUrl, function (err, info) {
      var d = load();
      var now = Date.now();
      if (err) {
        var msg = (err && err.msg) ? err.msg : String(err);
        d.sub.fail++;
        d.sub.lastError = msg;
        d.sub.diag = (err && err.diag) ? err.diag : null;
        saveSub(d);
        console.log('[traffic] 订阅拉取失败: ' + msg);
        $done(manual ? {
          title: '流量统计 · 拉取失败',
          content: msg + '\n\n打开面板可查看诊断详情：http://loon.traffic.stats/'
        } : undefined);
        return;
      }
      d.sub.ok++;
      d.sub.lastError = '';
      d.sub.diag = null;
      record(d, now, info);
      var s = summarize(d, now);
      if (args.subAlert) maybeNotify(d, s);
      saveSub(d);
      if (manual) $done({ title: '流量统计 · 已刷新', content: textSummary(s) });
      else $done();
    });
  }

  /* ---------------- 角色 3：面板 ---------------- */

  var CSS = [
    '*{box-sizing:border-box}',
    'body{margin:0;background:#f5f7fb;color:#1f2937;font:15px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",Arial,sans-serif}',
    '.wrap{max-width:720px;margin:0 auto;padding:16px 14px 40px}',
    'header.top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px;flex-wrap:wrap}',
    'h1{font-size:22px;margin:0}',
    '.sub{margin:2px 0 0;color:#6b7280;font-size:13px}',
    '.acts{display:flex;gap:8px;flex-wrap:wrap}',
    '.acts a{display:inline-block;padding:7px 12px;border-radius:10px;background:#fff;border:1px solid #e5e7eb;color:#2563eb;text-decoration:none;font-size:13px}',
    '.acts a.warn{color:#dc2626}',
    '.card{background:#fff;border:1px solid #eef0f4;border-radius:16px;padding:16px;margin-bottom:14px;box-shadow:0 1px 2px rgba(16,24,40,.04)}',
    '.card h2{font-size:16px;margin:0 0 10px}',
    '.note{color:#6b7280;font-size:12px;margin:0 0 10px}',
    '.big{font-size:14px;color:#4b5563}.big b{font-size:26px;color:#111827;margin-right:6px}',
    '.bar{height:10px;border-radius:6px;background:#eef0f4;overflow:hidden;margin:10px 0 12px}',
    '.bar i{display:block;height:100%;border-radius:6px;background:#2563eb}',
    '.grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px 10px}',
    '@media(min-width:520px){.grid{grid-template-columns:repeat(4,1fr)}}',
    '.kv .k{color:#6b7280;font-size:12px}.kv .v{font-size:17px;font-weight:600;margin-top:2px}.kv .s{color:#9ca3af;font-size:12px}',
    'table{width:100%;border-collapse:collapse;font-size:13px}',
    'th,td{padding:7px 6px;border-bottom:1px solid #f1f3f7;text-align:right;white-space:nowrap}',
    'th:first-child,td:first-child{text-align:left;max-width:44vw;overflow:hidden;text-overflow:ellipsis}',
    'th{color:#6b7280;font-weight:500}',
    '.share{height:4px;background:#eef0f4;border-radius:3px;min-width:56px}.share i{display:block;height:100%;background:#93c5fd;border-radius:3px}',
    '.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;background:#eef2ff;color:#3730a3}',
    '.pill.ok{background:#ecfdf5;color:#047857}.pill.bad{background:#fef2f2;color:#b91c1c}',
    '.notice{background:#fffbeb;border:1px solid #fde68a;color:#92400e;border-radius:12px;padding:10px 12px;margin-bottom:14px;font-size:13px}',
    'svg{width:100%;height:auto;display:block}',
    '.legend{color:#9ca3af;font-size:12px;margin-top:6px}',
    'footer{color:#9ca3af;font-size:12px;line-height:1.6}',
    '.empty{color:#9ca3af;font-size:13px;padding:4px 0}'
  ].join('');

  function localStats(d, now) {
    var t = d.days[dayKey(now)] || { up: 0, down: 0, req: 0, unknown: 0, hosts: {} };
    var hosts = [];
    Object.keys(t.hosts || {}).forEach(function (k) {
      var b = t.hosts[k];
      hosts.push({ host: k, up: b.up, down: b.down, req: b.req, total: b.up + b.down });
    });
    hosts.sort(function (a, b) { return b.total - a.total; });

    var keys = Object.keys(d.days).sort();
    var last7 = { up: 0, down: 0, req: 0, unknown: 0, days: 0 };
    var rows = [];
    keys.slice(-7).forEach(function (k) {
      var x = d.days[k];
      last7.up += x.up; last7.down += x.down; last7.req += x.req; last7.unknown += x.unknown || 0;
      if (x.req > 0) last7.days++;
      rows.push({ day: k, up: x.up, down: x.down, req: x.req, unknown: x.unknown || 0 });
    });
    rows.reverse();
    return {
      today: t, hosts: hosts, last7: last7, rows: rows,
      sumTotal: t.up + t.down, maxHost: hosts.length ? hosts[0].total : 0,
      coverage: t.req ? (t.req - t.unknown) / t.req : null
    };
  }

  function barChart(daily, now) {
    var byDay = {};
    daily.forEach(function (x) { byDay[x.day] = x.used; });
    var start = dayStart(now);
    var days = [], i;
    for (i = 13; i >= 0; i--) days.push(dayKey(start - i * 864e5));
    var vals = days.map(function (k) { return byDay[k] || 0; });
    var max = Math.max.apply(null, vals.concat([1]));
    var W = 640, H = 200, L = 58, R = 12, T = 18, B = 34;
    var n = days.length, bw = (W - L - R) / n, plotH = H - T - B, g;
    var out = ['<svg viewBox="0 0 ' + W + ' ' + H + '" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="每日用量">'];
    for (g = 0; g <= 4; g++) {
      var v = max * g / 4, y = T + plotH * (1 - g / 4);
      out.push('<line x1="' + L + '" y1="' + y.toFixed(1) + '" x2="' + (W - R) + '" y2="' + y.toFixed(1) + '" stroke="#eef0f4"/>');
      out.push('<text x="' + (L - 6) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" font-size="11" fill="#9ca3af">' + fmtBytes(v) + '</text>');
    }
    var todayK = dayKey(now);
    days.forEach(function (k, idx) {
      var val = vals[idx];
      var h = val > 0 ? Math.max(2, plotH * val / max) : 0;
      var x = L + idx * bw + bw * 0.2, w = bw * 0.6, y = T + plotH - h;
      var col = k === todayK ? '#f59e0b' : '#2563eb';
      out.push('<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="3" fill="' + col + '"><title>' + esc(fmtBytes(val) + ' · ' + k) + '</title></rect>');
      out.push('<text x="' + (x + w / 2).toFixed(1) + '" y="' + (H - 12) + '" text-anchor="middle" font-size="11" fill="#9ca3af">' + k.slice(5).replace('-', '/') + '</text>');
      if (val > 0) out.push('<text x="' + (x + w / 2).toFixed(1) + '" y="' + (y - 4).toFixed(1) + '" text-anchor="middle" font-size="10" fill="#6b7280">' + fmtBytes(val, 1) + '</text>');
    });
    out.push('</svg>');
    return out.join('');
  }

  // rawS：允许传入已转义的富文本（如状态标签）
  function kv(k, v, s, rawS) {
    return '<div class="kv"><div class="k">' + esc(k) + '</div><div class="v">' + esc(v) + '</div>' +
      (s ? '<div class="s">' + (rawS ? s : esc(s)) + '</div>' : '') + '</div>';
  }

  // 运行自检：统计脚本失效通常是静默的（排序被抢、开关关了、权限被关、
  // HTTPS 域名没进 [Mitm]），面板把「最近有没有触发」摆出来方便定位。
  function health(d, now, args) {
    var lastSeenAt = (d.meta && d.meta.lastSeenAt) || 0;
    var today = d.days[dayKey(now)];
    var reqToday = today ? today.req : 0;
    // 旧版数据没有 lastSeenAt，但今天有请求记录说明脚本在跑，别误报。
    if (!lastSeenAt && reqToday > 0) lastSeenAt = now;
    var ageMs = lastSeenAt ? now - lastSeenAt : null;
    var state;
    if (args && args.statLocal === false) state = 'off';
    else if (!lastSeenAt) state = 'never';
    else if (ageMs > 24 * 3600e3) state = 'stale';
    else state = 'ok';
    return { state: state, lastSeenAt: lastSeenAt, ageMs: ageMs, reqToday: reqToday };
  }

  function fmtAge(ms) {
    if (ms == null) return '从未';
    var min = Math.floor(ms / 60e3);
    if (min < 1) return '刚刚';
    if (min < 60) return min + ' 分钟前';
    var hr = Math.floor(min / 60);
    if (hr < 48) return hr + ' 小时前';
    return Math.floor(hr / 24) + ' 天前';
  }

  function renderHTML(d, s, args, now, notice, resetAsk) {
    var ls = localStats(d, now);
    var h = [];
    h.push('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
      '<meta name="color-scheme" content="light"><title>Loon 流量统计</title><style>' + CSS + '</style></head><body><div class="wrap">');
    h.push('<header class="top"><div><h1>Loon 流量统计</h1>' +
      '<p class="sub">更新于 ' + fmtDateTime(now) + ' · 数据只存本机</p></div>' +
      '<div class="acts">' + (args.subUrl ? '<a href="?refresh=1&amp;t=' + esc(d.panelToken || '') + '">拉取订阅</a>' : '') +
      '<a class="warn" href="?reset=1&amp;t=' + esc(d.panelToken || '') + '">清空本机统计</a></div></header>');
    if (notice) h.push('<div class="notice">' + esc(notice) + '</div>');

    if (resetAsk) {
      h.push('<section class="card"><h2>确认清空？</h2><p class="note">只清除本机分域名统计，订阅趋势与预警不受影响。</p>' +
        '<div class="acts"><a class="warn" href="?reset=1&amp;confirm=1&amp;t=' + esc(d.panelToken || '') + '">确认清空</a><a href="/">取消</a></div></section>');
    }

    // ---- 机场套餐 ----
    h.push('<section class="card"><h2>机场套餐</h2>');
    if (s && s.configured) {
      var pctTxt = (s.pct * 100).toFixed(1) + '%';
      var barColor = s.pct >= 0.95 ? '#dc2626' : s.pct >= 0.8 ? '#f59e0b' : '#2563eb';
      if (s.total) {
        h.push('<div class="big"><b>' + pctTxt + '</b>已用 · 剩余 ' + esc(fmtBytes(s.remain)) + '</div>');
        h.push('<div class="bar"><i style="width:' + (s.pct * 100).toFixed(2) + '%;background:' + barColor + '"></i></div>');
      }
      var pace = '数据不足';
      if (s.expired) {
        pace = '<span class="pill bad">套餐已到期</span>';
      } else if (s.total && s.avg7 != null && s.avg7 > 0) {
        pace = s.paceOK ? '<span class="pill ok">按当前节奏可撑到到期</span>' :
          '<span class="pill bad">预计 ' + esc(fmtDate(s.emptyAt)) + ' 用完</span>';
      }
      h.push('<div class="grid">');
      h.push(kv('已用', s.total ? fmtBytes(s.used) : '↑ ' + fmtBytes(s.last.upload) + ' / ↓ ' + fmtBytes(s.last.download),
        '↑ ' + fmtBytes(s.last.upload) + ' · ↓ ' + fmtBytes(s.last.download)));
      h.push(kv('套餐总量', s.total ? fmtBytes(s.total) : '未提供', '以机场结算为准'));
      h.push(kv('到期', s.expire ? fmtDate(s.expire * 1000) : '未知',
        s.expired ? '已到期' :
          s.expireLeftDays != null ? '还剩 ' + Math.ceil(s.expireLeftDays) + ' 天' : ''));
      h.push(kv('近 7 天日均', s.avg7 != null ? fmtBytes(s.avg7) : '数据不足', pace, true));
      h.push('</div>');
      h.push('<div style="margin-top:14px">' + barChart(s.daily, now) + '</div>');
      h.push('<div class="legend">蓝色 = 已结束的日期 · 橙色 = 今天（未完整）· 上次拉取 ' + esc(fmtDateTime(s.last.t)) +
        (s.last.src === 'body' ? ' · 数据取自订阅正文（响应头未提供）' : '') +
        (d.sub.lastError ? ' · 最近一次失败：' + esc(d.sub.lastError) : '') + '</div>');
    } else if (args.subUrl) {
      h.push('<p class="empty">已填写订阅链接，但还没有成功拉到流量数据。' +
        (d.sub.lastError ? '最近一次失败：' + esc(d.sub.lastError) : '点上方「拉取订阅」试一次。') + '</p>');
      if (d.sub.diag) {
        var diagAttempts = Array.isArray(d.sub.diag.attempts) ? d.sub.diag.attempts : [d.sub.diag];
        var diagHtml = diagAttempts.map(function (a, idx) {
          return '尝试 ' + (idx + 1) + '：UA ' + esc(a.ua || '-') +
            (a.error ? ' · 错误：' + esc(a.error) :
              ' · HTTP ' + esc(String(a.status == null ? '-' : a.status)) + '<br>' +
              '响应头：' + (a.headers && a.headers.length ? esc(a.headers.join(', ')) : '（空）') + '<br>' +
              '正文长度：' + esc(String(a.bodyBytes || 0)) + ' 字节（不保存正文，避免凭据泄露）');
        }).join('<br>');
        h.push('<div class="notice"><b>诊断信息</b><br>' + diagHtml + '</div>');
      }
    } else {
      h.push('<p class="empty">未启用订阅统计。在 Loon 插件参数里打开「启用订阅统计」并填写机场订阅链接后，这里会显示套餐用量、每日趋势和预警。</p>');
    }
    h.push('</section>');

    // ---- 运行自检 ----
    var hl = health(d, now, args);
    var hlPill = hl.state === 'ok' ? '<span class="pill ok">本机统计正常</span>' :
      hl.state === 'off' ? '<span class="pill bad">本机统计已关闭</span>' :
      hl.state === 'stale' ? '<span class="pill bad">超过 24 小时未触发</span>' :
      '<span class="pill bad">尚未检测到触发</span>';
    h.push('<section class="card"><h2>运行自检</h2>');
    h.push('<div class="grid">');
    h.push(kv('本机统计', hl.state === 'ok' ? '正常' : hl.state === 'off' ? '已关闭' : '异常', hlPill, true));
    h.push(kv('最近触发', hl.lastSeenAt ? fmtDateTime(hl.lastSeenAt) : '从未', fmtAge(hl.ageMs)));
    h.push(kv('今日请求', hl.reqToday + ' 次', '面板访问本身不计入'));
    h.push(kv('插件版本', 'v' + VERSION, '脚本与面板同版'));
    h.push('</div>');
    if (hl.state === 'off') {
      h.push('<p class="note" style="margin-top:10px">插件参数「本机分域名统计」是关着的，打开后重新打开几个 App 即可恢复计数。</p>');
    } else if (hl.state !== 'ok') {
      h.push('<p class="note" style="margin-top:10px">统计脚本长时间没被触发，依次检查：① 本插件是否排在去广告 / 改写类插件之后（同一响应只执行第一条命中的 Response Script，排太靠前会抢别人的、被别人抢则自己不跑）；② 插件参数「本机分域名统计」是否开启；③ 插件权限里「持久化存储」是否开启；④ HTTPS 域名是否已加入 [Mitm]。改完打开几个 App，再刷新本页看「最近触发」。</p>');
    }
    h.push('</section>');

    // ---- 本机分域名统计 ----
    var cov = ls.coverage == null ? '—' : Math.round(ls.coverage * 100) + '%';
    h.push('<section class="card"><h2>本机 HTTP 分域名统计 · 今天</h2>' +
      '<p class="note">只覆盖明文 HTTP 与 [Mitm] 中列出的 HTTPS 域名；按 Content-Length 计量，流式响应只计请求数。</p>');
    h.push('<div class="grid">');
    h.push(kv('今日下行', fmtBytes(ls.today.down), '近 7 天 ' + fmtBytes(ls.last7.down)));
    h.push(kv('今日上行', fmtBytes(ls.today.up), '近 7 天 ' + fmtBytes(ls.last7.up)));
    h.push(kv('今日请求', ls.today.req + ' 次', '近 7 天 ' + ls.last7.req + ' 次'));
    h.push(kv('可计量占比', cov, '有 Content-Length 的响应比例'));
    h.push('</div>');

    if (!ls.hosts.length) {
      h.push('<p class="empty">今天还没有可统计的请求。请确认插件已启用、Loon 正在运行，且域名已加入 [Mitm]（HTTPS）。</p>');
    } else {
      h.push('<div style="margin-top:14px;overflow-x:auto"><table><thead><tr><th>域名</th><th>下行</th><th>上行</th><th>请求数</th><th>占比</th></tr></thead><tbody>');
      ls.hosts.slice(0, 30).forEach(function (x) {
        var share = ls.sumTotal ? (x.total / ls.sumTotal * 100) : 0;
        var width = ls.maxHost ? (x.total / ls.maxHost * 100) : 0;
        h.push('<tr><td>' + esc(x.host) + '</td><td>' + esc(fmtBytes(x.down)) + '</td><td>' + esc(fmtBytes(x.up)) + '</td><td>' + x.req + '</td>' +
          '<td><div class="share"><i style="width:' + width.toFixed(1) + '%"></i></div><span style="font-size:11px;color:#9ca3af">' + share.toFixed(1) + '%</span></td></tr>');
      });
      h.push('</tbody></table></div>');
      if (ls.hosts.length > 30) h.push('<div class="legend">仅显示前 30 个域名，共 ' + ls.hosts.length + ' 个</div>');
    }

    if (ls.rows.length) {
      h.push('<div style="margin-top:16px"></div><table><thead><tr><th>日期</th><th>下行</th><th>上行</th><th>请求数</th></tr></thead><tbody>');
      ls.rows.forEach(function (r) {
        h.push('<tr><td>' + esc(r.day) + (r.day === dayKey(now) ? ' <span style="color:#f59e0b">今天</span>' : '') + '</td><td>' + esc(fmtBytes(r.down)) + '</td><td>' + esc(fmtBytes(r.up)) + '</td><td>' + r.req + '</td></tr>');
      });
      h.push('</tbody></table>');
    }
    h.push('</section>');

    h.push('<footer>口径说明：本机统计只覆盖可被 Loon 解析的 HTTP 请求（明文 HTTP 或已 MitM 解密的 HTTPS），' +
      '不含 QUIC/UDP、TLS/TCP/IP 包头开销；并发请求同时写入时可能有少量丢失。' +
      '订阅用量来自机场侧 subscription-userinfo，以机场结算为准。流量统计 v' + VERSION + '。</footer>');
    h.push('</div></body></html>');
    return h.join('');
  }

  /* ---------------- 角色 3.5：JSON 输出（供 Scriptable 小组件取数） ---------------- */

  function buildJson(d, now, args) {
    var s = summarize(d, now);
    var ls = localStats(d, now);
    var out = { ok: true, version: VERSION, updatedAt: now };

    out.sub = s.configured ? {
      configured: true,
      upload: s.last.upload,
      download: s.last.download,
      used: s.used,
      total: s.total,
      remain: s.remain,
      pct: s.pct,
      expire: s.expire,
      expired: !!s.expired,
      expireLeftDays: s.expireLeftDays,
      avg7: s.avg7,
      emptyAt: s.emptyAt,
      paceOK: s.paceOK,
      level: s.level,
      src: s.last.src || 'header',
      lastAt: s.last.t
    } : { configured: false };

    out.local = {
      day: dayKey(now),
      up: ls.today.up,
      down: ls.today.down,
      req: ls.today.req,
      total: ls.today.up + ls.today.down,
      coverage: ls.coverage,
      last7: { up: ls.last7.up, down: ls.last7.down, req: ls.last7.req }
    };

    out.top = ls.hosts.slice(0, 8).map(function (x) {
      return { host: x.host, up: x.up, down: x.down, req: x.req, total: x.total };
    });

    var hl = health(d, now, args);
    out.health = { state: hl.state, lastSeenAt: hl.lastSeenAt, reqToday: hl.reqToday };
    out.error = d.sub.lastError || null;
    return out;
  }

  function onRequest() {
    var args = readArgs();
    var url = String($request.url || '');
    var host = hostOf(url);
    var pathMatch = /^https?:\/\/[^\/:?#]+(?::\d+)?(\/[^?#]*)?/i.exec(url);
    var path = (pathMatch && pathMatch[1]) || '/';
    var isPanel = host === PANEL_HOST ||
      (host === 'example.com' && path.indexOf('/loon-traffic') === 0);
    if (!isPanel) { $done({}); return; }

    var d = load();
    var now = Date.now();
    var rollDayBefore = d.meta && d.meta.lastRollDay;
    roll(d, now);
    var hadToken = !!d.panelToken;
    ensurePanelToken(d);
    // 只在令牌新建或跨天清理时落盘，避免面板写入覆盖并发的响应计数。
    if (!hadToken || rollDayBefore !== d.meta.lastRollDay) saveLocal(d);
    var q = {};
    var qi = url.indexOf('?');
    if (qi >= 0) {
      url.slice(qi + 1).split('&').forEach(function (kvStr) {
        var p = kvStr.split('=');
        var k = p[0], v = p.slice(1).join('=');
        try { k = decodeURIComponent(k); } catch (e) { /* 保留原文 */ }
        try { v = decodeURIComponent(v); } catch (e) { /* 保留原文 */ }
        q[k] = v;
      });
    }
    var tokenOk = q.t && q.t === d.panelToken;

    function respond(notice, resetAsk) {
      $done({
        response: {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
          body: renderHTML(d, summarize(d, now), args, now, notice, resetAsk)
        }
      });
    }

    // JSON 接口：?format=json 或 /json 路径，供 Scriptable 小组件读取
    if (q.format === 'json' || path === '/json' || path.indexOf('/json/') === 0) {
      $done({
        response: {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
          body: JSON.stringify(buildJson(d, now, args))
        }
      });
      return;
    }

    if (q.reset === '1') {
      if (!tokenOk) {
        respond('这个清空链接已失效，请从面板右上角重新操作。');
      } else if (q.confirm === '1') {
        d.days = {};
        roll(d, now);
        saveLocal(d);
        respond('已清空本机分域名统计。');
      } else {
        respond('', true);
      }
      return;
    }

    if (q.refresh === '1' && !tokenOk) {
      respond('这个刷新链接已失效，请从面板右上角重新操作。');
      return;
    }
    if (q.refresh === '1' && args.subUrl) {
      fetchSub(args.subUrl, function (err, info) {
        if (err) {
          var msg = (err && err.msg) ? err.msg : String(err);
          d.sub.fail++;
          d.sub.lastError = msg;
          d.sub.diag = (err && err.diag) ? err.diag : null;
          saveSub(d);
          respond('拉取失败：' + msg);
        } else {
          d.sub.ok++;
          d.sub.lastError = '';
          d.sub.diag = null;
          record(d, Date.now(), info);
          saveSub(d);
          respond('已刷新订阅用量：' + fmtBytes(info.upload + info.download) + ' / ' + (info.total ? fmtBytes(info.total) : '未提供总量'));
        }
      });
      return;
    }
    respond('');
  }

  /* ---------------- 入口 ---------------- */

  try {
    if (typeof $response !== 'undefined' && $response) onResponse();
    else if (typeof $request !== 'undefined' && $request) onRequest();
    else onCron(readArgs(), true);
  } catch (e) {
    console.log('[traffic] 运行异常: ' + (e && e.stack ? e.stack : e));
    try {
      if (typeof $response !== 'undefined' && $response) $done({});
      else if (typeof $request !== 'undefined' && $request) $done({});
      else $done();
    } catch (e2) { /* ignore */ }
  }
})();
