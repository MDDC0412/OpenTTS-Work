/* ==========================================================================
   OpenTTS 工作站 · app.js
   --------------------------------------------------------------------------
   入口只做装配：启动自检 → 全局状态 → 路由 → 顶栏模型切换 → 状态条。
   任何具体业务 UI 都在 views/* 里，这里不写视图细节。

   启动失败时的第一原则：不能白屏。gate 默认就是可见的，
   连接不上就把"怎么启动后端"写在脸上。
   ========================================================================== */

(function () {
  'use strict';

  // file:// 兜底脚本可能再载入一次本文件，这里做幂等保护
  if (window.__OTTS_APP_STARTED__) return;
  window.__OTTS_APP_STARTED__ = true;
  window.__OTTS_BOOTED__ = true;

  const O = window.OTTS;
  if (!O || !O.util || !O.api) return; // 依赖没齐（脚本顺序问题），直接放弃而不是抛错白屏
  const U = O.util;
  const api = O.api;

  const GATE_CMD = 'D:\\OpenTTS\\start_all.cmd';
  const ROUTES = {
    synth: { label: '合成台', subtitle: '长文本会自动分段批处理' },
    voices: { label: '音色库', subtitle: '参考音频一次提取，之后合成直接复用' },
    works: { label: '作品库', subtitle: '每次合成的原文与参数都留档，方便复现' },
    help: { label: '说明', subtitle: '功能用法、能力边界与第三方接入方式' }
  };

  /* ======================================================================
     全局状态
     ====================================================================== */

  const state = {
    models: [],
    modelId: '',
    model: null,
    voices: [],
    presets: [],
    presetsCompose: null,   // 多类别组合 instruct 的拼接规则（后端下发，别硬编码）
    health: null,
    system: null,
    // 合成台的草稿放在全局：切换视图回来不会丢已经输入的文本
    synth: {
      text: '',
      mode: 'zero_shot',
      voiceSource: 'library',
      voiceId: '',
      spkId: '',
      refText: '',
      tempFile: null,
      tempDuration: 0,
      instruct: '',
      // 预置指令是"隐式生效"的：只记 id，不写进 instruct 输入框
      presetIds: {},
    // Qwen3-TTS 在指令模式下二选一：'speaker'（内置音色）或 'design'（文字描述）
    qwenSource: 'speaker',
    // 选中的「描述模板」id（mode==='design' 的音色），用于高亮
    designVoiceId: '',
    // 台词本逐行指令（与正文的行一一对应；非空时队列按 line 切分）
    lineInstructs: [],
    // 换音：源音频（你自己的录音）与目标音色分开存
    vcSourceFile: null,
    vcSourceDuration: 0,
      presetFamily: '',
      speed: 1,
      seed: 0,
      stream: true,
      saveWork: true
    }
  };

  const bus = new EventTarget();
  O.bus = bus;

  let currentView = null;
  let jobs = null;
  let healthTimer = 0;
  let healthFails = 0;
  let switchingModel = false;

  const app = {
    state: state,
    api: api,
    bus: bus,
    jobs: null,
    getModel: function (id) {
      if (!id) return null;
      return state.models.find(function (m) {
        return m.id === id;
      }) || null;
    },
    currentModel: function () {
      return app.getModel(state.modelId);
    },
    voicesForFamily: function (family) {
      return (state.voices || []).filter(function (v) {
        return v.family === family;
      });
    },
    navigate: navigate,
    refreshVoices: refreshVoices,
    markModelLoaded: markModelLoaded
  };
  O.app = app;

  /* ======================================================================
     DOM 引用
     ====================================================================== */

  const gateEl = document.getElementById('boot-gate');
  const gateCard = document.getElementById('gate-card');
  const viewRoot = document.getElementById('view-root');
  const pageTitle = document.getElementById('page-title');
  const pageSub = document.getElementById('page-sub');
  const navEl = document.getElementById('nav');
  const modelSlot = document.getElementById('model-slot');
  const modelStateEl = document.getElementById('model-state');
  const unloadBtn = document.getElementById('btn-unload');

  const connDot = document.getElementById('conn-dot');
  const connText = document.getElementById('conn-text');
  const sysText = document.getElementById('sys-text');
  const gpuText = document.getElementById('gpu-text');
  const gpuMeter = document.getElementById('gpu-meter');

  /* ======================================================================
     启动引导页
     ====================================================================== */

  function gateBase(markIcon, isErr) {
    U.clear(gateCard);
    const mark = U.el('div', { class: 'gate__mark' + (isErr ? ' is-err' : '') }, markIcon);
    gateCard.appendChild(mark);
    return gateCard;
  }

  function gateLoading(message) {
    gateEl.hidden = false;
    const card = gateBase(U.icon('waveform', 22), false);
    card.appendChild(U.el('div', { class: 'gate__spin' }));
    card.appendChild(U.el('div', { class: 'gate__title', text: message || '正在连接本地服务' }));
    card.appendChild(
      U.el('div', {
        class: 'gate__text',
        text: '正在检测 ' + api.base() + ' 上的 OpenTTS 后端，请稍等。'
      })
    );
  }

  function gateError(err) {
    gateEl.hidden = false;
    const card = gateBase(U.icon('alert', 22), true);

    card.appendChild(U.el('div', { class: 'gate__title', text: '后端未启动' }));

    const detailText =
      (err && err.kind === 'timeout')
        ? '检测 ' + api.base() + ' 超时，后端进程可能卡住了。'
        : (err && err.message) || '无法连接本地服务。';

    card.appendChild(
      U.el('div', { class: 'gate__text' }, [
        U.el('div', { text: '这个页面需要本机的 OpenTTS 服务在运行。请双击下面这个脚本，等窗口里出现服务已启动的提示后，点「重试」。' }),
        U.el('div', { style: { marginTop: '6px', color: 'var(--tx-4)', fontSize: '11px' }, text: detailText })
      ])
    );

    // 自动重连：后端重启只要几秒，让用户反复手点「重试」太笨。
    // 每 3 秒自动试一次，最多 20 次（1 分钟），成功即自动进入，失败才让人介入。
    const autoLine = U.el('div', {
      class: 'gate__text',
      style: { marginTop: '8px', color: 'var(--tx-3)', fontSize: '11px' },
      text: '每 3 秒自动重试一次（还剩 20 次）…'
    });
    card.appendChild(autoLine);

    let autoLeft = 20;
    let autoTimer = 0;
    let autoBusy = false;   // 防止上一次 boot 还没结束又叠一次（健康检查超时 6 秒 > 3 秒间隔）
    const stopAuto = function () {
      if (autoTimer) clearInterval(autoTimer);
      autoTimer = 0;
    };
    const tickAuto = function () {
      if (gateEl.hidden) {
        stopAuto();
        return;
      }
      if (autoBusy) return;
      autoLeft -= 1;
      if (autoLeft <= 0) {
        stopAuto();
        autoLine.textContent = '自动重试已停止，请确认服务已启动后手动点「重试连接」。';
        return;
      }
      autoLine.textContent = '每 3 秒自动重试一次（还剩 ' + autoLeft + ' 次）…';
      autoBusy = true;
      boot({ isRetry: true }).then(function (okay) {
        autoBusy = false;
        if (okay) stopAuto();   // 成功会走 hideGate，这里兜一层
      });
    };
    autoTimer = setInterval(tickAuto, 3000);

    const cmd = U.el('div', { class: 'gate__cmd' }, [
      U.el('code', { text: GATE_CMD }),
      U.el('button', {
        class: 'btn btn--sm btn--ghost',
        type: 'button',
        title: '复制路径',
        on: {
          click: async function () {
            const ok = await U.copyText(GATE_CMD);
            U.toast(ok ? '路径已复制' : '复制失败，请手动选中', ok ? 'ok' : 'warn');
          }
        }
      }, [U.icon('copy', 13), U.el('span', { text: '复制' })])
    ]);
    card.appendChild(cmd);

    const actions = U.el('div', { class: 'gate__actions' });
    const retryBtn = U.el('button', { class: 'btn btn--primary', type: 'button' }, [
      U.icon('refresh', 14),
      U.el('span', { text: '重试连接' })
    ]);
    retryBtn.addEventListener('click', function () {
      U.setLoading(retryBtn, true);
      gateLoading('正在重试连接');
      setTimeout(function () {
        boot({ isRetry: true }).finally(function () {
          if (retryBtn.isConnected) U.setLoading(retryBtn, false);
        });
      }, 60);
    });
    actions.appendChild(retryBtn);

    actions.appendChild(
      U.el('button', {
        class: 'btn btn--ghost',
        type: 'button',
        text: '先看看界面',
        on: {
          click: function () {
            // 后端没起来也允许先看外壳：视图本身对空数据都有兜底
            hideGate();
          }
        }
      })
    );
    card.appendChild(actions);

    const details = U.el('details', { class: 'gate__details' }, [
      U.el('summary', { text: '技术细节' }),
      U.el('pre', {
        text:
          '基址：' + api.base() + '\n' +
          '页面：' + location.href + '\n' +
          '错误类型：' + ((err && err.kind) || '未知') + '\n' +
          '说明：' + ((err && err.message) || '—') + '\n' +
          (err && err.detail ? '附加：' + err.detail + '\n' : '') +
          '提示：若后端端口不是 8189，可在打开页面后于控制台执行\n' +
          '  window.__OPENTTS_API__ = "http://127.0.0.1:端口"; 然后刷新。'
      })
    ]);
    card.appendChild(details);
  }

  function hideGate() {
    gateEl.hidden = true;
  }

  /* ======================================================================
     数据加载
     ====================================================================== */

  async function refreshVoices(opts) {
    const o = opts || {};
    // 缺省=静默：api 层不 toast，失败时保留旧列表。注意下面的 catch 必须用
    // 同一个 silent 值，否则「静默拉取 + 非静默重抛」自相矛盾，错误提示会彻底消失。
    const silent = o.silent !== false;
    try {
      const data = await api.voices({ silent: silent });
      state.voices = (data && Array.isArray(data.items)) ? data.items : [];
      bus.dispatchEvent(new CustomEvent('voices:changed'));
      return state.voices;
    } catch (e) {
      if (!silent) throw e;
      return state.voices;
    }
  }

  let presetsSeq = 0;

  async function refreshPresets() {
    // 换模型时会连续触发多次，响应乱序落地会把旧 family 的预置写到新模型上
    const seq = ++presetsSeq;
    const family = state.model ? state.model.family : '';
    let nextPresets = [];
    let nextCompose = null;
    try {
      const data = await api.instructPresets(family, { silent: true });
      nextPresets = (data && Array.isArray(data.items)) ? data.items : [];
      nextCompose = (data && data.compose) ? data.compose : null;
    } catch (e) {
      // 预置指令拿不到不影响合成，只是少几个快捷标签
    }
    if (seq !== presetsSeq) return;   // 已被更新的请求取代
    state.presets = nextPresets;
    state.presetsCompose = nextCompose;
    bus.dispatchEvent(new CustomEvent('presets:changed'));
  }

  async function refreshSystem() {
    try {
      state.system = await api.system({ silent: true });
    } catch (e) {
      state.system = null;
    }
    renderSystemLine();
  }

  async function refreshHealth(opts) {
    const o = opts || {};
    try {
      const health = await api.health({ silent: true, timeout: 6000 });
      state.health = health;
      healthFails = 0;
      renderConnection(true);
      renderGpu();
      if (o.onRecover && typeof o.onRecover === 'function') o.onRecover();
      return health;
    } catch (e) {
      healthFails += 1;
      renderConnection(false);
      if (healthFails === 1 && o.warn) {
        U.toast('与后端的连接中断，正在重试…', 'warn');
      }
      return null;
    }
  }

  /* ======================================================================
     顶栏：模型下拉
     ====================================================================== */

  function applyModelSelection(id, opts) {
    const o = opts || {};
    const model = app.getModel(id);
    state.modelId = id || '';
    state.model = model || null;

    // 注意：这里**不要**再把选中模型标记成 loaded。
    // 惰性加载模式下，选中 ≠ 已加载；标记错了状态条就不会提示"首次合成时载入"。
    // 真正加载完成后由 markModelLoaded() 更新。

    renderModelSelect();
    renderModelState();

    // instruct 预置是分 family 的（CV2/CV3 措辞不同），换模型必须重拉
    refreshPresets();

    bus.dispatchEvent(new CustomEvent('model:changed', { detail: { id: state.modelId, silent: !!o.silent } }));
  }

  function renderModelSelect() {
    if (!modelSlot) return;
    U.clear(modelSlot);
    if (!state.models.length) {
      modelSlot.appendChild(U.el('span', { class: 'field__hint', text: '没有可用模型' }));
      return;
    }
    const select = U.el('select', {
      class: 'select',
      attrs: { 'aria-label': '选择模型' },
      disabled: switchingModel
    });
    state.models.forEach(function (m) {
      const label = (m.name || m.id) + (m.family ? ' · ' + U.familyLabel(m.family) : '');
      select.appendChild(U.el('option', { value: m.id, text: label }));
    });
    select.value = state.modelId || (state.models[0] && state.models[0].id) || '';

    select.addEventListener('change', function () {
      const next = select.value;
      if (!next || next === state.modelId) return;
      switchModel(next, select);
    });

    modelSlot.appendChild(
      U.el('div', { class: 'select-wrap' + (switchingModel ? ' is-loading' : '') }, [
        select,
        U.icon('chevron', 13)
      ])
    );
  }

  function renderModelState() {
    if (!modelStateEl) return;
    U.clear(modelStateEl);
    const model = app.currentModel();
    if (!model) {
      modelStateEl.appendChild(U.el('span', { text: '未选择模型' }));
      return;
    }
    if (switchingModel) {
      modelStateEl.appendChild(U.el('span', { class: 'u-warn', text: '载入中…' }));
      return;
    }
    const bits = [];
    if (model.sample_rate) bits.push(Math.round(model.sample_rate / 1000) + ' kHz');
    if (model.size_mb) bits.push(U.fmtBytes(model.size_mb * 1024 * 1024));
    if (model.supports_stream) bits.push('流式');
    if (model.note) bits.push(model.note);
    modelStateEl.appendChild(
      U.el('span', { text: bits.length ? bits.join(' · ') : '就绪', title: (model.name || model.id) + ' · ' + U.familyLabel(model.family) })
    );

    // 惰性加载：切换模型不再预载权重，所以这里明确告诉用户"还没加载"，并给一个手动预加载入口
    if (!model.loaded) {
      const hint = U.el('span', {
        class: 'u-dim',
        style: { marginLeft: '8px' },
        text: '未加载 · 首次合成时载入',
        title: '模型权重不在显存里。首次合成会自动加载，'
          + 'Qwen 变体之间约 7 秒，Qwen 与 CosyVoice 之间约 70 秒（6GB 显存装不下两个）。'
      });
      modelStateEl.appendChild(hint);
      const pre = U.el('button', {
        class: 'btn btn--quiet btn--sm',
        type: 'button',
        style: { marginLeft: '6px' },
        text: '预加载'
      });
      pre.addEventListener('click', function () {
        preloadModel(model.id, pre);
      });
      modelStateEl.appendChild(pre);
    }
  }

  /**
   * 本地把某个模型标记为已加载（合成成功后调用）。
   * 惰性加载模式下，模型列表里的 loaded 标记不会自动更新，这里就地修正，
   * 免得状态条一直显示「未加载」。
   */
  function markModelLoaded(id) {
    state.models = (state.models || []).map(function (m) {
      return Object.assign({}, m, { loaded: m.id === id });
    });
    const cur = state.model;
    if (cur && cur.id === id) {
      state.model = Object.assign({}, cur, { loaded: true });
    }
    renderModelState();
  }

  /**
   * 切换模型：**只切状态，不加载权重**。
   *
   * 之前这里是 await api.loadModel()，于是「只想看看另一个模型」也要等 6–70 秒
   * （Qwen 变体之间 ~7 秒，Qwen ↔ CosyVoice 要 70 秒，因为 6GB 卡装不下两个）。
   * 后端本来就在合成时按需加载（engine.require / _synthesize_qwen），
   * 所以这里不加载完全没问题：真正需要时再付代价，而且是「要出声」的那一次。
   *
   * 想提前加载的话，状态条上有「预加载」按钮（preloadModel）。
   */
  async function switchModel(id) {
    const m = app.getModel(id);
    applyModelSelection(id);   // 立刻生效：模型下拉、模式、音色过滤、预置指令都会跟着变
    U.toast(
      '已切换到 ' + (m ? m.name || id : id) + '（首次合成时自动加载）',
      'ok'
    );
  }

  /** 显式预加载：只有用户点状态条上的「预加载」时才走这条慢路径 */
  async function preloadModel(id, btn) {
    if (switchingModel) return;
    switchingModel = true;
    renderModelState();
    if (btn) U.setLoading(btn, true);
    try {
      const res = await api.loadModel(id, { silent: true });
      const sec = res && res.load_sec ? Number(res.load_sec).toFixed(1) : '—';
      U.toast('已载入 ' + (app.getModel(id) ? app.getModel(id).name || id : id) + '（' + sec + ' 秒）', 'ok');
      // 载入后刷新一次模型列表，让 loaded 标记变成 true
      try {
        const models = await api.models({ silent: true });
        state.models = (models && Array.isArray(models.items)) ? models.items : state.models;
      } catch (e) { /* 忽略 */ }
    } catch (e) {
      const msg = e && e.kind === 'timeout'
        ? '模型载入超时（600 秒）。显存不足或模型文件缺失时会一直卡住，请查看后端窗口的日志。'
        : (e && e.message) || '模型载入失败';
      U.toast(msg, 'err');
    } finally {
      switchingModel = false;
      if (btn && btn.isConnected) U.setLoading(btn, false);
      renderModelSelect();
      renderModelState();
    }
  }

  function pickInitialModel(models) {
    const list = models || [];
    const loaded = list.find(function (m) {
      return m.loaded;
    });
    if (loaded) return loaded;
    return list[0] || null;
  }

  /* ======================================================================
     状态条
     ====================================================================== */

  function renderConnection(ok) {
    if (connDot) {
      connDot.classList.remove('is-ok', 'is-bad', 'is-wait');
      connDot.classList.add(ok ? 'is-ok' : 'is-bad');
    }
    if (connText) {
      if (ok) {
        const ver = state.health && state.health.version ? ' v' + state.health.version : '';
        connText.textContent = '已连接 ' + api.base().replace(/^https?:\/\//, '') + ver;
        connText.title = api.base();
      } else {
        connText.textContent = '连接中断，重试中…';
        connText.title = '无法连接 ' + api.base();
      }
    }
  }

  function renderSystemLine() {
    if (!sysText) return;
    const s = state.system;
    if (!s) {
      sysText.textContent = '—';
      return;
    }
    const bits = [];
    if (s.device) bits.push(s.device);
    if (s.torch) bits.push('torch ' + s.torch);
    if (s.python) bits.push('py' + s.python);
    if (typeof s.ffmpeg === 'boolean') bits.push('ffmpeg ' + (s.ffmpeg ? '可用' : '缺失'));
    sysText.textContent = bits.join(' · ');
    sysText.title = '数据目录：' + (s.data_dir || '—') + '\n模型目录：' + (s.models_dir || '—');
  }

  function renderGpu() {
    if (!gpuText || !gpuMeter) return;
    const h = state.health;
    const gpu = h && h.gpu;
    if (!gpu) {
      gpuText.textContent = 'GPU —';
      gpuMeter.querySelector('i').style.width = '0%';
      return;
    }
    const total = Number(gpu.total_mb) || 0;
    const used = Number(gpu.used_mb) || 0;
    const ratio = total > 0 ? U.clamp(used / total, 0, 1) : 0;
    const shortName = String(gpu.name || 'GPU').replace(/^NVIDIA\s+(GeForce\s+)?/i, '');
    gpuText.textContent = total > 0
      ? shortName + ' · ' + (used / 1024).toFixed(1) + '/' + (total / 1024).toFixed(1) + ' GB'
      : shortName;
    gpuText.title = String(gpu.name || '') + '（已用 ' + used + ' MB / 共 ' + total + ' MB）';
    gpuMeter.querySelector('i').style.width = (ratio * 100).toFixed(1) + '%';
    gpuMeter.classList.toggle('is-hot', ratio > 0.9);
  }

  // 健康检查节奏：连上时 15 秒一次，断开时 3 秒一次。
  // 之前固定 15 秒且后台直接跳过，后端一重启（开发调试时很常见）用户就要盯着
  // "重试中…"最多等 15 秒，切回前台还要再等一个周期，观感像"卡死了"。
  const HEALTH_OK_MS = 15000;
  const HEALTH_FAIL_MS = 3000;

  function scheduleHealth(delay) {
    if (healthTimer) clearTimeout(healthTimer);
    healthTimer = setTimeout(function () {
      healthTimer = 0;
      if (document.hidden) {
        scheduleHealth(HEALTH_FAIL_MS);
        return;
      }
      refreshHealth({ warn: true }).then(function (h) {
        scheduleHealth(h ? HEALTH_OK_MS : HEALTH_FAIL_MS);
      });
    }, delay);
  }

  function onVisibilityChange() {
    if (!document.hidden) scheduleHealth(0);   // 切回前台立刻探一次
  }

  function startHealthLoop() {
    stopHealthLoop();
    scheduleHealth(HEALTH_OK_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  function stopHealthLoop() {
    if (healthTimer) clearTimeout(healthTimer);
    healthTimer = 0;
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }

  /* ======================================================================
     路由
     ====================================================================== */

  function parseRoute() {
    // 干净路径：/synth /voices /works /help —— 地址栏不再出现 #
    // 兼容旧的 #/xxx 链接（有人可能存了书签），遇到就转成正规路径。
    const hash = String(location.hash || '').replace(/^#\/?/, '').trim();
    if (hash) {
      const target = ROUTES[hash] ? hash : 'synth';
      try {
        history.replaceState({ route: target }, '', '/' + target);
      } catch (e) { /* file:// 下会抛，忽略 */ }
      return target;
    }
    let path = String(location.pathname || '/').replace(/^\/+|\/+$/g, '');
    // 直接访问 /index.html 时归一化成根路径
    path = path.replace(/\.html?$/i, '');
    if (!path) return 'synth';
    return ROUTES[path] ? path : 'synth';
  }

  function navigate(name) {
    if (!ROUTES[name]) return;
    if (parseRoute() === name) {
      // 同一路由重复点击：不重挂视图，但把滚动拉回顶部
      if (viewRoot) viewRoot.scrollTop = 0;
      return;
    }
    if (location.protocol === 'file:') {
      // file:// 下 pushState 受限，退回 hash
      location.hash = '#/' + name;
      return;
    }
    history.pushState({ route: name }, '', '/' + name);
    route();
  }

  /**
   * 挂载视图。
   *
   * `keepAlive: true` 的视图（目前只有合成台）不会在离开时销毁：
   * 只把它的根节点从 DOM 上摘下来缓存住，回来时原样挂回去。
   *
   * 为什么必须这样：合成一次要几十秒到几分钟，用户在等的时候会去翻作品库/音色库。
   * 之前这里无条件 destroy()，会把**进行中的请求、流式连接和结果**一起丢掉，
   * 回来只剩空白 —— 表现就是「任务丢了」。队列任务在后端进程里跑，不受影响，
   * 所以只有「直接合成」会丢。
   */
  const viewCache = {};      // route -> { node, view }
  let currentRoute = '';

  function mountView(name) {
    const view = O.views && O.views[name];

    // 1) 命中缓存的 keepAlive 视图：摘下来再挂回去，状态全保留
    if (view && view.keepAlive && viewCache[name]) {
      const cached = viewCache[name];
      U.clear(viewRoot);
      viewRoot.appendChild(cached.node);
      currentView = cached.view;
      currentRoute = name;
      applyRouteChrome(name);
      if (typeof cached.view.onShow === 'function') {
        try {
          cached.view.onShow();
        } catch (e) {
          /* 恢复失败不影响页面可用 */
        }
      }
      return;
    }

    // 2) 销毁上一个视图 —— 但如果它已经被缓存（keepAlive），不能销毁，
    //    否则切页就等于把进行中的合成干掉了
    const previousCached = currentRoute && viewCache[currentRoute];
    if (!previousCached && currentView && typeof currentView.destroy === 'function') {
      try {
        currentView.destroy();
      } catch (e) {
        /* 视图清理失败不能影响下一次挂载 */
      }
    }
    currentView = null;
    currentRoute = name;
    U.clear(viewRoot);

    applyRouteChrome(name);

    if (!view) {
      viewRoot.appendChild(U.el('div', { class: 'empty', style: { marginTop: '24px' } }, [
        U.el('div', { class: 'empty__title', text: '视图未加载' }),
        U.el('div', { class: 'empty__text', text: '模块 ' + name + '.js 没有正确载入，请检查控制台报错。' })
      ]));
      return;
    }

    try {
      currentView = view.mount(viewRoot, app) || null;
      if (view.keepAlive && currentView && currentView.node) {
        viewCache[name] = { node: currentView.node, view: currentView };
      }
    } catch (e) {
      viewRoot.appendChild(U.el('div', { class: 'banner banner--err', style: { marginTop: '16px' } }, [
        U.icon('alert', 14),
        U.el('div', {}, [
          U.el('div', { text: '「' + (ROUTES[name] || {}).label + '」渲染失败：' + ((e && e.message) || '未知错误') }),
          U.el('div', { style: { marginTop: '4px', opacity: '.7' }, text: '请打开开发者工具查看堆栈。' })
        ])
      ]));
    }
  }

  /** 标题、副标题、导航高亮、模型选择器的显隐（与视图内容无关，抽出来复用） */
  function applyRouteChrome(name) {
    const route = ROUTES[name];
    if (!route) return;
    if (pageTitle) pageTitle.textContent = route.label;
    if (pageSub) pageSub.textContent = route.subtitle;
    document.title = route.label + ' · OpenTTS 工作站';

    // 说明页是纯文档：把"选模型/显存/卸载"这些操作区藏起来，避免文档页还挂着合成控件
    const isHelp = name === 'help';
    [modelSlot, modelStateEl].forEach(function (el) {
      if (el) el.style.display = isHelp ? 'none' : '';
    });
    const unloadBtn = document.getElementById('btn-unload');
    if (unloadBtn) unloadBtn.style.display = isHelp ? 'none' : '';

    Array.prototype.forEach.call(navEl ? navEl.children : [], function (btn) {
      const active = btn.dataset && btn.dataset.route === name;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-current', active ? 'page' : 'false');
    });
  }

  function route() {
    mountView(parseRoute());
    if (viewRoot) viewRoot.scrollTop = 0;
  }

  /* ======================================================================
     启动
     ====================================================================== */

  async function boot(opts) {
    const o = opts || {};
    if (!o.isRetry) gateLoading('正在连接本地服务');

    // 1) 自检：/health + /api/models
    let health;
    try {
      health = await api.health({ silent: true, timeout: 6000 });
    } catch (e) {
      gateError(e);
      renderConnection(false);
      return false;
    }

    state.health = health;

    try {
      const models = await api.models({ silent: true });
      state.models = (models && Array.isArray(models.items)) ? models.items : [];
    } catch (e) {
      gateError(e);
      return false;
    }

    if (!state.models.length) {
      gateError({
        kind: 'http',
        message: '后端没有返回任何模型。请检查 models 目录，或查看后端窗口日志。'
      });
      return false;
    }

    // 2) 选定模型：优先已载入的，否则第一个
    const initial = pickInitialModel(state.models);
    state.modelId = initial.id;
    state.model = initial;
    // 注意：不要在这里把 initial 标成 loaded=true。后端 engine.models() 给的是
    // 真实载入状态，冷启动时是 false；一旦伪造，状态条就不会提示「首次合成时载入」，
    // 「预加载」入口也会被隐藏，用户会以为首次合成卡死。

    // 3) 隐藏 gate，加载辅助数据
    hideGate();
    renderModelSelect();
    renderModelState();
    renderConnection(true);
    renderGpu();
    renderSystemLine();

    // 关键：models 到手后立刻让已挂载的视图重新同步一次。
    // 启动时 route() 是在 boot 之前跑的（为了后端没起来也不白屏），
    // 那一次视图是在"模型列表为空"的状态下挂的 —— 模式会全被置灰。
    // 只靠结尾再 route() 不够稳：后面任何一个辅助请求抛错就会跳过去。
    bus.dispatchEvent(new CustomEvent('model:changed', {
      detail: { id: state.modelId, silent: true }
    }));

    // 辅助数据失败不能阻断启动（缺了预设/音色也不该停在半路）
    try {
      await Promise.all([
        refreshVoices({ silent: true }),
        refreshPresets(),
        refreshSystem()
      ]);
    } catch (e) {
      /* 单个辅助请求失败不影响主流程 */
    }

    renderSystemLine();

    // 4) 路由 + 队列控制器
    if (!jobs) {
      jobs = O.createJobsController({
        api: api,
        getModel: app.getModel,
        goWorks: function () {
          navigate('works');
        }
      });
      app.jobs = jobs;
    }
    jobs.start();

    if (!window.__OTTS_ROUTER_ON__) {
      window.__OTTS_ROUTER_ON__ = true;
      window.addEventListener('popstate', route);
      // file:// 或旧书签仍可能改 hash，两个都听着（parseRoute 内部会归一化）
      window.addEventListener('hashchange', route);
      Array.prototype.forEach.call(navEl ? navEl.children : [], function (btn) {
        btn.addEventListener('click', function () {
          navigate(btn.dataset.route);
        });
      });
    }

    route();
    startHealthLoop();

    // 队列里已经有任务时，状态条应立即反映
    jobs.refresh({ silent: true });

    if (o.isRetry) U.toast('已连接后端', 'ok');
    return true;   // 供自动重连流程判断是否已恢复
  }

  /* ======================================================================
     顶栏按钮
     ====================================================================== */

  if (unloadBtn) {
    unloadBtn.addEventListener('click', async function () {
      const model = app.currentModel();
      if (!model) {
        U.toast('还没有选择模型', 'warn');
        return;
      }
      const ok = await U.confirm({
        title: '卸载模型',
        message: '将释放 ' + (model.name || model.id) + ' 占用的显存。下次合成前需要重新载入（可能要十几秒）。',
        confirmText: '卸载'
      });
      if (!ok) return;
      U.setLoading(unloadBtn, true);
      try {
        await api.unloadModel({ silent: true });
        state.models = state.models.map(function (m) {
          return Object.assign({}, m, { loaded: false });
        });
        renderModelSelect();
        if (modelStateEl) {
          U.clear(modelStateEl);
          modelStateEl.appendChild(U.el('span', { class: 'u-dim', text: '显存已释放，切换模型可重新载入' }));
        }
        U.toast('已释放显存', 'ok');
      } catch (e) {
        U.toast((e && e.message) || '卸载失败', 'err');
      } finally {
        U.setLoading(unloadBtn, false);
      }
    });
  }

  // 页面重新可见时补一次状态刷新（配合轮询节流）
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    refreshHealth({ warn: false });
    if (jobs) jobs.refresh({ silent: true });
  });

  /* ======================================================================
     启动
     ====================================================================== */

  gateLoading('正在连接本地服务');

  // 先把默认视图挂上：即使后端没起来，gate 背后也是有内容的壳子，
  // 关掉引导页就能看到完整界面（所有视图对空数据都有兜底）。
  try {
    route();
  } catch (e) {
    /* 视图挂载失败不影响自检流程 */
  }

  boot().catch(function (e) {
    // 启动阶段任何未捕获异常都要变成可读的引导页，而不是空白
    gateError({ kind: 'boot', message: '启动时发生异常：' + ((e && e.message) || e) });
  });

  // 暴露给控制台排障用（不是调试残留：这是本地工具的排障入口）
  O.state = state;
})();
