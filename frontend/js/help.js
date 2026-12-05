/* ==========================================================================
   OpenTTS 工作站 · help.js
   --------------------------------------------------------------------------
   说明页：功能用法、能力边界、第三方接入方式（OpenAI 协议 + 自定义接口）。

   这一页是纯静态文档，不调用接口（除了读一次 /api/system 显示版本/设备），
   所以后端挂了也能打开——出问题时正好用来查怎么排障。
   ========================================================================== */

(function () {
  'use strict';

  window.OTTS = window.OTTS || {};
  const O = window.OTTS;
  if (!O.views) O.views = {};
  if (O.views.help) return;

  const U = O.util;

  /* ---------------------------------------------------------------- 小工具 */

  function h2(text, id) {
    return U.el('h2', { class: 'doc__h', id: id || '', text: text });
  }

  function h3(text) {
    return U.el('h3', { class: 'doc__h3', text: text });
  }

  function p(text) {
    return U.el('p', { class: 'doc__p', text: text });
  }

  function hint(text) {
    return U.el('div', { class: 'doc__note', text: text });
  }

  function code(text) {
    const pre = U.el('pre', { class: 'doc__pre' });
    pre.appendChild(U.el('code', { text: text }));
    return pre;
  }

  function list(items) {
    const ul = U.el('ul', { class: 'doc__list' });
    items.forEach(function (it) {
      ul.appendChild(U.el('li', { text: it }));
    });
    return ul;
  }

  function table(headers, rows) {
    const t = U.el('table', { class: 'doc__table' });
    const thead = U.el('thead');
    const tr = U.el('tr');
    headers.forEach(function (h) {
      tr.appendChild(U.el('th', { text: h }));
    });
    thead.appendChild(tr);
    t.appendChild(thead);
    const tbody = U.el('tbody');
    rows.forEach(function (row) {
      const r = U.el('tr');
      row.forEach(function (cell) {
        r.appendChild(U.el('td', { text: String(cell) }));
      });
      tbody.appendChild(r);
    });
    t.appendChild(tbody);
    return t;
  }

  function apiBase() {
    try {
      return O.api && O.api.base ? O.api.base() : 'http://127.0.0.1:8189';
    } catch (e) {
      return 'http://127.0.0.1:8189';
    }
  }

  /* ---------------------------------------------------------------- 视图 */

  O.views.help = {
    title: '说明',
    subtitle: '功能用法、能力边界与第三方接入方式',

    mount: function (root, app) {
      const wrap = U.el('div', { class: 'view__inner doc' });
      root.appendChild(wrap);

      /* --- 概览 --- */
      const sys = (app.state && app.state.system) || {};
      wrap.appendChild(h2('这是什么'));
      wrap.appendChild(p(
        'OpenTTS 是一个本地语音合成工作站：把 Fun-CosyVoice3 与 Qwen3-TTS 装在你自己的机器上，'
        + '提供克隆、方言、情感控制、长文本批处理，并把结果做成作品库。'
        + '所有推理都在本机完成，文本与音频不出网（只有你用「AI 写指令」时才会把正文发给你的 LLM）。'
      ));
      wrap.appendChild(p(
        '对外提供两种接入方式：「OpenAI 兼容接口」（任何支持自定义 base_url 的客户端/平台都能接）'
        + '和本项目的「自定义 HTTP 接口」（能控制更多参数）。'
      ));

      const base = apiBase();
      wrap.appendChild(code(
        '# 接口地址（本机）\n' + base + '\n\n'
        + '# 前端\nhttp://127.0.0.1:3100\n\n'
        + (sys.cuda ? '# 设备\n' + (sys.gpu_name || 'CUDA') + ' · torch ' + (sys.torch || '?') + '\n' : '')
      ));

      /* --- 快速上手 --- */
      wrap.appendChild(h2('快速上手'));
      wrap.appendChild(list([
        '① 打开「合成台」，在顶部选模型（CosyVoice3 或 Qwen3-TTS）。',
        '② 正文框粘贴文本；长文本会自动分段，也可以用「加入任务队列」排队合成。',
        '③ 选音色：克隆类模型用「音色库」里你建过的音色；Qwen 可以直接选内置音色或写文字描述。',
        '④ 想要特定语气就填「自然语言指令」，点预置按钮或让「AI 写指令」帮你写。',
        '⑤ 合成结果会出现在右侧，可试听、下载，勾选「存入作品库」则自动归档。'
      ]));

      /* --- 能力矩阵 --- */
      wrap.appendChild(h2('模型能力对照'));
      wrap.appendChild(table(
        ['能力', 'CosyVoice3', 'Qwen3-TTS'],
        [
          ['3 秒克隆（上传参考音频）', '✅ 零样本 / 跨语种', '✅ 用 Base 变体'],
          ['内置音色（无需参考音频）', '—', '✅ 9 个（含四川话、北京话）'],
          ['文字描述生成音色', '—', '✅ 用 VoiceDesign 变体'],
          ['情绪 / 语速指令', '✅ 指令模式', '⚠️ 仅内置音色可用；克隆不支持'],
          ['18 种中文方言', '✅（受训练数据限制）', '⚠️ 仅描述/内置音色'],
          ['流式输出', '✅ 首块约 5 秒', '—'],
          ['变速（speed）', '✅', '—'],
          ['长文本分段', '✅ 自动', '✅ 自动（内部按 45 字再切，控显存）'],
          ['换音（保留表演、只换音色）', '✅ voice conversion', '— 无此接口'],
          ['重铸（拿去 Qwen 再演绎一遍）', '✅ 作为源', '✅ 执行方']
        ]
      ));
      wrap.appendChild(hint(
        'Qwen3-TTS 在界面上是一个模型条目，内部按你用到的功能自动切到 Base / VoiceDesign / CustomVoice 三个子变体。'
        + '切换子变体要重新加载权重（约 7 秒），但因为切换是惰性的，只有真正合成时才会等。'
      ));

      /* --- 创作台细节 --- */
      wrap.appendChild(h2('创作台说明'));

      wrap.appendChild(h3('四种合成模式'));
      wrap.appendChild(table(
        ['模式', '需要什么', '适合'],
        [
          ['零样本 zero_shot', '参考音频 + 逐字文稿', '复刻某个人/某种口音，韵律最贴'],
          ['跨语种 cross_lingual', '只要参考音频', '参考音频没有文稿，或要让音色说另一种语言'],
          ['指令 instruct', '参考音频（或内置音色）+ 指令', '在克隆或内置音色的基础上控制情绪/语速/方言'],
          ['预置 sft', '模型内置音色', 'Qwen 的 9 个内置音色，开箱即用'],
          ['换音 vc', '源音频（你的录音）+ 目标音色', '保留情绪/语速，只换音色；不走文字']
        ]
      ));

      wrap.appendChild(h3('音色来源'));
      wrap.appendChild(list([
        '音色库：上传一段参考音频 + 逐字文稿，之后每次合成直接选用（推荐）。',
        '临时参考音频：只用一次，不保存。',
        '内置音色：Qwen3-TTS 的 9 个声音，不需要参考音频。',
        '文字描述（Qwen）：写「四十多岁的男性，低沉沙哑」这类描述，从零生成声音。',
        '描述模板：把一段基础描述存成模板，之后选它 + 点情绪预置，做到「同一音色、不同情绪」（近似方案）。'
      ]));

      wrap.appendChild(h3('预置指令'));
      wrap.appendChild(p(
        '共 45 条，按方言 / 语言 / 情感 / 语速 / 音量 / 风格分类。点一下即生效，不会写进输入框：'
        + '同类互斥、跨类可组合（例如「方言 + 情感 + 语速」）；方言与外语互斥。'
        + '虚线边框表示这是「扩展措辞」，官方原文里没有这一句。'
      ));

      wrap.appendChild(h3('LLM 助手'));
      wrap.appendChild(p(
        '在「LLM 设置」里填任意 OpenAI 兼容的接口（OpenAI / DeepSeek / 通义 / Ollama / LM Studio / vLLM），'
        + '然后可以用三个按钮：AI 写指令（读正文生成一条）、润色（改写现有指令）、逐行写指令（台词本每行一条）。'
      ));
      wrap.appendChild(hint(
        '配置存在 data/llm.json。只有点这三个按钮时才会把正文发给你的 LLM，其余所有合成都在本机完成。'
      ));

      wrap.appendChild(h3('换音（voice conversion）'));
      wrap.appendChild(p(
        '想保留自己录音里的情绪、重音、停顿，只把音色换成别人的？用「换音」。'
        + '它不是重新合成，所以表演细节不会丢。'
      ));
      wrap.appendChild(list([
        '模型选 CosyVoice3 → 模式点「换音」',
        '「音色」选目标音色（想换成谁），「源音频」上传你自己的录音',
        '正文留空（换音不读文字）',
        '原理：源音频 → speech token（决定内容与韵律），目标音频 → mel + 说话人嵌入（决定音色）'
      ]));
      wrap.appendChild(hint(
        'Qwen3-TTS 没有换音接口（它的 clone 输入是文本，音频只当音色参考），所以换音只能用 CosyVoice3。'
      ));

      wrap.appendChild(h3('Qwen 重铸'));
      wrap.appendChild(p(
        'Qwen3-TTS 的质感更好但没有换音。折中办法是在结果面板点「Qwen 重铸」：'
        + '把这段音频当 Qwen 的参考音频、正文与参考文稿用同一句，让它**照着重说一遍**。'
      ));
      wrap.appendChild(list([
        '优点：质感变成 Qwen 的',
        '代价：不是真换音，节奏会漂 5%~9%，语气会略衰减，越长越明显',
        '要求：正文框里的文本必须与音频逐字一致（重铸靠它和参考对齐）',
        '已重铸过的结果不会再显示该按钮（重复重铸会逐次失真）'
      ]));

      wrap.appendChild(h3('参数'));
      wrap.appendChild(table(
        ['参数', '含义', '备注'],
        [
          ['语速 speed', '输出语速倍率', 'CosyVoice 上 ≠1 时不能流式（会自动降级）'],
          ['种子 seed', '随机种子，0 = 每次不同', '固定种子 + 相同文本/音色可复现'],
          ['流式', '边生成边播放', '首块约 5 秒出声，长文本收益明显'],
          ['存入作品库', '合成后自动归档', '作品库里能看原文与参数，方便复现']
        ]
      ));

      /* --- 第三方接入 --- */
      wrap.appendChild(h2('接入方式一：OpenAI 兼容（推荐）'));
      wrap.appendChild(p(
        '任何能自定义 base_url 的客户端或平台都能直接接。把 base_url 指到本服务、model 填模型 id 即可。'
      ));

      wrap.appendChild(table(
        ['接口', '方法', '说明'],
        [
          ['/v1/models', 'GET', '列出可用模型（字段 id 就是 model 参数要填的值）'],
          ['/v1/audio/speech', 'POST', '合成语音，返回音频二进制'],
          ['/v1/audio/voices', 'GET', '列出可用音色（可选 ?model=xxx 过滤）'],
          ['/v1/audio/transcriptions', 'POST', '未实现，返回 501（本项目不做语音识别）']
        ]
      ));

      wrap.appendChild(h3('curl 示例'));
      wrap.appendChild(code(
        'curl -X POST ' + base + '/v1/audio/speech \\\n'
        + '  -H "Content-Type: application/json" \\\n'
        + '  -d \'{\n'
        + '    "model": "cosyvoice3",\n'
        + '    "input": "今天天气不错，我们下午去公园走一走。",\n'
        + '    "voice": "龙颜",\n'
        + '    "speed": 1.0\n'
        + '  }\' \\\n'
        + '  --output out.wav'
      ));

      wrap.appendChild(h3('可选的请求字段'));
      wrap.appendChild(table(
        ['字段', '说明'],
        [
          ['model', '模型 id，见 /v1/models'],
          ['input', '要合成的文本（必填）'],
          ['voice', '音色 id、音色名，或内置音色名（不传则用该模型第一个可用音色）'],
          ['speed', '语速倍率，默认 1.0'],
          ['response_format', 'wav（默认）/ pcm / mp3 / aac'],
          ['instruct', '自然语言指令（填了会自动走 instruct 模式）'],
          ['prompt_text', '零样本克隆时的参考文稿'],
          ['mode', '显式指定 zero_shot / cross_lingual / instruct / sft，不填会自动推断'],
          ['seed', '随机种子，默认 0']
        ]
      ));

      wrap.appendChild(h3('Python（官方 openai SDK）'));
      wrap.appendChild(code(
        'from openai import OpenAI\n\n'
        + 'client = OpenAI(base_url="' + base + '/v1", api_key="not-needed")\n\n'
        + 'with client.audio.speech.with_streaming_response.create(\n'
        + '    model="cosyvoice3",\n'
        + '    voice="龙颜",\n'
        + '    input="今天天气不错，我们下午去公园走一走。",\n'
        + ') as resp:\n'
        + '    resp.stream_to_file("out.wav")'
      ));

      wrap.appendChild(h3('Node / 浏览器'));
      wrap.appendChild(code(
        'const res = await fetch("' + base + '/v1/audio/speech", {\n'
        + '  method: "POST",\n'
        + '  headers: { "Content-Type": "application/json" },\n'
        + '  body: JSON.stringify({\n'
        + '    model: "cosyvoice3",\n'
        + '    input: "今天天气不错。",\n'
        + '    voice: "龙颜"\n'
        + '  })\n'
        + '});\n'
        + 'const blob = await res.blob();  // audio/wav'
      ));

      wrap.appendChild(h3('常见平台怎么填'));
      wrap.appendChild(table(
        ['平台', '填法'],
        [
          ['Chatbox / NextChat / LobeChat 等 TTS 插件', '接口地址填 ' + base + '/v1；模型名填 cosyvoice3 或 qwen3-tts；音色填音色名'],
          ['Open WebUI', '设置 → 音频 → OpenAI TTS：Base URL 填 ' + base + '/v1，API Key 随意填，模型填 cosyvoice3'],
          ['SillyTavern', 'TTS → OpenAI：勾选「使用自定义端点」，URL 填 ' + base + '/v1/audio/speech，语音填音色名'],
          ['Dify / Coze 等（HTTP 节点）', 'POST ' + base + '/v1/audio/speech，body 用上面 curl 里的 JSON，把返回体当二进制存文件'],
          ['自建后端', '直接调上面的接口；需要更多控制用下一节的自定义接口']
        ]
      ));

      /* --- 自定义接口 --- */
      wrap.appendChild(h2('接入方式二：自定义接口'));
      wrap.appendChild(p(
        '需要控制分段、指令、逐行台词、任务队列这些能力时用这一组。'
        + '它比 OpenAI 协议多了 instruct / line_instructs / split 等字段。'
      ));
      wrap.appendChild(table(
        ['接口', '方法', '用途'],
        [
          ['/api/tts', 'POST', '单次合成，multipart（payload 字段是 JSON 字符串，可选 file 上传参考音频）'],
          ['/api/tts/stream', 'POST', '流式合成，返回裸 PCM（s16le），采样率看 X-Sample-Rate 头'],
          ['/api/jobs', 'POST', '提交分段批处理任务，返回 job_id'],
          ['/api/jobs?limit=', 'GET', '任务列表与进度'],
          ['/api/voices', 'GET/POST', '音色列表 / 注册音色（mode=design 可建「描述模板」）'],
          ['/api/voices/from-work', 'POST', '把某个作品存成音色（一键复用）'],
          ['/api/works', 'GET', '作品列表（含原文与参数）'],
          ['/api/models', 'GET', '模型列表（含能力、内置音色）'],
          ['/api/models/{id}/load', 'POST', '预加载模型'],
          ['/api/llm/*', 'POST', 'LLM 助手：instruct / polish / instruct-batch'],
          ['/api/system', 'GET', '设备与依赖自检'],
          ['/health', 'GET', '健康检查（含显存）']
        ]
      ));

      wrap.appendChild(h3('/api/tts 示例'));
      wrap.appendChild(code(
        'import json, requests\n\n'
        + 'payload = {\n'
        + '    "model_id": "cosyvoice3",\n'
        + '    "text": "今天天气不错，我们下午去公园走一走。",\n'
        + '    "mode": "instruct",\n'
        + '    "voice_id": "你的音色id",\n'
        + '    "instruct": "请非常轻松愉快地说一句话。",\n'
        + '    "speed": 1.0,\n'
        + '    "seed": 0,\n'
        + '    "save_work": True,\n'
        + '}\n\n'
        + 'r = requests.post(\n'
        + '    "' + base + '/api/tts",\n'
        + '    files={"payload": (None, json.dumps(payload, ensure_ascii=False))},\n'
        + '    timeout=900,\n'
        + ')\n'
        + 'open("out.wav", "wb").write(r.content)\n'
        + 'print(r.status_code, r.headers.get("X-Duration-Sec"), r.headers.get("X-Rtf"))'
      ));

      wrap.appendChild(h3('台词本：逐行指令'));
      wrap.appendChild(p(
        '给 line_instructs 传一个数组，与按行切分后的段落一一对应；空字符串表示该行用统一指令。'
        + '提交任务时把 split 设为 "line"。'
      ));
      wrap.appendChild(code(
        'spec = {\n'
        + '  "model_id": "qwen3-tts",\n'
        + '  "text": "第一句台词。\\n第二句台词。\\n第三句台词。",\n'
        + '  "mode": "instruct",\n'
        + '  "instruct": "默认语气",\n'
        + '  "line_instructs": ["语速飞快", "", "语速极慢"],\n'
        + '  "split": "line",\n'
        + '  "save_work": True\n'
        + '}\n'
        + 'requests.post("' + base + '/api/jobs", json=spec)'
      ));

      wrap.appendChild(h3('响应头约定'));
      wrap.appendChild(table(
        ['响应头', '含义'],
        [
          ['X-Duration-Sec', '音频时长（秒）'],
          ['X-Rtf', '实时率 = 合成耗时 / 音频时长'],
          ['X-Sample-Rate', '流式接口的 PCM 采样率'],
          ['X-Voice', '实际使用的音色（URL 编码，因为头里不能放中文）'],
          ['X-Work-Id', '本次归档的作品 id（勾了存作品时才返回）'],
          ['X-Speed-Degraded', '为 1 表示因流式限制自动忽略了 speed']
        ]
      ));

      /* --- 注意事项 --- */
      wrap.appendChild(h2('注意事项'));
      wrap.appendChild(list([
        '参考音频 1.5–30 秒：超过 30 秒模型会直接断言失败，建议 5–10 秒干声。',
        '零样本克隆必须给逐字准确的参考文稿，否则韵律会跑偏。',
        '并发恒为 1：单卡物理限制。任务队列是批处理，不是并行。',
        '6GB 显存装不下两个模型：切到 Qwen 会卸 CosyVoice，反之亦然（Qwen→CV3 约 70 秒）。',
        'Qwen3-TTS 不支持流式与变速，界面会自动禁用这两项。',
        '方言是「发音指令」不是「翻译」：要粤语就得用粤语字词写正文，否则得到的是「带粤语腔的普通话」。',
        '想做「固定音色 + 可变情绪」：用 CosyVoice3 的指令模式（参考音频 + 指令），'
          + 'Qwen 的克隆不支持指令。'
      ]));

      wrap.appendChild(h2('排障'));
      wrap.appendChild(table(
        ['现象', '处理'],
        [
          ['右下角显示「与后端连接中断」', '确认 API 窗口没关；看 http://127.0.0.1:8189/health'],
          ['模型列表是空的', 'models/ 目录下没有含 cosyvoice3.yaml / config.json 的子目录'],
          ['合成很慢/卡住', '首次合成要加载权重（CV3 约 25 秒，Qwen 约 6 秒），看窗口日志'],
          ['显存不足报错', '点「卸载模型」，或关掉其它占显存的程序'],
          ['中文显示成乱码', '用 UTF-8 保存脚本；cmd 窗口需要 chcp 65001']
        ]
      ));

      wrap.appendChild(hint(
        '这一页是静态文档，不依赖后端接口；后端异常时也能打开查排障步骤。'
      ));
    }
  };
})();
