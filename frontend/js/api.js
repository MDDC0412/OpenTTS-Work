/* ==========================================================================
   OpenTTS 工作站 · api.js
   --------------------------------------------------------------------------
   所有网络请求的唯一出口：统一 fetch、统一超时、统一错误 toast、统一基址。
   契约（docs/API_CONTRACT.md）是唯一事实来源，字段不在这里臆造。

   基址解析顺序（前后端分离，前端不假设自己被后端托管）：
     1) window.__OPENTTS_API__（手动覆盖，例如后端换端口；可在控制台随时改）
     2) http://127.0.0.1:8189（固定后端地址）

   页面必须由本机 http(s) 来源打开（127.0.0.1 / localhost / [::1]，端口任意）：
   后端 CORS 只放行这些来源，`file://` 双击打开（Origin: null）会被拒绝。

   刻意不再按"页面端口是否 8189"推断同源：本项目前后端是两个独立进程
   （前端固定 3100、后端固定 8189），前端被谁托管都只连 8189，行为才可预期。

   明确不使用的端点（契约第 7 节 OpenAI 兼容层）：
     GET  /v1/models、POST /v1/audio/speech、POST /v1/audio/transcriptions
     —— 这三条是给外部调用方（第三方客户端/SDK）用的兼容门面，
        本 SPA 是自家工作站，直接走 /api/* 才能拿到 X-Rtf、X-Work-Id 等诊断头。
   ========================================================================== */

(function () {
  'use strict';

  window.OTTS = window.OTTS || {};
  const O = window.OTTS;
  if (O.api) return;

  const U = O.util;

  const DEFAULT_BASE = 'http://127.0.0.1:8189';
  const TIMEOUT_DEFAULT = 180000; // 契约默认 180 秒
  const TIMEOUT_SYNTH = 600000;   // 合成/模型载入 600 秒
  const TIMEOUT_PROBE = 6000;     // 健康检查要快，不能拖住启动

  function stripSlash(s) {
    return String(s || '').replace(/\/+$/, '');
  }

  function baseUrl() {
    if (typeof window.__OPENTTS_API__ === 'string' && window.__OPENTTS_API__.trim()) {
      return stripSlash(window.__OPENTTS_API__.trim());
    }
    return DEFAULT_BASE;
  }

  /** 把契约里的相对路径（如 audio_url）补成绝对地址 */
  function url(path) {
    const p = String(path || '');
    if (!p) return '';
    if (/^(blob:|data:|https?:)/i.test(p)) return p;
    return baseUrl() + (p.charAt(0) === '/' ? p : '/' + p);
  }

  /* ======================================================================
     错误模型
     ====================================================================== */

  class ApiError extends Error {
    constructor(message, info) {
      super(message);
      this.name = 'ApiError';
      const i = info || {};
      this.code = i.code || '';
      this.status = i.status || 0;
      this.kind = i.kind || 'http'; // http | timeout | network | abort | parse
      this.detail = i.detail || '';
    }
  }

  const HTTP_HINT = {
    400: '请求参数有误',
    401: '未授权',
    403: '没有权限',
    404: '接口不存在（后端版本可能过旧）',
    409: '状态冲突，请刷新后重试',
    413: '内容太大，后端拒收',
    422: '参数校验失败',
    500: '后端内部错误，请查看服务端日志',
    501: '后端未实现该功能',
    502: '网关错误',
    503: '服务暂不可用',
    504: '后端处理超时'
  };

  /** 按契约解析 {ok:false,error:{code,message}}；解析不出来就用 HTTP 状态兜底 */
  async function readErrorBody(res) {
    let code = '';
    let message = '';
    let raw = '';
    try {
      raw = await res.text();
    } catch (e) {
      raw = '';
    }
    if (raw) {
      try {
        const data = JSON.parse(raw);
        if (data && data.error) {
          code = data.error.code || '';
          message = data.error.message || '';
        } else if (data && data.message) {
          message = data.message;
        }
      } catch (e) {
        // 不是 JSON（例如反向代理的 HTML 错误页），截一段塞进 detail
        message = '';
      }
    }
    if (!message) message = HTTP_HINT[res.status] || '请求失败';
    return { code: code, message: message, detail: raw.slice(0, 400) };
  }

  function report(err, silent) {
    if (!silent && err && err.kind !== 'abort') {
      U.toast(err.message, 'err');
    }
    return err;
  }

  /* ======================================================================
     核心请求
     ====================================================================== */

  function linkSignal(ctrl, external) {
    if (!external) return function () {};
    if (external.aborted) {
      ctrl.abort();
      return function () {};
    }
    const handler = function () {
      ctrl.abort();
    };
    external.addEventListener('abort', handler);
    return function () {
      external.removeEventListener('abort', handler);
    };
  }

  /**
   * call(path, opts)
   * opts: {method, body, headers, timeout, signal, silent, raw}
   * raw=true 时返回 Response（音频二进制用），否则返回解析后的 JSON。
   *
   * 为什么自己拼 AbortController 而不是 fetch 的 signal 直传：
   * 需要区分「超时」和「用户主动取消」，两者的提示语完全不同。
   */
  async function call(path, opts) {
    const o = opts || {};
    const timeout = o.timeout || TIMEOUT_DEFAULT;
    const ctrl = new AbortController();
    const unlink = linkSignal(ctrl, o.signal);
    let timedOut = false;

    const timer = setTimeout(function () {
      timedOut = true;
      ctrl.abort();
    }, timeout);

    let res;
    try {
      res = await fetch(baseUrl() + path, {
        method: o.method || 'GET',
        body: o.body,
        headers: o.headers,
        signal: ctrl.signal,
        mode: 'cors',
        cache: 'no-store',
        credentials: 'omit'
      });
    } catch (err) {
      clearTimeout(timer);
      unlink();
      // 用户主动取消：静默，不打扰
      if (o.signal && o.signal.aborted) {
        throw new ApiError('请求已取消', { kind: 'abort' });
      }
      if (timedOut) {
        const sec = Math.round(timeout / 1000);
        const msg =
          timeout >= TIMEOUT_SYNTH
            ? '合成超时（' + sec + ' 秒未返回）。模型可能正在换入显存，或文本过长，请查看后端日志。'
            : '请求超时（' + sec + ' 秒）：' + path;
        throw report(new ApiError(msg, { kind: 'timeout' }), o.silent);
      }
      const netMsg =
        '无法连接本地服务 ' + baseUrl() + '。请确认后端已启动（双击 D:\\OpenTTS\\start_all.cmd）。';
      throw report(new ApiError(netMsg, { kind: 'network', detail: String((err && err.message) || err) }), o.silent);
    }

    clearTimeout(timer);
    unlink();

    if (!res.ok) {
      const info = await readErrorBody(res);
      throw report(
        new ApiError(info.message, {
          kind: 'http',
          code: info.code,
          status: res.status,
          detail: info.detail
        }),
        o.silent
      );
    }

    if (o.raw) return res;

    // 204 / 空响应
    if (res.status === 204) return null;

    const text = await res.text();
    if (!text) return null;

    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw report(
        new ApiError('后端返回的内容不是合法 JSON（' + path + '）', {
          kind: 'parse',
          detail: text.slice(0, 200)
        }),
        o.silent
      );
    }

    // 契约保证 ok:false 一定带 4xx/5xx，这里再兜一层，防止后端写漏状态码
    if (data && data.ok === false) {
      const e = (data && data.error) || {};
      throw report(
        new ApiError(e.message || '请求失败', {
          kind: 'http',
          code: e.code || '',
          status: res.status
        }),
        o.silent
      );
    }

    return data;
  }

  /* ======================================================================
     1. 健康与系统
     ====================================================================== */

  const api = {
    ApiError: ApiError,

    base: baseUrl,
    url: url,

    health: function (opts) {
      return call('/health', Object.assign({ timeout: TIMEOUT_PROBE }, opts || {}));
    },

    system: function (opts) {
      return call('/api/system', opts);
    },

    /* --------------------------------------------------------------------
       2. 模型
       -------------------------------------------------------------------- */

    models: function (opts) {
      return call('/api/models', opts);
    },

    loadModel: function (id, opts) {
      return call('/api/models/' + encodeURIComponent(id) + '/load', Object.assign({
        method: 'POST',
        timeout: TIMEOUT_SYNTH
      }, opts || {}));
    },

    unloadModel: function (opts) {
      return call('/api/models/unload', Object.assign({ method: 'POST' }, opts || {}));
    },

    /* --------------------------------------------------------------------
       3. 音色库
       -------------------------------------------------------------------- */

    voices: function (opts) {
      return call('/api/voices', opts);
    },

    /**
     * 新建音色（multipart/form-data，字段名严格按契约）
     * fields: {name, model_id, mode, prompt_text, tags, note, file}
     */
    createVoice: function (fields, opts) {
      const f = fields || {};
      const fd = new FormData();
      fd.append('name', String(f.name || ''));
      fd.append('model_id', String(f.model_id || ''));
      fd.append('mode', String(f.mode || 'zero_shot'));
      if (f.prompt_text) fd.append('prompt_text', String(f.prompt_text));
      if (f.tags) fd.append('tags', String(f.tags));
      if (f.note) fd.append('note', String(f.note));
      if (f.file) fd.append('file', f.file, f.file.name || 'voice.wav');
      return call('/api/voices', Object.assign({ method: 'POST', body: fd }, opts || {}));
    },

    updateVoice: function (id, patch, opts) {
      return call('/api/voices/' + encodeURIComponent(id), Object.assign({
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch || {})
      }, opts || {}));
    },

    deleteVoice: function (id, opts) {
      return call('/api/voices/' + encodeURIComponent(id), Object.assign({ method: 'DELETE' }, opts || {}));
    },

    /**
     * 把一段已有作品「存为音色」。
     * 用途：VoiceDesign 用文字描述生成满意的声音后，用它在能克隆的模型下建一个可复用音色。
     * fields: {work_id, name, model_id, tags}
     */
    voiceFromWork: function (fields, opts) {
      return call('/api/voices/from-work', Object.assign({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields || {})
      }, opts || {}));
    },

    /* --------------------------------------------------------------------
       LLM 助手：根据正文生成 TTS 指令
       -------------------------------------------------------------------- */

    getLlm: function (opts) {
      return call('/api/llm', opts);
    },

    saveLlm: function (fields, opts) {
      return call('/api/llm', Object.assign({
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields || {})
      }, opts || {}));
    },

    testLlm: function (opts) {
      return call('/api/llm/test', Object.assign({ method: 'POST' }, opts || {}));
    },

    /** target: 'instruct'（情绪/语速指令）或 'design'（音色描述） */
    llmInstruct: function (fields, opts) {
      return call('/api/llm/instruct', Object.assign({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields || {})
      }, opts || {}));
    },

    /** 润色已有指令（手写的也行） */
    llmPolish: function (fields, opts) {
      return call('/api/llm/polish', Object.assign({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields || {})
      }, opts || {}));
    },

    /** 台词本：为每一行单独生成指令，返回 {items:[{text,instruct}]} */
    llmInstructBatch: function (fields, opts) {
      return call('/api/llm/instruct-batch', Object.assign({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields || {})
      }, opts || {}));
    },

    voiceAudioUrl: function (id) {
      return url('/api/voices/' + encodeURIComponent(id) + '/audio');
    },

    /* --------------------------------------------------------------------
       4. 合成
       -------------------------------------------------------------------- */

    /**
     * 一次性合成：POST /api/tts（multipart，payload 是 JSON 字符串）
     * 返回原始 Response，调用方自己读 blob 与 X-* 诊断头。
     */
    /**
     * Qwen 重铸：把一段音频交给 Qwen3-TTS「照着说一遍」。
     * 不是换音，是"参考引导的重新演绎"——质感是 Qwen 的，节奏会略漂。
     * file: Blob/File；fields: {text, title, save_work, rewrite_of}
     */
    rewrite: function (file, fields, opts) {
      const fd = new FormData();
      fd.append('payload', JSON.stringify(fields || {}));
      if (file) fd.append('file', file, file.name || 'rewrite.wav');
      return call('/api/rewrite', Object.assign({
        method: 'POST',
        body: fd,
        raw: true,
        timeout: TIMEOUT_SYNTH
      }, opts || {}));
    },

    tts: function (payload, promptFile, opts, sourceFile) {
      const fd = new FormData();
      fd.append('payload', JSON.stringify(payload || {}));
      if (promptFile) fd.append('prompt_wav', promptFile, promptFile.name || 'prompt.wav');
      // 换音（vc）：第二个上传是源音频（你自己的录音）
      if (sourceFile) fd.append('source_wav', sourceFile, sourceFile.name || 'source.wav');
      return call('/api/tts', Object.assign({
        method: 'POST',
        body: fd,
        raw: true,
        timeout: TIMEOUT_SYNTH
      }, opts || {}));
    },

    /**
     * 流式合成：POST /api/tts/stream
     * 同样返回原始 Response —— 由 stream.js 拿 response.body.getReader() 边收边播。
     * 注意：speed != 1.0 时后端会带 X-Speed-Degraded: 1（数据一次到齐），
     * 万一后端改成整段 wav，Content-Type 也会变，调用方必须判断。
     */
    ttsStream: function (payload, promptFile, opts) {
      const fd = new FormData();
      fd.append('payload', JSON.stringify(payload || {}));
      if (promptFile) fd.append('prompt_wav', promptFile, promptFile.name || 'prompt.wav');
      return call('/api/tts/stream', Object.assign({
        method: 'POST',
        body: fd,
        raw: true,
        timeout: TIMEOUT_SYNTH
      }, opts || {}));
    },

    createJob: function (payload, opts) {
      return call('/api/jobs', Object.assign({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {})
      }, opts || {}));
    },

    jobs: function (opts) {
      return call('/api/jobs', opts);
    },

    cancelJob: function (id, opts) {
      return call('/api/jobs/' + encodeURIComponent(id) + '/cancel', Object.assign({ method: 'POST' }, opts || {}));
    },

    deleteJob: function (id, opts) {
      return call('/api/jobs/' + encodeURIComponent(id), Object.assign({ method: 'DELETE' }, opts || {}));
    },

    /* --------------------------------------------------------------------
       5. 作品库
       -------------------------------------------------------------------- */

    works: function (params, opts) {
      const p = params || {};
      const qs = [];
      qs.push('limit=' + encodeURIComponent(p.limit == null ? 20 : p.limit));
      qs.push('offset=' + encodeURIComponent(p.offset == null ? 0 : p.offset));
      if (p.q) qs.push('q=' + encodeURIComponent(p.q));
      return call('/api/works?' + qs.join('&'), opts);
    },

    workAudioUrl: function (id, download) {
      const href = url('/api/works/' + encodeURIComponent(id) + '/audio');
      return download ? href + '?download=1' : href;
    },

    updateWork: function (id, patch, opts) {
      return call('/api/works/' + encodeURIComponent(id), Object.assign({
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch || {})
      }, opts || {}));
    },

    deleteWork: function (id, opts) {
      return call('/api/works/' + encodeURIComponent(id), Object.assign({ method: 'DELETE' }, opts || {}));
    },

    /* --------------------------------------------------------------------
       6. 预置 instruct
       -------------------------------------------------------------------- */

    /**
     * CV2 与 CV3 的 instruct 措辞不同，必须按 family 取，混用会跑偏。
     * 返回项比契约多了 category（方言/音量/语速/情感/风格），前端按它分组。
     */
    instructPresets: function (family, opts) {
      const qs = family ? '?family=' + encodeURIComponent(family) : '';
      return call('/api/instruct/presets' + qs, opts);
    }
  };

  O.api = api;
})();
