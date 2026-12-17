# <img src="assets/icons/qqbot_logo.svg" width="33" alt=""> QQ Bot for Codex

在手机 QQ 里发任务，让电脑上的 Codex 处理。你可以在 QQ 接收回复和文件，也可以回到电脑，在插件里继续同一段对话。

**[下载源码 ZIP](https://github.com/Medo-bao/QQ-Bot-by-Codex/archive/refs/heads/main.zip)**　·　[安装](#安装)　·　[首次连接](#首次连接)　·　[QQ 命令](#qq-命令)　·　[常见问题](#常见问题)　·　[English](README_EN.md)

![插件会话示例。左侧按私聊和群聊切换，右侧查看首页检查结果、执行用时和清单附件。](assets/readme/conversation.png)

*界面示例使用虚构的会话和项目。*　[0.1.2 更新日志](CHANGELOG.md) · [历史版本](https://github.com/Medo-bao/QQ-Bot-by-Codex/releases) · [MIT 许可](LICENSE)

每个私聊、群聊都有独立的 Codex 上下文。普通问答留在插件里，指定项目的任务可以通过[项目会话](#项目会话)发到 Codex 桌面端。插件可沿用本机 Codex 登录，无需安装 DSH。

## 安装

以下步骤适用于 Windows。先确认电脑已安装并登录 Codex，准备好 **Node.js 22.13.0 或更高版本**、npm 和手机 QQ。建议使用 PowerShell 7。

### 从 GitHub 源码安装

1. [下载源码 ZIP](https://github.com/Medo-bao/QQ-Bot-by-Codex/archive/refs/heads/main.zip)，完整解压到你打算长期保留的目录。打开能看到 `package.json`、`scripts` 和 `.agents` 的那一层文件夹。
2. 在这个文件夹打开 PowerShell，依次运行下面两条命令。

```powershell
npm.cmd ci --ignore-scripts
.\scripts\install.ps1
```

3. 脚本会构建插件、注册本地插件市场并安装 QQ Bot。看到 `codex-qqbot@qqbot-local` 显示 `installed, enabled` 后，刷新插件或重新打开 Codex。

**保留解压目录。** Codex 会从这里读取本地插件市场。GitHub 的 `Source code (zip)` 也是源码包，需要执行上面的依赖安装步骤。

<details>
<summary>使用 Git 克隆，或检查本机环境</summary>

```powershell
node --version
npm.cmd --version
codex plugin --help
git clone https://github.com/Medo-bao/QQ-Bot-by-Codex.git
cd QQ-Bot-by-Codex
npm.cmd ci --ignore-scripts
.\scripts\install.ps1
```

Codex 需要支持 `plugin` 和 `app-server`。安装脚本优先查找桌面提供的 `CODEX_APP_RUNTIME_CLI_PATH`，再查找 `codex.exe` 或 `codex.cmd`。终端找不到 Codex 时，可在安装命令后添加 `-CodexCommand`，指定实际的 Codex 可执行文件。

</details>

<details>
<summary>PowerShell 禁止运行脚本时，如何手动安装？</summary>

如果 `node` 和 `codex` 在终端中都能运行，可以在源码根目录执行以下命令，无需更改系统执行策略。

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
<summary>给另一台电脑制作免构建安装包</summary>

在已装好源码依赖的电脑运行 `npm.cmd run package:portable`，会生成 `release/qqbot-local-0.1.2.zip`。在目标电脑完整解压后运行 `.\scripts\install.ps1`，无需再安装 npm 依赖。目标电脑仍需 Node.js 和 Codex。

只传递生成的 ZIP。插件缓存、登录信息、机器人凭据和会话映射都留在各自的电脑上。安装脚本只在安装副本中记录目标电脑的 Node.js 路径。

</details>

## 首次连接

### 1. 绑定机器人

在 Codex 打开 **QQ Bot → 设置 → 连接与绑定**。如果找不到入口，可以在 Codex 对话中输入「打开 QQ Bot 设置」，或调用 `qqbot_setup` 打开本机设置页。

确认 **本机 Codex** 已登录，选择一个适合执行任务的工作目录并保存。点击 **手机 QQ 扫码** 完成绑定。已有机器人凭据时，也可以展开手动绑定，填写 AppID 和 AppSecret。等待界面显示 **QQ Bot 已连接**。

![连接与绑定界面。右上方是手机 QQ 扫码按钮，下方显示本机 Codex 的登录状态。](assets/readme/connect.png)

### 2. 认领自己的私聊

用自己的 QQ 账号私聊机器人，发一句「你好」。**第一次可能不会收到回复。** 新安装默认使用私聊白名单，机器人会记录消息来源，等待你在电脑上确认。

1. 打开 **设置 → 访问范围**，滚到 **最近消息来源**。核对自己的私聊 OpenID，点击 **设为主用户**。这一步也会把你加入私聊允许名单。
2. 点击右下角 **保存设置**。首次发送的消息不会自动重放，需要再发一条。

![授权操作示例。第一步在自己的私聊旁选择设为主用户，第二步在页面底部保存设置。](assets/readme/owner.png)

### 3. 验证回复

在刚才的私聊里发送 `/bot-ping`，收到 `pong · QQ Bot` 就说明消息可以来回传递。接着试一条需要模型回答的问题。

> 请帮我把明天的工作排个顺序。上午要交周报，下午要开评审会，还需要整理会议纪要。

能收到回答就可以开始使用了。如果只有 `pong`，请先检查 [Codex 登录和模型连接](#常见问题)。

## 日常使用

| 想做什么 | 在哪里操作 |
| --- | --- |
| 继续手机上的对话 | 打开 **会话**，选择对应的私聊或群聊。切换会话时保留草稿。 |
| 查看执行进度 | 看会话栏里的运行时间、步骤和排队状态，或在 QQ 发送 `/bot-status`。 |
| 调整单个会话 | 用右上角的 **会话设置** 调整模型、工作目录、权限、提示词、生图方式和上下文长度。 |
| 让机器人直接发文件 | 点击 **直接发送**，核对接收会话，选择、粘贴或拖入文件。此操作不会调用模型。 |
| 补发未送达的回答 | 由原提问人在原聊天发送 `/bot-retry`，只补发未确认送达的文字。 |
| 把任务交给本机项目 | 点击 **项目会话**，选择已有的 Codex 会话，或在项目中新建会话。 |

<details>
<summary>中途回复、排队、用时与合并消息</summary>

- **中途回复**默认开启。在 **设置 → 回复与提示词** 中可以调整 **即时发送 AI 中途回复**。模型完成一段公开进展后即可发送，最终答案随后发送。思考摘要、执行计划和命令日志不会随中途回复发出。关闭后仍能在插件里查看进展。
- **本轮用时**显示在回复上方。有步骤时可以展开查看。用时不含排队和结束后的 QQ 投递时间。缺少时间记录的历史回合留空。
- **排队与插话**可在 **设置 → 运行设置** 中切换。默认排队。插话模式允许任务发起人补充当前任务，群内其他人的消息照常排队。
- **排队提醒**默认报告排队位置。运行满 60 秒还没有有效回复时，最多提醒一次。等待回答、已经发图或回复额度不足时跳过。插件会尽量为最终答案保留一次被动回复机会。
- **合并连续文字**仅在排队模式下生效。同一人 3 秒内发来的待处理纯文字可以合并，最多 4 条、共 2,000 字符。空闲时立即处理，命令、附件、引用和本机输入单独处理。网关重投的消息在处理期间及完成后 5 分钟内去重。

</details>

<details>
<summary>历史图片、上下文和网络恢复</summary>

- 群聊只补入尚未同步的近期消息。要比较旧图，可以直接引用原消息。更换角色或预设会开始新上下文，历史仍保留。
- **运行设置 → 精简历史媒体** 默认开启。ChatGPT 登录并使用默认 HTTP 连接时，插件通过本机回环地址将请求转发到原接口。旧消息的内嵌媒体合计超过 512 KiB 时，优先保留放得下的近期整组媒体。历史文字、文件路径、本轮附件、工具结果和原始文件不受影响。自定义提供商、API 密钥登录和自动连接模式沿用原连接。
- **连接与绑定** 显示网关重连情况。启用上述本机转发时，还会分别显示模型列表与对话接口的故障。可安全重试的请求每个接口 30 秒内最多重试一次，结果不明的对话请求不会自动重发。
- Codex 会按原生策略压缩上下文。可用 `/compact` 手动压缩，或在界面查看压缩进度。将 **空闲会话回收** 设为 `0` 可关闭自动回收。

</details>

<details>
<summary>图片生成、附件与文件发送</summary>

在 **设置 → 图片与文件** 选择 Codex 内置生图或 OpenAI 图片 API。前者复用当前 Codex 登录，后者使用单独配置的模型和密钥。可按会话覆盖，下一轮起生效。

**图片回复不附带 AI 文字** 仅影响纯图片回复的配文。普通问答、收到图片后的解读，以及同时交付文档或压缩包时的最终说明仍可发送。已发出的中途回复不会撤回。

| 发送方式 | 行为 |
| --- | --- |
| `auto` | 图片、GIF 和视频发预览，SILK / AMR 走语音通道，MP3 等按文件发送 |
| `image` | 通过图片通道发送图片或 GIF |
| `file` | 保留原文件与文件名，适合压缩包、文档及需要原件的媒体 |
| `voice` | 走语音通道，格式和大小受 QQ 限制 |

`qqbot_send_file` 也接受上述 `send_as` 选项。接收图片时，插件会按文件头校正扩展名并保留原始字节。

</details>

<details>
<summary>语音合成、音色和试听</summary>

在 **设置 → 语音与音色** 选择服务并保存。云端服务各自保存密钥、模型和音色，也可以从本机环境变量读取密钥。

| 服务 | 默认模型 | 默认音色 | 环境变量 |
| --- | --- | --- | --- |
| 百炼 CosyVoice | `cosyvoice-v3-flash` | `longanhuan` | `DASHSCOPE_API_KEY` |
| MiniMax Speech | `speech-2.8-turbo` | `female-shaonv` | `MINIMAX_API_KEY` |
| 小米 MiMo | `mimo-v2.5-tts` | `mimo_default` | `MIMO_API_KEY` |
| OpenAI GPT-Live | `gpt-live-1` | `marin` | `OPENAI_API_KEY` |
| GPT-SoVITS | 本地引擎 | 已安装的音色包 | `QQBOT_SOVITS_ROOT` 指向安装目录 |

百炼和 MiniMax 的区域需与密钥和音色一致。百炼可填写 Workspace ID，MiMo 可选朗读风格。使用 GPT-SoVITS 时，设置目录后重启插件后台。首次合成会加载模型。空闲卸载时间设为 `0` 可让插件启动的引擎保持运行。

在 **试听与发送** 中试听或下载 WAV。展开 **QQ 投递** 选择目标，失败后可单独重试。启用 **自动朗读 QQ 回复** 后，成功发出的文字回复可追加语音，已发过语音的回合会跳过。GPT-Live 朗读时可能改写文字。

`qqbot_live` 使用当前服务。用 `generate` 创建任务，用 `status` 和 `job_id` 查询进度。仅当 `send_to_qq` 为 `true` 时投递。云端服务支持本次指定 `voice` 或 `voice_id`，`create_voice` 适用于 GPT-Live。

</details>

## 项目会话

例如，你在 QQ 里讨论了网站改版，想让 Codex 在网站项目里检查手机布局。可以把任务派给该项目，同时保留当前 QQ 对话。

**使用前**，保持 Codex 桌面端开启，在 **设置 → 运行设置** 中开启 **允许访问 Codex 桌面会话与网页**。发起任务的会话需要本机权限和 **完全访问权限**。只给可信的会话开启。

1. 在发起任务的 QQ 会话顶部点击 **项目会话 → 新建本机会话**。
2. 选择目标项目，核对目录，填写首条任务和可选标题。需要在 QQ 收到结果时，保留回传勾选。
3. 点击 **新建并派发**。任务需要审批时，在目标 Codex 会话中处理。

![项目会话示例。选择新建本机会话、核对本机项目和任务，然后点击新建并派发。](assets/readme/dispatch.png)

也可以在 **已有会话** 中搜索目标、查看近期回复并追加任务。忙碌时会先排队。`/new` 只重置当前 QQ 对话，不会创建桌面会话。

<details>
<summary>任务来源、回传和已登录网页</summary>

首次派发会创建名为 **QQ Bot** 的专用来源会话，通过固定的 `echo QQ Bot` 建立初始回合，无需调用模型。请保留该会话的名称和初始回合。来源无法核实时，插件会暂停派发。

任务列表中可取消排队任务或重试结果回传。已经开始的任务需要在目标会话中停止。若创建状态显示「待核实」，请先到桌面核对，避免重复提交。

满足桌面访问条件后，可请求插件用内置浏览器读取指定网页。`qqbot_browser` 的 `status` 检查登录状态，`read` 返回可见正文、来源地址和截断标记。两者都遵循当前账号与站点权限。切换 Codex 账号后，请重新打开插件以更新连接。

</details>

## 群聊与权限

**消息准入** 决定机器人接收谁的消息。**权限隔离** 决定获准会话里，哪些能使用你配置的本机权限。两项都在 **设置 → 访问范围**。

| 权限隔离模式 | 可使用本机权限的范围 |
| --- | --- |
| 仅主用户（默认） | 主用户的私聊。未指定主用户时，所有会话均受限。 |
| 自定义名单 | 主用户私聊，以及单独选中的私聊和群聊。授权一个群会覆盖该群所有通过准入的发起者。 |
| 全部开放 | 所有已准入会话。仍遵循群访问、斜杠命令和沙箱设置。 |

群聊默认关闭。要让指定群使用机器人，在 **消息准入** 中启用群聊白名单，同时允许该群和发起人，然后在群内 @机器人。主用户的私聊权限不会自动延伸到群内。

还可以为私聊、群聊或命令名单生成配对码，有效期 10 分钟。更换绑定的机器人会清空主用户和本机授权名单。涉及运行中或排队任务的权限变更，需要等任务结束后保存。

## QQ 命令

| 命令 | 用途 |
| --- | --- |
| `/new`、`/reset`、`/clear` | 重置上下文，保留会话设置与历史归档 |
| `/compact` | 手动压缩上下文 |
| `/unarchive`、`/restore` | 恢复当前 QQ 会话绑定的已归档 Codex 线程 |
| `/model`、`/model 模型` | 查看或切换模型 |
| `/preset`、`/preset 预设ID`、`/preset reset` | 查看、切换或恢复预设 |
| `/effort`、`/effort high` | 查看或切换推理强度 |
| `/stop` | 中止当前任务并取消排队任务 |
| `/bot-status` | 查看会话、任务进度、上一轮用时、队列和 OpenID |
| `/bot-retry` | 原发言人在原聊天补发最近一次未送达的文字。已确认的分段不会重发，也不会重新执行任务。 |
| `/bot-me` | 查看当前发送者 OpenID；群聊同时显示本群 OpenID |
| `/bot-ping`、`/bot-version`、`/bot-help` | 连通检查、版本和帮助 |
| `/answer 请求编号 答案` | 回答待办问题或审批 |

命令受消息准入、斜杠命令权限和发起人校验限制。受限会话只能使用部分命令。

## 常见问题

| 遇到的情况 | 先检查什么 |
| --- | --- |
| 找不到 `node.exe` 或 `npm.cmd` | 安装符合版本要求的 Node.js，重新打开终端，运行 `node --version` 和 `npm.cmd --version`。 |
| 找不到 `codex.cmd` | 确认 `codex plugin --help` 可运行，或用 `-CodexCommand` 指定可执行文件。 |
| 绑定成功，私聊没有回复 | 查看 **最近消息来源**。设为主用户后保存，再发一条新消息。列表为空时先看 QQ Bot 是否已连接。 |
| 能收到 `pong`，普通问题没回答 | 在 **连接与绑定** 刷新 Codex 登录状态，检查 **模型与预设**、网络诊断和 `/bot-status`。 |
| 群里没有回复 | 逐项核对群访问、群 OpenID、发起人准入以及是否 @机器人。 |
| 模型已经回答，QQ 没收到文字 | 在原聊天用 `/bot-retry` 尝试补发。纯图片回复还要检查配文开关。 |
| 项目列表为空 | 在 Codex 桌面端打开目标项目，回到 **项目会话** 刷新项目列表。 |

<details>
<summary>数据位置、升级与后台维护</summary>

数据默认保存在 `$CODEX_HOME/qqbot`，通常为 `~/.codex/qqbot`。可用 `QQBOT_DATA_DIR` 指定其他固定目录。

| 位置 | 内容 |
| --- | --- |
| `config.json` | 本机 QQ 凭据和运行设置 |
| `sessions.json` | QQ 会话与 Codex 线程的映射、独立设置 |
| `codex-home/` | QQ 会话使用的独立 Codex 运行数据 |
| `runtime.log` | 后台日志 |
| `desktop-jobs.json` | 跨项目任务的本地派发记录 |

`storageDir` 留空时，归档位于数据目录下的 `storage`。聊天记录、附件和生成文件按机器人、私聊或群聊分开存放。重命名会话或重置上下文不会删除旧归档。对外排查问题时，请先遮盖凭据、OpenID、会话内容和个人路径。

```text
storage/bot-<AppID>/<private|group>/peer-<OpenID>/
  session.json
  history/<threadId>.md
  history/<threadId>.json
  attachments/
  files/<threadId>/
    images/
```

在已构建的源码根目录中，可以使用以下命令。

```powershell
node dist/cli.js setup     # 打开本机设置页
node dist/cli.js status    # 查看连接状态
node dist/cli.js start     # 启动 QQ 连接
node dist/cli.js models    # 查看可用模型
node dist/cli.js stop      # 停止 QQ 与机器人任务
node dist/cli.js shutdown  # 关闭共享后台和设置页
```

从 0.1.1 升级可沿用独立会话和配置。先等待任务结束，更新源码后重新安装并刷新插件。如使用过实验性桌面会话存储，先保存新增对话与待发消息，并在原版本恢复独立映射。

</details>

## 许可与来源

本项目基于 [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot) 的 `ee980be` 提交改造，使用腾讯 QQ Bot SDK 与 Codex App Server，遵循 [MIT 许可](LICENSE)。
