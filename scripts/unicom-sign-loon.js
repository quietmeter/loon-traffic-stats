// 中国联通签到（Loon 修复版包装脚本）
// Tag36 原脚本按 Surge 习惯写 timeout:20（秒），Loon 的 $httpClient timeout 单位是毫秒，
// 直接跑会 20ms 即时超时。这里先把小于 1000 的 timeout 乘 1000，再下载并执行原脚本。
const _get = $httpClient.get.bind($httpClient);
const _post = $httpClient.post.bind($httpClient);
function fixTimeout(opt) {
  if (opt && typeof opt === 'object' && opt.timeout && opt.timeout < 1000) {
    opt.timeout = opt.timeout * 1000;
  }
  return opt;
}
$httpClient.get = function (opt, cb) { return _get(fixTimeout(opt), cb); };
$httpClient.post = function (opt, cb) { return _post(fixTimeout(opt), cb); };
$httpClient.get(
  { url: 'https://raw.githubusercontent.com/Tag36/Surge/refs/heads/main/unicom_sign.js?v=1.0.5' },
  function (err, resp, data) {
    if (err) {
      console.log('[中国联通签到] 下载原脚本失败');
      $done({});
      return;
    }
    eval(data);
  }
);
