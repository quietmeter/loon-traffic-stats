// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: blue; icon-glyph: arrow.down.circle;
//
// Loon 流量统计 · 一键安装器（自检版）
// ------------------------------------------------------------
// 在 Scriptable 里新建脚本 → 粘贴全部内容 → 运行
// 每一步都会弹窗告知结果，失败时给出发错位置
// ------------------------------------------------------------

const SCRIPT_NAME = "LoonStats";
const SOURCE_URL = "https://raw.githubusercontent.com/quietmeter/loon-traffic-stats/main/scriptable/LoonStatsWidget.js";

async function say(title, msg) {
  const a = new Alert();
  a.title = title;
  a.message = msg;
  a.addAction("好");
  return await a.present();
}

const localFM = FileManager.local();
// 关键：若本脚本本身存在 iCloud 里，说明用户启用了 iCloud，
// 必须写到 iCloud 的脚本目录，否则写进本地沙盒、脚本列表里看不到。
const useICloud = localFM.isFileStoredIniCloud(module.filename);
const fm = useICloud ? FileManager.iCloud() : localFM;
const dir = fm.documentsDirectory();
const destPath = fm.joinPath(dir, SCRIPT_NAME + ".js");

// ① 下载
let code = null;
let dlErr = null;
try {
  const req = new Request(SOURCE_URL);
  req.timeoutInterval = 15;
  code = await req.loadString();
} catch (e) {
  dlErr = String(e);
}

if (!code || code.length < 2000) {
  await say(
    "① 下载失败",
    (dlErr ? "错误：" + dlErr + "\n\n" : "") +
      "只拿到 " + (code ? code.length : 0) + " 字节。\n\n" +
      "可能是网络问题，或该地址被阻断。"
  );
  Script.complete();
} else {
  // ② 写入
  let wrErr = null;
  try {
    fm.writeString(destPath, code);
  } catch (e) {
    wrErr = String(e);
  }

  if (wrErr) {
    await say("② 写入失败", "错误：" + wrErr);
    Script.complete();
  } else {
    const exists = fm.fileExists(destPath);
    const size = exists ? fm.readString(destPath).length : 0;

    // ③ 报告
    await say(
      "①下载 ✓  ②写入 ✓",
      "已保存 " + SCRIPT_NAME + ".js（" + size + " 字节）\n\n" +
        "目录：" + dir + "\n\n" +
        "下一步：回到脚本列表，手动点运行 " + SCRIPT_NAME +
        "。列表里看不到就往下拉刷新一次。"
    );

    if (exists) {
      Safari.open("scriptable:///run?scriptName=" + encodeURIComponent(SCRIPT_NAME));
    }
    Script.complete();
  }
}
