# 第三方接入指南

本服务是**前后端分离**的两套独立进程，第三方可以完全不用前端，直接调 API。

```
[任何客户端]  ──HTTP──►  :8189  API 服务（模型在这）
[浏览器页面]  ──HTTP──►  :3100  静态前端（纯文件，无模型）
                              └──CORS 跨域──►  :8189
```

| 服务 | 端口 | 内容 | 依赖 |
|---|---|---|---|
| API | `8189` | FastAPI + CosyVoice 模型 | 有 GPU、有模型权重 |
| 前端 | `3100` | 纯静态文件（html/css/js） | 无，任何静态服务器都能托管 |

两者**互不依赖对方的代码**：前端只是一堆静态文件，可以扔到 Nginx、CDN、甚至用 VS Code Live Server 打开；
但浏览器侧的跨域只放行**本机来源**（`http://127.0.0.1[:端口]`、`http://localhost[:端口]`、`http://[::1][:端口]`），
把页面放到别的域名/端口下会被 CORS 拒绝（这是为了避免用户访问的任意网页都能操作本机接口）。
非浏览器客户端（SDK、curl、脚本）不受影响。

---

## 一、用标准 OpenAI 协议接入（推荐，生态最广）

任何 OpenAI SDK、客户端、Agent 框架都能直接接，**不需要改一行代码**，只换 `base_url`。

| 项 | 值 |
|---|---|
| Base URL | `http://<主机>:8189/v1` |
| API Key | 随便填（默认不校验；设了 `OPENTTS_API_KEY` 才校验 Bearer） |
| 模型列表 | `GET /v1/models`（每项带 `"type": "audio"`） |
| **音色列表** | `GET /v1/audio/voices`（非标准扩展，用来查 `voice` 填什么） |
| 语音合成 | `POST /v1/audio/speech` |

> **为什么要加 `/v1/audio/voices`**：OpenAI 规范里的 `voice` 是固定枚举（alloy/echo/nova…），
> 没有"克隆音色"概念，也就没有对应的发现接口。第三方接入时第一个问题必然是「voice 填什么？」，
> 如果让它去调 `/api/voices`，就是跨协议，体验割裂。
> 所以我在 `/v1` 下放了一个形状模仿 OpenAI list 的发现接口——**标准客户端不会调它，不影响兼容性**，
> 集成方调它就能拿到可用的 voice 值和名称。

跨域：只放行本机来源（见上）。`/api/*` 的**写操作**还会校验 `Origin` / `Sec-Fetch-Site`
（防 CSRF：否则用户访问的任意网页都能借浏览器删作品、改 LLM 配置）；
非浏览器客户端（OpenAI SDK、curl、脚本）不带 `Origin`，正常调用，预检 `OPTIONS` 已实测通过。
`file://` 直接双击打开不再受支持（浏览器对 `file://` 页面发 `Origin: null`，会被拒绝），请用
`python webui/serve_frontend.py` 托管前端。

### Python（官方 openai SDK，已实测通过）

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8189/v1", api_key="local")

# 1) 看有哪些模型
for m in client.models.list().data:
    print(m.id, m.name)

# 2) 合成
resp = client.audio.speech.create(
    model="cosyvoice3",
    voice="v_07effcb8",      # 音色 id（见下文"音色从哪来"）
    input="要合成的文本。",
    response_format="mp3",   # wav | mp3 | flac | opus | pcm
    speed=1.0,
)
open("out.mp3", "wb").write(resp.content)
```

### curl

```bash
curl -X POST http://127.0.0.1:8189/v1/audio/speech \
  -H "Content-Type: application/json" \
  -d '{"model":"cosyvoice3","input":"你好，世界。","voice":"v_07effcb8","response_format":"wav"}' \
  -o out.wav
```

### 兼容性说明

| OpenAI 参数 | 本服务行为 |
|---|---|
| `model` | 必填，取 `/v1/models` 里的 id |
| `input` | 必填，合成文本，支持中文/英文/日文/粤语等 |
| `voice` | 音色 id、音色名，或 CV1 的预置音色名（`中文女` 等）；不传则用该模型第一个音色 |
| `response_format` | `wav`（默认）`mp3` `flac` `opus` `pcm`；无 ffmpeg 时自动降级 wav |
| `speed` | 0.5–2.0，注意 ≠1 时无法流式 |
| 额外字段 | `mode` / `prompt_text` / `instruct` / `seed` 也认（非标准扩展，不影响标准客户端） |

> `POST /v1/audio/transcriptions` 返回 **501**：本服务只做合成，不做语音识别。

---

## 二、音色从哪来

OpenAI 协议里没有"克隆音色"这个概念，所以音色必须先用本项目自己的接口创建**一次**，
之后所有标准客户端就能用它的 `id` 当 `voice` 用了。

```bash
# 用一段 5–10 秒的参考音频注册音色（multipart）
curl -X POST http://127.0.0.1:8189/api/voices \
  -F "name=我的音色" \
  -F "model_id=cosyvoice3" \
  -F "mode=zero_shot" \
  -F "prompt_text=参考音频里说的那句话，逐字照抄" \
  -F "file=@ref.wav"
# → {"ok":true,"item":{"id":"v_xxxxxx", ...}}
```

约束：
- 音频 1.5–30 秒，推荐 5–10 秒干声（无背景音乐、无混响）
- `prompt_text` 必须与音频内容**逐字一致**，否则韵律会跑偏
- 同一模型 30 秒内注册完，之后合成秒级复用（声纹已缓存到 `data/spk2info/`）
- 音色**按模型家族隔离**：CV3 的音色不能给 CV2 用

查看已有音色：`GET /api/voices`。

---

## 三、自定义接口（比 OpenAI 协议多出来的能力）

标准协议塞不下的功能都在 `/api/*` 下，完整定义见 [`API_CONTRACT.md`](API_CONTRACT.md)。

| 能力 | 接口 | 标准协议能做到吗 |
|---|---|---|
| 注册/管理音色 | `POST/PATCH/DELETE /api/voices` | ❌ 做不到 |
| **流式边生成边播** | `POST /api/tts/stream` | ❌ OpenAI 的 speech 不支持流式 |
| **长文本/台词本批处理** | `POST /api/jobs` | ❌ 做不到 |
| 作品库（历史+参数回看） | `GET /api/works` | ❌ 做不到 |
| 模型显存管理 | `POST /api/models/unload` | ❌ 做不到 |
| 合成诊断（RTF/耗时） | 响应头 `X-Rtf` | ❌ 没有 |

### 流式合成（首包约 5 秒，之后边收边播）

```python
import requests, json

payload = {"model_id": "cosyvoice3", "text": "长文本……", "mode": "zero_shot",
           "voice_id": "v_07effcb8", "speed": 1.0}
r = requests.post("http://127.0.0.1:8189/api/tts/stream",
                  files={"payload": (None, json.dumps(payload, ensure_ascii=False))},
                  stream=True)

sr = int(r.headers["X-Sample-Rate"])     # 24000
for chunk in r.iter_content(4096):       # 裸 s16le 小端单声道
    play(chunk, sr)                      # 直接喂给声卡 / 转 AudioBuffer
```

> 返回的是**裸 PCM**，不是 WAV：WAV 头里的长度流式场景未知，硬塞会被部分播放器拒绝。

---

## 四、让前端连别的后端（前后端彻底解耦）

前端 `js/api.js` 的基址解析顺序：

```
1) window.__OPENTTS_API__         ← 手动指定，优先级最高
2) http://127.0.0.1:8189          ← 默认
```

所以把 `frontend/` 整个目录扔到任意静态服务器（Nginx / IIS / `python -m http.server`），
只需在页面里加一行就能指向任意机器上的 API：

```html
<script>window.__OPENTTS_API__ = 'http://192.168.1.50:8189';</script>
<script src="js/app.js"></script>
```

后端监听地址目前固定 `127.0.0.1`（只允许本机），如果要从别的机器访问，改 `webui/server.py` 里
`uvicorn.run(..., host="127.0.0.1")` 为 `0.0.0.0`，并自行加鉴权（`OPENTTS_API_KEY`）。

---

## 五、接入已有平台（以 OpenMOSS 的 AIGC 创作台为例）

那类平台通常按「供应商」配置，填三样：

| 字段 | 填什么 |
|---|---|
| Base URL | `http://127.0.0.1:8189/v1` |
| 模型列表接口 | `/v1/models` |
| API Key | `local`（服务端不校验） |

健康检查会命中 `GET /v1/models`，返回：

```json
{"object":"list","data":[
  {"id":"cosyvoice3","object":"model","owned_by":"local","type":"audio",
   "name":"Fun-CosyVoice3-0.5B","capabilities":["zero_shot","cross_lingual","instruct"]}
]}
```

注意 `"type": "audio"` —— 如果对方平台只认 `image`，它会把这个服务归到图片分类里或直接忽略。
那种情况就只能绕开平台的供应商体系，直接按上面的 OpenAI 协议调用。

---

## 六、端口与鉴权

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `OPENTTS_PORT` | `8189` | API 端口 |
| `OPENTTS_FRONTEND_PORT` | `3100` | 前端端口 |
| `OPENTTS_API_KEY` | 空 | 配了之后 `/v1/*` 需要 `Authorization: Bearer <key>`；`/api/*` 不校验 |

改端口不用改代码，设环境变量后重启即可（前端也要同步改 `OPENTTS_FRONTEND_PORT`，
或直接用 `window.__OPENTTS_API__` 指向新端口）。

---

## 七、实测记录（本机 RTX 3060 6GB）

用**官方 `openai` Python SDK** 跑通，非模拟：

```
== 1. 列出模型（SDK models.list）==
   cosyvoice3             Fun-CosyVoice3-0.5B
   cosyvoice2             CosyVoice2-0.5B
   cosyvoice-300m-sft     CosyVoice-300M-SFT

== 2. 用 SDK 合成 ==
   收到 149 KB  mp3  耗时 9.4s
   前 4 字节: b'ID3\x04'      ← 合法 MP3
```
