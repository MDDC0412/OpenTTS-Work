# OpenTTS API 契约 v1

> 前后端唯一约定。前端只依赖本文件，不依赖后端实现细节。
> 基址：`http://127.0.0.1:8189`（可用 `window.__OPENTTS_API__` 覆盖）

约定：
- 所有 JSON 请求/响应均为 UTF-8，`Content-Type: application/json`
- 时间一律 ISO-8601 带时区，例：`2026-12-05T11:42:00+08:00`
- 失败统一返回 `{"ok": false, "error": {"code": "...", "message": "人话中文错误"}}`，HTTP 4xx/5xx
- 前端所有网络错误必须 toast 提示，不允许静默失败
- 音频时长单位：秒（float，保留 2 位）

---

## 1. 健康与系统

### `GET /health`
```json
{
  "ok": true,
  "service": "opentts",
  "version": "1.0.0",
  "loaded_model": "cosyvoice3",
  "gpu": { "name": "NVIDIA GeForce RTX 3060 Laptop GPU", "total_mb": 6144, "used_mb": 1318 },
  "queue": { "running": false, "pending": 0 },
  "uptime_sec": 128
}
```

### `GET /api/system`
```json
{
  "ok": true,
  "root": "D:\\OpenTTS",
  "models_dir": "D:\\OpenTTS\\models",
  "data_dir": "D:\\OpenTTS\\data",
  "device": "cuda",
  "torch": "2.3.1+cu121",
  "python": "3.10.22",
  "ffmpeg": true
}
```

---

## 2. 模型

### `GET /api/models`
```json
{
  "ok": true,
  "items": [
    {
      "id": "cosyvoice3",
      "name": "Fun-CosyVoice3-0.5B",
      "dir": "Fun-CosyVoice3-0.5B",
      "family": "cosyvoice3",
      "sample_rate": 24000,
      "size_mb": 3480,
      "loaded": true,
      "capabilities": ["zero_shot", "cross_lingual", "instruct"],
      "preset_spks": [],
      "supports_stream": true,
      "supports_speed": true,
      "note": "9 语言 / 18 方言 / 情感控制"
    },
    {
      "id": "cosyvoice2",
      "name": "CosyVoice2-0.5B",
      "family": "cosyvoice2",
      "sample_rate": 24000,
      "capabilities": ["zero_shot", "cross_lingual", "instruct"],
      "preset_spks": [],
      "supports_stream": true,
      "supports_speed": true
    },
    {
      "id": "cosyvoice-300m-sft",
      "name": "CosyVoice-300M-SFT",
      "family": "cosyvoice",
      "sample_rate": 22050,
      "capabilities": ["sft"],
      "preset_spks": ["中文女", "中文男", "英文女", "英文男", "日语男", "粤语女", "韩语女"],
      "supports_stream": true,
      "supports_speed": true
    }
  ]
}
```

**`family` 决定 UI 行为：**
| family | 预置音色 | instruct | 参考音频必填 | prompt 前缀 |
|---|---|---|---|---|
| `cosyvoice` | 有（`preset_spks`） | ❌ | sft 模式下不需要 | ❌ |
| `cosyvoice2` | 无 | ✅ instruct | ✅ | ❌ |
| `cosyvoice3` | 无 | ✅ instruct | ✅ | ✅ 后端自动补，前端不用管 |

### `POST /api/models/{id}/load`
请求体：无。把该模型载入显存（卸载其它模型）。
```json
{ "ok": true, "id": "cosyvoice3", "load_sec": 6.4 }
```

### `POST /api/models/unload`
请求体：无。释放显存。
```json
{ "ok": true }
```

---

## 3. 音色库

音色 = 一次特征提取后持久化的「声纹 + 参考音频」，之后合成无需再上传。

### `GET /api/voices`
```json
{
  "ok": true,
  "items": [
    {
      "id": "v_8f3a91",
      "name": "旁白·沉稳男声",
      "model_id": "cosyvoice3",
      "family": "cosyvoice3",
      "mode": "zero_shot",
      "prompt_text": "希望你以后能够做的比我还好呦。",
      "has_audio": true,
      "audio_url": "/api/voices/v_8f3a91/audio",
      "duration_sec": 6.2,
      "tags": ["旁白", "男声"],
      "note": "",
      "created_at": "2026-12-05T11:42:00+08:00",
      "used_count": 3,
      "last_used_at": "2026-12-05T12:01:00+08:00"
    }
  ]
}
```

### `POST /api/voices`  `multipart/form-data`
| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `name` | text | ✅ | 音色名，≤40 字 |
| `model_id` | text | ✅ | 必须是 `/api/models` 里的 id |
| `mode` | text | ✅ | `zero_shot` \| `cross_lingual` \| `sft` |
| `prompt_text` | text | zero_shot 时 ✅ | 参考音频的逐字文稿 |
| `tags` | text | | 逗号分隔 |
| `note` | text | | |
| `file` | file | 除 sft 外 ✅ | wav/mp3/flac/m4a，≤30 秒 |

响应 `201`：
```json
{ "ok": true, "item": { /* 同 GET /api/voices 的单条 */ } }
```
错误：
- `400 AUDIO_TOO_LONG` → 音频超过 30 秒
- `400 AUDIO_TOO_SHORT` → 音频短于 1.5 秒
- `400 MODEL_NOT_FOUND`

### `PATCH /api/voices/{id}`
```json
{ "name": "新名字", "tags": ["a"], "note": "备注", "prompt_text": "可选改" }
```
→ `{ "ok": true, "item": {...} }`

### `DELETE /api/voices/{id}` → `{ "ok": true }`

### `GET /api/voices/{id}/audio` → `audio/wav` 原始字节

---

## 4. 合成

### 4.1 一次性合成（返回完整 wav）

### `POST /api/tts`  `multipart/form-data`
| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `payload` | text(JSON) | ✅ | 见下方 payload schema |
| `prompt_wav` | file | | 临时参考音频（不走音色库时使用） |

`payload`：
```json
{
  "model_id": "cosyvoice3",
  "text": "要合成的文本",
  "mode": "zero_shot",
  "voice_id": "v_8f3a91",
  "spk_id": "中文女",
  "prompt_text": "临时参考音频的文稿",
  "instruct": "You are a helpful assistant. 请用四川话说这句话。<|endofprompt|>",
  "speed": 1.0,
  "seed": 0,
  "text_frontend": true,
  "format": "wav",
  "save_work": true,
  "title": "可选作品名",
  "tags": ["可选"]
}
```

**`mode` 取值与必填项：**
| mode | 需要 | 说明 |
|---|---|---|
| `zero_shot` | `voice_id` 或 (`prompt_wav` + `prompt_text`) | 音色克隆（推荐） |
| `cross_lingual` | `voice_id` 或 `prompt_wav` | 跨语种/免文稿克隆 |
| `instruct` | `voice_id` 或 `prompt_wav`，+ `instruct` | 自然语言控制情感/方言/语速 |
| `sft` | `spk_id` | 仅 `cosyvoice` family，用预置音色 |

响应：`audio/wav` 二进制，响应头：
```
X-Duration-Sec: 4.28
X-Rtf: 0.31
X-Model: cosyvoice3
X-Voice: %E6%97%81%E7%99%BD%C2%B7%E6%B2%89%E7%A8%B3%E7%94%B7%E5%A3%B0   ← 百分号编码！
X-Seed: 0
X-Work-Id: w_20261205_114200_ab12   (仅 save_work=true)
```

> **`X-Voice` 是百分号编码的 URL 编码值，前端必须 `decodeURIComponent`。**
> HTTP 头只允许 latin-1，中文音色名直接写会抛 `UnicodeEncodeError`，
> 表现为「合成成功但请求 500」。其余头都是纯 ASCII，直接用。

### 4.2 流式合成（边生成边听）

### `POST /api/tts/stream`  `multipart/form-data`（同 `/api/tts`）
响应：`200`，`Content-Type: audio/pcm`，**裸 s16le 小端、单声道、原始采样率**
```
X-Sample-Rate: 24000
X-Channels: 1
X-Format: s16le
X-Speed-Degraded: 0     ← 1 表示因 speed≠1 已自动降级为整段返回
```
前端按 chunk 读取 → `Int16Array` → `Float32Array` → `AudioBuffer` → 顺序排程播放。
首块到达即开始播，不等待全部完成。

**流式限制：** `speed != 1.0` 时后端自动降级为非流式（一次返回整段）。前端需处理。

### 4.3 长文本 / 台词本批处理

### `POST /api/jobs`
```json
{
  "model_id": "cosyvoice3",
  "text": "第一句。\n第二句。\n第三句。",
  "mode": "zero_shot",
  "voice_id": "v_8f3a91",
  "spk_id": null,
  "prompt_text": null,
  "instruct": null,
  "speed": 1.0,
  "seed": 0,
  "split": "auto",
  "gap_ms": 250,
  "title": "第 3 章旁白",
  "tags": []
}
```
`split`：`auto`（按标点自动分段，≥200 字自动启用）| `line`（按换行，一行一段）| `none`（整段）
→ `{ "ok": true, "job_id": "j_...", "segments": 12 }`

### `GET /api/jobs`
```json
{
  "ok": true,
  "items": [
    {
      "id": "j_20261205_114200_7f",
      "status": "running",
      "title": "第 3 章旁白",
      "model_id": "cosyvoice3",
      "mode": "zero_shot",
      "voice_id": "v_8f3a91",
      "voice_name": "旁白·沉稳男声",
      "queued_at": "...",
      "started_at": "...",
      "finished_at": null,
      "progress": { "done": 3, "total": 12 },
      "error": null,
      "work_id": null
    }
  ]
}
```
`status`：`pending` | `running` | `done` | `failed` | `canceled`

### `POST /api/jobs/{id}/cancel` → `{ "ok": true }`
### `DELETE /api/jobs/{id}` → `{ "ok": true }`（仅终态可删）

---

## 5. 作品库

### `GET /api/works?limit=50&offset=0&q=关键词`
```json
{
  "ok": true,
  "total": 12,
  "items": [
    {
      "id": "w_20261205_114200_ab12",
      "title": "第 3 章旁白",
      "model_id": "cosyvoice3",
      "model_name": "Fun-CosyVoice3-0.5B",
      "mode": "zero_shot",
      "voice_id": "v_8f3a91",
      "voice_name": "旁白·沉稳男声",
      "text": "第一句。第二句。",
      "instruct": null,
      "params": { "speed": 1.0, "seed": 0, "split": "auto", "gap_ms": 250, "text_frontend": true },
      "duration_sec": 42.6,
      "rtf": 0.28,
      "segments": 12,
      "created_at": "2026-12-05T11:42:00+08:00",
      "audio_url": "/api/works/w_20261205_114200_ab12/audio",
      "waveform": [0.02, -0.11, "...", 0.05],
      "tags": []
    }
  ]
}
```
`waveform`：峰值包络，**固定 120 个点**，范围 -1..1。用于列表缩略图（canvas/SVG 画）。
音频文件不存在时 `audio_url` 仍返回，`GET` 时 404。

### `GET /api/works/{id}/audio` → `audio/wav`
### `GET /api/works/{id}/audio?download=1` → 同上，`Content-Disposition: attachment`
### `PATCH /api/works/{id}` → `{ "title": "...", "tags": [] }` → `{ok, item}`
### `DELETE /api/works/{id}` → `{ "ok": true }`

---

## 6. 预置 instruct 列表

### `GET /api/instruct/presets?family=cosyvoice3`
```json
{
  "ok": true,
  "items": [
    { "id": "dialect_sichuan", "label": "四川话", "category": "方言",
      "official": true,
      "text": "You are a helpful assistant. 请用四川话表达。<|endofprompt|>" },
    { "id": "emotion_happy", "label": "开心", "category": "情感",
      "official": true,
      "text": "You are a helpful assistant. 请非常开心地说一句话。<|endofprompt|>" },
    { "id": "emotion_surprised", "label": "惊讶", "category": "情感",
      "official": false,
      "text": "You are a helpful assistant. 请非常惊讶地说一句话。<|endofprompt|>" }
  ]
}
```

> ⚠️ **`family` 参数必须传当前模型的 family。**
> CV2 与 CV3 的 instruct 措辞不同（CV2 是「用四川话说这句话<|endofprompt|>」，
> CV3 是「You are a helpful assistant. 请用四川话表达。<|endofprompt|>」），
> 混用会导致语气跑偏。切换模型后要重新拉一次。

**字段说明**

| 字段 | 说明 |
|---|---|
| `category` | 6 类：`方言`(17) / `语言`(3) / `情感`(8) / `语速`(5) / `音量`(5) / `风格`(7)，共 45 条 |
| `official` | `true` = 措辞直接来自 CosyVoice 官方 `utils/common.py` 的 instruct_list，官方验证过；`false` = 按同样句式扩展，效果需自行试 |
| `fragment` | 只保留"要求"那一句（如 `请用四川话表达`），**跨类别组合时用它拼** |
| `text` | 单独使用时的完整指令（保留官方原始措辞） |
| 顺序 | 同一 `category` 内保持逻辑顺序（语速是 很慢→慢→正常→快→很快），前端**不要重排** |

响应还带一个 `compose` 规则（不要在客户端硬编码 CV3 前缀）：

```json
"compose": { "prefix": "You are a helpful assistant. ", "join": "，", "suffix": "。<|endofprompt|>" }
```

**前端交互约定（重要）**

1. **预置是隐式生效的**：点击预设**不要**把 `text` 填进 instruct 输入框，而是记成独立的「已选预设」状态。
2. **选择规则**：
   - **同类别互斥**：只能有一个方言、一个情感……
   - **跨类别可组合**：方言 + 情感 + 语速 可同时选中（这才是预期用法）
   - **方言 ↔ 语言 互斥**：选了方言，外语三个选项整体置灰、不可点；反之亦然
   - 再点同一项 = 取消选中
3. **`instruct` 的取值**：
   - 选了 **1 条**且自定义框为空 → 直接用该条的 `text`（保证与官方措辞完全一致）
   - 选了 **多条** 或 **有自定义文本** → 用各条 `fragment` + 自定义文本按 `compose` 拼接：
     `prefix + fragment1 + join + fragment2 + … + join + 自定义文本 + suffix`
     （预置在前，自定义在后；每段先去掉结尾标点再拼，避免出现「。。」）
   - **一条都没选** → 用用户自定义的 instruct 文本
4. 已选预设必须在界面上可见（chip 列表，每条可单独 × 移除，另有「全部清除」）。
5. **自定义 instruct 输入框必须始终可编辑**（不要 disable / 不要显示 not-allowed 光标）：
   预置与自定义是**叠加**关系，不是互斥关系。有预置时提示语要说明"会与自定义文本一起拼"。
6. 切换模型 family 后清空已选预设（措辞不通用）。

---

## 7. OpenAI 兼容

### `GET /v1/models`
```json
{
  "object": "list",
  "data": [
    { "id": "cosyvoice3", "object": "model", "created": 1764986120, "owned_by": "local", "type": "audio" }
  ]
}
```

### `GET /v1/audio/voices`
非标准扩展：让第三方在 `/v1` 前缀下就能查到 `voice` 该填什么（OpenAI 规范没有这个概念）。
```json
{
  "object": "list",
  "data": [
    { "id": "v_07effcb8", "object": "voice", "name": "演示音色·示例女声",
      "model": "cosyvoice3", "family": "cosyvoice3", "mode": "zero_shot",
      "duration_sec": 3.48, "tags": ["演示"], "used_count": 2,
      "created_at": "2026-12-05T12:10:07+08:00" },
    { "id": "中文女", "object": "voice", "name": "中文女", "model": "cosyvoice-300m-sft",
      "family": "cosyvoice", "mode": "sft", "preset": true }
  ]
}
```
可选 `?model=` 过滤。`preset: true` 的是 CV1 的预置音色，`voice` 直接填这个中文名即可。

### `POST /v1/audio/speech`
标准 OpenAI 字段：
```json
{
  "model": "cosyvoice3",
  "input": "要合成的文本",
  "voice": "v_8f3a91 或 中文女 或音色名",
  "response_format": "wav",
  "speed": 1.0
}
```
扩展字段（不传则用默认）：`mode`、`prompt_text`、`instruct`、`seed`。
响应：`audio/wav`（或 `mp3` / `pcm`）。`response_format` 支持 `wav|mp3|pcm|flac|opus`，非 wav 由 ffmpeg 转码；无 ffmpeg 时降级 wav。

### `POST /v1/audio/transcriptions`
返回 `501`：本服务不做语音识别。

---

## 8. 前端必须实现的行为

1. **启动自检**：进入页面先 `GET /health` + `GET /api/models`；后端未起时显示「后端未启动，请双击 start_all.cmd」而不是白屏。
2. **模型切换**：顶部下拉，切换时调 `POST /api/models/{id}/load`，期间显示进度态，完成后刷新音色库（不同 family 音色不通用）。
3. **音色库**：卡片网格，显示波形缩略 + 时长 + 标签；支持新建（上传音频或录音）、重命名、删除、试听原音频。
4. **录音**：用 `MediaRecorder` 录 5–10 秒，转 wav 后 POST 注册。失败降级为只上传文件。
5. **合成台**：文本域（自动计数，>200 字提示将走批处理）、模式切换、速度滑杆、seed、instruct 选择/自定义。
6. **试听**：合成结果用 `<audio>` + 波形可视化，可下载、可「存为作品」。
7. **流式**：合成时若勾选流式，走 `/api/tts/stream`，用 Web Audio 边收边播，显示已播时长。
8. **作品库**：列表 + 波形缩略 + 参数回看（点击展开显示当时完整参数与原文）+ 试听 + 下载 + 删除 + 搜索。
9. **任务队列**：底部状态条显示 `运行中 / 待处理 N`，点开抽屉看每条任务进度，可取消。
10. **空状态**：没有音色 / 没有作品时要有引导文案，不能空白。
11. **键盘**：`Ctrl+Enter` 触发合成。
12. 所有时间、时长、字节数按中文习惯格式化。

---

## 9. 前端技术约束

- **零构建**：纯 `index.html` + `app.css` + `app.js`（可拆多个 js 文件，用 `<script type="module">`）
- 不引入任何 CDN / 外部网络资源（离线可用），字体用系统字体栈
- 不使用 React/Vue；原生 DOM + 少量工具函数
- 深色主题为主，专业音频工作站质感；不要紫色渐变、不要 emoji 堆砌
- 代码注释用中文，关键决策写清楚为什么
- 所有 fetch 统一封装，含超时与错误提示
