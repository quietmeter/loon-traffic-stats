'use strict';
// 用 Node 内置 test runner 跑：node --test tests/traffic.test.js
// traffic.js 是 Loon 脚本，这里用 vm + mock 的 Loon 全局变量来驱动它。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'traffic.js'), 'utf8');
const KEY = 'loon.traffic.stats.v1';
const LOCAL_KEY = 'loon.traffic.stats.local.v2';
const SUB_KEY = 'loon.traffic.stats.sub.v2';

function emptyStore() {
  return {
    v: 1,
    days: {},
    sub: { last: null, points: [], alertLevel: 0, ok: 0, fail: 0, lastError: '', diag: null },
  };
}

// opts.store 是旧版单键数据（迁移来源）；opts.kv 是已迁移的分键数据。
// box.store 给出合并视图，方便断言；box.kv / box.reads / box.writes 记录分键读写。
function run(opts) {
  const kv = Object.assign({}, opts.kv || {});
  if (opts.store || !opts.kv) kv[KEY] = JSON.stringify(opts.store || emptyStore());
  const box = { kv, reads: [], writes: [], done: undefined };
  const sandbox = {
    console,
    $persistentStore: {
      read: (k) => { box.reads.push(k); return k in kv ? kv[k] : null; },
      write: (v, k) => { box.writes.push(k); kv[k] = v; },
    },
    $notification: { post: () => {} },
    $httpClient: opts.httpClient || { get: (o, cb) => cb(new Error('no mock')) },
    $argument: opts.argument,
    $done: (v) => { box.done = v; },
  };
  if (opts.request) sandbox.$request = opts.request;
  if (opts.response) sandbox.$response = opts.response;
  vm.runInNewContext(SOURCE, sandbox);
  box.raw = Object.values(kv).join('\n');
  const local = kv[LOCAL_KEY] ? JSON.parse(kv[LOCAL_KEY]) : {};
  const subBox = kv[SUB_KEY] ? JSON.parse(kv[SUB_KEY]) : {};
  const legacy = kv[KEY] ? JSON.parse(kv[KEY]) : {};
  box.store = {
    days: local.days || legacy.days || {},
    sub: subBox.sub || legacy.sub || emptyStore().sub,
    panelToken: local.panelToken || legacy.panelToken,
    meta: local.meta || legacy.meta,
  };
  return box;
}

function panel(store, url, argument) {
  return run({
    store,
    request: { url: url || 'http://loon.traffic.stats/', method: 'GET', headers: {} },
    argument: argument || { sub_url: '', sub_alert: true },
  });
}

function responseRun(kv, url) {
  return run({
    kv,
    request: { url: url || 'https://example.org/a', method: 'GET', headers: {} },
    response: { status: 200, headers: { 'Content-Length': '1000' } },
  });
}

test('面板清空需要令牌：无令牌不清空，带面板生成的令牌才清空', () => {
  const store = emptyStore();
  const today = new Date().toISOString().slice(0, 10);
  store.days[today] = { up: 1, down: 2, req: 3, unknown: 0, hosts: {} };

  const home = panel(store);
  const html = home.done.response.body;
  const m = /reset=1&amp;t=([a-z0-9]+)/.exec(html);
  assert.ok(m, '面板链接应带令牌');
  const token = m[1];

  const forged = run({ kv: home.kv, request: { url: 'http://loon.traffic.stats/?reset=1&confirm=1', method: 'GET', headers: {} }, argument: { sub_url: '', sub_alert: true } });
  assert.strictEqual(forged.store.days[today].req, 3, '无令牌的请求不应清空统计');

  const legit = run({ kv: forged.kv, request: { url: 'http://loon.traffic.stats/?reset=1&confirm=1&t=' + token, method: 'GET', headers: {} }, argument: { sub_url: '', sub_alert: true } });
  const totalReq = Object.values(legit.store.days).reduce((a, d) => a + d.req, 0);
  assert.strictEqual(totalReq, 0, '带正确令牌应清空统计');
});

test('诊断信息不保存订阅正文，且记录每次尝试', () => {
  const secret = 'SECRET-NODE-CREDENTIAL-12345';
  const box = run({
    argument: { sub_url: 'https://example.com/sub', sub_alert: false },
    httpClient: {
      get: (opts, cb) => cb(null, { status: 200, headers: { 'Content-Type': 'text/plain' } },
        'proxies: ' + secret),
    },
  });
  assert.ok(!box.raw.includes(secret), '存储里不应出现订阅正文');
  assert.strictEqual(box.store.sub.diag.attempts.length, 2, '两种 UA 的尝试都应记录');
  assert.ok(box.store.sub.diag.attempts.every((a) => !('bodyHead' in a)));
  assert.ok(box.store.sub.diag.attempts.every((a) => a.bodyBytes > 0));
});

test('套餐已过期时面板显示已到期，不出现负天数或可撑到到期', () => {
  const store = emptyStore();
  const now = Date.now();
  store.sub.last = {
    t: now, upload: 10, download: 90, total: 1000,
    expire: Math.floor((now - 3 * 864e5) / 1000), src: 'header',
  };
  store.sub.points = [[now - 8 * 864e5, 0, 0], [now - 864e5, 0, 100]];
  const html = panel(store).done.response.body;
  assert.ok(html.includes('已到期'));
  assert.ok(!/还剩 -/.test(html));
  assert.ok(!html.includes('可撑到到期'));
});

test('近 7 天日均按采样跨度计算，缺采样不低估', () => {
  const store = emptyStore();
  const now = Date.now();
  const todayStart = new Date(now).setHours(0, 0, 0, 0);
  // 7 天前用量 0，昨天结束前用量 700，中间没有任何采样点。
  store.sub.points = [[todayStart - 7 * 864e5, 0, 0], [todayStart - 3600e3, 0, 700]];
  store.sub.last = {
    t: now, upload: 0, download: 700, total: 100000,
    expire: Math.floor((now + 30 * 864e5) / 1000), src: 'header',
  };
  const box = panel(store, 'http://loon.traffic.stats/?format=json');
  const data = JSON.parse(box.done.response.body);
  // 跨度约 6.96 天，700 / 6.96 ≈ 100.6，而不是按 1 个有数据的日子算。
  assert.ok(data.sub.avg7 > 95 && data.sub.avg7 < 106, 'avg7=' + data.sub.avg7);
});

test('面板域名按主机名匹配，URL 里出现该字符串不误伤', () => {
  const box = run({
    request: { url: 'http://example.com/?next=loon.traffic.stats', method: 'GET', headers: {} },
    argument: { sub_url: '', sub_alert: true },
  });
  assert.strictEqual(Object.keys(box.done).length, 0, '非面板请求应直接放行');
});

test('响应热路径只读写本机统计键，不碰订阅键', () => {
  const today = new Date();
  const day = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') +
    '-' + String(today.getDate()).padStart(2, '0');
  const kv = {
    [LOCAL_KEY]: JSON.stringify({
      v: 2, days: {}, meta: { lastSeenAt: 0, lastRollDay: day },
    }),
    [SUB_KEY]: JSON.stringify({
      v: 2, sub: { last: null, points: [[1, 2, 3]], alertLevel: 0, ok: 0, fail: 0, lastError: '', diag: null },
    }),
  };
  const box = responseRun(kv);
  assert.ok(!box.reads.includes(SUB_KEY), '响应路径不应读订阅键: ' + box.reads);
  assert.ok(!box.reads.includes(KEY), '已迁移后不应再读旧键: ' + box.reads);
  assert.deepStrictEqual(box.writes, [LOCAL_KEY], '响应路径只写本机键');
  assert.strictEqual(box.store.days[day].down, 1000);
  assert.strictEqual(box.store.days[day].req, 1);
  assert.ok(box.store.meta.lastSeenAt > 0, '应记录最近触发时间供自检');
});

test('旧单键数据自动迁移：响应先跑也不丢订阅数据', () => {
  const store = emptyStore();
  store.sub.points = [[1000, 10, 20]];
  store.sub.last = { t: 1000, upload: 10, download: 20, total: 100, expire: 0, src: 'header' };
  const first = run({
    store,
    request: { url: 'https://example.org/a', method: 'GET', headers: {} },
    response: { status: 200, headers: { 'content-length': '500' } },
  });
  assert.ok(first.kv[LOCAL_KEY], '响应路径应写出迁移后的本机键');
  assert.ok(!first.kv[SUB_KEY], '响应路径不迁移订阅键');
  const html = run({
    kv: first.kv,
    request: { url: 'http://loon.traffic.stats/', method: 'GET', headers: {} },
    argument: { sub_url: 'https://example.com/sub', sub_alert: true },
  }).done.response.body;
  assert.ok(html.includes('30.0%'), '面板应读到迁移前的订阅用量');
});

test('运行自检：从未触发 / 超时未触发 / 开关关闭 / 正常', () => {
  const never = panel(emptyStore()).done.response.body;
  assert.ok(never.includes('尚未检测到触发'));
  assert.ok(never.includes('排在去广告'), '异常时应给出排查提示');

  const staleStore = emptyStore();
  staleStore.meta = { lastSeenAt: Date.now() - 3 * 864e5, lastRollDay: '' };
  const stale = panel(staleStore).done.response.body;
  assert.ok(stale.includes('超过 24 小时未触发'));

  const off = panel(emptyStore(), null,
    { sub_url: '', sub_alert: true, stat_local: false }).done.response.body;
  assert.ok(off.includes('本机统计已关闭'));

  const okStore = emptyStore();
  okStore.meta = { lastSeenAt: Date.now() - 5 * 60e3, lastRollDay: '' };
  const ok = panel(okStore).done.response.body;
  assert.ok(ok.includes('本机统计正常'));
  assert.ok(ok.includes('5 分钟前'));
});

test('跨天清理只在日期变化时执行，过期日期仍会被清掉', () => {
  const store = emptyStore();
  const old = new Date(Date.now() - 40 * 864e5);
  const oldKey = old.getFullYear() + '-' + String(old.getMonth() + 1).padStart(2, '0') +
    '-' + String(old.getDate()).padStart(2, '0');
  store.days[oldKey] = { up: 1, down: 2, req: 3, unknown: 0, hosts: { 'a.com': { up: 1, down: 2, req: 3 } } };
  const box = responseRun({ [KEY]: JSON.stringify(store) });
  assert.ok(!(oldKey in box.store.days), '40 天前的数据应被清理');
});

test('多机场：两个订阅分别记录，名字与重置日从链接片段解析', async () => {
  const box = run({
    argument: {
      sub_url: 'https://a.example.com/sub#name=主力&reset=15',
      sub_url_2: 'https://b.example.com/sub#name=备用',
      sub_alert: false,
    },
    httpClient: {
      get: (opts, cb) => {
        const used = opts.url.includes('a.example.com') ? 300 : 50;
        cb(null, {
          status: 200,
          headers: { 'subscription-userinfo': `upload=0; download=${used}; total=1000; expire=4102444800` },
        }, '');
      },
    },
  });
  // fetchAllSubs 是异步链，等一轮事件循环
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(box.store.sub.last.download, 300);
  const subs = JSON.parse(box.kv[SUB_KEY]).subs;
  assert.strictEqual(subs[0].last.download, 50, '第二个机场应存到 subs[0]');
  assert.ok(box.done.content.includes('主力'));
  assert.ok(box.done.content.includes('备用'));
  assert.ok(box.done.content.includes('每月 15 号重置'));
});

test('类型统计与域名归属：视频流未知长度、微信视频号标注', () => {
  const kv = {};
  let box = responseRun(kv, 'https://findertt.video.qq.com/feed');
  // responseRun 默认带 Content-Length，这里手动构造无长度的视频响应
  box = run({
    kv: box.kv,
    request: { url: 'https://findertt.video.qq.com/v.mp4', method: 'GET', headers: {} },
    response: { status: 200, headers: { 'Content-Type': 'video/mp4' } },
  });
  const today = Object.values(box.store.days)[0];
  assert.strictEqual(today.types.video.req, 1);
  assert.strictEqual(today.types.video.unknown, 1, '无 Content-Length 应计入类型未知');
  const html = run({
    kv: box.kv,
    request: { url: 'http://loon.traffic.stats/', method: 'GET', headers: {} },
    argument: { sub_url: '', sub_alert: true },
  }).done.response.body;
  assert.ok(html.includes('微信视频号'), '面板应标注域名归属');
  assert.ok(html.includes('类型（今天）'));
  assert.ok(html.includes('未知长度'));
});

test('数据导出需要令牌，且不包含面板令牌', () => {
  const home = panel(emptyStore());
  const token = /export=1&amp;t=([a-z0-9]+)/.exec(home.done.response.body)[1];
  const forged = run({
    kv: home.kv,
    request: { url: 'http://loon.traffic.stats/?export=1', method: 'GET', headers: {} },
    argument: { sub_url: '', sub_alert: true },
  });
  assert.ok(!String(forged.done.response.headers['Content-Disposition'] || '').includes('attachment'),
    '无令牌不应导出');
  const legit = run({
    kv: home.kv,
    request: { url: 'http://loon.traffic.stats/?export=1&t=' + token, method: 'GET', headers: {} },
    argument: { sub_url: '', sub_alert: true },
  });
  assert.ok(legit.done.response.headers['Content-Disposition'].includes('loon-traffic-stats-'));
  const payload = JSON.parse(legit.done.response.body);
  assert.strictEqual(payload.version, '1.3.2');
  assert.ok(!legit.done.response.body.includes(token), '导出内容不应包含面板令牌');
});

test('面板一分钟自动更新，确认清空页不自动刷新', () => {
  const html = panel(emptyStore()).done.response.body;
  assert.ok(html.includes('60 秒后自动更新'));
  assert.ok(html.includes('location.replace(location.pathname)'),
    '刷新应去掉查询串，避免重复触发拉取/清空');
  const home = panel(emptyStore());
  const token = /reset=1&amp;t=([a-z0-9]+)/.exec(home.done.response.body)[1];
  const ask = run({
    kv: home.kv,
    request: { url: 'http://loon.traffic.stats/?reset=1&t=' + token, method: 'GET', headers: {} },
    argument: { sub_url: '', sub_alert: true },
  }).done.response.body;
  assert.ok(ask.includes('确认清空'));
  assert.ok(!ask.includes('auto-refresh-note'), '确认页不应自动刷新');
});
