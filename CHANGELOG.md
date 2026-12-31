# Changelog

## 0.1.4 - 2026-12-31

- 自动压缩、手动压缩和重置上下文的结果会自动收起。重新打开会话或设置时，过期提示不会再次出现。
- 上下文浮窗在闲置后收起，点击菜单外部或按 Esc 也可关闭。排队、定时消息和任务派发的成功提示会自动清除。
- 修复图片较多的长会话超过原有大小限制后，反复上传大量历史媒体的问题。保留本轮附件和工具结果，分别记录本机处理和模型响应等待时间。
- 正在执行的长任务如果近期有工具执行成功且无人排队，可自动延时一次，最多 10 分钟。Codex 接收同一用户的引导后重新计时。
- 区分本机代理拒绝连接和模型额度耗尽。模型请求遇到 HTTP 429 时，暂停主动群聊判断，用户仍可发起请求。
- 使用 `/bot-status` 查看待补发文字的时间，使用 `/bot-retry` 重试发送。

## 0.1.3 - 2026-12-21

- 完善按发起人引导，准备阶段收到的补充会跟随原任务，其他人排队不再占用引导名额。进度栏和 QQ 状态命令分别显示引导和排队数量。
- 新增会话排队管理，可查看进度、调整执行顺序、编辑本机等待消息、取消单项或清空排队。QQ 用户可用 `/bot-queue` 和 `/bot-cancel 编号` 管理自己的等待项。
- 在会话顶部的「主动消息」中设置提醒和定时发送。支持单次、每天、周一至周五和每周重复，也可通过 QQ 命令查看或取消自己的任务。
- 重启后恢复定时任务，离线期间仅补发最近 15 分钟内到期的消息。可在发送记录中查看未送达原因。
- 新增按群开启的 AI 群聊参与，默认关闭。可设置话题、判断间隔、每日发言上限和免打扰时段。AI 使用独立的无工具会话判断是否发言。
- 修复表情、附件和连续消息打断主动回复的问题。判断间隔与发言冷却可分别设置，参与状态会自动刷新，显示中断、沉默或发送结果。

## 0.1.2 - 2026-12-17

- 保留独立 QQ 会话和角色指令。通过「项目会话」可以在指定的桌面项目中新建会话或追加任务。
- 权限隔离支持仅主用户、自定义名单和全部开放，可分别授权私聊与群聊。
- 群聊只补充新增的上下文，按需读取历史图片。改进网络异常恢复，原发言人可用 `/bot-retry` 补发未送达的文字。
- 优化会话与通用设置的布局，调整窄窗口下的输入区。回复上方显示每轮用时，空闲时可用 `/bot-status` 查看上一轮用时。
- 新增通用安装包构建命令 `npm.cmd run package:portable`。使用本地 GPT-SoVITS 时，请设置 `QQBOT_SOVITS_ROOT`。

## 0.1.1 - 2026-12-15

- 通过「项目会话」在已有本机项目中创建 Codex 会话并提交首条任务。新建和追加任务使用独立的「QQ Bot」来源，避免把打开插件的私人聊天标为派发者。
- 重做会话、设置和窄窗口界面。新增侧栏搜索、模型快捷切换、附件操作、斜杠命令提示及中止后继续编辑，切换会话保留草稿和阅读位置。
- 支持即时发送 AI 中途文字回复，按需开启排队与长任务提醒。纯图片回复仍可隐藏配文，压缩包等文件与预览图一起发送时保留最终说明。
- ChatGPT 登录使用默认 HTTP 连接时，默认精简历史媒体，保留本轮附件、历史文字和原始文件。改进网络故障诊断、恢复和设置页刷新，减少重复请求。

## 0.1.0 - 2026-12-11

- 适配腾讯 `dsh-qqbot` 0.5.6，升级 QQ SDK 至 1.1.0。连接页显示网关状态、心跳延迟和重连原因。
- 消息默认排队，可切换到插话模式。任务发起人的补充消息进入当前 Codex 回合，其他群成员的消息继续排队。
- 斜杠命令支持独立白名单。私聊、群聊和命令名单可通过有效期 10 分钟的配对码添加。
- 支持 `/unarchive` 和 `/restore` 恢复原 Codex 会话。空闲会话回收时间设为 `0` 可关闭自动回收。
- 支持读取 Zstandard 压缩的 Codex 会话日志，刷新原会话的工具索引时保留历史记录。
- 全局和单个会话均可选择 Codex 内置生图或 OpenAI 图片 API。生成图支持自动发图、按需发图和跟随文件设置，QQ 的 AI 文字回复可单独关闭。

## 0.0.9 - 2026-11-25

- 会话记录和 JSON 归档按发言人显示本条消息上传的图片。引用和群聊前文的图片仍可供模型阅读。
- 同一张群聊历史图片只在当前线程内自动附加一次，后续提问仍可通过存档路径查看原图。
- QQ 追问支持只用附件或引用作答。图片分析可对超限的静态 PNG 尝试无损压缩。
- 会话历史显示已中止的回合。图片 API 调用记录网络错误原因，只在确认尚未建立连接时自动重试一次。
- QQ 网关重连期间再次启动会复用现有连接，保留进行中的任务。QQ 拒绝超长语音时停止重复上传，并提示可缩短、分段或按文件发送。

## 0.0.8 - 2026-11-11

- 「图片与文件」新增可选的 OpenAI API 生图和参考图编辑。生成结果按会话归档，QQ 投递失败后可使用已保存的原图重试。
- GIF 默认通过 QQ 图片通道发送。QQ 明确提示回复消息 ID 过期时，复用已上传的媒体重新投递。修复 URL 编码文件名的查找和显示。
- 桌面任务在目标会话历史超出读取上限时，按任务标识核对本机完成记录，并在 QQ 恢复连接后回传结果。
- 修复桌面连接失效时的错误提示，并改进 Windows 图片处理和本地 GPT-SoVITS 长文本朗读。

## 0.0.7 - 2026-11-07

- 接入阿里云百炼 CosyVoice、MiniMax Speech、小米 MiMo 和本地 GPT-SoVITS。各云端服务独立保存密钥、模型与音色，支持试听、下载 WAV、投递到 QQ 和单独重试投递。
- 本地 GPT-SoVITS 支持语速与采样参数、按需加载和空闲卸载。可开启文字回复后的自动朗读，同一回合已有语音时跳过。
- 群聊「直接发送」支持 @指定成员和 @全体成员。QQ 成员列表受限时可从群聊历史选择，分段投递失败时保留未发送的文字。
- 按会话已保存的模型提供商恢复 Codex 线程，修复 qqbot-openai-http 与 openai 不匹配的错误。明确更换提供商时保留原线程并继续到分叉会话。
- 修复已发送的纯语音回复缺失，音频文件卡片显示在对应会话回合中，并记录到 JSON 归档。
- 改进设置页的保存、加载与错误反馈，修复 Windows 后台随 Codex 客户端退出的问题，并减少图片识别加载的工具与推理开销。

## 0.0.6 - 2026-11-03

- 修复 QQ 后台重启后丢失 Codex 桌面和浏览器绑定、导致网页读取退回公开搜索的问题；本机保存并恢复绑定，状态调用可通过当前会话元数据更新连接，继续执行原生身份校验。
- 接入 GPT-Live 短语音生成与文字创建音色，提供本机密钥设置、试听下载、任务进度与取消、文件或 QQ 语音交付；失败结果不发送，发送失败可独立重试。复用原有会话归档与联网权限，保留 Codex 任务模型。
- 对照官方 0.5.5 移植图片真实格式识别、会话写前合并、原子写临时文件隔离、`/bot-me` 身份查询，以及绑定二维码失败降级和状态同步；保留 Codex 原生会话与现有访问设置。
- 新增「@全体成员时回复」开关，默认关闭，可独立控制全体提及是否触发回复；同时明确 @机器人的消息保持正常响应，未触发消息仍保存到群上下文。
- 已完成的原生图片生成结果自动发送至 QQ，无需模型再次补发文字或文件链接；与显式文件发送去重，保留开关、发送限制和失败反馈。仅 @机器人模式下，单独 @全体成员不再误触发回复，消息仍记录到群上下文。
- 下载遇到瞬时连接错误时在原超时内重试一次，失败保留具体网络原因；网页下载和 QQ 附件使用相同处理，保留大小限制并清理失败文件，补充后台下载命令的等待与结果检查指引。
- 修复文件引用标记直接显示到 QQ 与插件会话的问题，交付文件引用接入自动发送，来源文件不自动重发；流式增量与长消息拆分保留完整中文和表情。
- Python 命令统一使用 UTF-8，明确 PDF 读取的可用依赖，避免假设安装 fitz 导致工具失败；修正子进程诊断文本的分块解码。
- 接入已登录网页内容读取，修复仅能验登录却无法读取帖子的问题；按指定地址选择标签页，保留原标签页，支持规范域名跳转并明确返回截断、阻止或不可用状态。工具与每轮调用提示同时更新，网页抓取失败时可改用内置浏览器。
- 统一软件包、插件清单、MCP、会话界面、QQ 版本命令与 SDK 标识为 0.0.6；发行仅包含软件源码、测试、文档与图标。

## 0.0.5 - 2026-10-31

- 新增 Codex 桌面跨项目会话浏览、近期回复与状态读取、任务派发、排队和文字结果回传。
- 以任务唯一标识核对回传内容，修复串轮风险；按目标会话轮换轮询，保留取消等待与回传失败重试。
- 新增只读网站登录检查，通过桌面内置浏览器区分已登录、未登录和无法确认，保留原生账号及网站访问权限检查。
- 修复插件重启后工具服务未加载与 QQ 未自动恢复，统一使用 Codex 桌面插件配置并修正工作目录及环境变量转发。
- 修复新会话文件和数据库记录异步落盘时的工具索引初始化错误，保留原有会话与历史。
- 修复本地通信在 UTF-8 分块边界损坏长中文文本和表情的问题。
- 私聊流式回复确认最终更新和关闭成功后再标记送达；失败时补发完整回复，媒体引用只记录已确认发送的文本。
- 更新中英文 README，整理安装、访问设置、文件发送、项目会话调度及本地数据说明。
- 统一软件包、插件、MCP、界面、QQ 版本命令和 SDK 标识为 0.0.5；发行仅包含软件源码、测试、文档和图标。

## 0.0.4 - 2026-10-31

- 自动压缩改为完全使用 Codex 原生触发策略，移除全局与会话的插件开关、百分比阈值及旧配置，保留原生进度反馈和手动压缩。
- 新增全局与会话独立的上下文长度设置（Tokens），默认跟随 Codex 模型配置；保存后下次回复生效，保留原会话并更新容量统计。
- 修正 Node 运行时告警被误记为错误的问题，SQLite 实验性提示及其诊断说明按 WARN 记录，实际错误仍保留 ERROR。
- 修复压缩恢复快照覆盖新工具目录的问题，按原生顺序读取实际目录并追加工具更新记录，使已压缩会话也能发现 `voice`，保留历史内容与索引偏移。
- 恢复旧会话时一次同步全部 QQ 工具定义与索引，补齐部分索引中缺失的提问和图片识别工具；仅修复索引时不改写会话文件。
- 统一插件清单、MCP 服务、界面、QQ 版本命令及 SDK 标识为 0.0.4。

## 0.0.3 - 2026-10-30

- 修复旧会话恢复过时文件工具定义的问题，同步更新会话元数据与工具索引，使 `voice` 选项实际可见且不重置上下文。

- 修复并发附件重复发送和数量上限竞态，补齐媒体回执的引用索引。
- 会话卡片保留实际归档路径与发送方式，避免图片原件被重复显示为预览，并补齐 BMP 预览。

- MP3 等普通音频默认按文件发送，发送工具与直接发送弹窗新增自动识别、按文件和按语音的发送方式。

- 修复完全访问会话发送外部本机文件时被目录校验拒绝的问题，自动归档后发送并保持会话隔离。
- 工具失败日志和会话活动补全具体原因，补充当前生图接口的参数提示。

- 统一插件清单、MCP 服务、界面、QQ 版本命令及 SDK 标识为 0.0.3。
- 包含近期的思考摘要展示、会话配置生效和非引用附件读取修复。

## 0.0.2 - 2026-10-30

- 修复未引用群聊附件只有名称而无法读取的问题：接收时缓存、回复前恢复近期路径、直接提供最近附件图片，并在重复推送和重启后复用已下载文件。
- 修复全局模型与执行配置保存后被已加载会话忽略的问题，下轮恢复前释放该会话的旧订阅，保留上下文与其他正在执行的任务。
- 会话界面接入实时思考摘要、计划与命令输出，按原生顺序展示进度和活动，保留历史回看、折叠状态与阅读位置。
- 统一插件清单、MCP 服务、界面、QQ 版本命令及 SDK 标识为 0.0.2。
- 修复多个插件实例同时启动后台时的地址占用报错，共用现有连接。
- 隔离桌面通知命令，避免长回复触发 Windows 命令行长度错误；移除机器人配置副本中的失效配置项。
- 运行日志增加每行时间和级别，便于定位新问题。
- 默认使用 HTTP 流式连接，并在当前问题之前提供已接收的群聊前文。

## 0.0.1 - 2026-10-29

Initial source release.

- Prefer HTTP streaming for the built-in OpenAI provider in the bot-owned process to avoid repeated WebSocket connection timeouts, preserving the model, reasoning level and custom providers.
- Read complete local group context before the current question on every turn, record clarification answers and remove the duplicate truncated SDK history.
- Preserve conversation reading positions and expanded tool details, keep unfinished session settings when dialogs close, and separate their validation from global saves.
- Add keyboard search navigation and full-name tooltips, restore typing focus after sends, accept valid attachments up to the limit, and keep the direct-send button unavailable until the previous send finishes.
- Fill the available page height so the sidebar and conversation composer align with the bottom without an extra host-input spacer.
- Resolve pending approvals when full access is selected while preserving ordinary questions, and keep connection state accurate across gateway reconnect/resume.
- Preserve drafts edited during sends or saves, show save failures inside the session dialog, serialize status refreshes and order compaction activity chronologically.
- Keep repeated queued messages visible, clear discarded optimistic messages on stop/reset, and improve input growth, task status, attachment paste/drop and duplicate selection handling.
- Use a 240px sidebar, keep conversation title/actions in the top toolbar, and move model, permissions and storage details into the session settings dialog.
- Restore the conversation composer at the bottom and remove the arrow from Session settings.
- Show measured context token usage and capacity, restore existing statistics, and automatically compact at a configurable threshold before the next reply while preserving history and per-session inheritance.
- Add direct attachment sending with file selection/previews, bounded uploads, per-recipient drafts, progress and partial-failure retries without starting an AI turn.
- Show live reset/compaction progress, completion, cancellation and errors in conversation settings and the chat header without holding a long UI request open.
- Preserve the previous thread and per-session settings on context reset, keep new arrivals behind the reset boundary, and allow messages to continue after failed compaction.
- Apply model, prompt and permission changes without restarting active QQ tasks; keep connection changes from interrupting queued messages, and finish conversation archives before closing Codex.
- Merge bots and conversations into a Codex-style collapsible sidebar, preserving selection, search, bot management and saved fold state.
- Add a separate direct-message dialog that sends the operator's text through the bot without starting an AI turn.
- Add native-style permission modes for global and conversation settings, carry automatic-review configuration into Codex, and stop repeated approval prompts after Full Access is selected.
- Resolve complete, conversation-scoped quoted messages across restarts, preserving sender identity, nested references, bot reply receipts and available media.
- Reuse local quoted attachments, pass quoted images into the model, keep missing media explicit, and process quote-only requests without mixing their contents into the current question.
- Use explicit QQ Bot titles for MCP tools and server metadata.
- Automatically connect the saved bot when Codex initializes the plugin; provide a runtime setting, keep unbound and child instances dormant, and reuse the shared connection.
- Refresh older bot credentials from the desktop login for the same ChatGPT account, while preserving newer bot credentials and separately selected accounts.

- Persist complete group context, backfill existing native threads, retain received non-mention messages without replying, and include preceding multi-user messages plus bot replies on each turn.
- Preserve group context across restarts, prevent queued turns from seeing later user messages, and respect explicit context resets.

- Match Codex conversation typography, blue user bubbles, Markdown, code and tables; collapse per-turn activity and retain group sender identity.
- Preview local conversation images, copy replies and code, and return to the latest message.
- Add per-conversation execution scope, confirmation, network and search settings with global inheritance.
- Provide a Node HTTPS downloader for Windows sandbox TLS failures while respecting native network and filesystem permissions.
- Keep tool diagnostics in local activity unless QQ synchronization is enabled; report final delivery failures locally without recursively sending through a failed channel.
- Preserve QQ binding, shared group context, targeted mentions, prompt isolation, session names and dialogs, and per-conversation archives.
