# AgroBridge Live

WhatsApp Desktop 通话字幕助手。0.4 试用版提供中文流式字幕、英文核对、询盘工作台和本机加密纪要。Windows 支持 WhatsApp 进程采音和系统声音，macOS 面向 WhatsApp 应用声音。

[下载安装与上手指南](../README.md) · [开发文档与阶段验收标准](docs/AgroBridge-Live-开发文档.md)

## 在 Windows 构建和运行

使用 Node.js 24、Rust 1.88 或更新版本、Visual Studio Build Tools 的 C++ 桌面开发工作负载和 WebView2。Windows 构建使用 Rust 的 `x86_64-pc-windows-msvc` 工具链。[Tauri 桌面构建前置条件](https://v2.tauri.app/start/prerequisites/)

```powershell
npm ci
npm run tauri build
```

NSIS 安装包在 `target/release/bundle/nsis/`。在已安装 WebView2 的试点机上也可直接运行 `target/release/agrobridge-live.exe`。开发模式运行 `npm run tauri dev`。

需要在无网络的 Windows 电脑安装时，用以下命令打包含 WebView2 运行时的离线包。两种构建的安装包文件名相同，请先单独保存标准包。离线包支持离线安装，实时字幕仍需连接语音服务。[WebView2 分发方式](https://v2.tauri.app/distribute/windows-installer/)

```powershell
npm run tauri build -- --config src-tauri/tauri.windows-offline.conf.json --bundles nsis
```

1. 在支持 OpenAI API 的地区打开应用，经「设置」中的「凭据」输入已开通 Realtime 访问的项目 API 密钥。密钥由 Windows 凭据管理器保管，可在应用中移除。
2. 接通 WhatsApp Desktop 语音电话，在字幕助手选择音源后点击「开始翻译」。P0 对照组选「系统声音」和「云端 · 中文字幕」，播放设备只播放客户语音。P1 组选「WhatsApp 进程」和「本地 · 双语询盘」。显示「已就绪」后，请对方讲话。
3. 验证字幕随增量更新，定稿后保留最近两句。最后一句定稿后点击「结束翻译」。遇到设备或网络故障，可刷新播放设备后重新开始。

默认模型为 `gpt-realtime-2.1-mini`。如需在同一组测试中比较可用模型，在启动进程前设置 `AGROBRIDGE_REALTIME_MODEL`。当次连接的实际模型 ID 可从「复制诊断」取得。诊断在当前窗口内存中保留匿名会话 ID、设备名称、事件时点和音频发送时长。P1 还记录待译队列、WebSocket 往返时间以及 Realtime 返回的文本、音频和缓存 token，含整通 Realtime 用量汇总。通过团队网关时，RTT 测到网关。音频与字幕文本不写入诊断。[模型说明](https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini)

## macOS 与询盘工作台

macOS 版本选定 WhatsApp 应用声音，依赖 ScreenCaptureKit。首轮试点使用 Apple Silicon、macOS 13 或更新版本和 WhatsApp 桌面应用。应用在开始时由系统请求屏幕与系统录音权限。凭据用 macOS 钥匙串保存。[Apple ScreenCaptureKit 说明](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-in-macos)

`npm run tauri build -- --bundles app` 生成 macOS 应用，输出位于 `target/release/bundle/macos/`。0.4 的 DMG 含 Apple Silicon 应用，采用本地签名，未经 Apple 公证。[Release v0.4](https://github.com/xhuandy666/agrobridge-live-design/releases/tag/v0.4)

- 「暂停」停止采音、丢弃未译音频，并关掉当前连接。「继续翻译」开启新连接，已定稿字幕留在同一通电话里。系统托盘也可暂停或关闭点击穿透。
- 企业词表和客户词表在设置中分别预览与替换。表头需要 `product_zh` 和 `product_en`，可选 `aliases`、`formulations`、`default_packing`、`region`。内置 839 条有来源的农化名称参考词及常见易混词提示。按导入词表、地区和近段上下文选词，单段参考提示按 480 个 UTF-8 字节保守封顶，优先加入当前话题命中的企业与客户词条。参考词仍待业务审校。[参考词条来源](crates/agrobridge-core/data/README.md)
- 询盘工作台可搜索与复制本通字幕、核对字段并回到来源。结束后可按需保存纪要，或导出 Excel 台账。已保存的纪要保存在应用数据目录的 SQLite 文件中，内容使用系统凭据库中的密钥加密。草稿复制后由业务员自行发送。
- 0.4 的「本地 · 双语询盘」模式由 Realtime 持续生成中文字幕，由独立的 `gpt-transcribe` 转写补齐英文核对。询盘字段由 `gpt-5.4-nano` 在单独队列中提取，证据可回到对应片段。数量、单位或语义有疑问时，草稿会请求确认。定稿后检测到数量、型号或否定信号不一致的字幕会带核对提示。英文转写及询盘提取会产生额外 API 用量，项目密钥需要对应的模型及接口权限。
- Windows 进程模式的「通话提醒」默认关闭。开启后通过 Windows UI Automation 检查已核验的 WhatsApp 窗口，根据可见的中英文接听、拒接和挂断按钮提示来电或通话中。开始翻译仍由业务员点击，提醒覆盖率和误触发率留到实机验收。
- 本地分句模式每 20 ms 检查一次电平，确认有声后按约 80 ms 边采边发。持续讲话后的接近静音停顿可在 220 毫秒收句，普通停顿保留 300 毫秒。长句在 7/12 秒边界处理，上一句出字期间可继续录入下一句。保留最近 15 秒可重放音频，默认最多按实时的 2.5 倍速追帧，可通过 `AGROBRIDGE_REPLAY_SPEED` 设置 1–4 倍。限流提示会参与重连和响应调度。连接满 45 分钟后准备备用连接，在分句边界换线。

## 团队网关

团队网关使用 Node.js 24。部署端提供 `OPENAI_API_KEY`、`AGROBRIDGE_TEAM_CERT`、`AGROBRIDGE_TEAM_KEY`，并设置 `AGROBRIDGE_TEAM_DB`、`AGROBRIDGE_TEAM_HOST`、`AGROBRIDGE_TEAM_PORT`。证书必须能被试点机验证。服务端默认监听本机 8443 端口。

```sh
npm ci
node server/team-gateway.mjs team pilot 180
node server/team-gateway.mjs issue pilot member-1 60
node server/team-gateway.mjs serve
```

以上示例给团队每天 180 分钟、成员每天 60 分钟的音频上传配额，按 UTC 日期累计。发行命令仅在创建或轮换时返回令牌。桌面端设置 `AGROBRIDGE_TEAM_WS=wss://<团队网关域名>/realtime`，重启后在凭据面板输入成员令牌。管理员用 `node server/team-gateway.mjs usage pilot` 查用量，用 `node server/team-gateway.mjs revoke pilot member-1` 撤销令牌。服务端配额库保存成员标识、令牌摘要和计费采样数。两个并发连接用于长通话换线。

部署 0.4 时，同时更新网关并转发同一域名下的 HTTPS `POST /inquiry`。该接口只接受活跃成员会话中已完成转写的片段 ID，每个片段可提取一次。已更新的桌面端连接旧网关时，中文字幕仍能显示，缺失的英文转写会标记为待回看。

## 开发验证

```sh
npm run build
cargo test --locked --workspace --all-features
node --test src/*.test.mjs server/*.test.mjs scripts/harness/*.test.mjs
cargo clippy --locked --workspace --all-targets --all-features -- -D warnings
```

运行 `npm run dev` 后访问 `http://localhost:1420/?demo` 可用预设字幕演练开始、出字、结束和再次开始。真实采音、翻译质量和上屏时延由 Windows 实机验收。

### 真实录音回放基准

完整流程支持锁定输入、独立样本、客户端可读帧、字段评分、成本比较和离线故障测试。 [语音评测操作指南](docs/实时语音评测.md)

在 `desktop/` 中运行以下命令。需要 FFmpeg、Python 3、Node.js 24 和可访问上述接口的项目密钥。回放以正常播放速度进入生产版 P1 分句、Realtime 和询盘链路，衡量的是引擎事件时延。运行会调用付费 API，录音及结果应留在本机受限目录。

```sh
umask 077
run_dir=$(mktemp -d "${TMPDIR:-/tmp}/agrobridge-replay.XXXXXX")
ffmpeg -v error -i "/path/to/recording.wav" -ac 1 -ar 24000 -f s16le "$run_dir/playback.pcm"
cargo build --locked --release -p agrobridge-core --features replay --bin agrobridge-replay
python3 scripts/harness/run.py "${CARGO_TARGET_DIR:-target}/release/agrobridge-replay" "$run_dir/playback.pcm" "$run_dir/trial"
node scripts/replay-metrics.mjs "$run_dir/trial" "$run_dir/playback.pcm" "$run_dir/trial/report"
```

`trial/report/metrics.json` 记录首字 P50/P95、字幕缺口、独立转写、询盘耗时、用量和资源。空译文或仅听不清的片段会单列，句尾由录音电平估算。逐条核对与英文草稿见同目录的 `captions.json` 和 `workbench.json`。回放预设为巴基斯坦口音。用同一份 PCM、同一模型和接近的网络条件对比两次运行。

## P0 实机验收

在同一台 Windows 11 试点机上接听 3 通 WhatsApp 测试电话。每通在「已就绪」后按顺序读以下 10 句，一通在第 6 句后停顿 5 秒。使用预设台词，采音设备只播放远端语音。额外检查连续点击开始、切回 WhatsApp 时的窗口置顶、结束后的发送计数，以及断网或无效凭据后的手动重试。

| 编号 | 英文台词 | 中文关键信息 |
| --- | --- | --- |
| 01 | Can you ship on Friday? | 询问能否周五发货 |
| 02 | We need fifteen tonnes. | 需要 15 吨 |
| 03 | Sorry, fifty tonnes. | 更正为 50 吨 |
| 04 | We do not need extra cartons. | 不需要额外的纸箱 |
| 05 | Please confirm the price per kilogram. | 请确认每公斤的价格 |
| 06 | The destination is Karachi. | 目的地为卡拉奇 |
| 07 | Can you deliver before June twelve? | 询问能否在 6 月 12 日前交付 |
| 08 | If the price works, we will take one container. | 价格合适才要一个集装箱 |
| 09 | Please send the packing list tomorrow. | 请明天发装箱单 |
| 10 | We need two samples, not ten. | 需要两个样品，不是十个 |

使用同步记录的测试通话输出音轨和字幕窗口画面，在同一时间轴上逐句标注首个有效语音采样、最后一个有效语音采样和首个中文字在画面出现的位置。诊断中的 `requested.atMs` 是本地连接计时，从本次会话开始算起，`vadEndMs` 是服务端分句位置，`paintOpportunity` 是 WebView 渲染机会。这些可用于定位慢在哪一步。验收采用实测画面和音轨计算的「句尾至首字」时间。

记录试点机和 WhatsApp 版本、设备、实际模型 ID、三次连接耗时、30 个测试句的语义判定及逐句时延。报告计时样本数、P50、P95 及漏译，句尾至首字 P50 门槛为 550 ms。按开发文档第 1.2 节判定完整性。

## 开发计划核对

以下按 [开发文档 v0.3](docs/AgroBridge-Live-开发文档.md) 跟踪 P0–P2。0.3 在 P1 工程改动的基础上更新了桌面界面和两端窗口恢复。词条业务审校、实机验收和 P2 的部署联调仍待完成。

| 阶段与任务 | 源码与交付现状 | 待完成事项 |
| --- | --- | --- |
| P0 · 接听、手动启停、异常重试 | WhatsApp Desktop 接听后由用户选择播放设备和启停。实现单会话、连接状态、失败提示和重试 | Windows 11 实机核对重复点击、通话听音、结束后停止上行和新旧会话隔离 |
| P0 · 环回采音与中文首字 | WASAPI 播放设备采音，24 kHz 单声道 PCM16、80 ms 帧及短尾帧。云端语义 VAD 串行译出中文，置顶窗口更新增量与定稿 | 按第 1.2 节完成 3 通电话、每通 10 句，报告 30 句完整性、语义及热连接句尾到实际首字的 P50、P95。P50 阈值为 550 ms |
| P1 · 进程采音与兼容 | 实现 WhatsApp 商店包和进程树核验、渲染会话选择、音源恢复、Windows 系统声音手动回退 | 实测 Windows 11 和 Windows 10 22H2、当前 WhatsApp 版本、蓝牙与有线设备、进程重启和网页、微信、麦克风的隔离 |
| P1 · 通话提醒 | Windows 端可开启提醒，根据 WhatsApp 通话按钮提示来电或通话中，用户手动开始 | 核对 WhatsApp 版本、界面语言、铃声和语音消息，测漏提醒、误提醒及弹窗延迟 |
| P1 · 本地分句及重叠 | 约 80 ms 持续上行、自然停顿或 7/12 秒切分、250 ms 重叠、末尾提交及中英保守去重。模拟连接验证下一段可在上一段生成字幕时上行 | 实测短句首字 P50 ≤550 ms、长句边界、连读去重和改口归档 |
| P1 · 重连、换线和清理 | 有界待译队列、15 秒限速重放、缺口标记、按服务端限流提示退避、45 分钟备用连接、相邻英文语境及历史音频删除确认重试 | 完成 5/20 秒断网、65 分钟耐久、备用连接失败、60 分钟波动 ±100 ms 的验收 |
| P1 · 双语、术语和询盘 | 中文增量、独立英文转写、字段原文与采样位置、数量更正、样品需求、待确认和英文草稿 | 测条件、否定、多产品归属、改口及缺单位样本。巴基斯坦和中东口音共至少 10 段，关键字段准确率目标 95% |
| P1 · 词库和导入 | 839 条带来源的参考名称、易混词、地区预设、企业和客户词表预览及版本替换，按字符和 token 预算选择提示 | 业务团队需逐条审校。实机核对词条、易混词和导入数据对译文的实际效果 |
| P1 · 桌面交互及本地纪要 | 实现三种窗口形态、Windows 磁吸、快捷键、点击穿透及托盘解除、暂停丢弃未译音频、字幕搜索与复制。显式保存的纪要使用加密 SQLite | 实机验收 DPI、双屏、焦点、快捷键冲突和暂停后零补发，并核对保存、检索、清除和退出后的行为 |
| P1 · 打包、性能和成本 | Windows x64 NSIS 提供标准包和含 WebView2 的离线包。诊断记录首字时点、队列、RTT 和逐响应及全通 token 用量 | 待验收干净系统安装、升级和卸载，记录 4 小时 CPU/内存及 15 分钟实测成本 |
| P2 · macOS 和数据工具 | Apple Silicon 试用包，使用 ScreenCaptureKit。已实现跨通话检索、Excel 询盘台账及客户词表 | 待验收真实通话采音与隔离、系统授权、暂停和窗口行为。需核对真实 XLSX 导入、导出及纪要跨次启动；正式分发仍需签名公证 |
| P2 · 团队账户和配额 | 单节点 WSS 网关支持管理员发放/撤销成员令牌、团队与成员每日音频配额。模拟测试覆盖鉴权和超额拦截 | 待配置并部署正式环境，联调 TLS、实际模型、额度和用量对账 |

对照原始设计 v1.0，开机自启、自定义系统代理、团队多节点负载均衡、自动注入跨通话客户记忆、短期令牌/月度额度、macOS 通用 DMG 和 CoreAudio Process Tap 仍未落地。开发文档 v0.3 和当前试用版采用的验收阈值、平台范围及接入方式见上表。
