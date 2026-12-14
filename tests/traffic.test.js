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

function emptyStore() {
  return {
    v: 1,
    days: {},
    sub: { last: null, points: [], alertLevel: 0, ok: 0, fail: 0, lastError: '', diag: null },
  };
}

function run(opts) {
  const box = { raw: JSON.stringify(opts.store || emptyStore()), done: undefined };
  const sandbox = {
    console,
    $persistentStore: {
      read: (k) => (k === KEY ? box.raw : null),
      write: (v, k) => { if (k === KEY) box.raw = v; },
    },
    $notification: { post: () => {} },
    $httpClient: opts.httpClient || { get: (o, cb) => cb(new Error('no mock')) },
    $argument: opts.argument,
    $done: (v) => { box.done = v; },
  };
  if (opts.request) sandbox.$request = opts.request;
  if (opts.response) sandbox.$response = opts.response;
  vm.runInNewContext(SOURCE, sandbox);
  box.store = JSON.parse(box.raw);
  return box;
}

function panel(store, url) {
  return run({
    store,
    request: { url: url || 'http://loon.traffic.stats/', method: 'GET', headers: {} },
    argument: { sub_url: '', sub_alert: true },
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

  const forged = panel(home.store, 'http://loon.traffic.stats/?reset=1&confirm=1');
  assert.strictEqual(forged.store.days[today].req, 3, '无令牌的请求不应清空统计');

  const legit = panel(forged.store, 'http://loon.traffic.stats/?reset=1&confirm=1&t=' + token);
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
