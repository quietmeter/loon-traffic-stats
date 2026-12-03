// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: blue; icon-glyph: arrow.down.circle;
//
// Loon 流量统计 · 一键安装器
// ------------------------------------------------------------
// 用法：在 Scriptable 里新建脚本 → 粘贴本文件全部内容 → 运行
// 它会从仓库下载完整的组件脚本并写入脚本目录，然后自动运行
// ------------------------------------------------------------

const SCRIPT_NAME = "LoonStats";
const SOURCE_URL = "https://raw.githubusercontent.com/quietmeter/loon-traffic-stats/main/scriptable/LoonStatsWidget.js";

const fm = FileManager.local();
const destPath = fm.joinPath(fm.documentsDirectory(), SCRIPT_NAME + ".js");

let code = null;
let errText = null;
try {
  const req = new Request(SOURCE_URL);
  req.timeoutInterval = 15;
  code = await req.loadString();
  if (!code || code.length < 2000) {
    errText = "下载到的内容只有 " + (code ? code.length : 0) + " 字节，可能不是脚本本身。";
    code = null;
  }
} catch (e) {
  errText = "无法拉取脚本，请检查网络后重试。\n\n" + SOURCE_URL;
}

if (!code) {
  const a = new Alert();
  a.title = "安装失败";
  a.message = errText || "未知错误";
  a.addAction("好");
  await a.present();
  Script.complete();
} else {
  fm.writeString(destPath, code);

  const ok = new Alert();
  ok.title = "安装完成";
  ok.message = SCRIPT_NAME + ".js 已写入脚本目录（" + code.length + " 字节）。\n\n接下来自动运行一次预览。";
  ok.addAction("好");
  await ok.present();

  Safari.open("scriptable:///run?scriptName=" + encodeURIComponent(SCRIPT_NAME));
  Script.complete();
}
