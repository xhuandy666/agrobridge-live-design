# AgroBridge Live

AgroBridge Live 是面向 WhatsApp Desktop 外贸语音通话的字幕和询盘助手。0.2.1 试用版支持流式简体中文字幕、英文核对、询盘工作台、加密纪要和 Excel 台账。

- [交互设计原型](https://xhuandy666.github.io/agrobridge-live-design/)
- [产品与技术设计 v1.0](AgroBridge-Live-Design-Document.md)
- [开发文档 v0.3 与阶段验收标准](desktop/docs/AgroBridge-Live-开发文档.md)
- [桌面端源码](desktop/) · [Windows、macOS 构建和团队网关说明](desktop/README.md)
- [完整开发计划核对](desktop/README.md#开发计划核对)

## 当前进度

| 阶段 | 已有交付 | 距离验收 |
| --- | --- | --- |
| P0 · 客户语音到中文字幕 | Windows 采音、云端分句、实时字幕及试用构建 | 仍需 3 通 WhatsApp 实机电话、30 句译文和 P50/P95 报告 |
| P1 · 询盘试点 | Windows 通话提醒、边采边传的本地分句、限速重放和换线、服务端限流处理、双语工作台、839 条有来源的参考名称及标准和离线安装构建 | 词条业务审校，以及兼容性、准确率、耐久、安装和成本的实机验收 |
| P2 · 跨平台和团队 | Apple Silicon 试用构建、历史检索、Excel 导出、客户词表和团队网关 | 待进行 macOS 真实通话验证、团队部署与联调 |

从仓库根目录进入 `desktop/` 后按构建说明运行。自动测试使用预设音频或模拟服务。真实通话性能、实际翻译准确度和办公环境兼容性仍待验收。
