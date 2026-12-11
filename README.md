# AgroBridge Live

AgroBridge Live 是面向外贸团队的 WhatsApp Desktop 通话助手。客户说英语时，桌面浮窗实时显示简体中文字幕。通话中可核对术语和订单信息，结束后可把询盘整理成英文确认草稿或 Excel 台账。

## 下载 0.4 试用版

| 系统 | 安装方式 | 下载 |
| --- | --- | --- |
| Windows 11 x64 | 运行标准安装程序。有需要时，安装程序联网获取 WebView2。 | [标准安装包](https://github.com/xhuandy666/agrobridge-live-design/releases/download/v0.4/AgroBridge-Live-0.4-Windows-x64-Setup.exe) |
| Windows 11 x64 · 离线安装 | 运行自带 WebView2 的安装程序。实时翻译仍需要网络。 | [离线安装包](https://github.com/xhuandy666/agrobridge-live-design/releases/download/v0.4/AgroBridge-Live-0.4-Windows-x64-Offline-Setup.exe) |
| macOS 13 或更新版本 · Apple Silicon | 打开 DMG，把 AgroBridge Live 拖到「应用程序」。 | [macOS 安装镜像](https://github.com/xhuandy666/agrobridge-live-design/releases/download/v0.4/AgroBridge-Live-0.4-macOS-arm64.dmg) |

Windows 安装包未做发布者签名，macOS 应用使用本地签名且未经 Apple 公证。下载后可核对 Release 提供的 `SHA256SUMS.txt`。首次打开时如遇系统拦截，请先核对来源和哈希，再查看系统提示。 [Release v0.4 与校验文件](https://github.com/xhuandy666/agrobridge-live-design/releases/tag/v0.4) · [Apple 打开下载应用的说明](https://support.apple.com/zh-cn/102445)

## 项目功能

- **通话字幕**支持置顶简体中文、英文核对行、字号、主题和透明度调节。通话中可以切换到紧凑字幕条或收起为胶囊，字幕可暂停、恢复和回看。Windows 支持 WhatsApp 进程采音、可选通话提醒和系统声音回退。macOS 采集 WhatsApp 应用声音。
- **询盘工作台**按产品整理品名、剂型、数量、报价和贸易条款。点击字段可回到原字幕，核对完后可复制英文确认草稿，由业务员发送。
- **专业词表**内置有来源的农化名称参考词，提供巴基斯坦、中东和通用口音预设，可导入企业与客户的 Excel 或 CSV 词表。
- **通话记录**可按需加密保存到本机、检索已保存的通话，或导出 Excel 台账。

## 首次使用

1. 安装并打开 WhatsApp Desktop 和 AgroBridge Live。点击窗口右上角的「设置」，在「凭据」输入一个已开通 Realtime 访问的 OpenAI 项目 API 密钥。使用双语询盘功能时，同一密钥还需开通语音转写与文本提取模型的访问权限。输入后保存。在 macOS 上，首次采音时根据系统提示授权屏幕与系统音频录制。
2. 接通 WhatsApp 语音通话后，在「通话音源」选择 **WhatsApp 进程**（Windows）或 **WhatsApp 应用声音**（macOS）。Windows 上若只能选择「系统声音」，选通话使用的耳机或扬声器。该模式也会采集同一设备播放的其他应用声音。
3. 在「分句」选择「本地 · 双语询盘」，点击「开始翻译」，等窗口显示「已就绪」。只需要中文字幕时，可以选择「云端 · 中文字幕」。
4. 通话结束后点击「结束翻译」，打开「工作台」核对字幕和字段，再按需要保存纪要、导出 Excel 或复制英文草稿。

如果使用「更多」中的「隐藏窗口」，可点击 macOS 的 Dock 图标、再次打开 Windows 的应用快捷方式，或在菜单栏与系统托盘选择「显示字幕」。

翻译时，所选音源会发送到配置的语音服务。凭据保存在系统凭据库。团队如需部署网关并使用访问令牌，可按部署说明设置。 [团队网关](desktop/README.md#团队网关)

## 源码与开发

0.4 是双端试用版。真实 WhatsApp 通话的兼容性、译文准确度和时延留待实机验收。 [阶段进度与剩余任务](desktop/README.md#开发计划核对)

- 0.4 的本地分句模式将中文字幕、英文转写和询盘提取拆开处理。字段关联音频片段和原文证据，支持检查数量、样品动作和语义限定。 [录音回放基准](desktop/README.md#真实录音回放基准)
- [桌面端源码和构建说明](desktop/README.md)
- [开发文档 v0.3 与阶段验收标准](desktop/docs/AgroBridge-Live-开发文档.md)
- [交互设计原型](https://xhuandy666.github.io/agrobridge-live-design/) · [产品与技术设计 v1.0](AgroBridge-Live-Design-Document.md)
