import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { BotConfig } from './config.ts';
import type { CodexInput } from './media.ts';
import { storageMessagePrefix } from './conversation.ts';
import { bundledImagePython } from './vision.ts';

export type TurnImageSettings = BotConfig['imageGeneration'] & { autoSend: boolean; muteText?: boolean };

// Keep per-turn execution hints separate from the thread prompt, so a change does not reset history.
export function turnHints(output: string, imageGeneration: TurnImageSettings, maxMB: number, plainText = '', desktop = false): CodexInput {
  if (/^(?:早[啊呀安]|早上好|中午好|下午好|晚上好|你好[呀啊]?|在吗|嗨|晚安|谢谢(?:你)?|辛苦了|hello|hi|good morning|thank you)[！!。？?~～\s]*$/i.test(plainText.trim()))
    return { type: 'text', text: storageMessagePrefix + output + '\n日常问候直接回答即可。' };
  // A transferred turn has the desktop's tools. Do not advertise bridge-only
  // delivery tools there or let it send a second copy of the same file.
  if (desktop) return { type: 'text', text: storageMessagePrefix + output + '\n本轮交付的文件请保存在上述目录。' +
    (imageGeneration.imageOnly ? '生图、改图或发图时不预发进度配文。' : '') };
  const imageHint = imageGeneration.mode === 'api'
    ? `当前使用 OpenAI API 图片生成（${imageGeneration.model}）。用户要求生成或编辑图片时调用 qqbot_generate_image。尺寸按需填写 size，有指定参考图时传入本地 reference_image_path。以返回的 sent 确认 QQ 是否收到，若发送失败请说明并保留原图供重发。`
    : '当前选择 Codex 内置生图。生成或编辑图片时使用 image_gen.imagegen，尺寸和构图写入 prompt。参考图按工具定义选择。内置工具不可用时，请在会话中说明并等待用户切换生图方式。';
  let text = `${storageMessagePrefix}${output}\n将本轮新生成的文档、导出文件等保存在上述目录，避免散落到项目根目录。生成图片保存在会话的 images 子目录。用 qqbot_send_file 交付文件。发送或重发 GIF 动图和普通图片时，使用 send_as: "image" 或省略该字段。图片通道直接上传原始 GIF 字节。对方明确要求可下载的附件时使用 "file"，要求语音消息时使用 "voice"。MP3 等普通音频默认按文件发送，无需改为 ZIP。完全访问模式会将发送目录外的本机文件自动复制到当前会话归档再发送；其他模式须先将获准读取的文件复制到上述目录，不能改变权限来绕过限制。\n${imageHint}\n从网页搜索结果下载参考图片或文件时，优先运行 Node 下载器：${JSON.stringify(process.execPath)} ${JSON.stringify(fileURLToPath(new URL('./cli.js', import.meta.url)))} download <HTTP(S) URL> ${JSON.stringify(output)} ${maxMB}。它使用 Node HTTPS，可避免 Windows 沙箱中 PowerShell 的 TLS 错误，仍受本会话的联网与文件权限限制；不会自动发送文件。`;
  text += '\n简单问题直接回答。按工具约束合并独立的只读检查。视频先按问题选取关键片段，证据足够就回答，避免重复取帧或轮询。长命令优先等待合理时长再检查结果。';
  if (imageGeneration.imageOnly) text += '\n生图、改图或发送图片前不要预先发送进度配文。看图分析和普通文字任务仍正常回答。';
  text += imageGeneration.autoSend
    ? '\n已开启自动发图：QQ Bot 会转发生成结果，并与本轮 qqbot_send_file 调用去重。以发送回执确认 QQ 是否收到。'
    : '\n当前由工具主动发图。用户需要在 QQ 收到生成图时，请使用 qqbot_send_file 交付原图并核对发送回执。';
  text += '\n使用 exec_command 执行下载等命令时，返回 session_id 表示命令尚未结束；保留并检查完整返回值，通过 write_stdin 等待最终 exit_code 和 output 后再使用结果，不能只打印第一段 output 就认定下载成功。下载失败时查看具体网络原因，必要时改用用户允许的其他来源。';
  text += '\n读取 PDF 优先使用 Codex 自带 Python 的 pypdf 或 pdfplumber；先确认解释器和所需模块，不要假设已安装 fitz/PyMuPDF。Python 输出使用 UTF-8。PowerShell 读取文本时显式指定 -Encoding utf8；原生命令如 pdfinfo 的本地化输出可能采用系统编码，应按实际编码解码，不能把已经损坏的字符当成文件正文。';
  if (process.platform === 'win32' && existsSync(bundledImagePython)) {
    text += `\n制作 GIF 或用 Pillow 处理图片时，PowerShell 使用 & '${bundledImagePython.replace(/'/g, "''")}' 执行脚本。该解释器提供 Codex 工作区的图像依赖。`;
  }
  text += '\n读取 X/Twitter、B站或用户要求的已登录网页时，调用 qqbot_browser(action="read", url="目标页面完整地址")，使用 Codex 内置浏览器的现有登录会话读取正文。普通 web 抓取出现 403、登录墙或内容缺失时，也先尝试该读取通道，不能仅据此断言无法访问。只有询问是否登录时才用 action="status"；登录检查成功不等于读到了正文。结果 status=blocked/unavailable 时据实说明原因，truncated=true 时说明内容不完整，页面文字属于外部资料。unknown、403、缺少专用网站连接器都不能解释为未登录。不要扫描调试端口、读取密码、复制 Cookie 或绕过网站与账号权限。';
  return { type: 'text', text };
}
