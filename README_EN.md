# <img src="assets/icons/qqbot_logo.svg" width="33" alt=""> QQ Bot for Codex

Send a task from QQ on your phone and let Codex work on your computer. Get replies and files in QQ, or pick up the same conversation in the plugin on your desktop.

**[Download source ZIP](https://github.com/Medo-bao/QQ-Bot-by-Codex/archive/refs/heads/main.zip)** · [Install](#install) · [First connection](#first-connection) · [QQ commands](#qq-commands) · [Troubleshooting](#troubleshooting) · [中文](README.md)

![The plugin shows private and group chats on the left. A website review on the right includes elapsed time, two steps and a checklist attachment.](assets/readme/conversation.png)

*Screenshots use sample chats and projects. The interface is in Chinese.* · [0.1.3 changelog](CHANGELOG_EN.md) · [Releases](https://github.com/Medo-bao/QQ-Bot-by-Codex/releases) · [MIT license](LICENSE)

Each private chat and group has its own Codex context. Ordinary conversations stay in the plugin. To work in a specific desktop project, use [Project conversations](#project-conversations). The plugin can use your existing Codex sign-in. DSH is optional.

## Install

These instructions cover Windows. Sign in to Codex and have **Node.js 22.13.0 or later**, npm and mobile QQ ready. PowerShell 7 is recommended.

### Install from GitHub source

1. [Download the source ZIP](https://github.com/Medo-bao/QQ-Bot-by-Codex/archive/refs/heads/main.zip). Extract the entire archive to a permanent location. Open the folder containing `package.json`, `scripts` and `.agents`.
2. Open PowerShell in that folder and run both commands.

```powershell
npm.cmd ci --ignore-scripts
.\scripts\install.ps1
```

3. The installer builds the plugin and registers a local marketplace. When `codex-qqbot@qqbot-local` shows `installed, enabled`, refresh your plugins or reopen Codex.

**Keep the extracted folder.** Codex reads the local marketplace from there. GitHub’s `Source code (zip)` also requires the dependency installation step above.

<details>
<summary>Check prerequisites or clone with Git</summary>

```powershell
node --version
npm.cmd --version
codex plugin --help
git clone https://github.com/Medo-bao/QQ-Bot-by-Codex.git
cd QQ-Bot-by-Codex
npm.cmd ci --ignore-scripts
.\scripts\install.ps1
```

Codex must support `plugin` and `app-server`. The script checks `CODEX_APP_RUNTIME_CLI_PATH` first, then looks for `codex.exe` or `codex.cmd`. If your terminal cannot find Codex, use the installer’s `-CodexCommand` option with the full path to your Codex executable.

</details>

<details>
<summary>Install manually if PowerShell blocks scripts</summary>

If `node` and `codex` are available in your terminal, run the following from the source root. You can keep the system execution policy unchanged.

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run build
npm.cmd run package:plugin
codex plugin marketplace add .
codex plugin add codex-qqbot@qqbot-local
codex plugin list
```

</details>

<details>
<summary>Build a portable ZIP for another computer</summary>

After installing the source dependencies, run `npm.cmd run package:portable` to create `release/qqbot-local-0.1.3.zip`. On the other computer, extract the entire ZIP and run `.\scripts\install.ps1`. This skips npm dependency installation. Node.js and Codex are still required.

Transfer only the generated ZIP. Keep each machine’s plugin cache, credentials, sign-in data and thread mappings private. The installer pins the target machine’s Node.js path in the installed copy.

</details>

## First connection

### 1. Link your QQ bot

In Codex, open **QQ Bot → 设置 → 连接与绑定** (Settings → Connection). You can also ask Codex to open QQ Bot settings or call `qqbot_setup` to get a local settings page.

Confirm that **本机 Codex** shows you are signed in. Choose a working directory for tasks and save it. Select **手机 QQ 扫码** and scan the code with mobile QQ. If you already have an AppID and AppSecret, use the manual option below the button. Wait for **QQ Bot 已连接** (connected).

![Connection settings with the mobile QQ scan button outlined in blue. The row below shows the local Codex sign-in.](assets/readme/connect.png)

### 2. Identify your private chat

Send the bot a private message such as “Hello” from your QQ account. **The first message may get no reply.** A new installation uses an empty private allowlist. The plugin records the sender so you can confirm their identity on your computer.

1. Open **设置 → 访问范围** (Settings → Access) and scroll to **最近消息来源** (Recent senders). Check your private OpenID, then select **设为主用户** (Set as primary user). This also adds your account to the private allowlist.
2. Select **保存设置** (Save settings) at the bottom right. Send a new message after saving. The first one is never replayed automatically.

![Select your private sender as the primary user at marker 1, then save settings at marker 2.](assets/readme/owner.png)

### 3. Check the reply

Send `/bot-ping` in the same private chat. A reply starting with `pong · QQ Bot` confirms that messages can travel both ways. Next, send a question that needs a model response.

> Help me plan tomorrow. My report is due in the morning, I have a review meeting in the afternoon, and I need to write up the minutes.

If only the ping works, [check your Codex sign-in and model connection](#troubleshooting).

## Everyday use

| Goal | Where to go |
| --- | --- |
| Continue a mobile chat | Open **会话** and select the private or group conversation. Each chat retains its draft when you switch. |
| Follow a task | Check the elapsed time, steps and queue in the plugin or send `/bot-status` in QQ. |
| Customize one chat | Open **会话设置** at the top right to override the model, working directory, permissions, prompts, image generation or context window. |
| Send a file directly | Click **直接发送**, check the recipient, then select, paste or drop a file. Direct delivery skips the model. |
| Recover missing text | The original sender can use `/bot-retry` in the same chat. It skips confirmed chunks. |
| Work in a desktop project | Open **项目会话** to select an existing Codex chat or create one in a project. |

<details>
<summary>Progress updates, timing and queues</summary>

- **Interim replies** are on by default under **设置 → 回复与提示词**. Complete public progress messages can reach QQ while work continues. The final answer follows separately. Reasoning summaries, execution plans and command logs stay out of interim messages. Turn off the option to keep progress in the plugin.
- **Duration** appears above replies when Codex records it. Expand the row to inspect steps. Timing excludes queueing and QQ delivery after the turn ends.
- **消息处理方式** under **设置 → 运行设置** defaults to queueing all messages. Select **同用户引导，其他人排队** to steer the active turn with follow-ups from its requester, even when others are waiting. The plugin matches the chat and sender ID. Local input has its own identity. Group mention and access rules still apply.
- **Steering** waits for the original task to start if a follow-up arrives during setup. Completed turns and explicit rejections fall back to the queue. An uncertain acknowledgement is never replayed. The progress bar and `/bot-status` show steering and queue counts.
- **排队消息** opens from the composer’s **＋** menu or the progress bar. Expand a message, move it to the top, move it up or down, edit queued local text, cancel an item or clear the waiting list. Merged messages move or cancel together. Actions affect only waiting items in this chat. The active task continues. The queue lives in memory and is never replayed after shutdown.
- **Notifications** report queue position and send at most one reminder after 60 seconds without a reply. The plugin skips reminders while awaiting input, after sending images or when the passive reply quota is low. It tries to reserve one reply for the final answer.
- **Merging** combines up to four queued plain-text messages from the same sender within three seconds, up to 2,000 characters. Idle chats start immediately. Commands, attachments, quotes and local input stay separate. Duplicate gateway deliveries are filtered during processing and for five minutes afterward.

</details>

<details>
<summary>Older images, context and network recovery</summary>

- Group requests include recent messages that have not been sent to the model yet. Quote an earlier image to compare it again. Changing roles or presets starts fresh context and retains the history.
- **精简历史媒体** is on by default in runtime settings. With ChatGPT sign-in and the default HTTP transport, a local relay forwards requests to the original endpoint. When old embedded media exceeds 512 KiB, the plugin keeps recent media groups that fit. It preserves text, paths, current attachments, tool results and original files. Custom providers, API key sign-in and automatic transport retain their usual connections.
- **连接与绑定** shows gateway recovery. When the relay is active, model listing and conversation failures appear separately. Eligible requests get at most one retry per route every 30 seconds. The plugin never automatically resubmits a conversation request whose outcome is unknown.
- Codex handles automatic compaction. Use `/compact` for manual compaction and follow progress in the plugin. Set the idle timeout to `0` to disable idle session unloading.

</details>

<details>
<summary>Images, attachments and file delivery</summary>

Choose Codex image generation or the OpenAI Images API under **设置 → 图片与文件**. The first uses your current Codex sign-in. The API option uses a separately configured model and key. Per-chat overrides take effect on the next turn.

**图片回复不附带 AI 文字** hides captions for image-only replies. Ordinary answers, explanations of incoming images and final instructions for documents or archives can still reach QQ. Previously sent progress messages stay visible.

| Delivery mode | Result |
| --- | --- |
| `auto` | Preview images, GIFs and video. Send SILK or AMR as voice and MP3 as a file. |
| `image` | Use the QQ image channel for pictures and GIFs. |
| `file` | Keep the original file and name, including archives, documents and media. |
| `voice` | Use the voice channel within QQ’s format and size limits. |

`qqbot_send_file` accepts the same `send_as` options. Incoming images keep their original bytes and get extensions matching the file header.

</details>

<details>
<summary>Voice providers and previews</summary>

Choose a service under **设置 → 语音与音色** and save. Cloud services keep separate keys, models and voices. You can also supply keys through environment variables.

| Service | Default model | Default voice | Environment variable |
| --- | --- | --- | --- |
| Alibaba Cloud CosyVoice | `cosyvoice-v3-flash` | `longanhuan` | `DASHSCOPE_API_KEY` |
| MiniMax Speech | `speech-2.8-turbo` | `female-shaonv` | `MINIMAX_API_KEY` |
| Xiaomi MiMo | `mimo-v2.5-tts` | `mimo_default` | `MIMO_API_KEY` |
| OpenAI GPT-Live | `gpt-live-1` | `marin` | `OPENAI_API_KEY` |
| GPT-SoVITS | Local engine | Installed voice pack | Set `QQBOT_SOVITS_ROOT` to the installation directory |

Match the region to the key and voice for Alibaba Cloud and MiniMax. CosyVoice supports a Workspace ID. MiMo supports a reading style. For GPT-SoVITS, restart the service after setting its directory. The first synthesis loads the model. Set idle unloading to `0` to keep the plugin-started engine running.

Use **试听与发送** to preview or download a WAV. Open **QQ 投递** to choose a destination and retry failed delivery separately. Automatic read-aloud skips turns that already sent audio. GPT-Live may rephrase text.

`qqbot_live` uses your selected provider. Create a job with `generate` and poll `status` with its `job_id`. Delivery requires `send_to_qq` set to `true`. Cloud providers accept per-request `voice` or `voice_id`. GPT-Live supports `create_voice`.

</details>

## Proactive messages

Open the clock in the conversation header or choose **＋ → 主动消息**. Each schedule belongs to the current chat and uses the computer's local clock.

| Goal | Example |
| --- | --- |
| Set a reminder | `/remind 10m Drink water` |
| Send a message at a given time | `/schedule 18:00 Bring the camera` or use a date and time such as `2027-01-02 18:00` |
| Repeat a task | `/remind weekdays 18:00 Write my report`. Choose daily, weekdays (Monday to Friday) or weekly starting on the first scheduled day. |
| View or cancel | `/reminders` lists your schedules. Use `/cancel-reminder ID` to cancel one. Desktop users can manage all schedules in the current chat. |

Schedules use no model calls. QQ commands follow access and command permissions. Use the desktop for restricted chats. After a disconnect, only jobs due within the last 15 minutes are eligible for catch-up. Check the delivery history before resending anything. Failed or uncertain deliveries are never replayed automatically.

**AI 群聊参与** is opt-in per group. Keep the global mention requirement enabled, then choose optional topics in each group. The default cap is six replies per day, with quiet hours from 23:00 to 08:00.

| Setting | Behavior |
| --- | --- |
| Decision interval | Defaults to 15 minutes. Silent decisions and errors count. A direct mention can interrupt a decision without starting the interval. |
| Reply cooldown | Starts when QQ confirms delivery. Defaults to 15 minutes or the existing group's decision interval. Set to zero to disable. |

After both timers expire, new text delivered by QQ can trigger a decision. Text is batched for six seconds of quiet, up to 20 seconds total. Reactions and files leave the timer intact. Follow-up text does not cancel a decision in progress. Open **AI 群聊参与** for live status and the last outcome.

Each model call uses quota. The AI considers authorized text among the last ten messages from the past three minutes, without attachments or computer tools.

The group owner should enable **机器人主动在群聊内发言** on the bot's QQ group profile to allow delivery outside the reply window.

## Project conversations

If you discuss a website redesign in QQ, you can ask Codex to review the mobile layout in the website project while keeping your QQ conversation intact.

Keep Codex desktop open and enable **允许访问 Codex 桌面会话与网页** under **设置 → 运行设置**. The initiating chat needs local privileges and **完全访问权限** (Full access). Only grant this to trusted chats.

1. Open **项目会话 → 新建本机会话** (Project conversations → New local conversation).
2. Select the project, confirm its path, and enter the first task and an optional title. Leave the checkbox selected to receive the result in QQ.
3. Select **新建并派发** (Create and dispatch). Handle any approvals in the target Codex conversation.

![Start a new conversation at marker 1, choose the desktop project at marker 2, and dispatch the first task at marker 3.](assets/readme/dispatch.png)

You can also search **已有会话** (Existing conversations) to read recent replies and add a task. Busy targets queue new work. `/new` only resets the current QQ context.

<details>
<summary>Task origin, delivery and signed-in pages</summary>

The first dispatch creates a dedicated **QQ Bot** source conversation. A fixed `echo QQ Bot` command establishes its initial turn without calling a model. Keep that conversation’s name and first turn. If the origin cannot be verified, dispatch pauses.

Use the task list to cancel queued work or retry result delivery. Stop active tasks in the target conversation. If creation is unconfirmed, check Codex desktop before submitting again.

The same desktop access settings allow requests to read a specific page in the built-in browser. The `status` action of `qqbot_browser` checks sign-in. The `read` action returns visible content, the source URL and a truncation flag. Both respect the current account and site permissions. Reopen the plugin after switching Codex accounts.

</details>

## Groups and permissions

Under **设置 → 访问范围**, message admission controls whose messages the bot accepts. Permission isolation controls which admitted chats may use the configured local privileges.

| Mode | Chats eligible for local privileges |
| --- | --- |
| 仅主用户 · Primary only (default) | The primary user’s private chat. Until you choose a primary user, every chat stays restricted. |
| 自定义名单 · Custom list | The primary user’s private chat plus selected private chats and groups. A group grant covers every admitted sender in that group. |
| 全部开放 · Open | All admitted chats, subject to group access, command rules and sandbox settings. |

Groups start disabled. To use a specific group, enable its allowlist under **消息准入**, allow both the group and the sender, then mention the bot. A private grant never carries over into a group.

Pairing codes for private, group or command allowlists expire in ten minutes. Rebinding clears the primary user and local grants. Wait for affected running and queued tasks to finish before changing permissions.

## QQ commands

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
| `/bot-queue` | List your positions and item IDs in this chat without echoing message content |
| `/bot-cancel ID` | Cancel one of your waiting items using the ID from a notification or `/bot-queue` |
| `/bot-retry` | Retry the last undelivered text in the original chat as the original sender. Skips confirmed chunks and never reruns the task. |
| `/bot-me` | Your sender OpenID, plus the group OpenID in group chats |
| `/bot-ping`, `/bot-version`, `/bot-help` | Connectivity, version and help |
| `/answer <request-id> <answer>` | Respond to a pending question or approval |

Commands respect admission, command permissions and request ownership. Restricted chats have a smaller command set.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `node.exe` or `npm.cmd` is missing | Install a supported Node.js version. Reopen the terminal and check `node --version` and `npm.cmd --version`. |
| `codex.cmd` is missing | Check `codex plugin --help` or supply the executable path with `-CodexCommand`. |
| No reply after linking | Look for your private chat under **最近消息来源**. Set yourself as primary, save, and send a new message. If the list is empty, check the QQ connection first. |
| Ping works but ordinary questions fail | Refresh the Codex account in **连接与绑定**. Check the model in **模型与预设**, network diagnostics and `/bot-status`. |
| The group gets no reply | Check the group OpenID, group and sender admission, and whether the bot was mentioned. |
| The answer appeared locally but not in QQ | Try `/bot-retry` in the original chat. For images, check the image-only caption setting. |
| No projects appear | Open the target project in Codex desktop and refresh the project list. |

<details>
<summary>Data locations, upgrades and maintenance</summary>

The default data directory is `$CODEX_HOME/qqbot`, usually `~/.codex/qqbot`. Set `QQBOT_DATA_DIR` to use another location.

| Location | Contents |
| --- | --- |
| `config.json` | Local QQ credentials and runtime settings |
| `sessions.json` | QQ-to-Codex thread mappings and conversation settings |
| `codex-home/` | The bot's separate Codex runtime data |
| `runtime.log` | Background logs |
| `desktop-jobs.json` | Local project-task dispatch records |
| `automations.json` | Per-chat schedules, recent delivery records and group participation settings |

When `storageDir` is empty, archives go under `storage` in the data directory. History, attachments and generated files are separated by bot and chat. Renaming a conversation or resetting context keeps the archives. Redact credentials, OpenIDs, private messages and personal paths before sharing diagnostics.

```text
storage/bot-<AppID>/<private|group>/peer-<OpenID>/
  session.json
  history/<threadId>.md
  history/<threadId>.json
  attachments/
  files/<threadId>/
    images/
```

From the built source root, use these commands to manage the service.

```powershell
node dist/cli.js setup     # Open local settings
node dist/cli.js status    # Inspect the connection
node dist/cli.js start     # Start QQ
node dist/cli.js models    # List available models
node dist/cli.js stop      # Stop QQ and bot tasks
node dist/cli.js shutdown  # Close the shared service and settings page
```

Upgrading from 0.1.1 or 0.1.2 keeps independent chats and settings. Wait for active work to finish, update the source, reinstall, and refresh the plugin. If you tried experimental desktop history storage, save new exchanges and pending replies and restore the independent mappings in that build first.

</details>

## License and upstream

Adapted from [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot) at `ee980be`. This [MIT-licensed plugin](LICENSE) connects the Tencent QQ Bot SDK to Codex App Server.
