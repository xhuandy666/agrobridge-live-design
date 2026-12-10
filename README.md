# AgroBridge Live

AgroBridge Live 是面向 WhatsApp Desktop 外贸语音通话的字幕和询盘助手。0.2.0 试用版支持流式简体中文字幕、英文核对、询盘工作台、加密纪要和 Excel 台账。

- [交互设计原型](https://xhuandy666.github.io/agrobridge-live-design/)
- [产品与技术设计 v1.0](AgroBridge-Live-Design-Document.md)
- [开发文档 v0.3 与阶段验收标准](desktop/docs/AgroBridge-Live-开发文档.md)
- [桌面端源码](desktop/) · [Windows、macOS 构建和团队网关说明](desktop/README.md)
- [完整开发计划核对](desktop/README.md#开发计划核对)

## 当前进度

| 阶段 | 已有交付 | 距离验收 |
| --- | --- | --- |
| P0 · 客户语音到中文字幕 | Windows 采音、云端分句、实时字幕及试用构建 | 仍需 3 通 WhatsApp 实机电话、30 句译文和 P50/P95 报告 |
| P1 · 询盘试点 | 进程采音、本地分句与换线试用实现、双语工作台和 NSIS 安装包 | 待补全审校词库、实时上行与服务端限流处理，并完成兼容性、准确率、耐久和成本验收 |
| P2 · 跨平台和团队 | Apple Silicon 试用构建、历史检索、Excel 导出、客户词表和团队网关 | 待进行 macOS 真实通话验证、团队部署与联调 |

从仓库根目录进入 `desktop/` 后按构建说明运行。自动测试使用预设音频或模拟服务。真实通话性能、实际翻译准确度和办公环境兼容性仍待验收。
