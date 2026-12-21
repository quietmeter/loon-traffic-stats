// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: blue; icon-glyph: chart.bar.fill;
//
// Loon 流量统计 · Scriptable 小组件
// ------------------------------------------------------------------
// 数据来源：Loon 插件拦截 http://loon.traffic.stats/?format=json
//   → 需要 Loon 正在运行（VPN 已连接）
//   → 若下方 SUB_URL 填了订阅链接，Loon 未运行时会自动回退，
//     此时只能显示机场套餐，本机统计显示为「—」
//   → 插件 v1.2.0 起 JSON 带 health 自检字段：本机统计超时未触发时
//     状态点变橙并提示，点小组件进面板看排查顺序
// ------------------------------------------------------------------

const LOON_API = "http://loon.traffic.stats/?format=json";
const SUB_URL = "";          // 可选：机场订阅链接，留空则关闭回退
const TIMEOUT_SEC = 8;
// 期望刷新间隔（分钟）。注意：这只是「请求」，iOS 会按每日刷新配额自行决定，
// 通常一天 40~70 次，实际间隔多在 15~30 分钟。设得过小不会更快，反而可能被降级。
const REFRESH_MIN = 5;
const WIDGET_VERSION = "1.3.2"; // 与插件版本对齐，插件更新后小组件会提示跑安装器

// ------------------------------------------------------------------

function fmtBytes(n) {
  n = Number(n) || 0;
  if (n <= 0) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  if (i === 0) return Math.round(n) + " B";
  const d = n >= 100 ? 0 : n >= 10 ? 1 : 2;
  return n.toFixed(d) + " " + u[i];
}

function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n) => (n < 10 ? "0" : "") + n;
  return p(d.getHours()) + ":" + p(d.getMinutes());
}

function accentColor(pct) {
  if (pct >= 0.95) return Color.dynamic(new Color("#dc2626"), new Color("#ff6961"));
  if (pct >= 0.8) return Color.dynamic(new Color("#f59e0b"), new Color("#ffd60a"));
  return Color.dynamic(new Color("#2563eb"), new Color("#0a84ff"));
}

// 返回自检警告文案；正常、回退取数、或旧版插件没有 health 字段时返回 null，不误报。
function healthWarn(data) {
  if (!data || data.source !== "loon") return null;
  if (data.version && data.version !== WIDGET_VERSION) return "插件已更新，跑安装器更新小组件";
  if (!data.health) return null;
  if (data.health.state === "off") return "本机统计已关闭";
  if (data.health.state === "stale") return "统计超过 24 小时未触发";
  if (data.health.state === "never") return "统计尚未触发";
  return null;
}

function warnColor() {
  return Color.dynamic(new Color("#c2410c"), new Color("#ff9f0a"));
}

function ink() { return Color.dynamic(new Color("#16181d"), new Color("#f2f2f7")); }
function sub() { return Color.dynamic(new Color("#6b7280"), new Color("#9ba1ac")); }
function track() { return Color.dynamic(new Color("#e8ebf0"), new Color("#2c2f36")); }

function barImage(width, height, pct, fg) {
  const ctx = new DrawContext();
  ctx.size = new Size(width, height);
  ctx.opaque = false;
  ctx.respectScreenScale = true;

  ctx.setFillColor(track());
  const bgPath = new Path();
  bgPath.addRoundedRect(new Rect(0, 0, width, height), height / 2, height / 2);
  ctx.addPath(bgPath);
  ctx.fillPath();

  pct = Math.max(0, Math.min(1, pct || 0));
  if (pct > 0) {
    const w = Math.max(height, width * pct);
    ctx.setFillColor(fg);
    const fgPath = new Path();
    fgPath.addRoundedRect(new Rect(0, 0, w, height), height / 2, height / 2);
    ctx.addPath(fgPath);
    ctx.fillPath();
  }
  return ctx.getImage();
}

async function fromLoon() {
  const req = new Request(LOON_API);
  req.timeoutInterval = TIMEOUT_SEC;
  const data = await req.loadJSON();
  if (!data || !data.ok) throw new Error("payload invalid");
  data.source = "loon";
  return data;
}

async function fromSub() {
  if (!SUB_URL) throw new Error("fallback disabled");
  const req = new Request(SUB_URL);
  req.timeoutInterval = TIMEOUT_SEC;
  req.headers = { "User-Agent": "Clash/1.18.0" };
  await req.load();
  const h = (req.response && req.response.headers) || {};
  const raw = h["subscription-userinfo"] || h["Subscription-Userinfo"];
  if (!raw) throw new Error("no userinfo header");

  const o = {};
  raw.split(";").forEach((p) => {
    const kv = p.trim().split("=");
    if (kv.length === 2) o[kv[0].trim().toLowerCase()] = parseInt(kv[1].trim(), 10) || 0;
  });
  const up = o.upload || 0, down = o.download || 0, total = o.total || 0;
  const used = up + down;
  return {
    ok: true, source: "sub",
    sub: {
      configured: true, upload: up, download: down, used: used, total: total,
      remain: Math.max(0, total - used),
      pct: total > 0 ? Math.min(1, used / total) : 0,
      expire: o.expire || 0,
      expireLeftDays: o.expire ? (o.expire * 1000 - Date.now()) / 86400000 : null,
    },
    local: null, top: [],
  };
}

async function getData() {
  try { return await fromLoon(); } catch (e) { return await fromSub(); }
}

function makeWidget(data) {
  const isSmall = config.widgetFamily === "small";
  const w = new ListWidget();
  w.backgroundColor = Color.dynamic(new Color("#ffffff"), new Color("#1c1c1e"));
  w.setPadding(14, 14, 14, 14);
  // 点击小组件 → 用 Safari 打开完整面板（由 Loon 拦截渲染）
  w.url = "http://loon.traffic.stats/";

  const s = data.sub || {};
  const pct = s.configured ? (s.pct || 0) : 0;

  // 标题行
  const head = w.addStack();
  head.layoutHorizontally();
  head.centerAlignContent();
  const dot = head.addText("●");
  dot.font = Font.systemFont(9);
  const warn = healthWarn(data);
  dot.textColor = warn
    ? warnColor()
    : data.source === "loon"
      ? Color.dynamic(new Color("#128a4b"), new Color("#30d158"))
      : Color.dynamic(new Color("#9ca3af"), new Color("#8e8e93"));
  head.addSpacer(5);
  const title = head.addText("流量统计");
  title.font = Font.semiboldSystemFont(12);
  title.textColor = sub();
  head.addSpacer();

  // 数据时间戳：让「数据有多旧」一眼可见，比苦等刷新更实用
  const stamp = head.addText(fmtTime(data.updatedAt || Date.now()));
  stamp.font = Font.systemFont(10);
  stamp.textColor = sub();

  if (!s.configured) {
    w.addSpacer();
    const tip = w.addText(data.source === "loon" ? "未配置订阅" : "取数失败");
    tip.font = Font.mediumSystemFont(13);
    tip.textColor = sub();
    if (warn) {
      w.addSpacer(4);
      const wt = w.addText(warn);
      wt.font = Font.systemFont(10);
      wt.textColor = warnColor();
    }
    w.addSpacer();
    return w;
  }

  if (isSmall) {
    w.addSpacer(6);

    const big = w.addText(((pct * 100).toFixed(pct >= 0.1 ? 0 : 1)) + "%");
    big.font = Font.boldSystemFont(30);
    big.textColor = ink();

    w.addSpacer(5);
    const bar = w.addImage(barImage(120, 5, pct, accentColor(pct)));
    bar.imageSize = new Size(120, 5);

    w.addSpacer(5);
    const remain = w.addText("剩 " + fmtBytes(s.remain));
    remain.font = Font.mediumSystemFont(12);
    remain.textColor = ink();

    w.addSpacer(2);
    const loc = data.local;
    const todayLine = w.addText(warn || (loc ? "今日 " + fmtBytes(loc.down) : "Loon 未运行"));
    todayLine.font = Font.systemFont(10);
    todayLine.textColor = warn ? warnColor() : sub();

    w.addSpacer();
    return w;
  }

  // medium / large
  w.addSpacer(8);
  const body = w.addStack();
  body.layoutHorizontally();

  // 左：套餐
  const left = body.addStack();
  left.layoutVertically();
  left.size = new Size(140, 0);

  const pctText = left.addText(((pct * 100).toFixed(pct >= 0.1 ? 1 : 2)) + "%");
  pctText.font = Font.boldSystemFont(26);
  pctText.textColor = ink();

  left.addSpacer(6);
  const bar = left.addImage(barImage(128, 5, pct, accentColor(pct)));
  bar.imageSize = new Size(128, 5);

  left.addSpacer(6);
  const used = left.addText("已用 " + fmtBytes(s.used));
  used.font = Font.systemFont(10);
  used.textColor = sub();

  const remain = left.addText("剩余 " + fmtBytes(s.remain));
  remain.font = Font.mediumSystemFont(11);
  remain.textColor = ink();

  left.addSpacer(2);
  let expireTxt = "到期未知";
  if (s.expireLeftDays != null) {
    expireTxt = s.expireLeftDays > 0 ? Math.ceil(s.expireLeftDays) + " 天后到期" : "已到期";
  }
  const exp = left.addText(expireTxt);
  exp.font = Font.systemFont(10);
  exp.textColor = s.expireLeftDays != null && s.expireLeftDays <= 7
    ? Color.dynamic(new Color("#c2410c"), new Color("#ff9f0a"))
    : sub();

  if (s.nextResetAt) {
    const rd = new Date(s.nextResetAt);
    const rst = left.addText("下次重置 " + (rd.getMonth() + 1) + "/" + rd.getDate());
    rst.font = Font.systemFont(10);
    rst.textColor = sub();
  }
  if (s.avg7 != null) {
    const avg = left.addText("日均 " + fmtBytes(s.avg7) +
      (s.paceOK === false && s.emptyAt ? " · 预计 " +
        (new Date(s.emptyAt).getMonth() + 1) + "/" + new Date(s.emptyAt).getDate() + " 用完" : ""));
    avg.font = Font.systemFont(10);
    avg.textColor = s.paceOK === false ? warnColor() : sub();
    avg.lineLimit = 1;
  } else if (s.dailyToday != null) {
    const dt = left.addText("机场今日 " + fmtBytes(s.dailyToday));
    dt.font = Font.systemFont(10);
    dt.textColor = sub();
  }

  body.addSpacer(12);
  const divider = body.addStack();
  divider.backgroundColor = Color.dynamic(new Color("#eef0f4"), new Color("#2c2f36"));
  divider.size = new Size(1, 74);

  // 右：本机今日
  body.addSpacer(12);
  const right = body.addStack();
  right.layoutVertically();
  right.addSpacer(1);

  const locTitle = right.addText("本机 · 今日");
  locTitle.font = Font.semiboldSystemFont(10);
  locTitle.textColor = sub();
  right.addSpacer(4);

  const l = data.local;
  if (l) {
    const rows = [
      ["下行", fmtBytes(l.down)],
      ["上行", fmtBytes(l.up)],
      ["请求", l.req + " 次"],
    ];
    if (l.last7) rows.push(["近7天", fmtBytes(l.last7.down + l.last7.up)]);
    if (l.coverage != null) rows.push(["可计量", Math.round(l.coverage * 100) + "%"]);
    rows.forEach(([k, v]) => {
      const r = right.addStack();
      r.layoutHorizontally();
      r.centerAlignContent();
      const kt = r.addText(k);
      kt.font = Font.systemFont(10);
      kt.textColor = sub();
      r.addSpacer();
      const vt = r.addText(v);
      vt.font = Font.mediumSystemFont(11);
      vt.textColor = ink();
      right.addSpacer(3);
    });
    if (warn) {
      const wt = right.addText(warn);
      wt.font = Font.systemFont(9);
      wt.textColor = warnColor();
    }
  } else {
    const n1 = right.addText("Loon 未运行");
    n1.font = Font.systemFont(10);
    n1.textColor = sub();
    const n2 = right.addText("仅显示套餐");
    n2.font = Font.systemFont(10);
    n2.textColor = sub();
  }

  // 底部：Top 域名 + 类型分布，把中号下半截用起来
  const top = (data.top || [])[0];
  const types = (data.local && data.local.types) || [];
  if (top || types.length) {
    w.addSpacer(8);
    const foot = w.addStack();
    foot.layoutHorizontally();
    foot.centerAlignContent();
    if (top) {
      const tt = foot.addText("Top " + (top.label || top.host) + " " + fmtBytes(top.total));
      tt.font = Font.systemFont(10);
      tt.textColor = sub();
      tt.lineLimit = 1;
    }
    foot.addSpacer();
    if (types.length) {
      const typeTxt = types.slice(0, 3)
        .map((t) => t.label + " " + fmtBytes(t.total)).join(" · ");
      const ty = foot.addText(typeTxt);
      ty.font = Font.systemFont(10);
      ty.textColor = sub();
      ty.lineLimit = 1;
    }
  }

  // 大号：再加域名榜
  if (config.widgetFamily === "large" && (data.top || []).length > 1) {
    w.addSpacer(10);
    const rankTitle = w.addText("今日域名 Top");
    rankTitle.font = Font.semiboldSystemFont(10);
    rankTitle.textColor = sub();
    data.top.slice(0, 6).forEach((x) => {
      w.addSpacer(3);
      const r = w.addStack();
      r.layoutHorizontally();
      r.centerAlignContent();
      const name = r.addText(x.label ? x.label + " · " + x.host : x.host);
      name.font = Font.systemFont(10);
      name.textColor = ink();
      name.lineLimit = 1;
      r.addSpacer();
      const val = r.addText(fmtBytes(x.total) + " · " + x.req + " 次");
      val.font = Font.systemFont(10);
      val.textColor = sub();
    });
  }

  w.addSpacer();
  return w;
}

// ------------------------------------------------------------------

let widget;
try {
  const data = await getData();
  widget = makeWidget(data);
} catch (e) {
  widget = new ListWidget();
  widget.backgroundColor = Color.dynamic(new Color("#ffffff"), new Color("#1c1c1e"));
  widget.setPadding(14, 14, 14, 14);
  const t = widget.addText("取数失败");
  t.font = Font.boldSystemFont(13);
  t.textColor = Color.dynamic(new Color("#c2410c"), new Color("#ff9f0a"));
  widget.addSpacer(4);
  const d = widget.addText("确认 Loon 正在运行，或填写 SUB_URL 作为回退");
  d.font = Font.systemFont(10);
  d.textColor = sub();
  widget.addSpacer();
}

widget.refreshAfterDate = new Date(Date.now() + REFRESH_MIN * 60 * 1000);

if (config.runsInWidget) {
  Script.setWidget(widget);
} else {
  if (config.widgetFamily === "small") await widget.presentSmall();
  else if (config.widgetFamily === "large") await widget.presentLarge();
  else await widget.presentMedium();
}
Script.complete();
