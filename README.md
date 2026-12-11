# AgroBridge Live

AgroBridge Live 是一个 WhatsApp 桌面通话助手。客户说英语时，你可以边听边看中文字幕。通话结束后，打开工作台回看对话、核对客户需求，再把英文确认草稿发给客户。

![AgroBridge Live 通话字幕，显示中文和英文](docs/screenshots/v0.4-live.png)

截图来自 0.4 应用界面，字幕和数值使用示例数据。

## 下载 0.4

| 电脑 | 安装包 |
| --- | --- |
| Windows 11（64 位） | [下载安装包](https://github.com/xhuandy666/agrobridge-live-design/releases/download/v0.4/AgroBridge-Live-0.4-Windows-x64-Setup.exe) · [离线安装包](https://github.com/xhuandy666/agrobridge-live-design/releases/download/v0.4/AgroBridge-Live-0.4-Windows-x64-Offline-Setup.exe) |
| 带 Apple 芯片的 Mac（macOS 13 或更新版本） | [下载安装镜像](https://github.com/xhuandy666/agrobridge-live-design/releases/download/v0.4/AgroBridge-Live-0.4-macOS-arm64.dmg) |

Windows 运行安装程序。Mac 打开下载的镜像，把 AgroBridge Live 拖到「应用程序」。离线包可在没有网络时安装，通话翻译需要联网。首次打开遇到安全提示时，可在发布页核对下载文件。 [发布页与校验文件](https://github.com/xhuandy666/agrobridge-live-design/releases/tag/v0.4)

## 怎么用

1. 打开 WhatsApp 桌面版和 AgroBridge Live。在 AgroBridge Live 的「设置」里填写你的 OpenAI 密钥并保存。Mac 首次使用时，按系统提示允许录制屏幕与系统音频。
2. 接通 WhatsApp 语音通话。Windows 在「通话音源」选择「WhatsApp 进程」，Mac 选择「WhatsApp 应用声音」。Windows 也可以选择通话正在使用的耳机或扬声器，同一设备播放的其他声音也会被采集。
3. 点「开始翻译」。通话中可暂停、恢复、复制字幕或打开英文核对行。窗口隐藏后，可通过 Mac 的程序坞、Windows 的应用快捷方式，或托盘里的「显示字幕」找回窗口。
4. 通话结束时点「结束翻译」，再打开「工作台」。点击需求可跳回对应的一句。核对后可复制英文草稿到 WhatsApp，也可保存纪要或导出 Excel。

<details>
<summary>查看首次设置界面</summary>

![macOS 0.4 的设置窗口，显示 OpenAI 密钥输入位置](docs/screenshots/v0.4-settings.png)

</details>

## 工作台能做什么

- **回看对话**：搜索和复制中英文字幕，按句查看客户原话。
- **核对客户需求**：把品名、样品、数量、报价和包装整理到一处。听不清或容易误解的内容会提示核对。
- **准备下一条消息**：把核对过的内容整理为英文确认草稿，可自行编辑后发给客户。
- **整理通话记录**：需要时保存到本机，之后可以搜索，也能导出 Excel。

![AgroBridge Live 工作台，左侧是双语字幕，右侧是客户需求和英文确认草稿](docs/screenshots/v0.4-workbench.png)

工作台截图使用示例通话内容。
