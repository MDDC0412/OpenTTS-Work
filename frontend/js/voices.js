/* ==========================================================================
   OpenTTS 工作站 · voices.js
   --------------------------------------------------------------------------
   音色库视图 + 新建音色抽屉（上传 / 录音）。

   两个取舍值得说明：
   1) 契约里 /api/voices 不返回波形数据，卡片上的缩略图只能靠"取回参考音频
      自己解码"。20 张卡同时解码会卡，所以用 IntersectionObserver 只解可见的，
      并且并发限制在 2，结果按 id 缓存，切换视图回来不重复解码。
   2) 录音走 MediaRecorder（Chromium 只给 webm/opus），后端不吃 webm，
      所以必须本机解码再重编码成 16bit PCM WAV —— 见 util.audioBufferToWav。
   ========================================================================== */

(function () {
  'use strict';

  window.OTTS = window.OTTS || {};
  const O = window.OTTS;
  if (!O.views) O.views = {};
  if (O.views.voices) return;

  const U = O.util;

  /** 音色 id → 峰值数组（120 点），跨视图共享，避免来回切换重复解码 */
  const peaksCache = new Map();

  const AUDIO_ACCEPT = '.wav,.mp3,.flac,.m4a,audio/wav,audio/mpeg,audio/flac,audio/mp4,audio/x-m4a';
  const MIN_SEC = 1.5;
  const MAX_SEC = 30;

  function pickRecorderMime() {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
    for (const m of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(m)) return m;
      } catch (e) {
        /* 某些实现 isTypeSupported 会抛 */
      }
    }
    return '';
  }

  function isVoiceModeSupported(model, mode) {
    if (!model) return false;
    const caps = U.capabilitiesOf(model);
    if (mode === 'sft') return caps.indexOf('sft') !== -1;
    return caps.indexOf(mode) !== -1;
  }

  /**
   * 音色可用的写入模式。
   *
   * 契约（docs/API_CONTRACT.md）里 POST /api/voices 支持 zero_shot / cross_lingual；
   * sft 是合成模式，后端对「注册 sft 音色」直接 400（预置音色不需要注册）。
   * 所以这里不能把 sft 列出来，否则 CosyVoice-300M-SFT 这类只有 sft 能力的模型
   * 会让整个「新建音色」抽屉只有一个必然失败的模式。
   */
  function voiceModes(model) {
    const order = ['zero_shot', 'cross_lingual'];
    return order.filter(function (m) {
      return isVoiceModeSupported(model, m);
    });
  }

  /* ======================================================================
     视图
     ====================================================================== */

  O.views.voices = {
    title: '音色库',
    subtitle: '参考音频一次提取，之后合成直接复用',

    mount: function (root, app) {
      const state = app.state;
      const container = U.el('div', { class: 'view__inner' });
      root.appendChild(container);

      let destroyed = false;
      let observer = null;
      let previewAudio = null;     // 试听用的共享 <audio>
      let previewVoiceId = '';
      let activeDrawer = null;
      const decodeQueue = [];
      let decoding = 0;
      const MAX_DECODE = 2;
      const cleanups = [];
      const cardRefs = new Map();

      /* --- 试听 ------------------------------------------------------- */

      function stopPreview() {
        if (previewAudio) {
          previewAudio.pause();
          previewAudio.removeAttribute('src');
          try {
            previewAudio.load();
          } catch (e) {
            /* ignore */
          }
        }
        previewVoiceId = '';
        syncPreviewIcons();
      }

      function syncPreviewIcons() {
        cardRefs.forEach(function (ref, id) {
          const playing = id === previewVoiceId;
          U.clear(ref.playBtn);
          ref.playBtn.appendChild(U.icon(playing ? 'pause' : 'speaker', 14));
          ref.playBtn.classList.toggle('is-active', playing);
          ref.playBtn.title = playing ? '停止试听' : '试听原始参考音频';
        });
      }

      function playVoice(voice) {
        if (previewVoiceId === voice.id) {
          stopPreview();
          return;
        }
        stopPreview();
        if (!previewAudio) {
          previewAudio = new Audio();
          previewAudio.preload = 'auto';
          previewAudio.addEventListener('ended', function () {
            previewVoiceId = '';
            syncPreviewIcons();
          });
          previewAudio.addEventListener('error', function () {
            previewVoiceId = '';
            syncPreviewIcons();
            U.toast('参考音频加载失败（文件可能已被删除）', 'err');
          });
        }
        previewAudio.src = app.api.voiceAudioUrl(voice.id);
        const p = previewAudio.play();
        if (p && typeof p.catch === 'function') p.catch(function () {});
        previewVoiceId = voice.id;
        syncPreviewIcons();
      }

      /* --- 波形懒解码 -------------------------------------------------- */

      function pumpDecode() {
        while (decoding < MAX_DECODE && decodeQueue.length) {
          const task = decodeQueue.shift();
          decoding += 1;
          decodeTask(task).finally(function () {
            decoding -= 1;
            if (!destroyed) pumpDecode();
          });
        }
      }

      async function decodeTask(task) {
        if (destroyed || peaksCache.has(task.voice.id)) {
          const cached = peaksCache.get(task.voice.id);
          if (cached) U.drawWave(task.canvas, cached, { progress: 0 });
          return;
        }
        try {
          const res = await fetch(app.api.voiceAudioUrl(task.voice.id));
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const buf = await res.arrayBuffer();
          const decoded = await U.decodeAudio(buf);
          const peaks = U.peaksFromAudioBuffer(decoded, 120);
          peaksCache.set(task.voice.id, peaks);
          if (!destroyed && task.canvas.isConnected) {
            U.drawWave(task.canvas, peaks, { progress: 0 });
          }
        } catch (e) {
          // 解码不了就留着空白波形，不打扰（音频 404 时会由试听给出提示）
        }
      }

      function observeWave(voice, waveEl, canvas) {
        if (peaksCache.has(voice.id)) {
          U.drawWave(canvas, peaksCache.get(voice.id), { progress: 0 });
          return;
        }
        // 占位：给一眼"还没算出来"的暗示，避免留一块纯黑
        drawPlaceholder(canvas);
        if (observer) {
          observer.observe(waveEl);
          return;
        }
        decodeQueue.push({ voice: voice, canvas: canvas });
        pumpDecode();
      }

      function drawPlaceholder(canvas) {
        const rect = canvas.getBoundingClientRect();
        const w = Math.max(1, rect.width || 240);
        const h = Math.max(1, rect.height || 44);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = 'rgba(255,255,255,0.05)';
        ctx.fillRect(0, h / 2 - 1, w, 2);
      }

      /* --- 卡片 ------------------------------------------------------- */

      function buildCard(voice) {
        const model = app.getModel(voice.model_id) || state.models.find(function (m) {
          return m.family === voice.family;
        });
        const modelName = (model && model.name) || voice.model_id || voice.family || '未知模型';
        const usable = !!state.model && state.model.family === voice.family;

        const playBtn = U.el('button', {
          class: 'btn btn--icon',
          type: 'button',
          title: '试听原始参考音频'
        }, U.icon('speaker', 14));
        playBtn.disabled = !voice.has_audio;
        playBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          playVoice(voice);
        });

        const renameBtn = U.el('button', {
          class: 'btn btn--icon',
          type: 'button',
          title: '重命名'
        }, U.icon('pencil', 14));
        renameBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          renameVoice(voice, renameBtn);
        });

        const delBtn = U.el('button', {
          class: 'btn btn--icon',
          type: 'button',
          title: '删除音色'
        }, U.icon('trash', 14));
        delBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          removeVoice(voice, delBtn);
        });

        const wave = U.el('div', { class: 'wave wave--card', data: { voiceId: voice.id } });
        const canvas = U.el('canvas', { class: 'wave__canvas' });
        wave.appendChild(canvas);

        const meta = U.el('div', { class: 'vcard__meta' }, [
          U.el('span', { class: 'tag tag--line', text: modelName }),
          U.el('span', { class: 'dot-sep' }),
          U.el('span', { text: U.modeLabel(voice.mode) }),
          U.el('span', { class: 'dot-sep' }),
          U.el('span', { class: 'u-num', text: U.fmtDur(voice.duration_sec), title: '参考音频时长' })
        ]);

        if (!usable) {
          meta.appendChild(U.el('span', { class: 'tag', text: '当前模型不可用', title: '音色按 family 区分，切换到 ' + U.familyLabel(voice.family) + ' 才能使用' }));
        }

        const tags = U.el('div', { class: 'tags' });
        const list = Array.isArray(voice.tags) ? voice.tags.slice(0, 4) : [];
        if (list.length) {
          list.forEach(function (t) {
            tags.appendChild(U.el('span', { class: 'tag', text: t }));
          });
          if (voice.tags.length > 4) {
            tags.appendChild(U.el('span', { class: 'tag tag--line', text: '+' + (voice.tags.length - 4) }));
          }
        } else {
          tags.appendChild(U.el('span', { class: 'u-dim', style: { fontSize: '10px' }, text: '无标签' }));
        }

        const foot = U.el('div', { class: 'vcard__foot' }, [
          tags,
          U.el('span', {
            class: 'u-num u-dim',
            style: { fontSize: '10px', flex: 'none' },
            text: '使用 ' + U.fmtNum(voice.used_count || 0) + ' 次',
            title: voice.last_used_at ? '最近使用：' + U.fmtTime(voice.last_used_at) : '尚未使用'
          })
        ]);

        const card = U.el('article', {
          class: 'vcard',
          attrs: { 'aria-label': '音色 ' + voice.name }
        }, [
          U.el('div', { class: 'vcard__hd' }, [
            U.el('div', { class: 'vcard__name', text: voice.name, title: voice.name }),
            U.el('div', { class: 'vcard__actions' }, [playBtn, renameBtn, delBtn])
          ]),
          wave,
          meta,
          foot
        ]);

        cardRefs.set(voice.id, { playBtn: playBtn, card: card });
        observeWave(voice, wave, canvas);
        return card;
      }

      async function renameVoice(voice, btn) {
        const name = await U.prompt({
          title: '重命名音色',
          label: '音色名称',
          value: voice.name,
          maxlength: 40,
          hint: '最多 40 个字，仅影响显示名。'
        });
        if (!name || name === voice.name) return;
        U.setLoading(btn, true);
        try {
          await app.api.updateVoice(voice.id, { name: name });
          U.toast('已重命名为「' + name + '」', 'ok');
          await app.refreshVoices();
          render();
        } catch (e) {
          U.setLoading(btn, false);
        }
      }

      async function removeVoice(voice, btn) {
        const ok = await U.confirm({
          title: '删除音色',
          message: '将删除「' + voice.name + '」及其参考音频。已经用它合成的作品不受影响。',
          confirmText: '删除',
          danger: true
        });
        if (!ok) return;
        U.setLoading(btn, true);
        try {
          await app.api.deleteVoice(voice.id);
          peaksCache.delete(voice.id);
          U.toast('已删除音色', 'ok');
          await app.refreshVoices();
          render();
        } catch (e) {
          U.setLoading(btn, false);
        }
      }

      /* --- 渲染 ------------------------------------------------------- */

      function render() {
        U.clear(container);
        const voices = state.voices || [];
        const family = state.model ? state.model.family : '';
        const usableCount = voices.filter(function (v) {
          return v.family === family;
        }).length;

        const toolbar = U.el('div', { class: 'toolbar' }, [
          U.el('div', { class: 'toolbar__title', text: '全部音色' }),
          U.el('div', {
            class: 'toolbar__count',
            text: voices.length
              ? '共 ' + voices.length + ' 个 · 当前模型可用 ' + usableCount + ' 个'
              : '还没有音色'
          }),
          U.el('div', { class: 'toolbar__right' }, [
            U.el('button', {
              class: 'btn btn--primary',
              type: 'button',
              on: { click: openCreateDrawer }
            }, [U.icon('plus', 14), U.el('span', { text: '新建音色' })])
          ])
        ]);
        container.appendChild(toolbar);

        if (!voices.length) {
          container.appendChild(U.el('div', { class: 'empty' }, [
            U.el('div', { class: 'empty__icon' }, U.icon('mic', 18)),
            U.el('div', { class: 'empty__title', text: '还没有音色' }),
            U.el('div', {
              class: 'empty__text',
              text: '音色库保存的是"声纹 + 参考音频"。上传一段 5–10 秒的清晰人声，或直接用麦克风录一段，之后合成就不用再找素材了。'
            }),
            U.el('div', { class: 'empty__actions' }, [
              U.el('button', {
                class: 'btn btn--primary',
                type: 'button',
                on: { click: openCreateDrawer }
              }, [U.icon('plus', 14), U.el('span', { text: '新建第一个音色' })])
            ])
          ]));
          return;
        }

        const grid = U.el('div', { class: 'vgrid' });
        voices.forEach(function (v) {
          grid.appendChild(buildCard(v));
        });
        container.appendChild(grid);
      }

      /* --- 新建音色抽屉 ----------------------------------------------- */

      function openCreateDrawer() {
        if (activeDrawer) return;

        // 只列「能真正新建音色」的模型：sft-only 的模型（如 CosyVoice-300M-SFT）
        // 在音色库里只能挑预置音色，提交注册必然 400，不要让它出现在这里
        const models = (state.models || []).filter(function (m) {
          return voiceModes(m).length > 0;
        });
        if (!models.length) {
          U.toast('当前没有支持克隆音色的模型（只有预置音色的模型不能新建音色）', 'warn');
          return;
        }

        const draft = {
          modelId: state.modelId || models[0].id,
          mode: '',
          file: null,
          fileName: '',
          duration: 0,
          peaks: null,
          promptText: '',
          recording: false
        };

        function modelById(id) {
          return models.find(function (m) {
            return m.id === id;
          });
        }
        // 当前选中的模型可能不支持克隆（已被上面的 filter 排除），回落到第一个可用模型
        if (!modelById(draft.modelId)) draft.modelId = models[0].id;
        draft.mode = voiceModes(modelById(draft.modelId))[0] || 'zero_shot';

        /* 表单元素 */
        const nameInput = U.el('input', {
          class: 'input',
          type: 'text',
          placeholder: '例如：旁白·沉稳男声',
          attrs: { maxlength: 40, spellcheck: 'false' }
        });

        const modelSelect = U.el('select', { class: 'select' });
        models.forEach(function (m) {
          modelSelect.appendChild(U.el('option', {
            value: m.id,
            text: (m.name || m.id) + '（' + U.familyLabel(m.family) + '）'
          }));
        });
        modelSelect.value = draft.modelId;
        const modelWrap = U.el('div', { class: 'select-wrap' }, [modelSelect, U.icon('chevron', 13)]);

        const modeSelect = U.el('select', { class: 'select' });
        const modeWrap = U.el('div', { class: 'select-wrap' }, [modeSelect, U.icon('chevron', 13)]);

        const promptField = U.el('div', { class: 'field' });
        const promptLabel = U.el('label', { class: 'field__label' });
        const promptArea = U.el('textarea', {
          class: 'textarea',
          rows: 3,
          placeholder: '逐字写下这段参考音频里说的话，一字不差',
          attrs: { spellcheck: 'false' }
        });
        const promptHint = U.el('div', { class: 'field__hint' });
        promptField.appendChild(promptLabel);
        promptField.appendChild(promptArea);
        promptField.appendChild(promptHint);

        const tagsInput = U.el('input', {
          class: 'input',
          type: 'text',
          placeholder: '逗号分隔，例如：旁白,男声',
          attrs: { maxlength: 120 }
        });

        const noteArea = U.el('textarea', {
          class: 'textarea',
          rows: 2,
          placeholder: '可选，记录用途或录音条件',
          attrs: { maxlength: 300 }
        });

        /* 音源区 */
        const audioSection = U.el('div', { class: 'sect' });
        const audioBody = U.el('div', { class: 'field' });

        const tabs = U.el('div', { class: 'tabs' });
        const tabUpload = U.el('button', { class: 'tabs__item is-active', type: 'button', text: '上传文件' });
        const tabRecord = U.el('button', { class: 'tabs__item', type: 'button', text: '直接录音' });
        tabs.appendChild(tabUpload);
        tabs.appendChild(tabRecord);

        const uploadPane = U.el('div');
        const fileInput = U.el('input', {
          type: 'file',
          accept: AUDIO_ACCEPT,
          style: { display: 'none' }
        });
        const drop = U.el('div', { class: 'drop' }, [
          U.icon('upload', 18),
          U.el('div', { text: '点击选择，或把音频文件拖进来' }),
          U.el('div', { class: 'u-dim', style: { fontSize: '10px' }, text: 'wav / mp3 / flac / m4a，1.5–30 秒' })
        ]);
        const fileInfo = U.el('div', { class: 'drop__file' });
        uploadPane.appendChild(drop);
        uploadPane.appendChild(fileInfo);
        uploadPane.appendChild(fileInput);

        const recordPane = U.el('div', { style: { display: 'none' } });
        const recorder = U.el('div', { class: 'recorder' });
        const recDot = U.el('span', { class: 'recorder__dot' });
        const recTime = U.el('span', { class: 'recorder__time', text: '00:00' });
        const recLimit = U.el('span', { class: 'recorder__limit', text: '/ 00:30' });
        recorder.appendChild(U.el('div', { class: 'recorder__hd' }, [recDot, recTime, recLimit]));

        const recActions = U.el('div', { class: 'recorder__actions' });
        const recStartBtn = U.el('button', { class: 'btn btn--ghost btn--sm', type: 'button' }, [
          U.icon('record', 12),
          U.el('span', { text: '开始录音' })
        ]);
        const recStopBtn = U.el('button', {
          class: 'btn btn--ghost btn--sm',
          type: 'button',
          text: '停止',
          disabled: true
        });
        const recRetryBtn = U.el('button', {
          class: 'btn btn--quiet btn--sm',
          type: 'button',
          text: '重录',
          style: { display: 'none' }
        });
        recActions.appendChild(recStartBtn);
        recActions.appendChild(recStopBtn);
        recActions.appendChild(recRetryBtn);
        recorder.appendChild(recActions);

        const recHint = U.el('div', { class: 'field__hint', text: '录音会在本机重编码为 16bit WAV 后再上传（后端只接受 wav/mp3/flac/m4a）。' });
        recordPane.appendChild(recorder);
        recordPane.appendChild(recHint);

        const previewHost = U.el('div', { style: { marginTop: '8px' } });

        audioBody.appendChild(tabs);
        audioBody.appendChild(uploadPane);
        audioBody.appendChild(recordPane);
        audioBody.appendChild(previewHost);
        audioSection.appendChild(U.el('div', { class: 'sect__hd' }, [
          U.el('span', { class: 'sect__title', text: '参考音频' }),
          U.el('span', { class: 'sect__note', text: '必填' })
        ]));
        audioSection.appendChild(audioBody);

        /* 组装抽屉 */
        const body = U.el('div');
        body.appendChild(U.el('div', { class: 'sect' }, [
          U.el('div', { class: 'sect__hd' }, [U.el('span', { class: 'sect__title', text: '基本信息' })]),
          U.el('div', { class: 'field' }, [
            U.el('label', { class: 'field__label' }, [
              U.el('span', { text: '名称' }),
              U.el('span', { class: 'req', text: '*' })
            ]),
            nameInput
          ]),
          U.el('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' } }, [
            U.el('div', { class: 'field' }, [
              U.el('label', { class: 'field__label', text: '所属模型' }),
              modelWrap
            ]),
            U.el('div', { class: 'field' }, [
              U.el('label', { class: 'field__label', text: '模式' }),
              modeWrap
            ])
          ])
        ]));
        body.appendChild(audioSection);
        body.appendChild(U.el('div', { class: 'sect' }, [
          U.el('div', { class: 'sect__hd' }, [U.el('span', { class: 'sect__title', text: '参考文稿' })]),
          promptField
        ]));
        body.appendChild(U.el('div', { class: 'sect' }, [
          U.el('div', { class: 'sect__hd' }, [U.el('span', { class: 'sect__title', text: '标签与备注' })]),
          U.el('div', { class: 'field' }, [
            U.el('label', { class: 'field__label', text: '标签' }),
            tagsInput
          ]),
          U.el('div', { class: 'field' }, [
            U.el('label', { class: 'field__label', text: '备注' }),
            noteArea
          ])
        ]));

        const cancelBtn = U.el('button', { class: 'btn btn--ghost', type: 'button', text: '取消' });
        const submitBtn = U.el('button', { class: 'btn btn--primary', type: 'button' }, [
          U.icon('check', 14),
          U.el('span', { text: '创建音色' })
        ]);
        // 注意：U.drawer 自己会包一层 .drawer__ft，所以这里只做内层布局
        const footer = U.el('div', {
          style: { display: 'flex', alignItems: 'center', gap: '8px', width: '100%' }
        }, [
          U.el('span', { class: 'field__hint', text: '音色按 family 区分，只对同族模型可见' }),
          U.el('div', { style: { marginLeft: 'auto', display: 'flex', gap: '8px' } }, [cancelBtn, submitBtn])
        ]);

        // 预览播放器（上传/录音后试听）；先声明，onClose 里要用
        let previewPlayer = null;
        // 抽屉是否已经关闭：录音转码要 await 几百毫秒，期间用户可能已经关掉抽屉，
        // 之后再 showPreview 会把播放器挂到脱离文档的节点上并泄漏 blob URL
        let closed = false;

        const drawer = U.drawer({
          title: '新建音色',
          subtitle: '参考音频 5–10 秒、环境安静、单人说话效果最好',
          footer: footer,
          onClose: function () {
            closed = true;
            cleanupRecorder();
            if (previewPlayer) {
              previewPlayer.destroy();
              previewPlayer = null;
            }
            activeDrawer = null;
          }
        });
        activeDrawer = drawer;
        drawer.body.appendChild(body);

        cancelBtn.addEventListener('click', function () {
          drawer.close();
        });
        submitBtn.addEventListener('click', submit);

        function showPreview(blob, duration, peaks) {
          // 抽屉已经关了：不要再建播放器（节点已脱离文档，destroy 也没人调）
          if (closed) return;
          U.clear(previewHost);
          if (previewPlayer) {
            previewPlayer.destroy();
            previewPlayer = null;
          }
          previewPlayer = O.createPlayer({ waveClass: 'wave--card', autoPeaks: false });
          previewHost.appendChild(previewPlayer.mount());
          previewPlayer.load({ blob: blob, peaks: peaks, duration: duration });
        }

        /* --- 模式与音源联动 --- */
        function refreshModeOptions() {
          const model = modelById(modelSelect.value);
          const modes = voiceModes(model);
          U.clear(modeSelect);
          modes.forEach(function (m) {
            const label = U.MODES[m] ? U.MODES[m].label : m;
            modeSelect.appendChild(U.el('option', { value: m, text: label }));
          });
          if (modes.indexOf(draft.mode) === -1) draft.mode = modes[0] || 'zero_shot';
          modeSelect.value = draft.mode;
          applyMode();
        }

        function applyMode() {
          draft.mode = modeSelect.value;
          const isSft = draft.mode === 'sft';
          audioSection.style.display = isSft ? 'none' : '';
          promptField.style.display = isSft ? 'none' : '';

          if (isSft) {
            promptLabel.textContent = '参考文稿';
            return;
          }

          const needText = draft.mode === 'zero_shot';
          promptLabel.textContent = '参考文稿';
          U.clear(promptLabel);
          promptLabel.appendChild(U.el('span', { text: '参考文稿' }));
          if (needText) promptLabel.appendChild(U.el('span', { class: 'req', text: '*' }));
          promptHint.textContent = needText
            ? '零样本克隆必须提供逐字文稿；与音频不一致会明显跑调。'
            : '跨语种模式可不填文稿，但填了通常更稳。';
        }

        modeSelect.addEventListener('change', applyMode);

        modelSelect.addEventListener('change', function () {
          draft.modelId = modelSelect.value;
          refreshModeOptions();
        });

        /* --- 上传 --- */
        function setTab(which) {
          const isUpload = which === 'upload';
          tabUpload.classList.toggle('is-active', isUpload);
          tabRecord.classList.toggle('is-active', !isUpload);
          uploadPane.style.display = isUpload ? '' : 'none';
          recordPane.style.display = isUpload ? 'none' : '';
        }
        tabUpload.addEventListener('click', function () {
          setTab('upload');
        });
        tabRecord.addEventListener('click', function () {
          setTab('record');
        });

        drop.addEventListener('click', function () {
          fileInput.click();
        });
        drop.addEventListener('dragover', function (e) {
          e.preventDefault();
          drop.classList.add('is-over');
        });
        drop.addEventListener('dragleave', function () {
          drop.classList.remove('is-over');
        });
        drop.addEventListener('drop', function (e) {
          e.preventDefault();
          drop.classList.remove('is-over');
          const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
          if (f) acceptFile(f);
        });
        fileInput.addEventListener('change', function () {
          const f = fileInput.files && fileInput.files[0];
          if (f) acceptFile(f);
        });

        async function acceptFile(file) {
          if (file.size > 40 * 1024 * 1024) {
            U.toast('文件超过 40MB，请截取 30 秒以内的一段', 'err');
            return;
          }
          draft.file = file;
          draft.fileName = file.name;
          fileInfo.textContent = file.name + '（' + U.fmtBytes(file.size) + '）';

          try {
            const buf = await file.arrayBuffer();
            const decoded = await U.decodeAudio(buf);
            draft.duration = decoded.duration;
            draft.peaks = U.peaksFromAudioBuffer(decoded, 120);
            showPreview(file, decoded.duration, draft.peaks);
            if (decoded.duration < MIN_SEC || decoded.duration > MAX_SEC) {
              U.toast(
                '参考音频时长 ' + draft.duration.toFixed(1) + ' 秒，后端要求 1.5–30 秒，请重新选择',
                'warn'
              );
            }
          } catch (e) {
            // 浏览器解不开（例如特殊编码的 m4a）：交给后端判断
            draft.duration = 0;
            draft.peaks = null;
            U.toast('浏览器无法解析这段音频的时长，将直接上传由后端校验', 'warn');
            if (previewPlayer) {
              previewPlayer.destroy();
              previewPlayer = null;
            }
            U.clear(previewHost);
          }
        }

        /* --- 录音 --- */
        let mediaRecorder = null;
        let mediaStream = null;
        let recChunks = [];
        let recTimer = 0;
        let recStartedAt = 0;
        let recStopping = false;

        function cleanupRecorder() {
          if (recTimer) clearInterval(recTimer);
          recTimer = 0;
          recStopping = true;
          if (mediaRecorder && mediaRecorder.state !== 'inactive') {
            try {
              mediaRecorder.stop();
            } catch (e) {
              /* ignore */
            }
          }
          mediaRecorder = null;
          if (mediaStream) {
            mediaStream.getTracks().forEach(function (t) {
              t.stop();
            });
            mediaStream = null;
          }
          recorder.classList.remove('is-rec');
        }

        function resetRecUi() {
          recTime.textContent = '00:00';
          recStartBtn.disabled = false;
          recStopBtn.disabled = true;
          recRetryBtn.style.display = 'none';
          recorder.classList.remove('is-rec');
        }

        async function startRecording() {
          if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            U.toast('当前浏览器不支持录音（需要 https 或 localhost 环境），请改用上传文件', 'warn');
            return;
          }
          recStartBtn.disabled = true;
          try {
            mediaStream = await navigator.mediaDevices.getUserMedia({
              audio: {
                channelCount: 1,
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true
              }
            });
          } catch (e) {
            recStartBtn.disabled = false;
            U.toast('无法访问麦克风：' + ((e && e.message) || '权限被拒绝'), 'err');
            return;
          }

          const mime = pickRecorderMime();
          try {
            mediaRecorder = mime
              ? new MediaRecorder(mediaStream, { mimeType: mime, audioBitsPerSecond: 128000 })
              : new MediaRecorder(mediaStream);
          } catch (e) {
            cleanupRecorder();
            resetRecUi();
            U.toast('这段浏览器无法启动录音器，请改用上传文件', 'err');
            return;
          }

          recChunks = [];
          mediaRecorder.addEventListener('dataavailable', function (e) {
            if (e.data && e.data.size) recChunks.push(e.data);
          });
          mediaRecorder.addEventListener('stop', onRecorderStop);

          recStopping = false;
          draft.recording = true;
          recStartedAt = Date.now();
          recorder.classList.add('is-rec');
          recStartBtn.disabled = true;
          recStopBtn.disabled = false;
          recRetryBtn.style.display = 'none';
          U.clear(recTime);
          recTime.textContent = '00:00';

          try {
            mediaRecorder.start(200);
          } catch (e) {
            cleanupRecorder();
            resetRecUi();
            U.toast('录音启动失败，请改用上传文件', 'err');
            return;
          }

          if (recTimer) clearInterval(recTimer);
          recTimer = setInterval(function () {
            const sec = (Date.now() - recStartedAt) / 1000;
            recTime.textContent = U.fmtTimer(sec);
            if (sec >= MAX_SEC) {
              stopRecording();
            }
          }, 200);
        }

        function stopRecording() {
          if (!mediaRecorder || mediaRecorder.state === 'inactive') return;
          recStopBtn.disabled = true;
          try {
            mediaRecorder.stop();
          } catch (e) {
            /* ignore */
          }
        }

        async function onRecorderStop() {
          draft.recording = false;
          if (recTimer) clearInterval(recTimer);
          recTimer = 0;
          recorder.classList.remove('is-rec');

          const type = (mediaRecorder && mediaRecorder.mimeType) || 'audio/webm';
          const blob = new Blob(recChunks, { type: type });
          recChunks = [];

          if (mediaStream) {
            mediaStream.getTracks().forEach(function (t) {
              t.stop();
            });
            mediaStream = null;
          }
          mediaRecorder = null;

          if (recStopping || !blob.size) {
            resetRecUi();
            return;
          }

          recStopBtn.disabled = true;
          recStartBtn.disabled = true;
          recRetryBtn.style.display = 'none';

          try {
            // webm/opus → 解码 → 16bit PCM WAV（后端只吃 wav/mp3/flac/m4a）
            const buf = await blob.arrayBuffer();
            if (closed) return;
            const decoded = await U.decodeAudio(buf);
            if (closed) return;
            const wavBlob = U.audioBufferToWav(decoded);
            const wavName = 'recording-' + Date.now() + '.wav';
            const wavFile = new File([wavBlob], wavName, { type: 'audio/wav' });

            draft.file = wavFile;
            draft.fileName = wavName;
            draft.duration = decoded.duration;
            draft.peaks = U.peaksFromAudioBuffer(decoded, 120);

            fileInfo.textContent = '录音已转码：' + wavName + '（' + U.fmtBytes(wavBlob.size) + '，' + U.fmtDur(decoded.duration) + '）';
            showPreview(wavBlob, decoded.duration, draft.peaks);

            recStartBtn.disabled = false;
            recStopBtn.disabled = true;
            recRetryBtn.style.display = '';
            recTime.textContent = U.fmtTimer(decoded.duration);

            if (decoded.duration < MIN_SEC) {
              U.toast('录音太短（' + draft.duration.toFixed(1) + ' 秒），至少需要 1.5 秒', 'warn');
            } else if (decoded.duration > MAX_SEC) {
              U.toast('录音超过 30 秒，后端会拒绝', 'warn');
            }
          } catch (e) {
            resetRecUi();
            recStartBtn.disabled = false;
            recRetryBtn.style.display = '';
            U.toast('浏览器无法解码录音（' + ((e && e.message) || 'codec 不支持') + '），请改用上传文件', 'err');
          }
        }

        recStartBtn.addEventListener('click', startRecording);
        recStopBtn.addEventListener('click', stopRecording);
        recRetryBtn.addEventListener('click', function () {
          draft.file = null;
          draft.fileName = '';
          draft.duration = 0;
          draft.peaks = null;
          fileInfo.textContent = '';
          U.clear(previewHost);
          if (previewPlayer) {
            previewPlayer.destroy();
            previewPlayer = null;
          }
          resetRecUi();
          startRecording();
        });

        /* --- 提交 --- */
        async function submit() {
          const name = nameInput.value.trim();
          if (!name) {
            nameInput.classList.add('is-invalid');
            nameInput.focus();
            U.toast('请填写音色名称', 'warn');
            return;
          }
          nameInput.classList.remove('is-invalid');

          const mode = modeSelect.value;
          const modelId = modelSelect.value;

          if (mode !== 'sft') {
            if (!draft.file) {
              U.toast('请上传参考音频，或先录一段', 'warn');
              setTab('upload');
              return;
            }
            if (draft.duration && (draft.duration < MIN_SEC || draft.duration > MAX_SEC)) {
              U.toast('参考音频需要 1.5–30 秒，当前 ' + draft.duration.toFixed(1) + ' 秒', 'warn');
              return;
            }
          }

          const promptText = promptArea.value.trim();
          if (mode === 'zero_shot' && !promptText) {
            promptArea.classList.add('is-invalid');
            promptArea.focus();
            U.toast('零样本克隆必须填写参考文稿', 'warn');
            return;
          }
          promptArea.classList.remove('is-invalid');

          U.setLoading(submitBtn, true);
          try {
            await app.api.createVoice({
              name: name,
              model_id: modelId,
              mode: mode,
              prompt_text: promptText,
              tags: tagsInput.value.trim(),
              note: noteArea.value.trim(),
              file: mode === 'sft' ? null : draft.file
            });
            U.toast('音色「' + name + '」已创建', 'ok');
            cleanupRecorder();
            drawer.close();
            await app.refreshVoices();
            render();
          } catch (e) {
            U.setLoading(submitBtn, false);
          }
        }

        /* 初始化下拉 */
        refreshModeOptions();
        promptArea.addEventListener('input', function () {
          promptArea.classList.remove('is-invalid');
        });
        setTimeout(function () {
          nameInput.focus();
        }, 60);
      }

      /* --- 启动 ------------------------------------------------------- */

      // 只解码"进入视口"的音色：声音文件是几秒的 wav，20 张卡全量解码会明显拖慢首屏
      if (window.IntersectionObserver) {
        observer = new IntersectionObserver(
          function (entries) {
            entries.forEach(function (entry) {
              if (!entry.isIntersecting) return;
              observer.unobserve(entry.target);
              const canvas = entry.target.querySelector('canvas');
              const id = entry.target.dataset.voiceId;
              const voice = (state.voices || []).find(function (v) {
                return v.id === id;
              });
              if (canvas && voice) {
                decodeQueue.push({ voice: voice, canvas: canvas });
                pumpDecode();
              }
            });
          },
          { root: root, rootMargin: '220px 0px' }
        );
        cleanups.push(function () {
          observer.disconnect();
        });
      }

      render();
      if (window.ResizeObserver) {
        const ro = new ResizeObserver(
          U.debounce(function () {
            cardRefs.forEach(function (ref, id) {
              const peaks = peaksCache.get(id);
              const canvas = ref.card.querySelector('canvas');
              if (peaks && canvas) U.drawWave(canvas, peaks, { progress: 0 });
            });
          }, 120)
        );
        ro.observe(container);
        cleanups.push(function () {
          ro.disconnect();
        });
      }

      return {
        destroy: function () {
          destroyed = true;
          stopPreview();
          if (previewAudio) {
            previewAudio.removeAttribute('src');
            previewAudio = null;
          }
          if (activeDrawer) {
            activeDrawer.close();
            activeDrawer = null;
          }
          cleanups.forEach(function (fn) {
            fn();
          });
          cardRefs.clear();
          decodeQueue.length = 0;
        }
      };
    }
  };
})();
