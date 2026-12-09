# Video Insight · 视频工作台

上传本地视频后，工作台会抽帧、按设置转写语音，并保存分段档案。播放时可以查看同步解说，也可以按时间点或时间段提问。

仓库提供源码和启动说明。应用运行时会在本机创建数据目录，语音转写权重可在设置里按需下载。

## 演示视频

https://github.com/user-attachments/assets/f77a0596-e92e-42f4-8423-d0b48cfff0d7

## 启动

安装 Python 3.10 或更高版本，并把 `ffmpeg` 和 `ffprobe` 加入 `PATH`。建议在仓库目录创建虚拟环境。

```bash
python -m venv .venv
```

### Windows CMD

```bat
.venv\Scripts\python.exe -m pip install -r requirements.txt
start.bat
```

双击 `start.bat` 也可以启动。服务就绪后会用默认浏览器打开工作台。指定 `start.bat --port 8001` 时，浏览器会打开 8001 端口。

### macOS 和 Linux

```bash
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python run.py
```

### 打开工作台

在「设置 → 片段解析」填写支持图片输入的模型、接口地址和所需密钥，再从视频库上传本地文件。单个文件上限为 8 GiB。旧版占用 8000 端口时，可运行 `start.bat --port 8001` 或 `python run.py --port 8001`。[访问默认端口](http://127.0.0.1:8000/)

右上角可切换浅色和深色。切换后会立即保存到本地设置，刷新页面或重启服务后沿用上次的主题。

## 播放与解说

- 把进度条拖到某段，或点击片段、目录和回答中的时间戳。播放到新片段时，播放器下方自动切换解说。
- 新解析的视频会生成分段解说。旧档案会显示已有要点、画面描述或语音转写，需要新解说时可重新解析。
- 「问这一段」附上当前片段的起止时间。也可以在问答框点「选择时间段」，输入起止时间或用「取当前」读取播放位置。选中后，时间轴会高亮该区间。
- 附上时间段后，问答只使用与该区间重叠的档案片段。「整个时间段」会发送所有匹配片段，「自动」和「相关片段」可在内容较多时只选取该区间内的相关片段。时点按钮仍可附上当前播放位置。
- 常见 MP4、WebM 可直接播放。部分格式（如 `.ts`）首次打开时会在本地准备兼容 MP4。H.264/AAC 的 `.ts` 可直接转封装，其他编码可能要转码。长文件需要额外磁盘空间和准备时间。

## 模型设置

| 用途 | 设置方式 |
|---|---|
| 看图与解说 | 独立端点、API Key、协议、模型名。需要支持图片输入。 |
| 全片概览 | 独立设置，或跟随问答模型。 |
| 视频问答 | 独立设置，或跟随看图模型。 |
| 语音转写 | 本地 Whisper 3、独立云端转写或关闭。默认关闭。 |

前三项可在 `Responses`、`Chat Completions` 和 `Anthropic Messages` 中选择。端点可以填 API 前缀，或填已含协议路径的完整地址。

| 协议 | API 前缀示例 | 完整路径示例 |
|---|---|---|
| Responses | `https://api.openai.com/v1` | `https://api.openai.com/v1/responses` |
| Chat Completions | `https://api.openai.com/v1` | `https://api.openai.com/v1/chat/completions` |
| Anthropic Messages | `https://api.anthropic.com/v1` | `https://api.anthropic.com/v1/messages` |

可以手动填写模型名。如果服务提供模型列表，点击「获取模型」后，输入模型 ID 的一部分即可筛选，再点选结果填入模型 ID。密钥输入框留空时会保留同一服务地址下已保存的密钥。换到不同主机、端口或 HTTP/HTTPS 协议时，需按新服务设置密钥。无需密钥的本地推理服务可以留空。

原有共享配置会自动映射到新的设置页，第一次保存时写入新版配置格式。配置优先级依次为界面保存、进程环境变量、`.env`、内置默认值。`OPENAI_BASE_URL`、`OPENAI_API_KEY`、`VISION_MODEL`、`TEXT_MODEL` 和 `ASR_MODEL` 仍可作为共享配置的来源。

云端转写可以选 OpenAI 兼容的 `/audio/transcriptions` 或千问录音识别。音频和抽帧都在本机处理。选择云端转写时会发送音频片段。调用看图模型时会发送关键帧和对应转写，调用概览与问答模型时会发送相关档案文字。

## 模型 Token 上限

「设置 → 模型 Token 上限」可分别设置片段解析、全片概览和问答。每项留空时采用输入 1,000,000、输出 128,000。旧版自定义的问答上限会保留，旧默认值 8,192 会迁移为空白。

输入额度按文字、消息和图片估算。概览超出本地预算时会从整段时间轴均匀选取片段。问答优先缩减较早对话，仍超限时会提示缩小范围。输出额度会随请求发给服务商，请根据模型的最大输出和总上下文容量填写。更新设置后，可对已有视频执行「重新解析」。

## 可选组件 · 本地 Whisper 3

1. 在终端执行 `ffmpeg -hide_banner -filters`。本地转写需要包含 `whisper` 滤镜的 FFmpeg。Windows 可安装 [FFmpeg Full](https://www.gyan.dev/ffmpeg/builds/)，再重启工作台。
2. 打开「设置 → 语音转写」，点击「下载 Whisper」。模型为 [Whisper large-v3-turbo Q5_0](https://huggingface.co/ggerganov/whisper.cpp/blob/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin)，下载约 574 MB。程序会按固定 SHA-256 校验文件。首选源不可用时会尝试 [HF Mirror](https://hf-mirror.com/)。
3. 完成后点击「选择本地 Whisper」，再保存设置。语言可留空自动识别，也可填写 `zh`、`en`。已有视频可以点「重新解析」来生成转写。

转写使用 CPU。下载完成后可以离线转写，视频解说和问答仍按各自配置调用模型。若浏览器能下载而应用下载失败，可以手动把链接中的 `.bin` 文件保存到 `data/components/whisper/`，然后重新打开设置。应用会校验手动放入的权重。

## 问答与会话分支

- 「新会话」从空白开始。回答下方的复制、分支和重新生成均以图标显示，悬停可看名称。选择分支图标后，新分支会带上到该回答为止的对话。
- 点击上一轮问题旁的铅笔，修改后点「保存并重问」。新分支会沿用该问题之前的对话以及原来的时间附件，附件也可以修改。原问答仍可从分支下拉列表打开。
- 点击分支下拉列表旁的归档图标后，可在「设置 → 归档的会话分支」恢复或永久删除。删除只清理其他分支不再引用的消息。最后一个可用会话归档后会打开一个新的空会话。
- 达到输出上限或停止生成后，已保存的回答可以继续生成。单次回答上限可在设置里调整。
- 首次加载旧档案时，原聊天会出现在「主会话」。分支和后续消息会写入独立的会话文件。

## 文件位置

```text
main.py / config.py / llm.py     服务路由、模型设置与协议
run.py / start.bat               启动入口
store.py / ingest.py             会话、档案检索、视频解析与播放转换
whisper_component.py            Whisper 下载与校验
static/                         界面与交互
data/settings.json              本机设置（含 API Key）
data/components/whisper/        下载的模型和下载临时文件
data/videos/<id>/               源文件、档案、播放文件和会话记录
data/videos/.job-*/             解析临时文件
data/videos/.playback-*/        播放兼容转换临时文件
data/logs/server.log             服务日志
```

可以用 `VTOMD_DATA_DIR` 指定一个可写目录来存放上述数据和日志。默认使用仓库里的 `data/`。`.gitignore` 已排除本机数据、模型文件、日志、虚拟环境和 `.env`。
