# Calino 日历

Calino 是一款面向 Nimi 桌面端与 Hosted Web 的本地优先私密日历应用。你可以在月、周、三日、日、议程、年、待办和日记视图中管理日程与重复事件，导入/导出标准 `.ics` 文件，使用 **Nimi AI 日程助手** 解析自然语言快速建日程或生成日程冲突与专注时段建议，并按需将日历备份同步至你的 Nimi PC。

## 快速上手

1. 打开 Calino 即可在访客预览（Guest Preview）下直接使用本地日历，无需先登录。你可以加载示例日程或直接开始，随时创建、拖拽、编辑事件并切换视图。
2. 点击顶部工具栏的 **AI 助手** 按钮，输入自然语言（例如：「明天下午3点到4点半和产品评审 Nimi 生态路线图，提醒提前15分钟」），AI 会流式解析出标题、日期、起止时间、重复规则、地点和提醒，确认无误后一键写入真实日历。
3. 在 AI 助手中切换到 **周/日规划与摘要** 标签，查看当日或本周忙碌时段、冲突提醒与推荐专注时间块，流式输出支持随时取消。
4. 如需将日历、事件与分类备份到你的 Nimi PC 或从中恢复，请打开 **设置 -> 数据**，按需点击 **备份到 Nimi PC** 或 **从 Nimi PC 恢复**。

## 模型配置

所有模型路由与凭据均由你 Nimi PC 上的 Nimi Center 统一托管，Calino 的 Nimi AI 助手不会要求你填写第三方 API Key：

- **AI 日程助手（`planner`，AI 功能必选）：** 负责自然语言快速建日程的结构化解析，以及每日/每周时间块规划、冲突检测与日程摘要生成。

## 数据处理与存储

- **本地访客模式（未连接 Nimi）：** 你的日历、事件、待办与设置保存在浏览器本地存储（`localStorage` 与 IndexedDB）中，**不会同步到 Nimi PC**；你可随时本地导出 `.ics` 文件。
- **Nimi PC 日历备份与同步（已连接 Nimi）：** 通过 Nimi Runtime 托管存储（`scope.client.storage`）保存到你当前账号对应的分区；当备份超过单 JSON 文档上限时，自动无缝切换至 Runtime 资源分区（`assets`）并校验完整性。
- **显式按需备份与恢复：** 连接 Nimi 账号时不会自动弹窗或静默覆盖、合并你的本地日历；你可以随时在 **设置 -> 数据** 中手动决定何时备份到 Nimi PC 或从中恢复。
- **恢复的日历**与本地日历分开保存。退出登录、撤权或换号后，Calino 会隐藏上一账号的日历并停止 AI 请求。如果无法确认账号，从 Nimi PC 恢复的日历和后续修改只在本次会话中保留。请在关闭或刷新前备份到 Nimi PC，下次用同一账号恢复。

## 已知限制

- **纯静态载体与 CalDAV CORS：** 在 Nimi 桌面端（`managed-web`）与 Hosted Web（`web`）载体中，Calino 以纯静态方式运行，不依赖外部 Docker 代理服务。外部 CalDAV 服务器需要服务端允许 CORS 或自行配置代理；本地日历、`.ics` 导入导出、Nimi AI 日程助手与 Nimi PC 备份均无需任何外部代理。
- **桌面端与网页端存储分区独立：** Desktop（`managed-web`）与 Hosted Web（`web`）在 Runtime 中拥有独立分区；跨端迁移可使用 `.ics` 文件导出与导入。
- **前台流式执行：** AI 解析与日程规划在当前打开的页面中运行，可随时手动取消。

## 帮助与源码

- Nimi 适配仓库：https://github.com/nimiplatform/calino
- 上游 Calino 项目（MIT）：https://github.com/Ivan-Malinovski/calino
- 问题反馈与支持：https://github.com/nimiplatform/calino/issues
