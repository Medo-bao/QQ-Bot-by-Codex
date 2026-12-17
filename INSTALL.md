# QQ Bot 本地安装

本文适用于 `npm.cmd run package:portable` 生成的通用安装包。使用 GitHub 源码时，请先在源码根目录运行 `npm.cmd ci --ignore-scripts`，再运行 `.\scripts\install.ps1`。完整步骤见源码根目录的 README.md。

需要 Node.js 22.13.0 或更新版本，以及已登录、支持插件的 Codex。解压整个 ZIP 到固定目录，保留隐藏的 `.agents` 文件夹。下列操作都在解压根目录中执行。

## 安装

Windows 用户可在 PowerShell 7 中运行安装脚本。它会检测当前电脑的 Node.js 路径，无需安装 npm 依赖。

```powershell
.\scripts\install.ps1
```

如果系统禁止运行脚本，且终端中可以使用 `node` 和 `codex`，直接运行下列命令即可。无需更改系统执行策略。

```powershell
codex plugin marketplace add .
codex plugin add codex-qqbot@qqbot-local
codex plugin list
```

看到 `codex-qqbot@qqbot-local` 已安装、已启用后，重新打开 Codex 或刷新插件。请保留解压目录，Codex 会将其登记为本地插件市场。

## 首次使用

1. 打开 **QQ Bot → 设置 → 连接与绑定**，扫描二维码或在本机输入机器人凭据。
2. 用自己的账号私聊机器人。在 **设置 → 访问范围 → 最近消息来源** 核对完整 OpenID，点击 **设为主用户** 并保存。不会自动授予第一位发消息的人权限。
3. **权限隔离** 默认选择 **仅主用户**。用 **自定义名单** 授权指定私聊或群聊，或选择 **全部开放** 让所有已准入会话使用配置的本机权限。默认关闭群访问，需要单独允许群和发起者。
4. 在插件「会话」内查看或继续 QQ 对话。需要操作电脑上的项目时，使用「项目会话」明确选择目标。

已有机器人的版本升级会保留原设置。更换机器时请重新绑定和指定主人，不要复制另一台电脑的插件缓存或凭据。

参阅[完整说明](release/codex-qqbot/README.md)了解独立会话与旧版本切换。
