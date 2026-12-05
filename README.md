# OpenTTS 本地部署套件

> 在 RTX 3060 Laptop **6GB** 显存 / Windows 11 上，把 CosyVoice 语音合成模型跑成一套开箱可用的完整服务：
> OpenAI 兼容接口 + 音色克隆库 + 长文本批处理 + 配套 Web 创作台 + 一键启动。

支持两个模型，创作台里可随时切换（**6GB 显存上两者不能同时驻留，切换会自动互相卸载**）：

| 模型 | 规模 | 能力 | 内置音色 | 定位 |
|---|---|---|---|---|
| **Fun-CosyVoice3-0.5B** | 0.5B | 零样本克隆 / 跨语种 / 18 方言指令 | 无 | 克隆首选，RTF 0.84–1.25 |
| **Qwen3-TTS-1.7B-Base** | 1.7B | **3 秒克隆** / 跨语种 | 无 | **用录制音频复刻口音**，方言最可靠 |
| **Qwen3-TTS-1.7B-VoiceDesign** | 1.7B | **文字描述生成音色** / 指令控制 | 无 | **一句话描述你要的声音**，RTF 2.5–3.9 |

> **Qwen3-TTS 的能力是拆开的**，没有哪个变体同时具备"克隆"和"指令"：
>
> | 变体 | 克隆 | 文字描述 | 指令（情感/语速/方言） | 内置音色 |
> |---|---|---|---|---|
> | Base | ✅ | ❌ | ❌ | ❌ |
> | VoiceDesign | ❌ | ✅ | ✅（描述里写） | ❌ |
> | CustomVoice（可选） | ❌ | ❌ | ✅ | ✅ 9 个 |
>
> 两个模型在 6GB 卡上**不能同时驻留**，切换时自动互相卸载（实测约 70 秒）。

![OpenTTS 合成台](docs/screenshot-synth.png)

> 上图为真实运行截图：CosyVoice3 零样本克隆，14.2 秒音频，波形与 RTF 均为实际结果。

---

## 目录

- [这是什么](#这是什么)
- [硬件实测数据](#硬件实测数据)
- [目录结构](#目录结构)
- [快速开始](#快速开始)
- [用创作台](#用创作台)
- [说明页（内置文档）](#说明页内置文档)
- [接第三方工具（OpenAI 协议）](#接第三方工具openai-协议)
- [能力说明](#能力说明)
- [文本正则化（本项目的关键补丁）](#文本正则化本项目的关键补丁)
- [API 参考](#api-参考)
- [环境配置踩坑记录](#环境配置踩坑记录)
- [故障排查](#故障排查)
- [已知限制](#已知限制)
- [许可证与致谢](#许可证与致谢)

---

## 这是什么

三部分组成，和 [OpenMOSS-Work](https://github.com/MDDC0412/OpenMOSS-Work) 同构：

```
┌──────────────────────────────────────────────────────────────┐
│  浏览器                                                        │
└─────────────────────────┬────────────────────────────────────┘
                          │ HTTP
┌─────────────────────────▼────────────────────────────────────┐
│  OpenTTS 创作台 (静态 SPA, :3100)                              │
│  D:\OpenTTS\frontend\                                         │
│  合成台 / 音色库 / 作品库 / 任务队列                            │
└─────────────────────────┬────────────────────────────────────┘
                          │ OpenAI 协议 + 自定义接口
┌─────────────────────────▼────────────────────────────────────┐
│  桥接服务 (FastAPI, :8189)                                     │
│  D:\OpenTTS\webui\                                            │
│  把 CosyVoice 包装成 /v1/audio/speech + /api/*                 │
└─────────────────────────┬────────────────────────────────────┘
                          │ Python API
┌─────────────────────────▼────────────────────────────────────┐
│  CosyVoice (vendor/CosyVoice)                                 │
│  D:\OpenTTS\env\ (Python 3.10) + D:\OpenTTS\models\ (19 GB)   │
└──────────────────────────────────────────────────────────────┘
```

**为什么模型跑在独立进程里**：权重常驻显存（4.6 GB），前端进程管不住 GPU 生命周期；而且只有一块卡，
必须串行排队。独立进程 + HTTP 协议对接，前端崩了模型服务还在，改前端也不用重新加载权重。

**为什么前端零构建**：OpenMOSS 那套 Next.js 踩过「漏拷 `.next/static` 导致白屏」「`set VAR=value &&` 吃空格导致
ENOTFOUND」两类坑，整个类别在静态 SPA 上不存在——没有 build、没有 node_modules、改完刷新即生效。

---

## 硬件实测数据

**测试环境**：RTX 3060 Laptop 6GB / 16GB 内存 / Windows 11 / torch 2.3.1+cu121

### 模型加载与显存

| 模型 | 首次加载（冷读） | 之后加载 | 显存占用（合成中） |
|---|---|---|---|
| Fun-CosyVoice3-0.5B | 24 秒 | 11–25 秒 | **4.56 GB** |
| Qwen3-TTS-1.7B-Base | 5.8 秒 | 5.8 秒 | **5.55 GB**（长文本峰值顶到 6.0 GB） |

> **两个模型互斥**：6GB 卡装不下两个。切换时先卸对方再加载，
> 实测「Qwen → CosyVoice3」约 **70 秒**（卸载 + 冷读 9GB 权重）。
> 切之前想清楚，别频繁来回切。

> 首次偏慢是磁盘冷读 9 GB 权重；此后走系统文件缓存。加载一次后跨请求复用。
> CV3 占 4.56 GB，6 GB 卡还剩 1.5 GB 余量，跑满不溢出。
> 本机物理内存 16 GB，加载 9 GB 权重时建议关掉吃内存的程序（实测可用内存一度只剩 3.7 GB）。

### 合成速度（RTF = 耗时 / 音频时长，越小越快）

| 场景 | 文本 | 音频 | 耗时 | RTF |
|---|---|---|---|---|
| CV3 零样本（单句稳态） | 32 字 | 7.08 秒 | 5.97 秒 | **0.84** |
| CV3 零样本（多句稳态） | 78 字 → 3 句 | 14.24 秒 | 16.6 秒 | 1.17 |
| **Qwen3-TTS 内置音色** | 14 字 | 3.04 秒 | 8.2 秒 | **2.68** |
| **Qwen3-TTS 长文本** | 78 字 | 19.92 秒 | 55.1 秒 | **2.77** |
| CV3 零样本（进程内首次） | 78 字 | 14.24 秒 | 43.1 秒 | 3.03 |
| CV3 跨语种 | 英文 1 句 | 3.04 秒 | 3.83 秒 | 1.26 |
| CV1 预置音色 | 6 字 | 4.74 秒 | 5.5 秒 | 1.15 |
| CV3 流式（接口实测） | 27 字 | 6.28 秒 | 6.60 秒 | 1.05 |
| CV3 流式（界面实测） | 55 字 | 12.5 秒 | 16.4 秒 | 1.31 |

> **两个会让人以为"坏了"的正常现象：**
>
> 1. **进程内第一次合成特别慢**（上表 43 秒那行）。CUDA kernel 首次 JIT / cuDNN 算子选择
>    要额外花 25–30 秒，跑第二次就回到正常速度。所以别拿第一次的结果判断性能。
> 2. **文本越长 RTF 越差**。CosyVoice 内部按句切分，**每一句都要重新跑一次 prompt**，
>    单句 32 字 RTF 0.84，78 字拆成 3 句就变成 1.17。想快就拆短句分多次提交并复用音色缓存。

**流式首包延迟**（从发请求到收到第一块音频）：

| 场景 | 首包 | 整段完成 |
|---|---|---|
| 冷启动（含加载 9 GB 权重） | 25.5 秒 | 29.5 秒 |
| **热态** | **4.8 秒** | 6.6 秒 |

> 首包 4.8 秒不算快：CV3 的 `token_hop_len=25`，要先攒够 25 个 token 再跑 flow + hift 才吐出第一块。
> 短句场景（<10 秒音频）流式的收益有限；**长文本和批处理才是它的价值所在**——不用等几十秒才听到声音。

**关于 TF32**：默认**关闭**。开启能快约 30%（RTF 1.25 → 0.84），但它改变浮点数值，
采样出的 token 序列会与官方实现不同——**关闭时本引擎与 CosyVoice 官方原始调用
log-mel 相似度 1.0000、时长完全相同**（实测东北话 5.840s 对 5.840s）。
需要速度就设 `OPENTTS_TF32=1`。

| 配置 | RTF | 与官方一致性 |
|---|---|---|
| 默认（fp32） | 1.25 | **逐帧一致（1.0000）** |
| `OPENTTS_TF32=1` | 0.84 | 数值略变，听感无差异 |
| `OPENTTS_FP16=1` | 1.02 | 数值略变 |

> 流式比非流式慢是正常的：流式要按 25 token 的窗口增量解码 flow + hift，存在重叠计算。
> 换来的是**整段音频不用等全部生成完**（本机首包约 4.8 秒，见下表）。

### 权重下载

| 模型 | 体积 | ModelScope 耗时（35 MB/s） |
|---|---|---|
| Fun-CosyVoice3-0.5B | 9.08 GB | 328 秒 |
| CosyVoice2-0.5B | 5.23 GB | 211 秒 |
| CosyVoice-300M-SFT | 5.36 GB | 243 秒 |
| **合计** | **19.7 GB** | 约 13 分钟 |

> ⚠️ 这 19.7 GB 里有约 7 GB 是**用不到的可选文件**（`*.zip` 是 TorchScript JIT 版、`flow.decoder.estimator.fp32.onnx`
> 是 TensorRT 版、`*.batch.onnx` 是批量特征提取版、`llm.rl.pt` 是 RL 微调版）。本项目一律不加载它们。
> 磁盘紧张时可以删，见[已知限制](#已知限制)。

### 环境体积

| 目录 | 体积 |
|---|---|
| `env/` | 6.17 GB（torch 2.3 GB + CUDA 运行库 + 科学计算栈） |
| `models/` | 19.67 GB |
| `vendor/` | 3.4 MB |
| `hf-cache/` | 0（走 ModelScope，权重直接落 models/） |

---

## 目录结构

```
D:\OpenTTS\
├── env\                                    Python 3.10.22 环境（6.17 GB）
│   └── 已装：torch 2.3.1+cu121、fastapi、modelscope、onnxruntime、
│            openai-whisper、transformers 4.51.3、wetext、kaldifst
│
├── env-qwen\                               Python 3.12 环境（Qwen3-TTS 专用，约 5.4 GB）
│   └── 必须独立：qwen-tts 要 transformers 4.57.3，与上面的 4.51.3 冲突
│
├── qwen\                                   Qwen3-TTS 服务（独立进程，:8193）
│   ├── service.py                          /health /load /unload /tts
│   ├── requirements.txt
│   └── setup_env.cmd                       一次性建环境
│
├── models\                                 模型权重（13.29 GB）
│   ├── Fun-CosyVoice3-0.5B\                9.08 GB  克隆 / 跨语种 / 方言指令
│   ├── Qwen3-TTS-12Hz-1.7B-Base\            4.23 GB  3 秒克隆
│   ├── Qwen3-TTS-12Hz-1.7B-VoiceDesign\     4.23 GB  文字描述音色
│   └── finetuned\                          ← 你自己微调的权重放这里会被自动发现
│
├── vendor\CosyVoice\                       CosyVoice 源码（fetch_vendor.py 拉取）
│   └── third_party\Matcha-TTS\             子模块（flow/decoder 依赖）
│
├── webui\                                  桥接服务
│   ├── server.py                           FastAPI 主程序，29 个路由
│   ├── engine.py                           ★ 模型管理 + 合成（所有 CosyVoice 脏细节都在这）
│   ├── tn.py                               ★ 离线中英文本正则化
│   ├── pipeline.py                         合成编排 + 作品落盘
│   ├── jobs.py                             单卡串行任务队列
│   ├── audio.py                            读写/转码/重采样/波形
│   ├── store.py                            音色库与作品库（原子化 JSON）
│   ├── presets.py                          预置 instruct 清单
│   ├── config.py                           路径与环境变量
│   └── serve_frontend.py                   前端静态服务
│
├── frontend\                               创作台（零构建）
│   ├── index.html
│   ├── css\{theme,layout,components}.css
│   └── js\{api,util,player,stream,synth,voices,works,jobs,app}.js
│
├── data\                                   运行时数据（不进版本库）
│   ├── voices.json                         音色库索引
│   ├── voices\<id>\ref.wav                 参考音频
│   ├── spk2info\<model>.pt                 声纹特征缓存
│   ├── works.json                          作品库索引
│   └── works\<id>.wav                      合成产物
│
├── docs\API_CONTRACT.md                    前后端契约（改前端先读它）
├── requirements-win.txt                    Windows 依赖清单（与上游有差异，见文件头注释）
├── install_deps.cmd                        ★ 一键装依赖（只需一次）
├── fetch_vendor.py                         拉取 CosyVoice 源码
├── download_models.py                      下载权重
├── selftest.py                             核心链路自检（不经 HTTP）
├── api_selftest.py                         HTTP 接口自检（10 组用例）
├── launcher.py                             ★ 启动器
├── start_all.cmd                           ★ 一键启动（推荐入口）
├── start_api.cmd                           只起 API
├── start_frontend.cmd                      只起创作台
├── start_qwen.cmd                          只起 Qwen3-TTS 服务
└── README.md                               本文件
```

**发现模型的规则**：`models\` 或 `models\finetuned\` 下任何子目录，只要包含
`cosyvoice.yaml` / `cosyvoice2.yaml` / `cosyvoice3.yaml` 之一，就会被自动识别并出现在模型下拉里。
**往 `models\finetuned\你的名字\` 丢一份微调权重，重启服务就能选到，不用改代码。**

---

## 快速开始

### 首次部署（三步）

```powershell
# 1. 建环境（只需一次，约 2 分钟）
conda create -p D:\OpenTTS\env python=3.10 -y --solver classic

# 2. 装依赖（只需一次，约 15 分钟，含 2.3 GB torch）
双击 D:\OpenTTS\install_deps.cmd

# 3. 拉源码 + 下权重（约 15 分钟）
D:\OpenTTS\env\python.exe D:\OpenTTS\fetch_vendor.py
D:\OpenTTS\env\python.exe D:\OpenTTS\download_models.py
```

### 可选：再加 Qwen3-TTS（约 10 分钟，+9.6 GB）

```powershell
# 独立的 Python 3.12 环境（transformers 4.57.3，与 CosyVoice 的 4.51.3 冲突，必须隔离）
双击 D:\OpenTTS\qwen\setup_env.cmd

# 下权重（4.21 GB）
D:\OpenTTS\env\python.exe D:\OpenTTS\download_models.py qwen
```

装好后 `start_all.cmd` 会自动多起一个 Qwen 服务窗口（端口 8193），
创作台的模型下拉里就会出现 `Qwen3-TTS-1.7B-Base`。没装也不会报错，只是列表里少一项。

### 启动

双击 **`D:\OpenTTS\start_all.cmd`**

启动器会：
1. 体检依赖与模型是否齐全（缺什么直接说缺什么）
2. 检测 8189 / 3100 端口，已在跑的就跳过
3. 缺哪个起哪个（各自独立窗口，关窗口即停服务）
4. 轮询等待就绪，实时打印进度点
5. 汇总状态并自动打开浏览器

看到这样的输出就是好了：

```
------------------------------------------------------------
  API           [ OK ]  http://127.0.0.1:8189
                model_loaded=None（懒加载，首次合成时载入）
                GPU NVIDIA GeForce RTX 3060 Laptop GPU  1013/6143 MB
  创作台        [ OK ]  http://127.0.0.1:3100
------------------------------------------------------------
  关掉对应的控制台窗口即停止该服务。
```

> `model_loaded=None` 是正常的——模型懒加载，第一次合成时才进显存（约 10–25 秒）。

### 验证部署是否成功

```powershell
# 核心链路（加载→注册音色→合成→跨语种→指令→预置音色），约 2 分钟
D:\OpenTTS\env\python.exe D:\OpenTTS\selftest.py

# HTTP 接口（需先启动服务）
D:\OpenTTS\env\python.exe D:\OpenTTS\api_selftest.py
```

两个脚本都会逐项打 `[PASS]` / `[FAIL]`，失败时附修复提示。

---

## 用创作台

打开 `http://127.0.0.1:3100`。三个视图：

### 合成台

- **四种模式**按当前模型能力自动启用/置灰：
  | 模式 | 需要什么 | 干什么 |
  |---|---|---|
  | 零样本 | 参考音频 + 逐字文稿 | 克隆音色说新内容（**主力**） |
  | 跨语种 | 只要参考音频 | 中文音色说英文/日文/粤语，不必给文稿 |
  | 指令 | 参考音频 + 自然语言指令 | 「用四川话说」「非常开心地说」，控方言/情感/语速 |
  | 预置音色 | 选一个内置音色 | 仅 CosyVoice-300M-SFT 有，7 个 |
- 语速滑杆（0.5–2.0x，注意变速会关闭流式）、随机种子（同文本同种子可复现）
- **流式合成**：边生成边播（Web Audio 直接组装 PCM）。本机首包约 **4.8 秒**，短句收益有限，
  长文本才明显——但至少不用等整段几十秒才听到第一句
- **存入作品库**：勾上就自动归档

### 音色库

音色 = **一段参考音频 + 一次提取的声纹缓存**。上传或直接录音（5–10 秒最佳），之后合成直接选，不用再找素材。

- 支持 wav/mp3/flac/m4a/ogg（m4a 等靠内置 ffmpeg 转码）
- 硬限制：1.5–30 秒（CosyVoice 内部断言，超了会报错）
- 零样本模式**必须填参考文稿**，且要逐字照抄——文稿不准会直接影响韵律
- 声纹按模型家族隔离：CV3 的音色不能给 CV2 用，界面会挡住

### 说明页（内置文档）

导航第四项「说明」（`http://127.0.0.1:3100/help`）是一份**内置静态文档**，不依赖后端接口——
后端挂了也能打开查排障。

内容：能力矩阵、四种合成模式、音色来源、预置指令、LLM 助手、参数含义、
**两种接入方式**（OpenAI 兼容的 curl/Python/Node 示例 + 常见平台填法；自定义接口全表 + 逐行指令示例）、
响应头约定、注意事项、排障表。

### 作品库

每次合成（含批处理）都落盘成 `data\works\<id>.wav` + 一条带完整参数的记录：原文、模式、音色、语速、种子、
RTF、段数、120 点波形包络。可试听、下载、改名、删除、按标题搜索。

### 任务队列

长文本/台词本走队列：按行或按标点分段 → 逐段合成 → 插静音拼接 → 落盘成一条作品。
底部状态条显示 `运行中` 和待处理数，点开看每段进度、可取消。

> **并发恒为 1**。只有一块 GPU，串行的价值是「一次丢 N 段进去不用守着」，不是并行加速。

---

## 接第三方工具（OpenAI 协议）

任何 OpenAI SDK / 客户端都能直接接：

| 项 | 值 |
|---|---|
| Base URL | `http://127.0.0.1:8189/v1` |
| API Key | 随便填（服务端默认不校验；设了 `OPENTTS_API_KEY` 才校验） |
| 模型列表 | `/v1/models`（每个带 `"type": "audio"`） |

```powershell
$body = @{
  model  = "cosyvoice3"
  input  = "你好，这是通过 OpenAI 兼容接口合成的语音。"
  voice  = "演示音色·示例女声"     # 音色 id 或音色名，也可以用 CV1 的预置音色名
  response_format = "mp3"
  speed  = 1.0
} | ConvertTo-Json

Invoke-RestMethod -Uri "http://127.0.0.1:8189/v1/audio/speech" `
  -Method Post -ContentType "application/json" -Body $body -OutFile "out.mp3"
```

Python：

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8189/v1", api_key="local")
speech = client.audio.speech.create(
    model="cosyvoice3", voice="<音色id>", input="测试一句话。", response_format="wav"
)
open("out.wav", "wb").write(speech.content)
```

> `/v1/audio/transcriptions` 返回 501 —— 本服务只做合成，不做识别。需要 ASR 另配 SenseVoice / FunASR。

---

## 能力说明

### 三种克隆模式的区别

```
零样本  zero_shot     参考音频 + 文稿 → 语音 token 和声纹都用上，韵律最贴参考
跨语种  cross_lingual 只要参考音频     → 丢掉文稿信息，适合「听不懂的参考音频」或换语言
指令    instruct      参考音频 + 指令  → 在零样本基础上用语料控制方言/情感/语速
```

> 以上是 **CosyVoice3** 的三个模式。**Qwen3-TTS** 是另一套架构，模式语义不同：
> `Qwen3-TTS-1.7B-Base` 只有 `zero_shot`（上传参考音频克隆）和 `cross_lingual`，
> 且 `instruct` 是**普通一句话**（`用四川话说，语速慢一点。`），不能带 CV3 那套
> `You are a helpful assistant. …<|endofprompt|>` 包装。前端会自动按模型能力切换模式与控件。

### Qwen3-TTS 说明

| 项目 | 内容 |
|---|---|
| 变体 | **Base**（3 秒克隆）· **VoiceDesign**（文字描述音色）· CustomVoice（9 内置音色，可选） |
| 语言 | 10 种（中英日韩德法俄葡西意） |
| 显存 | 5.55 GB，长文本会顶满 6 GB |
| 速度 | RTF 2.5–3.9（比 CV3 慢 2–4 倍） |
| 不支持 | 流式、变速（前端会自动禁用这两个控件） |

**VoiceDesign：用一句话描述你要的声音**

不需要任何参考音频，把"想要什么样的声音"写成描述即可：

```
一位四十多岁的男性，声音低沉略带沙哑，语速偏慢，透着疲惫和无奈，像深夜电台主持人。
```

描述里可以同时写 **性别 / 年龄 / 音色质感 / 语速 / 情绪 / 口音 / 场景感**。
它也能写方言（`带点东北口音的年轻女性`），效果取决于模型对那种口音的理解——
和 CV3 的方言指令一样存在训练数据限制，**要稳定的方言仍然建议用「拿方言录音克隆」**。

**Base：用参考音频克隆**

1. 模型下拉选 `Qwen3-TTS-1.7B-Base`
2. 去音色库新建音色 → 上传参考音频（5–10 秒干声）+ **逐字文稿**
3. 合成时选这个音色

> Qwen 的克隆**不使用声纹缓存**：每次合成都会把参考音频和文稿原样交给模型，
> 所以"注册音色"对 Qwen 只是保存文件。好处是改动文稿立即生效；代价是每次多几百毫秒。

> 想恢复 9 个内置音色：`download_models.py qwen-customvoice`，重启后模型列表会多出一项。
在音色库用**这个模型**新建音色（上传参考音频 + 逐字文稿），之后照常选用即可。

> Qwen 的克隆**不使用声纹缓存**：每次合成都会把参考音频和文稿原样交给模型，
> 所以"注册音色"对 Qwen 只是保存文件，不会像 CosyVoice 那样预先提特征。
> 好处是改动文稿立即生效；代价是每次多几百毫秒。

### LLM 助手：AI 帮你写指令

不知道指令怎么写？配一个 **OpenAI 兼容**的 LLM，让它读正文、自动拟指令。

**配置**：合成台 → 指令区右上角「LLM 设置」→ 填接口地址 + 模型名（+ API Key）→ 测试连接

| 字段 | 例子 |
|---|---|
| 接口地址 | `https://api.deepseek.com/v1` · `http://127.0.0.1:11434/v1`（Ollama）· `http://127.0.0.1:1234/v1`（LM Studio） |
| 模型名 | `deepseek-chat` · `qwen2.5:7b` · `gpt-4o-mini` |
| API Key | 本地模型可留空 |

任何兼容 `/chat/completions` 的服务都能用，配置存在 `data/llm.json`（api_key 明文存本地、接口返回时打码）。

**用法**：填好正文 → 点「AI 写指令」→ 生成的指令会填进输入框，**可以继续手改**。

三个按钮分工：

| 按钮 | 作用 |
|---|---|
| **AI 写指令** | 读正文，生成一条最匹配的指令（或音色描述） |
| **润色** | 把输入框里已有的指令（手写的也行）改写得更好用 |
| **逐行写指令** | 台词本场景：按行拆开，**每行一条不同指令** |

它会按当前场景自动切换产物：

| 当前状态 | 生成什么 |
|---|---|
| 普通指令模式（CV3、Qwen 内置音色） | 情绪/语速/方言类指令，如 `语速放缓，语气低沉克制，带一点疲惫感` |
| Qwen + 文字描述 | 音色描述，如 `四十多岁的男性，声音低沉略带沙哑，语速平缓，深夜电台质感` |

> 生成后会**取消已选的预置**（否则预置会把 AI 写的内容顶掉），并把结果交给你继续编辑。

**逐行写指令（台词本 / 广播剧）**

正文每行一句台词 → 点「逐行写指令」→ 每行得到一条独立指令，在下方列表里**可逐条修改**（清空某行 = 该行用统一指令）。

- 提交时会自动把分段方式设为**按行切分**，保证指令与台词一一对应
- 行数与指令条数不一致会拒绝提交并提示，避免错位
- 一次最多 60 行；生成内容不写入 `instruct` 字段，而是随任务提交的 `line_instructs` 数组

### ⚠️ 方言是「发音指令」，不是「翻译指令」

这是最容易误解、也最容易以为"部署坏了"的一点。

`请用广东话表达` 只改变**发音方式**，**不会把普通话文本翻译成粤语**。给模型一句普通话：

```
正文：今天天气不错，我们下午去公园走一走
指令：请用广东话表达
```

得到的是「带粤语腔的普通话」，听起来就是"粤语不标准"。官方示例里之所以自然，是因为**正文本身就是粤语写的**：

```python
# CosyVoice 官方 example.py 里的粤语示例
inference_instruct2('好少咯，一般系放嗰啲国庆啊，中秋嗰啲可能会咯。',
                    'You are a helpful assistant. 请用广东话表达。<|endofprompt|>', prompt_wav)
```

用粤语字词书写（嘅 / 唔 / 咗 / 咁 / 哋 / 啲 / 睇 / 揾 / 下昼 / 生果）：

```
正文：今日天气几好，我哋下昼去公园行下，顺便买啲生果
指令：请用广东话表达
```

同一条指令下两种写法的差异（本机实测）：

| 写法 | 时长 | 频谱质心 |
|---|---|---|
| 普通话正文 + 粤语指令 | 6.56 秒 | 1475 Hz |
| 粤语正文 + 粤语指令 | 5.76 秒 | 1677 Hz |
| 粤语正文、无指令 | 5.00 秒 | 2923 Hz |

> 四川话、东北话等**官话区方言**不存在这个问题——书面语基本一致，给普通话文本 + 方言指令就能得到方言口音。
> 只有**粤语、闽南话**这类与普通话音系差距大的方言，必须换字词。界面上选中这类预设时也会提示。

**这不是本项目的 bug**：用 CosyVoice 官方原始调用（完全绕开本项目的封装）跑同样的输入，输出与本项目
**log-mel 相似度 1.0000、时长完全一致**（关闭 TF32 时。实测东北话 5.840s 对 5.840s）。

### ⚠️ 方言效果强弱是模型能力差异，且不均匀

17 种方言共用同一段代码、指令字符串与官方 `instruct_list` **逐字节一致**，
所以不同方言之间的效果差异**只可能来自模型本身**。

实际主观体验（多人试听一致）大致是：

| 档位 | 方言 | 表现 |
|---|---|---|
| 好 | 四川话 | 音调、节奏、用词都能听出川味 |
| 中 | 山东话、河南话 | 有明显口音，但部分句子仍接近普通话 |
| 弱 | 东北、粤语、上海、闽南、其余 | 需要正文用方言词才有效果，否则约等于普通话 |

这是**训练数据分布**导致的，官方 demo 是精挑的样本。想让方言更明显，有三个真实有效的杠杆：

**① 正文用方言词汇（最有效）**

模型只做"音系映射"，不会自己换词。用词越地道，触发越强：

| 方言 | 换成这些词 |
|---|---|
| 四川话 | 巴适、啥子、晓得、耍、摆龙门阵 |
| 东北话 | 嘎达、唠嗑、咋整、寻思、贼拉 |
| 河南话 | 中、弄啥嘞、恁、得劲儿 |
| 粤语 | 嘅、唔、咗、咁、哋、啲、睇、下昼、生果 |

**② 用"方言音色"代替方言指令（对弱方言最可靠）**

音色克隆会把参考音频的**口音**一起学过来。先用指令做一段满意的方言音频，
把它注册成音色（参考音频 = 那段方言、文稿 = 它说的内容），之后用这个音色念任何内容、
**完全不加指令**，口音照样在。相当于"一次性调好方言，长期复用"。

本机生成的示例：
```
data\selftest\dialect_voice_sc_ref.wav        用指令生成的四川话参考音频
data\selftest\dialect_voice_sc_new_text.wav   用该音色念全新内容（无任何指令）
data\selftest\dialect_voice_plain_same_text.wav  普通话音色念同一句（对照）
```

**③ 换种子多抽几次**

同一条指令不同 seed 的方言浓度会波动，抽 3–5 次挑最好的一条。

### LoRA / 微调：没有现成的 LoRA 生态

这是实话：HuggingFace 全站搜 `cosyvoice+lora` **只命中 1 个模型、0 下载**。CosyVoice 不像 Stable Diffusion
有成熟的 LoRA 分享生态。实际的"专属音色"三条路：

| 档位 | 做法 | 效果 | 建议 |
|---|---|---|---|
| T0 零样本 | 3–10 秒参考音频 | 官方最强项，说话人相似度 78.0 | ✅ 够用 |
| **T1 音色库** | 参考音频 + 声纹缓存落盘 | 与"训出来的专属音色"体感几乎一样，秒级调用 | ✅ **推荐** |
| T2 真微调 | 官方 `examples/libritts` 全参 / PEFT LoRA | 需几十小时数据；社区 LoRA 实测 2.16M 参数、epoch 12 最优，作者标注「不要直接上线」 | 需要时再说 |

**T2 的接口已经留好**：微调产出的权重丢进 `models\finetuned\<名字>\`（含 yaml）就能被自动发现并切换，
不需要改一行代码。

---

## 文本正则化（本项目的关键补丁）

**这是本项目与"直接 git clone 跑"最大的实质差别。**

CosyVoice 的中文文本规范化有两条官方路径，在 Windows 上**全断**：

| 路径 | 状态 | 原因 |
|---|---|---|
| `ttsfrd`（官方首选） | ❌ | 只发布 `cp310-cp310-linux_x86_64.whl` |
| `wetext` | ❌ | 运行时要从 ModelScope 拉 `pengzhendong/wetext` 的 `.fst` 资源，该仓库已私有（匿名 403/401） |
| `WeTextProcessing` + `pynini` | ❌ | `pynini` 全平台**没有 Windows 轮子**（只有 manylinux） |

而 CosyVoice 的 `frontend.py` 用**裸 `except:`** 包住了 wetext 初始化，失败后静默降级成
`text_frontend=''`。表面一切正常，实际后果是：

```
「今天气温30度，花了100块」 → 模型看到 "30" / "100" → 读成「三零」「一零零」
```

**解决办法**（`webui/tn.py`）：不需要改 CosyVoice 源码，也不用装 wetext 资源。它对
`zh_tn_model` / `en_tn_model` 的唯一要求是有一个 `.normalize()` 方法，所以模型加载后直接注入自己的实现：

```python
frontend.zh_tn_model = ChineseNormalizer()
frontend.en_tn_model = EnglishNormalizer()
frontend.text_frontend = 'wetext'   # 借用这个分支标记，规范化 + 分句都保留
```

> ⚠️ 注意不能改成把 `text_frontend=False` 传进推理——那样**分句也会被跳过**，长文本会整段塞进 LLM。

覆盖效果（实测）：

| 输入 | 输出 |
|---|---|
| 今天气温30度，我花了100块。 | 今天气温**三十**度，我花了**一百**块。 |
| 2026年12月5日发布，增长12.5%。 | **二零二六**年**十二月五日**发布，增长**百分之十二点五**。 |
| 会议在8:05开始，持续3-5小时。 | 会议在**八点零五分**开始，持续**三到五**小时。 |
| 电话是13800138000。 | 电话是**一三八零零一三八零零零**（长数字逐位读） |
| 1,000个用户，共10,000次访问。 | **一千**个用户，共**一万**次访问。 |
| 温度-5℃，速度80km/h。 | 温度**负五摄氏度**，速度**八十公里每小时**。 |
| There are 1234 users in 2026. | There are **one thousand two hundred and thirty-four** users in **twenty twenty-six**. |

---

## API 参考

完整契约见 [`docs/API_CONTRACT.md`](docs/API_CONTRACT.md)。速查：

### 自定义接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查：ok、loaded_model、gpu、queue |
| GET | `/api/system` | 路径、torch/python 版本、ffmpeg 是否可用 |
| GET | `/api/models` | 模型清单（含 capabilities、preset_spks、sample_rate） |
| POST | `/api/models/{id}/load` | 载入指定模型（卸载其它） |
| POST | `/api/models/unload` | 释放显存 |
| GET | `/api/voices` | 音色库列表 |
| POST | `/api/voices` | 注册音色（multipart：音频 + 文稿） |
| PATCH/DELETE | `/api/voices/{id}` | 改名 / 删除 |
| GET | `/api/voices/{id}/audio` | 参考音频原始字节 |
| POST | `/api/tts` | 一次性合成，返回 wav/mp3/flac/opus |
| POST | `/api/tts/stream` | 流式合成，返回**裸 s16le PCM** |
| POST | `/api/jobs` | 长文本/台词本入队 |
| GET | `/api/jobs` | 队列状态与进度 |
| POST | `/api/jobs/{id}/cancel` | 取消 |
| GET | `/api/works` | 作品库（分页 + 搜索） |
| GET | `/api/works/{id}/audio` | 作品音频（`?download=1` 触发下载） |
| GET | `/api/instruct/presets?family=` | 预置指令（CV2/CV3 措辞不同） |

### 流式接口为什么返回裸 PCM

```
响应头：X-Sample-Rate: 24000 · X-Channels: 1 · X-Format: s16le
```

WAV 头里的 RIFF/data 长度在流式场景无法预先知道，硬塞 `0xFFFFFFFF` 会被部分播放器拒绝。
裸 PCM + 头里告知采样率，前端用 Web Audio 直接组装 `AudioBuffer` 播放，**零解码开销、首块即出声**。

### 响应头约定

| 头 | 说明 |
|---|---|
| `X-Duration-Sec` / `X-Rtf` | 音频时长 / 实时率 |
| `X-Voice` | 音色名，**百分号编码**（HTTP 头只允许 latin-1，中文直接写会 500） |
| `X-Work-Id` | 归档后的作品 id |
| `X-Speed-Degraded` | `1` = 因 speed≠1 自动降级为非流式 |

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `OPENTTS_PORT` | `8189` | API 端口 |
| `OPENTTS_FRONTEND_PORT` | `3100` | 前端端口 |
| `OPENTTS_FP16` | 关 | 开 fp16（本机实测反而更慢，不建议） |
| `OPENTTS_TF32` | 开 | TF32 加速（RTF 1.25 → 0.84） |
| `OPENTTS_AUTO_SPLIT_CHARS` | `200` | 超过多少字建议走分段 |
| `OPENTTS_MAX_SEGMENT_CHARS` | `120` | 单段最大字数 |
| `OPENTTS_API_KEY` | 空 | 配了就校验 `Authorization: Bearer` |
| `OPENTTS_PRELOAD` | 空 | `1` = 启动时预加载第一个模型 |
| `OPENTTS_MODELS_DIR` | `models` | 权重目录（可迁到别的盘） |
| `OPENTTS_DATA_DIR` | `data` | 音色库/作品库目录 |

---

## 环境配置踩坑记录

这些是**实际踩过并已修掉**的，重装时按顺序看能省大半天。

### 1. setuptools ≥ 81 移除了 `pkg_resources`，openai-whisper 装不上

```
ModuleNotFoundError: No module named 'pkg_resources'
ERROR: Failed to build 'openai-whisper' when getting requirements to build wheel
```

pip 的隔离构建环境会自动拉最新 setuptools，而 whisper 的 `setup.py` 还在用 `pkg_resources`。
**解法**（`install_deps.cmd` 第 1、4 步已固化）：

```powershell
pip install "setuptools<81"
pip install openai-whisper==20231117 --no-build-isolation
```

> whisper 是硬依赖：`cosyvoice/cli/frontend.py` 顶层就 `import whisper`，用它的
> `log_mel_spectrogram` 提取语音 token。不能省。

### 2. 必须是 Python 3.10

`pyworld` 和 `kaldifst` 在 Windows 上只发布到 `cp310` 的轮子。用 3.11/3.12 会退化成源码编译，
大概率失败。**不要图新。**

### 3. 模型仓库里有一半是你不用的文件

`*.zip` 是 TorchScript JIT 版、`flow.decoder.estimator.fp32.onnx` 是 TensorRT 版、
`*.batch.onnx` 是批量特征提取版、`llm.rl.pt` 是 RL 微调版。本项目全部 `load_jit=False` / `load_trt=False`，
一律不加载。19.7 GB 里约 7 GB 属于这类，磁盘紧张时可以删。

### 4. CV2 / CV3 **没有**预置音色（网上很多说法是错的）

`frontend.py` 里 `spk2info.pt` 不存在时直接 `self.spk2info = {}`。CV2/CV3 的仓库里根本没有这个文件，
所以 `list_available_spks()` 返回空。**只有 CosyVoice-300M-SFT（CV1）带 7 个预置音色。**
界面上 CV2/CV3 不会出现「预置音色」选项，这是设计不是 bug。

### 5. CV3 会硬断言 `<|endofprompt|>` 存在

`cosyvoice/llm/llm.py:479`：

```python
assert 151646 in text, '<|endofprompt|> not detected in CosyVoice3 text or prompt_text, check your input!'
```

断言只检查"存在"，检查不出**位置错**——而位置错了不会报错，会**把指令原样念出来**。
两种场景的格式正好相反：

| 场景 | 正确格式 | EOP 位置 |
|---|---|---|
| 零样本的参考文稿 | `You are a helpful assistant.<\|endofprompt\|>` **+ 文稿** | 在前 |
| 跨语种正文 | `You are a helpful assistant.<\|endofprompt\|>` **+ 正文** | 在前 |
| **指令控制 instruct** | `You are a helpful assistant. ` **+ 指令 + `。<\|endofprompt\|>`** | **在后** |

本项目踩过这个坑：早期三个场景共用一个前缀函数，把自定义指令拼成
`You are a helpful assistant.<|endofprompt|>配音旁白，读这段句子`，
EOP 之后的内容被当成正文朗读，音频凭空长了 126%（3.96s → 8.96s）。
现在分成 `_ensure_cv3_prefix()`（文稿类）和 `_ensure_cv3_instruct()`（指令类）两个函数。

> **判断方法**：如果生成的音频里能听到你写的指令本身，就是 EOP 位置错了。

### 6. `inference_instruct2` 传了 `zero_shot_spk_id` 会让 instruct **静默失效**

```python
# frontend.py:209
def frontend_instruct2(self, tts_text, instruct_text, prompt_wav, resample_rate, zero_shot_spk_id):
    model_input = self.frontend_zero_shot(tts_text, instruct_text, prompt_wav, resample_rate, zero_shot_spk_id)
    #             ↑ zero_shot_spk_id 非空时，frontend_zero_shot 整个改用 spk2info（含原始文稿）
```

结果：**instruct 文本被丢弃，指令不生效，也不报错**。
所以 `engine.py` 里 instruct 模式强制走参考音频文件路径（`zero_shot_spk_id=""`），代价是每次多一次
声纹特征提取（约 0.2 秒）。

### 7. `speed != 1.0` 与 `stream=True` 互斥

`model.py:321`：`assert self.hift_cache_dict[uuid] is None, 'speed change only support non-stream inference mode'`
变速靠对 mel 做 `F.interpolate`，与流式缓存不兼容。`engine.py` 检测到两者同时出现会**自动降级为非流式**，
并通过响应头 `X-Speed-Degraded: 1` 告知前端。

### 8. `tempfile.mkstemp()` 的 fd 不关，Windows 上删不掉文件

```python
# ❌ 错误
tmp = Path(tempfile.mkstemp(suffix=".wav", dir=str(D))[1])
...
tmp.unlink()   # PermissionError: [WinError 32] 另一个程序正在使用此文件

# ✅ 正确
fd, name = tempfile.mkstemp(suffix=".wav", dir=str(D))
os.close(fd)
```

Linux 上不关 fd 也能 unlink，Windows 不行。上传参考音频的路径踩过这个。

### 9. HTTP 响应头不能放中文

响应头按 latin-1 编码，`X-Voice: 旁白·沉稳男声` 会在构造响应时抛 `UnicodeEncodeError`——
表现是「合成成功但请求 500」，很容易误判成模型问题。已改为百分号编码，前端 `decodeURIComponent` 还原。

### 10. 本机只有 PowerShell 5.1，**没有 pwsh**

OpenMOSS 那套的 `start_all.cmd` 会先 `where pwsh` 然后报错退出。所以本项目的启动逻辑用 **Python**
而非 `.cmd` / `.ps1` 实现，顺带规避另外两个经典坑：

- **坑：cmd 按 GBK 解析批处理**，UTF-8 中文注释会被当成命令执行，报一堆 `'xxx' 不是内部或外部命令`
- **坑：`set VAR=value && next` 会把尾随空格吃进变量**，导致 `ENOTFOUND 127.0.0.1 `

现在 `start_all.cmd` 只有 30 行纯 ASCII，只负责找到 `env\python.exe` 然后调 `launcher.py`。

### 11. GitHub 直连 `git clone` 会卡死，用 codeload zip

实测 `git clone --recursive` 十分钟只建了个空 `.git`，而 `codeload.github.com` 的 zip 走 CDN，
1.5 MB / 1.2 秒。`fetch_vendor.py` 因此用 zip 解压，顺带避免部署目录里留嵌套 `.git`。

```powershell
# 如果公司网络/代理环境需要
D:\OpenTTS\env\python.exe fetch_vendor.py --proxy http://127.0.0.1:7890
```

### 12. ModelScope 的 `snapshot_download` 会打印一行鉴权错误，可以忽略

```
modelscope - ERROR - Authentication token does not exist
```

这是匿名访问「查询分支详情」接口的提示，不影响实际下载（权重照样按 manifest 拉全）。别被它吓到。

### 13. fp16 收益很小；TF32 很快但会偏离官方输出，所以默认不开

实测这个 6GB 卡上：fp16 只快 18%（1.25 → 1.02），TF32 快 33%（1.25 → 0.84）。

但 TF32 会改变浮点数值，导致采样出的 token 序列与官方实现不同——
**关掉时本引擎与官方原始调用 log-mel 相似度 1.0000、时长完全相同**。
所以默认关闭（质量与可复现优先），要速度设 `OPENTTS_TF32=1`。

---

## 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `ModuleNotFoundError: pkg_resources` | setuptools 太新 | 见踩坑 1，重跑 `install_deps.cmd` |
| `torch.cuda.is_available()` 为 False | 装成了 CPU 版 torch | `pip install torch==2.3.1 --index-url https://download.pytorch.org/whl/cu121` |
| `assert 151646 in text` | CV3 缺 `<|endofprompt|>` | 走 `/api/tts` 而非直接调 CosyVoice；或用 `engine.synthesize` |
| 合成正常但数字读成「三零」 | 文本正则化没装上 | 看 `/health` 的 `tn` 字段应为 `builtin`；`webui/tn.py` 缺失会降级 |
| `WinError 32 另一个程序正在使用此文件` | mkstemp fd 未关 | 见踩坑 8，已修；确认没用旧版 `server.py` |
| 请求 500 但日志说合成成功 | 中文进了 HTTP 头 | 见踩坑 9，已修 |
| 页面白屏 / 什么都不发生 | 静态服务没起或 `.js` MIME 错 | `serve_frontend.py` 已强制 `text/javascript`；看 3100 窗口 |
| 前端「后端未启动」 | 8189 没起 | 看 API 窗口报错；或 `Invoke-RestMethod http://127.0.0.1:8189/health` |
| `os error 1455` 页面文件太小 | 虚拟内存不足 | 系统属性→高级→性能→虚拟内存，D 盘自定义 24576/24576，重启 |
| 音色注册失败「音频太长」 | 超过 30 秒 | CosyVoice 硬限制，剪短到 5–10 秒 |
| 零样本合成出来不像 | 参考音频质量 / 文稿不准 | 5–10 秒干声、无背景音乐；文稿必须逐字照抄 |
| 显存不够 / 想同时跑别的模型 | 4.6 GB 被占 | 顶栏「卸载模型」按钮，或 `POST /api/models/unload` |
| 首次合成等很久 | 懒加载 9 GB 权重 | 正常；或设 `OPENTTS_PRELOAD=1` 启动时预载 |

### 快速自检

```powershell
# 服务活着吗
Invoke-RestMethod http://127.0.0.1:8189/health

# 核心链路（不经 HTTP，最快定位模型问题）
D:\OpenTTS\env\python.exe D:\OpenTTS\selftest.py

# HTTP 接口（需服务在跑）
D:\OpenTTS\env\python.exe D:\OpenTTS\api_selftest.py

# 显存
nvidia-smi --query-gpu=memory.used,memory.total --format=csv

# 端口占用
Get-NetTCPConnection -LocalPort 8189,3100 -State Listen
```

---

## 已知限制

| 限制 | 说明 |
|---|---|
| **不做语音识别** | `/v1/audio/transcriptions` 返回 501。需要 ASR 另配 SenseVoice / FunASR |
| **Qwen3-TTS 不支持流式/变速** | 集成走非流式一次性返回，前端会自动禁用这两个控件 |
| **两模型不能同时驻留** | 6GB 卡限制，切换时自动互相卸载，Qwen→CV3 实测约 70 秒 |
| **Qwen3-TTS 长文本会顶满显存** | 峰值 6144MB，说明在吃共享内存；超长文本建议走任务队列分段 |
| **并发恒为 1** | 单卡物理限制，任务队列是批处理不是并行 |
| **队列不持久化** | 重启服务队列清空；已完成作品已落盘不受影响 |
| **流式不支持变速** | CosyVoice 内部限制，会自动降级为非流式 |
| **音色不跨模型家族** | CosyVoice3 的声纹不能给 Qwen3-TTS 用（前者是声纹缓存，后者每次都要参考音频） |
| **参考音频 1.5–30 秒** | 模型硬限制；超过 30 秒 `_extract_speech_token` 直接断言失败 |
| **零样本必须给文稿** | 且要逐字准确，否则韵律会跑偏（跨语种模式可免文稿） |
| **没有官方 LoRA 生态** | 见[能力说明](#lora--微调没有现成的-lora-生态) |
| **CosyVoice-300M-SFT 不能零样本克隆** | 实测直接报 `stft ... expected window size 1024, got 1920`。它是 SFT 专用模型，只能用那 7 个预置音色；要克隆请用 CV2/CV3。API 层已拦住并给出提示 |
| **19.7 GB 权重里约 7 GB 用不到** | 可选文件，可删；删后不影响本服务（但以后想上 TensorRT/JIT 需重下） |
| **流式 RTF 高于非流式** | 增量解码有重复计算，用首包延迟换总耗时 |

---

## 许可证与致谢

| 组件 | 许可证 |
|---|---|
| CosyVoice（代码与权重） | Apache-2.0 |
| Matcha-TTS | MIT |
| 本项目（`webui/`、`frontend/`、脚本） | MIT |
| 预置指令文本 | 源自 CosyVoice `cosyvoice/utils/common.py` |

**本项目仅用于个人本地使用。** 克隆他人音色、生成内容的使用需自行承担合规与法律责任。

- [CosyVoice](https://github.com/FunAudioLLM/CosyVoice) —— 阿里通义 FunAudioLLM
- [Fun-CosyVoice3-0.5B-2512](https://huggingface.co/FunAudioLLM/Fun-CosyVoice3-0.5B-2512)
- [CosyVoice2-0.5B](https://huggingface.co/FunAudioLLM/CosyVoice2-0.5B)
- [OpenMOSS-Work](https://github.com/MDDC0412/OpenMOSS-Work) —— 本项目的结构参照

---

*最后更新：2026-12-05*
