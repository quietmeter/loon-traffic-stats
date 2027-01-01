// 中国联通签到（Loon 包装脚本）
// 1. Tag36 原脚本按 Surge 习惯写 timeout:20（秒），Loon 的 $httpClient timeout 单位是毫秒，
//    直接跑会 20ms 即时超时。这里先把小于 1000 的 timeout 乘 1000。
// 2. 每日成功标记：参数带 GateDaily=true 时（cron / network-changed 触发），
//    当天已签到成功就直接跳过；成功后把日期存手机本地，当天后续触发不再跑。
//    失败不写标记，下次触发重试。抓取凭证模式（http-request）不受标记影响。
(function () {
  var DONE_KEY = "UNICOM_SIGN_DONE_DATE_V1";
  var LOCK_KEY = "UNICOM_SIGN_RUNNING_AT_V1";

  function beijingDate() {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

  var args = typeof $argument === "string" ? $argument : "";
  var gated = /GateDaily=true/i.test(args);
  var isCapture =
    typeof $request !== "undefined" &&
    $request &&
    typeof $request.url === "string" &&
    /^https:\/\/(loginxx\.10010\.com|act\.10010\.com|activity\.10010\.com)\//.test($request.url);

  if (gated && !isCapture) {
    var today = beijingDate();
    try {
      if ($persistentStore.read(DONE_KEY) === today) {
        console.log("[中国联通签到] 今天已签到成功，跳过本次触发");
        $done({});
        return;
      }
      var lockAt = parseInt($persistentStore.read(LOCK_KEY) || "0", 10);
      if (lockAt && Date.now() - lockAt < 3 * 60 * 1000) {
        console.log("[中国联通签到] 已有一次签到正在运行，跳过本次触发");
        $done({});
        return;
      }
      $persistentStore.write(String(Date.now()), LOCK_KEY);
    } catch (e) {}

    var origPost = $notification.post.bind($notification);
    $notification.post = function (title, subtitle, body) {
      try {
        var text = String(subtitle || "") + "\n" + String(body || "");
        var ok = /签到成功|今日已签/.test(text);
        var bad = /签到失败|查询失败|登录态可能失效|执行异常|尚未获取账号凭证/.test(text);
        if (ok && !bad) {
          $persistentStore.write(today, DONE_KEY);
          console.log("[中国联通签到] 已记录今日签到成功，当天不再重复触发");
        }
      } catch (e) {}
      return origPost(title, subtitle, body);
    };

    var origDone = $done;
    $done = function (result) {
      try {
        $persistentStore.write("", LOCK_KEY);
      } catch (e) {}
      return origDone(result || {});
    };
  }

  var _get = $httpClient.get.bind($httpClient);
  var _post = $httpClient.post.bind($httpClient);
  function fixTimeout(opt) {
    if (opt && typeof opt === "object" && opt.timeout && opt.timeout < 1000) {
      opt.timeout = opt.timeout * 1000;
    }
    return opt;
  }
  $httpClient.get = function (opt, cb) { return _get(fixTimeout(opt), cb); };
  $httpClient.post = function (opt, cb) { return _post(fixTimeout(opt), cb); };
  $httpClient.get(
    { url: "https://raw.githubusercontent.com/Tag36/Surge/refs/heads/main/unicom_sign.js?v=1.0.5" },
    function (err, resp, data) {
      if (err) {
        console.log("[中国联通签到] 下载原脚本失败");
        $done({});
        return;
      }
      eval(data);
    }
  );
})();
