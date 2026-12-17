# QQ Bot

Use local Codex from QQ private chats, QQ groups and a desktop plugin interface to handle conversations, run tasks and deliver files.

**Current version 0.1.2** · [中文](README.md) · [Changelog](CHANGELOG_EN.md) · [Published releases](https://github.com/Medo-bao/QQ-Bot-by-Codex/releases)

QQ Bot connects Tencent's QQ Bot SDK to a local Codex App Server and reuses your Codex login, model providers and tools. DSH is not required. Adapted from [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot), under the MIT license.

Desktop/browser routing is saved in the local data directory and restored after the QQ daemon restarts. Opening the plugin or checking status from a Codex conversation refreshes its parent context. Native browser identity and site permissions still apply; reopen the plugin if the desktop app exits or changes accounts.

## Independent chats and desktop tasks

QQ private and group chats run in a separate Codex home. Continue them in the plugin and choose the role, model and permissions there. Explicit project tasks can target a desktop conversation or create a thread in an existing project.

Group history is incremental. Quote an earlier image or refer to it to load it on demand. Use /bot-status to inspect usage and /bot-retry to retry your unsent text in the original chat.

### Local permissions

Under **Settings → Access**, choose which admitted chats can use their configured local permissions. Other admitted chats keep conversation, input image understanding and status queries.

- **Primary user only** (default) grants access only to the primary private chat. An empty owner ID leaves every chat restricted.
- **Custom list** adds selected private chats and groups. Select existing chats or enter complete OpenIDs, one per line. A group grant covers every admitted sender in that group. Private grants never extend to groups.
- **Open to all** applies the configured session permissions to every admitted chat. Message admission, slash command rules and sandbox settings still apply.

Mode changes retain the custom list. Wait for affected running or queued tasks to finish before saving. Rebinding a bot clears the primary user and grants and restores primary-only mode.

### Switching versions

Upgrading from 0.1.1 keeps your chats and settings. If you used experimental desktop history storage, save any new exchanges and pending replies, then restore the independent chat mappings in that build before upgrading.

## Features

In **Settings → Voice and timbre**, select Alibaba Cloud CosyVoice, MiniMax Speech, Xiaomi MiMo, or OpenAI GPT-Live. Enter that provider’s API key and save. Each provider retains its own credentials, model and voice. Environment variables `DASHSCOPE_API_KEY`, `MINIMAX_API_KEY`, `MIMO_API_KEY` and `OPENAI_API_KEY` also work. Use the matching region for Alibaba Cloud and MiniMax.

To use **GPT-SoVITS · 本地**, set `QQBOT_SOVITS_ROOT` to your GPT-SoVITS installation directory and restart the plugin service. It uses the voice pack and engine installed with DSH and loads the model on demand. No API key is required.

Local speech settings include temperature, Top-k, Top-p, speed, segment length and idle unload. Set the idle time to 0 to keep an engine started by QQ Bot resident. Enable automatic reading to add one voice message after each successful QQ text reply. A turn that already delivered audio skips automatic reading.

`qqbot_live` generates WAV clips with the saved provider. Cloud providers support per-request voice overrides, and GPT-SoVITS uses its installed pack. The settings page offers playback, download, and optional QQ delivery as a WAV file or voice message. Conversation clips go to their thread's `audio` folder. Standalone previews go to `voice-previews`. Failed delivery can be retried separately. Prompt-based voice creation is available with OpenAI GPT-Live.

The MCP tool starts an asynchronous job: use `action: "generate"`, then poll `action: "status"` with the same destination and `job_id`. Sending requires explicit `send_to_qq: true`. The scoped QQ dynamic tool waits for generation and reports its send receipt. `action: "create_voice"` returns a voice ID without changing global settings.

The three dedicated TTS adapters synthesize the supplied text and wait for provider completion before saving a WAV. GPT-Live uses a configurable silence window and requires `session.closed` to finalize. GPT-Live may paraphrase the input. [Alibaba Cloud](https://help.aliyun.com/en/model-studio/cosyvoice-websocket-api) · [MiniMax](https://platform.minimax.io/docs/api-reference/speech-t2a-http) · [Xiaomi MiMo](https://mimo.mi.com/docs/en-US/api/audio/tts-post) · [OpenAI](https://developers.openai.com/api/docs/guides/voice-websockets)

| Feature | What it does |
| --- | --- |
| Independent conversations | Persistent context for each private chat and group, with names, models, workspaces, roles and additional prompts. |
| Group context | Shared group context with speaker identities, requester-specific replies, recent messages, quoted messages and attachments. |
| Native Codex tasks | Available command, file, search and tool capabilities, with public reasoning summaries, plans, progress and results in the UI. |
| Images and files | Receive attachments and deliver generated resources, with explicit file, preview and voice delivery choices. |
| Other project conversations | Start a new conversation in a local project or dispatch work to an existing Codex chat, track progress and return results to QQ. |
| Authenticated webpage reads | Read exact URLs through the desktop browser's existing login session, or inspect login state separately. |
| Context management | Token usage, custom context-window lengths, native automatic compaction, manual compaction and reset feedback. |
| Local management UI | Collapsible bot groups, conversation settings, a bottom AI composer and a separate direct-send dialog. |

Under **Settings → Images and files → Image generation**, choose **Codex built-in** or **OpenAI Images API** as the default. The built-in option uses the available tools with your Codex sign-in. The API uses the model and key configured here. Individual conversations can choose their own mode, effective from the next turn in the same conversation.

Generated images can be sent automatically, delivered on request, or follow the file delivery setting. With **Omit AI text from image replies** enabled, captions for image-only replies stay in the plugin conversation. If a document, ZIP archive or another non-image file is also delivered, the final instructions are sent to QQ. Interim replies for ordinary tasks can be sent immediately. Messages already sent cannot be recalled.

QQ role prompts are isolated from desktop personalization instructions. A shared background process serves multiple Codex chats. Loading the plugin can reconnect a bound bot when auto-start is enabled.

## Install

### Requirements

- Windows and PowerShell for the steps below.
- Node.js **22.13.0 or newer**.
- An installed, signed-in Codex with `app-server` and `plugin` commands.
- Mobile QQ for QR binding, or QQ Bot AppID / AppSecret credentials.
- Codex desktop running for project-conversation control and browser checks.

### Build from source

GitHub releases contain source code. To build a portable ZIP, follow the distribution steps below.

```powershell
git clone https://github.com/Medo-bao/QQ-Bot-by-Codex.git
cd QQ-Bot-by-Codex
npm.cmd ci --ignore-scripts
.\scripts\install.ps1
```

The script builds `release/codex-qqbot`, registers the local `qqbot-local` marketplace and installs `codex-qqbot`. Source releases omit build products, so complete the build before installing.

For distribution, run `npm.cmd run package:portable` to create the ZIP under `release`. Extract the full archive including `.agents` to a permanent directory. Run `.\scripts\install.ps1` in that directory without installing npm dependencies. The installer pins the target computer's Node executable in the installed copy. Do not copy credentials, session mappings or owner settings.

The installer checks `CODEX_APP_RUNTIME_CLI_PATH`, then `codex.exe` and `codex.cmd`. You can specify a Codex executable that supports plugin commands.

```powershell
.\scripts\install.ps1 -CodexCommand "C:\Tools\Codex\codex.exe"
```

Reopen Codex or refresh its plugins, select **QQ Bot**, and ask to set it up. MCP Apps clients can show a sidebar or conversation panel. `qqbot_setup` also returns a local browser settings URL.

## First connection

1. Open settings and select a local task workspace.
2. Bind with mobile QQ, or enter AppID / AppSecret in the local settings page.
3. Configure access. Private chats default to an allowlist and groups default to disabled. Send a message to discover its OpenID under recent message sources.
4. Enable group access and allow the group and requester. Replies require **@bot** by default. Under Settings → Replies and prompts, enable “Reply to @everyone” to also respond to everyone mentions. It defaults to off; direct bot mentions still work when it is off.
5. Start the connection and send a task through QQ or the plugin's AI composer. Auto-start is configurable in Runtime settings.

Group context depends on events delivered by QQ. To record messages without a mention, enable the corresponding QQ platform capability. The plugin records received messages permitted by its access rules.

Access settings include a separate allowlist for QQ slash commands. Send a pairing code to the bot in the corresponding QQ conversation to join the private, group, or command allowlist. Codes expire after ten minutes. The Connection tab shows gateway status, heartbeat latency, and reconnect details.

## Everyday use

### Conversations and settings

Select a private chat or group in the sidebar to continue the same AI conversation. The header shows how images are generated and delivered. The note below the composer explains which replies go to QQ. Each chat keeps its draft as you switch conversations on the same page. Use **Load earlier messages** to browse history while the AI replies.

Use the pencil icon to rename a conversation. Conversation settings let you override the global model, effort, workspace, permissions, prompts, image generation mode and context length.

**Runtime settings → Reduce historical media** is enabled by default for ChatGPT sign-in over the standard HTTP connection. A local loopback service forwards requests to the original Codex endpoint. It keeps up to 512 KiB of inline media from previous turns, prioritizing recent groups of images, video frames and audio that fit. Other historical media become text references. Earlier text, paths, current attachments and current tool results stay intact. Stored conversations and files are unchanged. Quote the original message to revisit an image, or turn this setting off while the bot is idle. API key logins, custom providers and automatic transport keep their existing connection.

Changing a role or preset starts fresh context while retaining the old archive. Automatic compaction uses Codex's native policy; manual compaction and reset expose progress. Permission modes match the desktop choices. Full access stops per-operation approval prompts; requests for missing information remain available.

**Send interim AI replies immediately** is on by default under **Settings → Replies and prompts**. In private chats and groups, each complete public update goes to QQ while the task runs. The final answer follows separately. Interim replies exclude reasoning summaries, plans and command logs. Disable the switch to keep updates in the plugin. Tool output and queue reminders have separate controls.

The plugin reserves one passive reply for the final answer. After the passive reply window expires, interim replies follow the ordinary text delivery path, subject to QQ permissions and quotas.

In Runtime settings, messages queue by default. In steer mode, follow-up messages from the requester are added to the active Codex turn. Messages from other group members continue to queue. Set the idle session timeout to `0` to keep idle sessions subscribed.

The chat shows the task phase, elapsed time, completed steps and waiting count. Two Runtime settings are enabled by default and can be switched off independently.

- **Turn duration** appears above each reply when Codex records it. Expand the row to see any steps. Timing excludes queueing and QQ delivery after the turn ends. Use `/bot-status` while idle to check the previous turn.
- **QQ task feedback** reports queue position and sends at most one reminder after 60 seconds of execution without a reply. It skips reminders while awaiting input, after sending images, or when the passive reply quota is low. Use /bot-status to check progress.
- **Merge queued text** combines up to four consecutive plain text messages (2,000 characters total) from the same sender within three seconds while waiting in queue mode. An idle chat starts immediately. Commands, attachments, quotes and local entries stay separate. Gateway redeliveries with the same message ID are ignored while processing and for five minutes after completion.

Connection settings show the last QQ gateway recovery and outage duration. With the standard ChatGPT HTTP media reduction relay enabled, model catalog and conversation incidents are tracked separately. The relay allows one extra connection attempt per route per 30 seconds for eligible read requests or buffered requests that failed before connecting. It never replays a conversation request with an uncertain outcome.

### Send text and attachments directly

Open **Direct send**, choose a QQ recipient conversation and add text or files through selection, drag-and-drop or paste. This sends as the bot without asking the AI to respond.

- `auto`: image previews including GIF, video previews, SILK/AMR voice messages, and original files for ordinary audio such as MP3.
- `image`: send an image or animated GIF as a QQ image message.
- `file`: preserve the original downloadable file and filename, including images, video and MP3.
- `voice`: explicitly select voice delivery, subject to QQ's format and size support.

The AI's `qqbot_send_file` tool exposes the same `send_as` options. Failed delivery reports its reason so the file or configuration can be corrected before retrying.

### Start a local Codex conversation or dispatch work to an existing one

The first delegation creates a local **QQ Bot** source thread. A single fixed `echo QQ Bot` initializes its first turn without a model request. Keep its name and initial turn intact. New conversations and follow-ups use this source. Delegation pauses if the source cannot be verified. Older tasks retain their original attribution. `desktop-origin.json` stores only the thread and turn IDs.

Enable desktop conversation/browser access in Runtime settings and give the initiating QQ conversation **full access**.

Select the source QQ conversation and open **Project conversations**.

- **New local conversation** — Select a local project, verify its directory, enter the first task and an optional title, then click **Create and dispatch**. Codex starts an independent conversation and runs the first task immediately. Projects with no prior chats are eligible. Use **Open new conversation** to view it in Codex.
- **Existing conversation** — Filter by project or search for a conversation. Use **Load more** to find older chats. Inspect the recent replies and status, enter a task and click **Dispatch**. Busy targets wait until idle and retain their model, permissions and context.

You can also ask in QQ or the plugin's AI composer.

> Start a new local Codex chat in the QQ project titled “Log review”. Inspect the latest startup log and summarize any errors without modifying files.

> Check the recent replies in “Log review” and ask that conversation to suggest fixes.

Track progress in the task list. Final text returns to the source QQ chat by default. You can disable delivery before submitting or retry a failed delivery. If creation is unconfirmed, check Codex before trying again. The plugin never retries creation automatically. You can cancel queued tasks. Handle approvals and stop active tasks in the target conversation.

`/new` only resets the current QQ context. Creating a local Codex conversation leaves that QQ chat in place.

### Read authenticated pages and check login state

With desktop access enabled, ask the bot to read an X post, Bilibili page or another exact URL. `qqbot_browser(action="read", url="...")` returns visible page content, its source URL and a truncation flag using the browser's existing login. Use it when ordinary fetching encounters a login wall or HTTP 403. Temporary tabs are closed after reading; existing user tabs are preserved.

Use `action="status"` only for login questions. It distinguishes signed in, signed out and unknown; successful login detection does not imply that article content was read. Reads wait for observed content loaders and report pending, blocked or unavailable content explicitly. Native account and site checks remain in force, without entering credentials, posting or bypassing verification.

### QQ commands

| Command | Purpose |
| --- | --- |
| `/new`, `/reset`, `/clear` | Reset context while retaining settings and archived history |
| `/compact` | Manually compact context |
| `/unarchive`, `/restore` | Restore the archived Codex thread linked to the current QQ conversation |
| `/model`, `/model <model>` | Inspect or change the model |
| `/preset`, `/preset <id>`, `/preset reset` | Inspect, select or restore a preset |
| `/effort`, `/effort high` | Inspect or change reasoning effort |
| `/stop` | Interrupt the current task and cancel queued tasks |
| `/bot-status` | Conversation, task progress, last turn duration, queue and OpenID information |
| `/bot-retry` | Retry the last undelivered text in the original chat as the original sender. Skips confirmed chunks and never reruns the task. |
| `/bot-me` | Your sender OpenID, plus the group OpenID in group chats |
| `/bot-ping`, `/bot-version`, `/bot-help` | Connectivity, version and help |
| `/answer <request-id> <answer>` | Respond to a pending question or approval |

These commands work in permitted private and group chats and retain the configured access rules and request-owner checks. Downloaded image suffixes follow the actual file header without re-encoding. See the [upstream adaptation record](docs/UPSTREAM_PORTS.md) for the migration scope.

## Local data

Runtime data defaults to `$CODEX_HOME/qqbot`, usually `~/.codex/qqbot`. Set `QQBOT_DATA_DIR` to choose another fixed location.

| Location | Contents |
| --- | --- |
| `config.json` | Local QQ credentials and runtime settings |
| `sessions.json` | QQ-to-Codex thread mappings and conversation settings |
| `codex-home/` | The bot's separate Codex runtime data |
| `runtime.log` | Background logs |
| `desktop-jobs.json` | Local project-task dispatch records |

`storageDir` controls chat/resource archives and defaults to `storage` under the data directory:

```text
storage/bot-<AppID>/<private|group>/peer-<OpenID>/
  session.json
  history/<threadId>.md
  history/<threadId>.json
  attachments/
  files/<threadId>/
    images/
```

Renaming a chat retains its stable directory. Task workspaces and archives are separate, and resets retain old archives. The settings page listens on loopback only, and status tools do not return AppSecret.

**The repository and source releases contain only software source, tests, documentation and plugin icons. They exclude local credentials, configuration, conversations, logs, databases, attachments and generated files.**

## Local maintenance

```powershell
node dist/cli.js setup     # Open local settings
node dist/cli.js status    # Inspect the connection
node dist/cli.js start     # Start QQ
node dist/cli.js models    # List available models
node dist/cli.js stop      # Stop QQ and bot tasks
node dist/cli.js shutdown  # Close the shared service and settings page
```

After updating source, run `npm.cmd ci --ignore-scripts` and the installation script again. Wait for active tasks before shutting down and restarting the service. Existing local data is retained. See [src/config.ts](src/config.ts) for configuration and [CHANGELOG_EN.md](CHANGELOG_EN.md) for version history.

## License and upstream

MIT; see [LICENSE](LICENSE). Based on [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot), commit `ee980be` (2026-10-28, upstream 0.5.4).
