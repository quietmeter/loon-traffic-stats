# Loon 流量统计 Traffic Stats

给 Loon 补上流量统计：**机场套餐用量趋势 + 用量预警**（最多 3 个机场）和 **本机 HTTP 分域名统计**（带域名归属标注与类型拆分）。

数据只存在 iPhone 本机的 Loon `$persistentStore`（本机统计与订阅数据分键存储：`loon.traffic.stats.local.v2` / `loon.traffic.stats.sub.v2`，旧版单键数据会自动迁移），不上传任何第三方。

## 它解决什么问题

Loon 自带的统计只有「代理 / 直连 / WiFi」总量，看不到：

- 机场套餐还剩多少、按现在节奏能不能撑到到期
- 每个域名今天走了多少流量

这个插件补上这两块。

## 安装

### 方式一：远程安装（推荐）

Loon → 配置 → 插件 → 添加，粘贴：

```
https://raw.githubusercontent.com/quietmeter/loon-traffic-stats/main/Loon_TrafficStats.plugin
```

### 方式二：本地安装

下载本仓库的 `Loon_TrafficStats.plugin`，用 Loon 打开。

> 插件内 4 处 `script()` 均指向本仓库的 raw 地址，装好后无需再改。

## 面板

装好后用 Safari 打开 `http://loon.traffic.stats/`。这个域名不需要真实存在，由插件的 `request` 规则拦截并渲染。

备用地址：`http://example.com/loon-traffic`

面板顶部有「运行自检」：显示本机统计最近一次触发时间。统计失效通常是静默的（排序被抢、开关或权限被关、域名没进 [Mitm]），自检会标红并给出排查顺序，先看这里再怀疑数据本身。

面板右上角「导出数据」可下载完整 JSON 备份（不含订阅链接与面板令牌）。

**多机场与重置日**：插件参数里最多填 3 个机场订阅链接。链接后可加 `#name=主力&reset=15` 给机场命名并声明每月 15 号重置流量，面板会显示下次重置与本周期已用估算；片段部分不会发给机场服务器。

## 排序很重要

Loon **同一个响应只执行第一条命中的 Response Script**。请把本插件排在去广告 / 改写类插件**之后**，否则会抢掉它们的脚本，导致去广告失效。

## MITM 说明

「本机分域名统计」只对**明文 HTTP** 和 **[Mitm] 里列出的域名**生效。想统计某个 HTTPS 域名，需要：

1. 在 Loon 里安装并信任证书
2. 把域名加进插件的 `[Mitm]` 段

不建议填 `*`：全量解密会让启用证书固定的 App 断网，也明显更耗电。

## Loon 3.5.4 插件权限

Loon 3.5.4 起可在插件详情中单独管理每个插件的权限。本插件的建议设置：

| 权限 | 建议 | 用途 |
|---|---|---|
| 网络访问 | 开启 | 定时拉取机场订阅的流量信息 |
| 持久化存储 | 开启 | 保存用量趋势与本机分域名统计数据 |
| 发送通知 | 开启 | 用量达到 50% / 80% / 95% / 100% 时推送预警 |
| 修改请求目标 | 开启 | 面板页面靠拦截请求渲染，关闭可能导致面板打不开 |
| 访问 Loon 配置 | 可关闭 | 本插件不读取或修改 Loon 配置 |

关掉前三项会让对应功能静默失效（不报错、只是没数据或没通知），排查问题时先检查这里。

## 统计口径

- 本机统计按 `Content-Length` 计量，不含 QUIC / UDP、TLS / TCP / IP 包头开销
- 流式响应（chunked）没有长度头，只计请求数，不计流量
- 机场用量来自订阅响应头 `subscription-userinfo`，以机场结算为准；拿不到时会展示诊断信息

## 文件说明

| 文件 | 用途 |
|---|---|
| `traffic.js` | 主脚本，一个文件承担三种角色（response 计数 / cron 拉订阅 / request 渲染面板） |
| `Loon_TrafficStats.plugin` | Loon 插件配置，声明 4 条触发规则 |
| `CHANGELOG.md` | 变更记录，含版本差异与测试情况 |
| `CHANGELOG.html` | 变更记录的可视化版本 |
| `MIGRATION.md` | 重装指南，地址变更后请先读这个 |
| `scriptable/LoonStatsWidget.js` | Scriptable 小组件脚本，主屏显示套餐与本机流量 |

## 关于脚本托管

脚本与插件都托管在本仓库的 raw 地址：

```
https://raw.githubusercontent.com/quietmeter/loon-traffic-stats/main/traffic.js
https://raw.githubusercontent.com/quietmeter/loon-traffic-stats/main/Loon_TrafficStats.plugin
```

`raw.githubusercontent.com` 在国内网络下可能不可达。如果 Loon 的规则让这个域名走直连，脚本就会拉取失败、插件整个不工作。

请确认你的配置里它走代理，或在 Loon 的「配置 → 规则」里加一条（策略从下拉列表选你自己的组）：

```
DOMAIN,raw.githubusercontent.com,<你的代理策略组>
```

## iOS 小组件（Scriptable）

插件自身提供不了主屏小组件——WidgetKit 只能由 App 的扩展提供，配置文件和脚本没有这个能力。所以小组件用 **Scriptable** 实现，脚本在 `scriptable/LoonStatsWidget.js`。

**原理**：Scriptable 请求 `http://loon.traffic.stats/?format=json`，由本插件的 `request` 规则拦截并返回 JSON。因此 **Loon 必须处于运行状态**。

**安装**

1. App Store 搜索并安装 **Scriptable**（免费）
2. 打开 Scriptable → 右上角 `+` → 把 `scriptable/LoonStatsWidget.js` 的内容全选粘贴
3. 点右上角运行按钮，可先用 `presentMedium()` 预览效果
4. 回主屏 → 长按空白 → 添加小组件 → 选 Scriptable → 选这个脚本

**可选回退**

脚本顶部有个 `SUB_URL` 常量，填上机场订阅链接后，Loon 未运行时会自动回退到直连订阅。此时只能显示套餐用量，本机统计那一栏会显示「Loon 未运行」。

留空则关闭回退——取数失败直接显示提示。

**刷新频率**

iOS 系统控制，通常 15–30 分钟一次，脚本里的 `refreshAfterDate` 只是建议值，系统可以不采纳。这是平台限制，任何小组件都一样。

**能显示什么**

| 区域 | 内容 |
|---|---|
| 套餐 | 已用百分比、进度条、已用/剩余量、到期倒计时 |
| 本机 | 今日下行、上行、请求数 |
| 状态点 | 绿色 = 数据来自 Loon，灰色 = 来自订阅回退，橙色 = 本机统计自检异常（超时未触发或已关闭，点小组件进面板看排查顺序） |

## 已知限制

- Loon 官方 Script API 没有任何流量字节 / 会话流量接口，所以本机统计只能靠响应头估算
- 仅覆盖明文 HTTP 与已 MitM 解密的 HTTPS 域名
- 流式响应（chunked）无长度头，只计请求数不计流量
- 机场用量以 `subscription-userinfo` 为准，未适配该头的机场会显示诊断信息

## 作者

刘亦菲的老公
