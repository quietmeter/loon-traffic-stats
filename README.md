# Loon 流量统计 Traffic Stats

给 Loon 补上流量统计：**机场套餐用量趋势 + 用量预警** 和 **本机 HTTP 分域名统计**。

数据只存在 iPhone 本机的 Loon `$persistentStore`（键 `loon.traffic.stats.v1`），不上传任何第三方。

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

## 排序很重要

Loon **同一个响应只执行第一条命中的 Response Script**。请把本插件排在去广告 / 改写类插件**之后**，否则会抢掉它们的脚本，导致去广告失效。

## MITM 说明

「本机分域名统计」只对**明文 HTTP** 和 **[Mitm] 里列出的域名**生效。想统计某个 HTTPS 域名，需要：

1. 在 Loon 里安装并信任证书
2. 把域名加进插件的 `[Mitm]` 段

不建议填 `*`：全量解密会让启用证书固定的 App 断网，也明显更耗电。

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
| `MIGRATION.md` | 迁移与重装指南，装过旧版本的请先读这个 |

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

## 已知限制

- Loon 官方 Script API 没有任何流量字节 / 会话流量接口，所以本机统计只能靠响应头估算
- 仅覆盖明文 HTTP 与已 MitM 解密的 HTTPS 域名
- 流式响应（chunked）无长度头，只计请求数不计流量
- 机场用量以 `subscription-userinfo` 为准，未适配该头的机场会显示诊断信息

## 作者

刘亦菲的老公
