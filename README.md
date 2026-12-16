# AgroBridge Live

AgroBridge Live 帮外贸业务员在 **WhatsApp 桌面通话**中听懂客户、记下询盘。客户说英语时，悬浮窗逐句显示中文字幕。通话结束后，你可以对照英文原话，核对品名、数量和报价，再把英文确认草稿复制到 WhatsApp。

[下载安装](#下载安装) · [第一次通话](#第一次通话) · [核对询盘](#核对询盘) · [本轮测评](#本轮测评)

![通话悬浮窗显示客户的样品需求、报价和英文原话](docs/screenshots/v0.4-live.png)

*截图来自 v0.4，通话内容和界面数值均为演示数据。*

## 下载安装

| 电脑 | v0.5 下载 |
| --- | --- |
| Windows 11（x64） | [标准安装包](https://github.com/xhuandy666/agrobridge-live-design/releases/download/v0.5/AgroBridge-Live-0.5-Windows-x64-Setup.exe) · [离线安装包](https://github.com/xhuandy666/agrobridge-live-design/releases/download/v0.5/AgroBridge-Live-0.5-Windows-x64-Offline-Setup.exe) |
| Windows x64，提示找不到 WebView2 或需要免安装 | [免安装 ZIP（约 425 MB）](https://github.com/xhuandy666/agrobridge-live-design/releases/download/v0.5/AgroBridge-Live-0.5-Windows-x64-Portable.zip)，自带 WebView2 |
| Apple 芯片的 Mac（macOS 13 或更高版本） | [下载磁盘镜像](https://github.com/xhuandy666/agrobridge-live-design/releases/download/v0.5/AgroBridge-Live-0.5-macOS-arm64.dmg) |

**遇到 “Could not find the WebView2 Runtime” 时**，请选上表的**免安装 ZIP**。先从系统托盘退出旧版，把 ZIP 保存到电脑本地，右键选择「全部解压缩」。打开解压后的 `AgroBridge` 文件夹，双击 `agrobridge-live.exe`，保留同目录的 `WebView2` 文件夹。无需单独安装运行时。[免安装版校验值](https://github.com/xhuandy666/agrobridge-live-design/releases/download/v0.5/SHA256SUMS-Portable.txt)

免安装版使用固定版 WebView2，更新运行时需要更换整包。公司电脑请先确认允许使用。若系统提示策略限制或需要管理员批准，请联系 IT。

Windows 标准包和离线包可双击安装，离线包内含 WebView2 安装程序。Mac 打开镜像，把应用拖入「应用程序」。Windows 版未做发布者签名，Mac 版尚未通过 Apple 公证，首次打开时系统可能显示安全提示。[查看发布说明与文件校验值](https://github.com/xhuandy666/agrobridge-live-design/releases/tag/v0.5)

**v0.5 更新**　字幕更快显示，工作台会提示中英文里不一致的数量、单位和型号。客户改口或撤回需求时，请重新核对相关条目。[从源码运行](desktop/README.md)

## 第一次通话

1. **配置翻译服务。** 打开 WhatsApp 桌面版和 AgroBridge Live，进入「设置」→「凭据」，输入 OpenAI API 密钥并点「保存」。Mac 上按系统提示允许录制屏幕与系统音频。
2. **选择通话音源。** Windows 选「WhatsApp 进程」，Mac 选「WhatsApp 应用声音」。Windows 也可以选接听电话的耳机或扬声器，这会同时采集该设备播放的其他声音。
3. **选择分句方式。** 想看英文原话、整理客户需求，选「本地 · 双语询盘」。只需要中文字幕，选「云端 · 中文字幕」。
4. **接通后点「开始翻译」。** 看到「已就绪」即可查看字幕。通话中可以暂停、继续翻译或复制字幕。窗口隐藏时，可从系统托盘或菜单栏选择「显示字幕」。
5. **挂断后点「结束翻译」。** 打开「工作台」，核对本次询盘，按需保存纪要或导出 Excel。

两种模式都需要联网，所选音源会发送到翻译服务并产生 API 费用。「本地」指在电脑上判断句子在哪里结束。离线安装包只解决安装时的联网需求。

<details>
<summary>查看密钥和英文核对开关的位置</summary>

![设置窗口中的英文核对开关和 OpenAI API 密钥输入框](docs/screenshots/v0.4-settings.png)

</details>

## 核对询盘

比如客户先说要 **10 箱**，接着改成 **12 箱**，又问能否按 **每箱 6 美元**报价。工作台会标出更正和待确认的价格。点击右侧条目就能回到左侧对应的字幕，核实客户最终要多少箱、价格是否已经谈妥。

![询盘工作台将原来的 10 箱划去，显示最新数量 12 箱，并标出待核对的报价](docs/screenshots/v0.4-workbench.png)

- **跟进客户**　点「复制英文草稿」，粘贴到 WhatsApp，检查型号、币种和交付条件后自行发送。应用不会自动发消息。
- **整理记录**　点「保存纪要」将记录加密保存在本机，之后可在「已保存」中查找。需要做台账时可导出 Excel。

## 本轮测评

2026 年 12 月 14 日，在相同模型和相同输入下对比 v0.4 与 v0.5 的翻译流程。**从客户说完到中文字幕首次可读，中位时间缩短了 665 毫秒，约 35%。**

| 测量项目 | v0.4 | v0.5 |
| --- | ---: | ---: |
| 首个中文字返回，中位时间 | 1.58 秒 | 1.18 秒 |
| 首次可读字幕上屏，中位时间 | 1.88 秒 | **1.22 秒** |
| 95% 的可测片段在此时间内显示可读字幕 | 2.71 秒 | 2.19 秒 |
| 114 段定稿中没有有效中文的片段 | 5 段 | 1 段 |
| 提取的询盘字段中，正确的比例 | 71.4% | **91.1%** |
| 参考询盘字段中，被正确提取的比例 | 26.0% | **95.8%** |

前四项来自同一段约 203 秒的客户录音，每版回放两次，并在 Mac 上按原速重放字幕事件。后两项来自 24 条标注业务句的三轮测试，包含需要人工确认的候选字段。

**整句翻译仍有局限。** 业务句完整译对从 66/72 降至 65/72，真人朗读从 37/60 降至 32/60。型号和跨句条件尤其需要复核。本轮尚未进行真实 WhatsApp 通话验收。

[详细测评结果与局限](docs/benchmarks-2026-12-14.md) · [复测方法](desktop/docs/实时语音评测.md) · [开发文档](desktop/docs/AgroBridge-Live-开发文档.md)
