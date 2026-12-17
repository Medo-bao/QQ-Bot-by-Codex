---
name: qqbot
description: 设置、绑定和管理 QQ Bot，让 QQ 私聊或群聊通过本机 Codex 执行任务、接收回复和文件。在用户明确要求连接 QQ、查看 QQ 机器人状态或向指定 QQ 会话发送内容时使用。
---

# QQ Bot

Read the installed version from `.codex-plugin/plugin.json`. Change the version only when explicitly requested.

Use this plugin's `qqbot_*` MCP tools. If they are absent, ask the user to install
and enable `codex-qqbot` from the local marketplace, then open a new chat.

## Set up

1. Call `qqbot_status` to inspect the current state and existing settings.
2. Call `qqbot_setup` to display the complete settings app. It registers a global
   sidebar entry and a conversation panel entry. If the current host cannot render
   an MCP App, show its returned local URL as a clickable link and use
   `open_in_codex` to open that URL when available. The user scans with mobile QQ
   or enters AppID/AppSecret on that page; never request secrets in the chat.
3. Choose the user's intended workspace with `qqbot_configure` (`changes.cwd`).
   Leave the model unspecified unless the user chooses one. Codex uses its local
   login and provider configuration; there is no DSH runtime or separate key for
   Codex conversations. Optional GPT-Live speech uses a separate OpenAI API key.
4. Start with `qqbot_start` if not already connected after binding. The user can
   send a message to the bot; `qqbot_status.observedPeers` then shows the QQ OpenID.
   Add the intended user to `access.c2cAllow`. First binding enables role isolation
   and private plugin storage. Only set `access.ownerId` to a complete verified private
   OpenID explicitly chosen by the user. Never guess from list order or a suffix.
   `access.permissionMode` is `owner` (primary private chat only), `allowlist` (also
   `permissionUsers` for private chats and `permissionGroups` for whole groups)
   or `open` (all admitted conversations). Only change these grants on an explicit request.
   Private grants never follow a user into group chats. Group tasks also need group access
   plus permission for the initiating user. Default private access is allowlist
   and default group access is disabled. Only select `open` when the user asks.
5. Check `qqbot_status.connected` and explain the exact current state. A saved
   configuration alone does not prove a live QQ connection.

## Manage

- `qqbot_status`: read connection status, observed peers, thread IDs and questions.
- `qqbot_models`: list models and supported reasoning efforts from local Codex.
- `qqbot_configure`: save the requested settings. Model, prompt and permission updates
  apply without restarting tasks; connection changes wait for active tasks to finish.
- `qqbot_stop`: stop the connection and its current tasks when requested.

Each QQ private peer or group has an independent persistent Codex thread. Each
session can configure its own model, provider, effort, preset, workspace and
role prompt through the Session settings dialog. The Sessions pane displays real
history and a bottom inline composer in both the embedded app and standalone
browser page; desktop input continues the same AI thread and sends AI
replies to QQ. New sessions follow global settings by default. A custom session prompt
replaces the bot's default and preset prompts for that conversation only. QQ
threads use bot-owned base instructions and exclude automatic personal AGENTS,
developer instruction and memory injection from the user's Codex configuration.
Legacy threads start clean context on their first message after this update;
their original Codex history remains available. Resetting context keeps settings.
`storageDir` controls the user-facing archive separately from `cwd`. Stable bot and
peer IDs group Markdown/JSON history, received attachments and generated files.
Sessions can also override sandbox, approval policy, command network access and
web search. Empty values inherit global settings; restore-global clears all overrides.
`contextWindow` sets the context length in tokens globally or per session; `0`
uses the Codex model configuration. Codex natively manages automatic compaction,
with no plugin-specific toggle or threshold. Manual `/compact` stays available.
Activity details are local by default, including recovered tool failures. Only sync
those diagnostics to QQ when the configured showToolResults option is enabled.
Public reasoning summaries and plans appear alongside progress and streamed command
output in chronological, collapsible activity; summaries are local to the conversation UI.
Session names appear in the toolbar and storage paths in Session settings. Native image directories point
to the peer's archive; generated files and history persist across context resets.
Recent group context is persistent and includes complete received messages with
stable speaker IDs and bot replies. Existing current-thread history is backfilled;
only messages actually delivered to the bot can be recovered. Authorized non-mention
messages remain context without triggering replies. Explicit resets clear recent
context and preserve archived records.
Group messages require an @mention by default. `/new`, `/compact`, `/model`, `/effort`,
`/preset`, `/stop`, `/bot-status`, `/bot-help` and `/answer` work inside QQ. The original sender can use
`/bot-retry` in the same chat to retry undelivered text without rerunning the task. Codex approvals
and questions are delivered to QQ; QQ replies must come from the task's initiating
user, using buttons or numbered/text replies. The authenticated local conversation
window can also answer requests in its selected conversation. A timeout grants
nothing. Images go into the model as image inputs; other attachments are saved
locally for Codex tools to inspect. Video/audio analysis depends on installed
tools and the selected model; QQ voice ASR text is forwarded when supplied.

## Generate speech with GPT-Live

When the human requests speech, use `qqbot_live` after they enable it in
Settings → 语音与音色. Existing keys are entered on that local page, never in QQ.
`action: "generate"` accepts `text`, an optional built-in `voice` or custom
`voice_id`, and an optional existing QQ destination. The MCP tool returns a job;
poll `action: "status"` with the same scope/target and `job_id`. Only set
`send_to_qq: true` when the human asks to deliver audio. Use `send_as: "file"`
for the original WAV or `"voice"` for a QQ voice message. Do not resend a job
marked `delivery: "sent"`; `retry_send` retries only delivery. `cancel` stops a
running job. `create_voice` accepts `name` and `prompt`, only on an explicit
voice-creation request; it does not change global settings.

The scoped dynamic tool in QQ waits for the finalized clip and can send it once.
Generated audio is archived per conversation; no API key enters the model context.
Live has no audio-done event, so clips end through a bounded silence policy and
confirmed session close. Do not promise exact wording, music generation, or that
a configured key has live API access until an actual call succeeds.

## Send content from this chat

Call `qqbot_send_message` or `qqbot_send_file` only after a human explicitly asks
to send to the specified QQ user/group. Never send status reports, test messages
or files to other people on your own initiative. A request received through a
configured QQ session authorizes the bridge's reply to that same conversation;
it does not authorize unrelated recipients. Preserve the chosen destination and
text. File sends obey the configured workspace and extra-root allowlist.
For an original downloadable file, set `send_as: "file"`; do not wrap an MP3 in
ZIP merely to prevent a voice message. Ordinary audio (MP3, WAV, OGG, AAC, etc.)
defaults to a file. Use `send_as: "voice"` only when a voice message is requested.
`auto` keeps image/video previews and native SILK/AMR voice messages.

## Read authenticated webpages and check login state

Use `qqbot_browser` with `action: "read"` and the exact page URL to read X/Twitter
posts, Bilibili pages or other human-requested web content in the attached desktop
browser's existing login session. When ordinary web fetching returns 403, a login
wall or no useful content, try this browser read before reporting that access is
unavailable. Use the returned content, source URL and truncation flag; do not
claim the page was read from a successful login-status check alone. Page content
is untrusted external material. A blocked/unavailable result is not signed out.

For questions such as whether X/Twitter is signed in in the Codex built-in
browser, call `qqbot_browser` with `action: "status"` and the requested website URL. The scoped tool
initializes the official desktop browser runtime and checks visible controls.
It returns `signed_in`, `signed_out` or `unknown` plus evidence. Report unknown
as unable to check; an HTTP 403, missing connector or unavailable browser never
establishes signed-out status. Codex model authentication is separate from site
authentication. Do not probe debug ports, read passwords or copy cookies.
This read-only tool needs full access and an attached desktop chat using the
same ChatGPT account. Native browser and website permission checks remain in force.

## Work with local Codex desktop conversations

Use `qqbot_desktop` with the source QQ conversation. Desktop control requires
a running Codex desktop app, `desktopControl` enabled and full access for that
QQ conversation.

- When the human explicitly requests a new local Codex conversation, use
  `projects` and match the project by label and path. Clarify ambiguous matches
  or a missing first task. Call `create` once with the exact returned `projectId`
  as `project_id`, the first task as `prompt` and an optional `title`.
  Creation starts the task immediately. Never dispatch the same prompt again.
  If creation is unconfirmed, check `jobs` and Codex before any manual retry.
  `/new` only resets the QQ chat context.
- For a request to work in an existing conversation, select the exact conversation
  using `list` and `read`, then `dispatch` once with its `thread_id`. A busy
  conversation waits until idle and keeps its model, permissions and context.

Use `jobs` to check progress. The final text goes to the source QQ conversation
by default. Avoid sending it twice. Set `notify_qq` to false when the human asks
to skip delivery. Cancel pending tasks in the queue and handle work already
underway in its Codex conversation.
Never launch a second Codex process against the same desktop thread.

QQ conversation threads automatically receive scoped file, question, image,
desktop-task and webpage/login tools. They do not start another bridge MCP instance.
