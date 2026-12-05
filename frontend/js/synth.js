/* ==========================================================================
   OpenTTS 工作站 · synth.js
   --------------------------------------------------------------------------
   合成台：文本 + 模式 + 音色 + 参数 → 结果。

   界面上所有"不可用"都必须有解释，不能出现"能点但一定失败"的死路：
     · 模式按钮按模型 capabilities 置灰，title 写明原因
     · sft 模式只对 cosyvoice（CV1）开放，且必须有 preset_spks
     · 音色按 family 过滤；当前模型还没有音色时给"去音色库新建"的引导
     · 变速时流式开关置灰（契约：后端会自动降级成整段返回）
   ========================================================================== */

(function () {
  'use strict';

  window.OTTS = window.OTTS || {};
  if (!window.OTTS.views) window.OTTS.views = {};
  const O = window.OTTS;
  if (O.views.synth) return;

  const U = O.util;
  const LONG_TEXT = 200; // 契约：≥200 字走批处理

  /** 粗略估算分段数（仅用于文案提示，真实分段由后端 split=auto 决定） */
  function estimateSegments(text) {
    const t = String(text || '').trim();
    if (!t) return 0;
    if (t.length < LONG_TEXT) return 1;
    const parts = t.split(/[。！？!?；;\n]+/).filter(function (s) {
      return s.trim().length > 0;
    });
    return Math.max(1, parts.length);
  }

  /**
   * HTTP 头只允许 latin-1，后端把中文音色名做了百分号编码，
   * 直接显示会变成 %E6%97%81%E7%99%BD…，所以必须 decode 一次。
   * 解码失败（比如后端某天改成明文）就原样返回，不能因为头部格式把结果搞崩。
   */
  function safeDecodeHeader(v) {
    if (!v) return '';
    try {
      return decodeURIComponent(v);
    } catch (e) {
      return String(v);
    }
  }

  function readAudioHeaders(res) {
    const h = res.headers;
    const num = function (k) {
      const v = h.get(k);
      if (v === null || v === '') return null;
      const n = Number(v);
      return isFinite(n) ? n : null;
    };
    return {
      duration: num('x-duration-sec'),
      rtf: num('x-rtf'),
      model: h.get('x-model') || '',
      voice: safeDecodeHeader(h.get('x-voice')),
      seed: h.get('x-seed'),
      workId: h.get('x-work-id') || '',
      // 速度不为 1 时后端会标记降级（数据仍是一次性到齐的 PCM）
      speedDegraded: h.get('x-speed-degraded') === '1'
    };
  }

  async function peaksFromBlob(blob) {
    try {
      const buf = await blob.arrayBuffer();
      const decoded = await U.decodeAudio(buf);
      return { peaks: U.peaksFromAudioBuffer(decoded, 120), duration: decoded.duration };
    } catch (e) {
      return { peaks: null, duration: 0 };
    }
  }

  function stamp() {
    const d = new Date();
    return (
      d.getFullYear() +
      String(d.getMonth() + 1).padStart(2, '0') +
      String(d.getDate()).padStart(2, '0') +
      '-' +
      String(d.getHours()).padStart(2, '0') +
      String(d.getMinutes()).padStart(2, '0') +
      String(d.getSeconds()).padStart(2, '0')
    );
  }

  O.views.synth = {
    title: '合成台',
    subtitle: '长文本会自动分段批处理',
    /**
     * 不要因为切页就销毁这个视图。
     * 合成一次要几十秒起，用户等的时候会去翻作品库/音色库；
     * 销毁会把进行中的请求结果、流式连接一起丢掉（表现为「任务丢了」）。
     * app.js 会把这个视图的根节点缓存下来，回来原样挂回。
     */
    keepAlive: true,

    mount: function (root, app) {
      const state = app.state;
      const st = state.synth;

      let destroyed = false;
      const cleanups = [];
      let busy = false;
      let currentPlayer = null;
      let streamRef = null;
      let streamAbort = null;
      let streamPanel = null;
      let streamStopRequested = false;
      let streamMeta = null;
      let elapsedTimer = 0;
      let lastResult = null; // {blob, peaks, duration, meta, url}

      const container = U.el('div', { class: 'view__inner synth' });
      root.appendChild(container);

      /* ================================================================
         顶部：正文编辑器
         ================================================================ */

      const textArea = U.el('textarea', {
        class: 'editor__area',
        placeholder: '把要配音的文本粘贴到这里……\n\n支持长文本：超过 ' + LONG_TEXT + ' 字会自动提示改用任务队列分段合成。',
        attrs: { spellcheck: 'false' },
        value: st.text || ''
      });

      const countEl = U.el('span', { class: 'editor__count', text: '0 字' });
      const estEl = U.el('span', { text: '' });
      const longHintHost = U.el('div');

      const editorCard = U.el('div', { class: 'card editor-card' }, [
        U.el('div', { class: 'card__hd' }, [
          U.el('span', { class: 'card__title', text: '正文' }),
          U.el('span', { class: 'card__sub', text: '中文 / 英文 / 日语 / 粤语等，按模型能力' }),
          U.el('span', { class: 'card__spacer' }),
          U.el('span', { class: 'u-label', text: 'CTRL + ENTER' })
        ]),
        textArea,
        U.el('div', { class: 'editor__ft' }, [
          countEl,
          U.el('span', { class: 'u-dim', text: '·' }),
          estEl,
          U.el('span', { class: 'u-dim', style: { marginLeft: 'auto' }, text: '分段按标点自动切' })
        ]),
        longHintHost
      ]);

      /* ================================================================
         结果区
         ================================================================ */

      const resultSub = U.el('span', { class: 'card__sub', text: '尚未合成' });
      const resultBody = U.el('div', { id: 'result-body' });
      const resultCard = U.el('div', { class: 'card' }, [
        U.el('div', { class: 'card__hd' }, [
          U.el('span', { class: 'card__title', text: '结果' }),
          resultSub,
          U.el('span', { class: 'card__spacer' }),
          U.el('button', {
            class: 'btn btn--sm btn--quiet',
            type: 'button',
            title: '清空结果',
            on: {
              click: function () {
                clearResult();
              }
            }
          }, [U.icon('x', 12), U.el('span', { text: '清空' })])
        ]),
        resultBody
      ]);

      const main = U.el('div', { class: 'synth__main' }, [editorCard, resultCard]);

      /* ================================================================
         右侧检视面板
         ================================================================ */

      const modeSeg = U.el('div', { class: 'seg' });
      const modeNote = U.el('div', { class: 'sect__desc', id: 'mode-note' });

      const voiceSourceSeg = U.el('div', { class: 'seg' });
      const libraryHost = U.el('div');
      const tempHost = U.el('div');
      const sftHost = U.el('div');

      // 「音色」整块包装成可整体隐藏的节点：
      // VoiceDesign 这类模型只靠文字描述生成音色，既没有内置音色、也没有参考音频，
      // 留着空的音色区块只会让人困惑。
      const voiceSection = U.el('div', { class: 'sect' }, [
        U.el('div', { class: 'sect__hd' }, [
          U.el('span', { class: 'sect__title', text: '音色' }),
          U.el('span', { class: 'sect__note', id: 'voice-note', text: '' })
        ]),
        voiceSourceSeg,
        libraryHost,
        tempHost,
        sftHost
      ]);

      // 换音：源音频（你自己的录音）单独一块，只在「换音」模式下出现
      const vcHost = U.el('div', { class: 'sect', style: { display: 'none' } });

      const instructHost = U.el('div', { class: 'sect' });
      const instructInput = U.el('textarea', {
        class: 'textarea',
        rows: 3,
        placeholder: '用自然语言描述怎么念，例如：请用四川话说这句话，语气轻松一点。',
        attrs: { spellcheck: 'false' },
        value: st.instruct || ''
      });
      const presetChips = U.el('div', { class: 'chip-groups', style: { marginTop: '2px' } });
      const presetSummary = U.el('div', { class: 'preset-current' });
      // 台词本逐行指令的预览/编辑区（只有生成过逐行指令时才显示）
      const lineInstructHost = U.el('div');
      const instructHint = U.el('div', { class: 'field__hint' });

      // VoiceDesign 专用提示：这个变体不收参考音频，不能指定已有音色。
      // 用户很容易以为「音色区被藏了 = 忘了做」，所以显式说明并给出替代方案。
      const designHint = U.el('div', {
        class: 'field__hint',
        style: { display: 'none' },
        text: '当前模型（VoiceDesign）只能用文字描述从零生成音色，不支持指定已有音色。'
          + '如果你要「用我的音色 + 改情绪/语速」，请切到 CosyVoice3 用「指令」模式（参考音频 + 指令）。'
      });
      let presetButtons = [];

      const speedInput = U.el('input', {
        class: 'range',
        type: 'range',
        min: '0.5',
        max: '2',
        step: '0.05',
        value: String(st.speed || 1),
        attrs: { 'aria-label': '语速' }
      });
      const speedVal = U.el('span', { class: 'range__val', text: '1.00x' });

      const seedInput = U.el('input', {
        class: 'input',
        type: 'number',
        step: '1',
        value: String(st.seed || 0),
        attrs: { 'aria-label': '随机种子' }
      });

      const streamSwitch = U.el('div', { class: 'switch' });
      const streamRow = U.el('div', { class: 'switch-row' }, [
        U.el('div', { class: 'switch-row__text' }, [
          U.el('div', { class: 'switch-row__title', text: '流式合成' }),
          U.el('div', { class: 'switch-row__hint', text: '边生成边播放，首块到达即出声' })
        ]),
        streamSwitch
      ]);

      const saveSwitch = U.el('div', { class: 'switch' });
      const saveRow = U.el('div', { class: 'switch-row' }, [
        U.el('div', { class: 'switch-row__text' }, [
          U.el('div', { class: 'switch-row__title', text: '存入作品库' }),
          U.el('div', { class: 'switch-row__hint', text: '合成成功后自动归档，方便回听和下载' })
        ]),
        saveSwitch
      ]);

      const synthBtn = U.el('button', {
        class: 'btn btn--primary btn--lg btn--block',
        type: 'button',
        on: {
          click: function () {
            submit(false);
          }
        }
      }, [U.icon('waveform', 15), U.el('span', { text: '合成' })]);

      const jobBtn = U.el('button', {
        class: 'btn btn--ghost btn--block',
        type: 'button',
        title: '按标点自动分段，逐段排队合成',
        on: {
          click: function () {
            submit(true);
          }
        }
      }, [U.icon('queue', 14), U.el('span', { text: '加入任务队列' })]);

      const costHint = U.el('div', {
        class: 'field__hint',
        style: { textAlign: 'center' },
        title: 'CosyVoice3 的 token_hop_len=25：必须先攒够 25 个 token 才会跑 flow 吐出第一块，所以短句的流式收益很小；冷启动还要再加上模型载入时间。',
        text: '首块约 5 秒出声，长文本才明显'
      });

      const inspector = U.el('div', { class: 'inspector' }, [
        U.el('div', { class: 'sect' }, [
          U.el('div', { class: 'sect__hd' }, [
            U.el('span', { class: 'sect__title', text: '合成模式' }),
            U.el('span', { class: 'sect__note', text: '' })
          ]),
          modeSeg,
          modeNote
        ]),
        voiceSection,
        vcHost,
        instructHost,
        U.el('div', { class: 'sect' }, [
          U.el('div', { class: 'sect__hd' }, [U.el('span', { class: 'sect__title', text: '参数' })]),
          U.el('div', { class: 'field' }, [
            U.el('label', { class: 'field__label', text: '语速' }),
            U.el('div', { class: 'range-row' }, [speedInput, speedVal])
          ]),
          U.el('div', { class: 'field' }, [
            U.el('label', { class: 'field__label', text: '随机种子' }),
            U.el('div', { class: 'input-row' }, [
              seedInput,
              U.el('button', {
                class: 'btn btn--icon',
                type: 'button',
                title: '换一个随机种子',
                on: {
                  click: function () {
                    seedInput.value = String(Math.floor(Math.random() * 100000));
                    st.seed = Number(seedInput.value);
                  }
                }
              }, U.icon('refresh', 14))
            ]),
            U.el('div', { class: 'field__hint', text: '同样的文本 + 种子，结果可复现' })
          ]),
          streamRow,
          saveRow
        ]),
        U.el('div', { class: 'inspector__foot' }, [synthBtn, jobBtn, costHint])
      ]);

      const side = U.el('div', { class: 'synth__side' }, [inspector]);
      container.appendChild(main);
      container.appendChild(side);

      /* ================================================================
         状态同步
         ================================================================ */

      function currentModel() {
        return app.currentModel();
      }

      function familyVoices() {
        const model = currentModel();
        if (!model) return [];
        return (state.voices || []).filter(function (v) {
          // 描述音色（mode==='design'）没有音频，不能当参考音色用；
          // 它只在「文字描述」模式下作为模板出现（见 renderDesignVoices）。
          if (v.mode === 'design') return false;
          return v.family === model.family;
        });
      }

      function effectiveStream() {
        const model = currentModel();
        return !!(st.stream && model && model.supports_stream && Number(st.speed) === 1);
      }

      function syncText() {
        const text = textArea.value;
        st.text = text;
        const len = text.length;
        countEl.textContent = len + ' 字';
        countEl.classList.toggle('is-long', len >= LONG_TEXT);
        const segs = estimateSegments(text);
        estEl.textContent = segs > 1 ? '约 ' + segs + ' 段 · 建议排队' : '单段合成';
        renderLongHint(len, segs);
      }

      function renderLongHint(len, segs) {
        U.clear(longHintHost);
        if (len < LONG_TEXT) return;
        const canJob = st.voiceSource === 'library' || st.mode === 'sft';
        const banner = U.el('div', { class: 'banner banner--warn', style: { margin: '0 16px 14px' } }, [
          U.icon('alert', 14),
          U.el('div', {}, [
            U.el('div', {
              text: '全文 ' + len + ' 字，超过 ' + LONG_TEXT + ' 字。建议加入任务队列：按标点分成约 ' + segs + ' 段逐段合成，失败可重试、进度可见。'
            }),
            canJob ? null : U.el('div', {
              style: { marginTop: '2px', opacity: '.8' },
              text: '注意：队列只接受音色库里的音色，临时参考音频无法排队。'
            })
          ]),
          U.el('div', { class: 'banner__action' }, [
            U.el('button', {
              class: 'btn btn--sm btn--ghost',
              type: 'button',
              text: '加入队列',
              disabled: !canJob,
              title: canJob ? '' : '临时参考音频不能用于批处理',
              on: {
                click: function () {
                  submit(true);
                }
              }
            })
          ])
        ]);
        longHintHost.appendChild(banner);
      }

      /**
       * 哪些模式应该出现在分段控件里。
       * 「预置音色」只有 CV1 家族（capabilities 含 sft）才渲染 ——
       * CV2/CV3 的 preset_spks 恒为空是事实，给一个永远点不动的入口只是噪音。
       * 其余不支持的模式保留并置灰，这样用户能看到"为什么不能用"。
       */
      function visibleModes() {
        const model = currentModel();
        const caps = model ? U.capabilitiesOf(model) : [];
        return U.MODE_ORDER.filter(function (m) {
          if (m === 'sft') return caps.indexOf('sft') !== -1;
          return true;
        });
      }

      function syncModes() {
        const model = currentModel();
        U.clear(modeSeg);
        visibleModes().forEach(function (m) {
          const supported = U.isModeSupported(model, m);
          const item = U.el('button', {
            class: 'seg__item' + (st.mode === m ? ' is-active' : '') + (supported ? '' : ' is-locked'),
            type: 'button',
            text: U.MODES[m].short,
            title: supported ? U.MODES[m].label + '：' + U.MODES[m].need : U.modeLockReason(model, m),
            disabled: !supported
          });
          if (supported) {
            item.addEventListener('click', function () {
              if (st.mode === m) return;
              st.mode = m;
              syncAll();
            });
          }
          modeSeg.appendChild(item);
        });

        const active = U.MODES[st.mode];
        modeNote.textContent = active ? active.label + '：需要 ' + active.need : '';
        const lockedCount = visibleModes().filter(function (m) {
          return !U.isModeSupported(model, m);
        }).length;
        if (lockedCount) {
          modeNote.appendChild(
            U.el('span', {
              class: 'u-dim',
              text: '（置灰项当前模型不支持）'
            })
          );
        }
      }

      /**
       * Qwen3-TTS 对外只有一个模型条目，内部按能力路由到 Base / VoiceDesign / CustomVoice。
       * 有 preset_spks 就说明装了 CustomVoice，指令模式下需要让用户在
       * 「内置音色」和「文字描述」之间选一个。
       */
      function isQwenUmbrella() {
        const model = currentModel();
        return !!model && model.family === 'qwen3tts' && (model.preset_spks || []).length > 0;
      }

      /** 指令模式下是否走「文字描述」（不用内置音色） */
      function qwenDesignMode() {
        return isQwenUmbrella() && st.mode === 'instruct' && st.qwenSource === 'design';
      }

      /**
       * 当前是否应该显示「内置音色选择器」而不是音色库/临时音频。
       *
       * - sft 模式：靠内置说话人（spk_id）
       * - 指令模式：Qwen 有内置音色、且没选「文字描述」时
       */
      function speakerPickerActive() {
        if (st.mode === 'sft') return true;
        if (qwenDesignMode()) return false;
        const model = currentModel();
        const spks = model && Array.isArray(model.preset_spks) ? model.preset_spks : [];
        if (!spks.length) return false;
        return familyVoices().length === 0;
      }

      /**
       * 「纯描述」模型：既没有内置音色、也没有克隆音色，音色完全由 instruct 描述决定。
       * 整块「音色」区域都应隐藏。
       */
      function isDescriptionOnlyModel() {
        const model = currentModel();
        if (!model) return false;
        const spks = Array.isArray(model.preset_spks) ? model.preset_spks : [];
        if (spks.length) return false;
        if (familyVoices().length) return false;
        return U.capabilitiesOf(model).indexOf('instruct') !== -1;
      }

      /**
       * 「描述音色」的模板列表（路线 B）。
       *
       * 描述音色 = 音色库里一条**没有音频、只有基础描述**的记录（mode === 'design'）。
       * 选它之后，后端会把「基础描述 + 本次指令」拼成 VoiceDesign 的 instruct，
       * 于是音色由同一段描述锚定，只有情绪/语速在变——这是 Qwen 内部唯一能做到
       * 「固定音色 + 可变情绪」的办法（近似，不保证每次完全同一个人）。
       */
      function renderDesignVoices() {
        const list = (state.voices || []).filter(function (v) {
          return v.mode === 'design' && (v.family === 'qwen3tts' || !v.family);
        });

        if (list.length) {
          const chips = U.el('div', { class: 'chips', style: { marginTop: '6px' } });
          list.forEach(function (v) {
            const on = st.designVoiceId === v.id;
            const chip = U.el('button', {
              class: 'chip' + (on ? ' is-active' : ''),
              type: 'button',
              text: v.name,
              title: (v.prompt_text || '') + '\n点击填入这段基础描述'
            });
            chip.addEventListener('click', function () {
              st.designVoiceId = on ? '' : v.id;
              // 填入描述，用户可在后面继续写本次的情绪/语速
              instructInput.value = on ? '' : (v.prompt_text || '');
              st.instruct = instructInput.value;
              renderDesignVoices();
              syncPresetState();
            });
            chips.appendChild(chip);
          });
          sftHost.appendChild(
            U.el('div', { class: 'sect__note', style: { marginTop: '8px' }, text: '描述模板（音色锚定，情绪逐次可调）' })
          );
          sftHost.appendChild(chips);
        }

        // 存为模板：把当前描述保存成可复用的「描述音色」
        const saveBtn = U.el('button', {
          class: 'btn btn--quiet btn--sm',
          type: 'button',
          style: { marginTop: '8px' },
          text: '存为描述模板'
        });
        saveBtn.addEventListener('click', async function () {
          const desc = String(instructInput.value || '').trim();
          if (!desc) {
            U.toast('先把音色描述写进下面的输入框，再存成模板', 'warn');
            instructInput.focus();
            return;
          }
          const model = currentModel();
          if (!model) return;
          const name = await U.prompt({
            title: '存为描述模板',
            message: '给这段音色描述起个名字。之后选它 + 点情绪预置，就能"同一音色、不同情绪"。',
            placeholder: '例如：深夜主播',
            confirmText: '保存'
          });
          if (!name) return;
          U.setLoading(saveBtn, true);
          try {
            const res = await app.api.createVoice({
              name: name,
              model_id: model.id,
              mode: 'design',
              prompt_text: desc,
              tags: '描述模板'
            });
            st.designVoiceId = (res.item && res.item.id) || '';
            await app.refreshVoices({ silent: true });
            U.toast('已存为描述模板：' + name, 'ok');
            renderDesignVoices();
          } catch (e) {
            /* api 层已 toast */
          } finally {
            if (saveBtn.isConnected) U.setLoading(saveBtn, false);
          }
        });
        sftHost.appendChild(saveBtn);
      }

      /**
       * AI 写指令：把正文交给用户配置的 LLM，自动拟一条指令。
       *
       * target 决定要什么：
       *   - 'design'  → 音色描述（VoiceDesign 用）
       *   - 'instruct'→ 情绪/语速/风格指令（CosyVoice3 指令、Qwen CustomVoice 用）
       */
      async function generateInstructByAI(btn) {
        const body = String(textArea.value || '').trim();
        if (!body) {
          U.toast('先在上方填正文，AI 才能根据内容写指令', 'warn');
          textArea.focus();
          return;
        }
        const target = qwenDesignMode() ? 'design' : 'instruct';

        // 没配 LLM 就先把设置弹出来，配完用户再点一次
        let cfg = null;
        try {
          cfg = await app.api.getLlm({ silent: true });
        } catch (e) { /* 下面统一处理 */ }
        if (!cfg || !cfg.configured) {
          const saved = await openLlmSettings();
          if (!saved) return;
          cfg = saved;
        }

        U.setLoading(btn, true);
        try {
          const res = await app.api.llmInstruct({ text: body, target: target });
          const ins = String((res && res.instruct) || '').trim();
          if (!ins) {
            U.toast('LLM 没有返回内容，换一个模型试试', 'warn');
            return;
          }
          instructInput.value = ins;
          st.instruct = ins;
          // 手改了指令就取消"预置选中"，避免预置把 AI 写的内容顶掉
          if (selectedPresets().length) {
            st.presetIds = {};
            st.presetFamily = '';
          }
          st.designVoiceId = '';
          syncPresetState();
          U.toast(target === 'design' ? '已生成音色描述' : '已生成指令', 'ok');
        } catch (e) {
          /* api 层已 toast */
        } finally {
          if (btn.isConnected) U.setLoading(btn, false);
        }
      }

      /** LLM 配置弹窗；返回保存后的配置（取消返回 null） */
      function openLlmSettings() {
        return new Promise(function (resolve) {
          let closed = false;
          const finish = function (v) {
            if (closed) return;
            closed = true;
            resolve(v);
          };
          U.modal({
            dismissValue: null,
            resolve: finish,
            build: function (dialog, api) {
              dialog.appendChild(U.el('div', { class: 'modal__hd', text: 'LLM 设置' }));
              const body = U.el('div', { class: 'modal__body' });

              body.appendChild(U.el('div', {
                class: 'field__hint',
                style: { marginBottom: '10px' },
                text: '支持任何 OpenAI 兼容接口：OpenAI / DeepSeek / 通义 / 本地 Ollama、LM Studio、vLLM。'
                  + '填接口地址（可含 /v1）和模型名即可。'
              }));

              const mk = function (label, placeholder, value, type) {
                const f = U.el('div', { class: 'field' });
                f.appendChild(U.el('label', { class: 'field__label', text: label }));
                const inp = U.el('input', {
                  class: 'input',
                  type: type || 'text',
                  value: value || '',
                  placeholder: placeholder || '',
                  attrs: { spellcheck: 'false' }
                });
                f.appendChild(inp);
                body.appendChild(f);
                return inp;
              };

              const urlInput = mk('接口地址', 'http://127.0.0.1:11434/v1 或 https://api.deepseek.com/v1', '');
              const modelInput = mk('模型名', '例如 deepseek-chat / qwen2.5:7b / gpt-4o-mini', '');
              const keyInput = mk('API Key', '本地模型可留空；留空表示不修改已保存的值', '', 'password');
              const hint = U.el('div', { class: 'field__hint', text: '' });
              body.appendChild(hint);
              dialog.appendChild(body);

              const ft = U.el('div', { class: 'modal__ft' });
              const cancel = U.el('button', { class: 'btn btn--ghost', type: 'button', text: '取消' });
              cancel.addEventListener('click', function () { api.close(null); });
              const testBtn = U.el('button', { class: 'btn btn--ghost', type: 'button', text: '测试连接' });
              const saveBtn = U.el('button', { class: 'btn btn--primary', type: 'button', text: '保存' });
              ft.appendChild(cancel);
              ft.appendChild(testBtn);
              ft.appendChild(saveBtn);
              dialog.appendChild(ft);

              // 先拉现有配置填进去
              app.api.getLlm({ silent: true }).then(function (cfg) {
                urlInput.value = cfg.base_url || '';
                modelInput.value = cfg.model || '';
                keyInput.placeholder = cfg.has_key ? '已保存（留空不修改）' : '未设置';
                hint.textContent = cfg.configured ? '当前已配置：' + cfg.model : '尚未配置';
              }).catch(function () {});

              const collect = function () {
                const patch = {
                  base_url: urlInput.value.trim(),
                  model: modelInput.value.trim()
                };
                const k = keyInput.value.trim();
                if (k) patch.api_key = k;
                return patch;
              };

              testBtn.addEventListener('click', async function () {
                U.setLoading(testBtn, true);
                hint.textContent = '保存并测试中…';
                try {
                  await app.api.saveLlm(collect());
                  const r = await app.api.testLlm();
                  hint.textContent = '连接成功，模型回复：' + (r.reply || '(空)');
                  hint.style.color = 'var(--ok, #6ee7a8)';
                } catch (e) {
                  hint.textContent = '测试失败：' + ((e && e.message) || '未知错误');
                  hint.style.color = 'var(--err, #ff7b72)';
                } finally {
                  if (testBtn.isConnected) U.setLoading(testBtn, false);
                }
              });

              saveBtn.addEventListener('click', async function () {
                U.setLoading(saveBtn, true);
                try {
                  const cfg = await app.api.saveLlm(collect());
                  api.close(cfg);
                } catch (e) {
                  /* toast */
                } finally {
                  if (saveBtn.isConnected) U.setLoading(saveBtn, false);
                }
              });
            }
          });
        });
      }

      /** LLM 没配置就先弹设置；返回 true 表示可以继续 */
      async function ensureLlm() {
        let cfg = null;
        try {
          cfg = await app.api.getLlm({ silent: true });
        } catch (e) { /* 下面统一处理 */ }
        if (cfg && cfg.configured) return true;
        const saved = await openLlmSettings();
        return !!saved;
      }

      /** 润色：把输入框里现有的指令交给 LLM 改写 */
      async function polishInstructByAI(btn) {
        const current = String(instructInput.value || '').trim();
        if (!current) {
          U.toast('先写（或用 AI 生成）一条指令，再来润色', 'warn');
          instructInput.focus();
          return;
        }
        if (!(await ensureLlm())) return;

        U.setLoading(btn, true);
        try {
          const res = await app.api.llmPolish({
            instruct: current,
            context: String(textArea.value || '').slice(0, 600)
          });
          const ins = String((res && res.instruct) || '').trim();
          if (!ins) {
            U.toast('LLM 没有返回内容', 'warn');
            return;
          }
          instructInput.value = ins;
          st.instruct = ins;
          // 润色后清掉预置/模板选中，避免被顶掉
          if (selectedPresets().length) {
            st.presetIds = {};
            st.presetFamily = '';
          }
          st.designVoiceId = '';
          syncPresetState();
          U.toast('已润色', 'ok');
        } catch (e) {
          /* api 层已 toast */
        } finally {
          if (btn.isConnected) U.setLoading(btn, false);
        }
      }

      /** 台词本：逐行生成指令 */
      async function generateLineInstructsByAI(btn) {
        const lines = String(textArea.value || '')
          .split('\n')
          .map(function (x) { return x.trim(); })
          .filter(Boolean);
        if (lines.length < 2) {
          U.toast('逐行指令要求正文至少有 2 行（每行一句台词）', 'warn');
          textArea.focus();
          return;
        }
        if (!(await ensureLlm())) return;

        U.setLoading(btn, true);
        try {
          const res = await app.api.llmInstructBatch({ lines: lines });
          const items = (res && res.items) || [];
          if (!items.length) {
            U.toast('LLM 没有返回逐行指令', 'warn');
            return;
          }
          st.lineInstructs = items.map(function (it) {
            return String(it.instruct || '');
          });
          renderLineInstructs(items);
          U.toast('已生成 ' + items.length + ' 条逐行指令，可逐条微调', 'ok');
        } catch (e) {
          /* api 层已 toast */
        } finally {
          if (btn.isConnected) U.setLoading(btn, false);
        }
      }

      /** 逐行指令的预览/编辑；只有存在时才渲染 */
      function renderLineInstructs(items) {
        U.clear(lineInstructHost);
        const list = items || [];
        if (!st.lineInstructs || !st.lineInstructs.length) return;

        const wrap = U.el('div', { class: 'sect__note', style: { marginTop: '8px' } });
        wrap.appendChild(U.el('div', {
          text: '逐行指令（' + st.lineInstructs.length + ' 条）——加入任务队列时按行生效，可逐条改：'
        }));

        const box = U.el('div', {
          style: {
            maxHeight: '160px',
            overflowY: 'auto',
            marginTop: '6px',
            border: '1px solid var(--line-2)',
            borderRadius: '6px',
            padding: '6px 8px'
          }
        });

        st.lineInstructs.forEach(function (ins, i) {
          const row = U.el('div', {
            style: {
              display: 'grid',
              gridTemplateColumns: '18px minmax(0,1fr)',
              gap: '6px',
              alignItems: 'start',
              padding: '3px 0'
            }
          });
          row.appendChild(U.el('span', { class: 'u-dim', style: { fontSize: '10px', paddingTop: '5px' }, text: String(i + 1) }));
          const inp = U.el('input', {
            class: 'input',
            type: 'text',
            value: ins || '',
            placeholder: '（空 = 用默认指令）',
            attrs: { spellcheck: 'false' }
          });
          inp.addEventListener('input', function () {
            st.lineInstructs[i] = inp.value;
          });
          row.appendChild(inp);
          box.appendChild(row);
        });

        wrap.appendChild(box);
        const clear = U.el('button', {
          class: 'btn btn--quiet btn--sm',
          type: 'button',
          style: { marginTop: '6px' },
          text: '清除逐行指令'
        });
        clear.addEventListener('click', function () {
          st.lineInstructs = [];
          U.clear(lineInstructHost);
          U.toast('已清除，恢复为统一指令', 'ok');
        });
        wrap.appendChild(clear);
        lineInstructHost.appendChild(wrap);
      }

      function syncVoiceSource() {
        const model = currentModel();
        const designOnly = isDescriptionOnlyModel();
        const usePicker = speakerPickerActive();
        const caps = model ? U.capabilitiesOf(model) : [];

        // 纯描述模型：整块音色区域隐藏，并给出替代方案提示
        voiceSection.style.display = designOnly ? 'none' : '';
        designHint.style.display = designOnly ? '' : 'none';
        if (designOnly) return;

        // Qwen3-TTS（对外单一条目）在指令模式下：内置音色 或 文字描述，二选一
        if (isQwenUmbrella() && st.mode === 'instruct') {
          voiceSection.style.display = '';
          voiceSourceSeg.style.display = '';
          U.clear(voiceSourceSeg);
          [
            { key: 'speaker', label: '内置音色' },
            { key: 'design', label: '文字描述' }
          ].forEach(function (s) {
            const item = U.el('button', {
              class: 'seg__item' + (st.qwenSource === s.key ? ' is-active' : ''),
              type: 'button',
              text: s.label
            });
            item.addEventListener('click', function () {
              if (st.qwenSource === s.key) return;
              st.qwenSource = s.key;
              syncAll();
            });
            voiceSourceSeg.appendChild(item);
          });
          const useSpeaker = st.qwenSource !== 'design';
          libraryHost.style.display = 'none';
          tempHost.style.display = 'none';
          sftHost.style.display = useSpeaker ? '' : 'none';
          if (useSpeaker) {
            renderSftHost();
          } else {
            U.clear(sftHost);
            sftHost.appendChild(U.el('div', {
              class: 'field__hint',
              text: '不选内置音色：下方「自然语言指令」会作为音色描述，从零生成声音'
                + '（可写性别/年龄/质感/语速/情绪/口音）。'
            }));
            renderDesignVoices();
          }
          return;
        }

        // 音色来源切换只在使用克隆音色时才有意义
        voiceSourceSeg.style.display = usePicker ? 'none' : '';
        U.clear(voiceSourceSeg);
        [
          { key: 'library', label: '音色库' },
          { key: 'temp', label: '临时参考音频' }
        ].forEach(function (s) {
          const item = U.el('button', {
            class: 'seg__item' + (st.voiceSource === s.key ? ' is-active' : ''),
            type: 'button',
            text: s.label
          });
          item.addEventListener('click', function () {
            if (st.voiceSource === s.key) return;
            st.voiceSource = s.key;
            syncAll();
          });
          voiceSourceSeg.appendChild(item);
        });

        libraryHost.style.display = !usePicker && st.voiceSource === 'library' ? '' : 'none';
        tempHost.style.display = !usePicker && st.voiceSource === 'temp' ? '' : 'none';
        sftHost.style.display = usePicker ? '' : 'none';

        // 内置说话人
        if (usePicker) {
          renderSftHost();
        } else if (st.voiceSource === 'library') {
          renderLibraryHost();
        } else {
          renderTempHost(caps);
        }
      }

      function renderLibraryHost() {
        U.clear(libraryHost);
        const model = currentModel();
        const voices = familyVoices();

        if (!voices.length) {
          libraryHost.appendChild(U.el('div', { class: 'empty', style: { padding: '16px', marginTop: '8px' } }, [
            U.el('div', { class: 'empty__icon' }, U.icon('mic', 16)),
            U.el('div', { class: 'empty__title', style: { fontSize: '12px' }, text: '当前模型还没有音色' }),
            U.el('div', {
              class: 'empty__text',
              style: { fontSize: '11px' },
              text:
                '音色按家族区分，' + U.familyLabel(model ? model.family : '') + ' 需要自己的参考音频。去音色库上传或录一段即可。'
            }),
            U.el('div', { class: 'empty__actions' }, [
              U.el('button', {
                class: 'btn btn--sm btn--primary',
                type: 'button',
                text: '去音色库新建',
                on: {
                  click: function () {
                    app.navigate('voices');
                  }
                }
              })
            ])
          ]));
          return;
        }

        if (!voices.some(function (v) { return v.id === st.voiceId; })) {
          st.voiceId = voices[0].id;
        }

        const list = U.el('div', { class: 'vpick' });
        voices.forEach(function (v) {
          const item = U.el('button', {
            class: 'vpick__item' + (v.id === st.voiceId ? ' is-active' : ''),
            type: 'button',
            title: v.name + ' · ' + U.fmtDur(v.duration_sec)
          }, [
            U.el('span', { class: 'vpick__radio' }),
            U.el('span', { class: 'vpick__name', text: v.name }),
            U.el('span', { class: 'vpick__meta', text: U.fmtClock(v.duration_sec || 0) })
          ]);
          item.addEventListener('click', function () {
            st.voiceId = v.id;
            Array.prototype.forEach.call(list.children, function (c) {
              c.classList.toggle('is-active', c === item);
            });
          });
          list.appendChild(item);
        });
        libraryHost.appendChild(list);
      }

      function renderSftHost() {
        U.clear(sftHost);
        const model = currentModel();
        const spks = model && Array.isArray(model.preset_spks) ? model.preset_spks : [];
        if (!spks.length) {
          sftHost.appendChild(U.el('div', {
            class: 'field__hint',
            text: '该模型没有内置说话人，请改用其它模式或更换模型。'
          }));
          return;
        }
        if (spks.indexOf(st.spkId) === -1) st.spkId = spks[0];
        const chips = U.el('div', { class: 'chips', style: { marginTop: '4px' } });
        spks.forEach(function (name) {
          const chip = U.el('button', {
            class: 'chip chip--lg' + (name === st.spkId ? ' is-active' : ''),
            type: 'button',
            text: name
          });
          chip.addEventListener('click', function () {
            st.spkId = name;
            Array.prototype.forEach.call(chips.children, function (c) {
              c.classList.toggle('is-active', c === chip);
            });
          });
          chips.appendChild(chip);
        });
        sftHost.appendChild(chips);
        sftHost.appendChild(U.el('div', {
          class: 'field__hint',
          style: { marginTop: '6px' },
          text: '预置音色由模型内置，无需参考音频。'
        }));
      }

      /**
       * 换音（vc）：上传**你自己的录音**作为源音频。
       *
       * 它不是"重新合成"，所以不会丢掉你录音里的表演：
       * 源音频 → speech token（决定说什么、怎么起伏、什么情绪、什么语速）
       * 目标音色 → 音色（prompt token + mel + speaker embedding）
       * 结果 = 你的表演 + 别人的嗓子。
       */
      function renderVcHost() {
        U.clear(vcHost);
        vcHost.appendChild(U.el('div', { class: 'sect__hd' }, [
          U.el('span', { class: 'sect__title', text: '源音频（你的录音）' }),
          U.el('span', {
            class: 'sect__note',
            text: '保留这段话的情绪与语速，只换音色'
          })
        ]));

        const fileInput = U.el('input', {
          type: 'file',
          accept: '.wav,.mp3,.flac,.m4a,audio/wav,audio/mpeg,audio/flac,audio/mp4',
          style: { display: 'none' }
        });
        const drop = U.el('div', { class: 'drop' }, [
          U.icon('upload', 16),
          U.el('div', { text: st.vcSourceFile ? '已选择，点击可更换' : '上传你自己录的那段话' }),
          U.el('div', { class: 'u-dim', style: { fontSize: '10px' }, text: 'wav / mp3 / flac / m4a，建议 ≤30 秒' })
        ]);
        const info = U.el('div', {
          class: 'field__hint',
          text: st.vcSourceFile
            ? st.vcSourceFile.name + (st.vcSourceDuration ? '（' + U.fmtDur(st.vcSourceDuration) + '）' : '')
            : '上面的「音色」选的是目标音色：你想换成谁的声音'
        });

        drop.addEventListener('click', function () { fileInput.click(); });
        drop.addEventListener('dragover', function (e) {
          e.preventDefault();
          drop.classList.add('is-over');
        });
        drop.addEventListener('dragleave', function () { drop.classList.remove('is-over'); });
        drop.addEventListener('drop', function (e) {
          e.preventDefault();
          drop.classList.remove('is-over');
          const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
          if (f) accept(f);
        });
        fileInput.addEventListener('change', function () {
          const f = fileInput.files && fileInput.files[0];
          if (f) accept(f);
        });

        async function accept(file) {
          st.vcSourceFile = file;
          st.vcSourceDuration = 0;
          U.toast('已载入源音频：' + file.name, 'info');
          try {
            const buf = await file.arrayBuffer();
            const decoded = await U.decodeAudio(buf);
            st.vcSourceDuration = decoded.duration;
            if (decoded.duration > 60) {
              U.toast('源音频 ' + decoded.duration.toFixed(0) + ' 秒偏长，换音会明显变慢，建议先裁剪', 'warn');
            }
          } catch (e) {
            /* 浏览器解析不了就交给后端 */
          }
          renderVcHost();
        }

        vcHost.appendChild(drop);
        vcHost.appendChild(fileInput);
        vcHost.appendChild(info);
        vcHost.appendChild(U.el('div', {
          class: 'field__hint',
          text: '换音不走文字：正文留空即可（填了也不会用）。这是唯一能保住原录音表演细节的方式。'
        }));
      }

      function renderTempHost(caps) {
        U.clear(tempHost);
        const needText = st.mode === 'zero_shot';

        const fileInput = U.el('input', {
          type: 'file',
          accept: '.wav,.mp3,.flac,.m4a,audio/wav,audio/mpeg,audio/flac,audio/mp4',
          style: { display: 'none' }
        });
        const drop = U.el('div', { class: 'drop' }, [
          U.icon('upload', 16),
          U.el('div', { text: st.tempFile ? '已选择，点击可更换' : '上传一段参考音频' }),
          U.el('div', { class: 'u-dim', style: { fontSize: '10px' }, text: 'wav / mp3 / flac / m4a，3–30 秒' })
        ]);
        const info = U.el('div', {
          class: 'field__hint',
          text: st.tempFile ? st.tempFile.name + (st.tempDuration ? '（' + U.fmtDur(st.tempDuration) + '）' : '') : '这段音频不会被保存，仅本次合成使用'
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
          if (f) acceptTempFile(f);
        });
        fileInput.addEventListener('change', function () {
          const f = fileInput.files && fileInput.files[0];
          if (f) acceptTempFile(f);
        });

        async function acceptTempFile(file) {
          st.tempFile = file;
          st.tempDuration = 0;
          U.toast('已载入参考音频：' + file.name, 'info');
          try {
            const buf = await file.arrayBuffer();
            const decoded = await U.decodeAudio(buf);
            st.tempDuration = decoded.duration;
            if (decoded.duration < 1.5) U.toast('参考音频偏短（' + decoded.duration.toFixed(1) + ' 秒），可能影响克隆效果', 'warn');
            if (decoded.duration > 30) U.toast('参考音频超过 30 秒，建议裁剪到 10 秒左右', 'warn');
          } catch (e) {
            U.toast('浏览器无法解析这段音频时长，将直接提交由后端判断', 'warn');
          }
          renderTempHost(caps);
        }

        const refLabel = U.el('label', { class: 'field__label' }, [
          U.el('span', { text: '参考文稿' }),
          needText ? U.el('span', { class: 'req', text: '*' }) : null
        ]);
        const refArea = U.el('textarea', {
          class: 'textarea',
          rows: 2,
          placeholder: '参考音频里说的原话，逐字准确',
          attrs: { spellcheck: 'false' },
          value: st.refText || ''
        });
        refArea.addEventListener('input', function () {
          st.refText = refArea.value;
        });

        tempHost.appendChild(drop);
        tempHost.appendChild(fileInput);
        tempHost.appendChild(info);
        tempHost.appendChild(U.el('div', { class: 'field', style: { marginTop: '10px' } }, [
          refLabel,
          refArea,
          U.el('div', {
            class: 'field__hint',
            text: needText
              ? '零样本克隆必须提供逐字文稿。'
              : st.mode === 'cross_lingual'
                ? '跨语种模式文稿可选，填了通常更稳。'
                : '指令模式下文稿可选。'
          })
        ]));
        if (!caps.length) {
          tempHost.appendChild(U.el('div', { class: 'field__hint u-warn', text: '当前模型未声明任何克隆能力。' }));
        }
      }

      function syncInstruct() {
        const model = currentModel();
        const caps = model ? U.capabilitiesOf(model) : [];
        // 换音不读文字，指令区整个藏起来（留着只会让人以为要填）
        const show = st.mode === 'instruct' && caps.indexOf('instruct') !== -1;
        instructHost.style.display = show ? '' : 'none';
        if (show) {
          renderPresets();
          syncPresetState();
        }
        // 换音的源音频区只在 vc 模式出现
        const vcMode = st.mode === 'vc';
        vcHost.style.display = vcMode ? '' : 'none';
        if (vcMode) renderVcHost();
      }

      /**
       * 互斥类别对：方言和外语不可能同时成立（"用四川话表达，请用英语表达" 没意义）。
       * 选了一边，另一边的所有选项整体置灰。
       */
      const EXCLUSIVE = [['方言', '语言']];

      /** 已选预设，按预设列表顺序返回（顺序稳定，摘要不会跳） */
      function selectedPresets() {
        const ids = st.presetIds || {};
        return (state.presets || []).filter(function (p) {
          return ids[p.category] === p.id;
        });
      }

      /**
       * 预置是"隐式生效"的：点击只记状态，不写输入框。
       *
       * 选择规则（用户明确要求）：
       *   - 同类别内互斥：只能有一个方言、一个情感……
       *   - 跨类别可组合：方言 + 情感 + 语速 可以同时选中
       *   - 方言 ↔ 语言 互斥：选了方言，外语选项整体置灰
       *   - 再点同一个 = 取消选中
       */
      function selectPreset(preset) {
        if (!st.presetIds) st.presetIds = {};
        const cat = preset.category;
        if (st.presetIds[cat] === preset.id) {
          delete st.presetIds[cat];
        } else {
          st.presetIds[cat] = preset.id;
          EXCLUSIVE.forEach(function (pair) {
            const idx = pair.indexOf(cat);
            if (idx === -1) return;
            delete st.presetIds[pair[1 - idx]];   // 清掉互斥类别的选择
          });
        }
        const model = currentModel();
        st.presetFamily = selectedPresets().length ? (model ? model.family : '') : '';
        syncPresetState();
      }

      /** 该类别是否被某个互斥类别占用；返回占用的类别名，没有则空串 */
      function categoryBlockedBy(category) {
        const ids = st.presetIds || {};
        for (let i = 0; i < EXCLUSIVE.length; i++) {
          const pair = EXCLUSIVE[i];
          const idx = pair.indexOf(category);
          if (idx === -1) continue;
          const other = pair[1 - idx];
          if (ids[other]) return other;
        }
        return '';
      }

      /** 把选中态同步到：chip 高亮/置灰 + aria-pressed + 顶部摘要 */
      function syncPresetState() {
        const chosen = selectedPresets();
        const ids = {};
        chosen.forEach(function (p) { ids[p.category] = p.id; });

        presetButtons.forEach(function (b) {
          const p = b.preset;
          const on = ids[p.category] === p.id;
          const blockedBy = on ? '' : categoryBlockedBy(p.category);
          b.chip.classList.toggle('is-active', on);
          b.chip.classList.toggle('is-blocked', !!blockedBy);
          b.chip.setAttribute('aria-pressed', on ? 'true' : 'false');
          b.chip.disabled = !!blockedBy;
          b.chip.title = blockedBy
            ? '已选择「' + blockedBy + '」，与本类别互斥；先取消它才能选'
            : (p.text || '') + (p.official === false ? '\n（扩展措辞，未经官方验证）' : '');
        });

        // 输入框**始终保持可编辑**：预置和自定义文本是叠加关系，不是互斥关系。
        // 之前把它 disabled 掉，导致鼠标显示"禁止"、用户以为自己不能写，很别扭。
        const custom = String(st.instruct || '').trim();
        if (chosen.length) {
          const names = chosen.map(function (p) { return '「' + p.label + '」'; }).join(' + ');
          let base = custom
            ? '已选 ' + names + '，会与下方自定义文本一起拼成一条 instruct（预置在前）。'
            : '已选 ' + names + '，合成时会组合成一条 instruct（单条时用官方原句）；下方仍可补充自定义要求。';
          // 方言类预设加提示：
          // ① 粤语/闽南话与普通话音系差距大，指令只改发音不负责翻译，正文必须换字词；
          // ② 其它方言普遍受训练数据限制，用方言词汇能显著加强效果。
          const dialect = chosen.find(function (p) { return p.category === '方言'; });
          let dialectNote = '';
          if (dialect) {
            if (/广东话|粤语|闽南话/.test(dialect.label || '')) {
              dialectNote = ' ⚠ 粤语/闽南话是「发音指令」不是「翻译指令」：正文请用该方言的字词书写（例：今日天气几好，我哋下昼去公园行下），否则会读成带口音的普通话。';
            } else {
              dialectNote = ' 提示：方言受训练数据限制，强弱不一；正文里带上该方言的词汇（如四川话「巴适/啥子」、东北话「嘎达/唠嗑」）会明显更地道。想固定口音可用「方言音色」：拿满意的方言音频建一个音色，之后直接用它朗读。';
            }
          }
          instructHint.textContent = base + dialectNote;
          instructHint.classList.add('field__hint--warn');
        } else {
          instructHint.textContent =
            '点击即生效，不写进输入框。同类互斥、跨类可组合（如 方言+情感+语速）；方言与外语互斥。虚线边框 = 扩展措辞。';
          instructHint.classList.remove('field__hint--warn');
        }

        renderPresetSummary();
      }

      /** 跨类别组合：用后端下发的 compose 规则拼，避免客户端硬编码 CV3 前缀。
       *  extra 是用户在下方自定义输入框里补充的要求，排在预置之后一起拼。 */
      function composeInstruct(chosen, extra) {
        const model = currentModel();
        const family = model ? model.family : 'cosyvoice3';
        const rule = state.presetsCompose || {};
        const prefix = typeof rule.prefix === 'string'
          ? rule.prefix
          : (family === 'cosyvoice3' ? 'You are a helpful assistant. ' : '');
        const join = rule.join || '，';
        const suffix = typeof rule.suffix === 'string'
          ? rule.suffix
          : (family === 'cosyvoice3' ? '。<|endofprompt|>' : '<|endofprompt|>');
        const parts = chosen
          .map(function (p) { return String(p.fragment || '').trim(); })
          .filter(Boolean);
        if (extra) parts.push(extra);
        // 逐段去掉结尾标点，否则"…聊天。" 拼上 join 再补 suffix 会出现「。。」
        const cleaned = parts.map(function (s) {
          return s.replace(/[。．.！!？?；;，,、\s]+$/, '');
        }).filter(Boolean);
        return (prefix + cleaned.join(join) + suffix).trim();
      }

      function renderPresetSummary() {
        if (!presetSummary) return;
        U.clear(presetSummary);
        const chosen = selectedPresets();
        if (!chosen.length) {
          presetSummary.appendChild(
            U.el('div', { class: 'preset-current__empty', text: '当前没有预置指令 · 可自定义或在下方选择' })
          );
          return;
        }
        presetSummary.appendChild(
          U.el('span', { class: 'preset-current__label', text: '已选 ' + chosen.length + ' 条' })
        );
        chosen.forEach(function (preset) {
          const chip = U.el('span', { class: 'preset-current__chip' }, [
            U.el('span', { class: 'preset-current__name', text: preset.label }),
            U.el('span', { class: 'preset-current__cat', text: preset.category })
          ]);
          const clear = U.el('button', {
            class: 'preset-current__clear',
            type: 'button',
            title: '移除这条预设',
            attrs: { 'aria-label': '移除预设「' + preset.label + '」' }
          }, U.icon('x', 11));
          clear.addEventListener('click', function () {
            selectPreset(preset);   // 已在选中态 → 点一次即取消
          });
          chip.appendChild(clear);
          presetSummary.appendChild(chip);
        });
        const clearAll = U.el('button', {
          class: 'preset-current__clear-all',
          type: 'button',
          text: '全部清除'
        });
        clearAll.addEventListener('click', function () {
          st.presetIds = {};
          st.presetFamily = '';
          syncPresetState();
        });
        presetSummary.appendChild(clearAll);
      }

      /**
       * 预置指令按 category 分组，**严格保持后端返回顺序**（语速是 很慢→慢→正常→快→很快）。
       * official === false 用虚线边框轻量标记，但不隐藏、不重排。
       */
      function renderPresets() {
        U.clear(presetChips);
        presetButtons = [];
        const presets = state.presets || [];
        if (!presets.length) {
          presetChips.appendChild(
            U.el('span', { class: 'u-dim', style: { fontSize: '10px' }, text: '后端没有返回预置指令，可手写 instruct' })
          );
          return;
        }

        const groups = new Map();
        presets.forEach(function (p) {
          const key = p.category || '通用';
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(p);
        });

        groups.forEach(function (list, category) {
          const chips = U.el('div', { class: 'chips' });
          list.forEach(function (p) {
            const experimental = p.official === false;
            const chip = U.el('button', {
              class: 'chip chip--preset' + (experimental ? ' chip--exp' : ''),
              type: 'button',
              text: p.label || p.id,
              title: (p.text || '') + (experimental ? '\n（扩展措辞，未经官方验证）' : ''),
              attrs: { 'aria-pressed': 'false' }
            });
            chip.addEventListener('click', function () {
              selectPreset(p);
            });
            presetButtons.push({ chip: chip, preset: p });
            chips.appendChild(chip);
          });
          presetChips.appendChild(
            U.el('div', { class: 'chip-group' }, [
              U.el('span', { class: 'chip-group__label', text: category, title: category }),
              chips
            ])
          );
        });

        syncPresetState();
      }

      function syncParams() {
        const model = currentModel();
        const speed = Number(st.speed) || 1;
        speedInput.value = String(speed);
        speedVal.textContent = speed.toFixed(2) + 'x';
        speedInput.style.setProperty('--fill', ((speed - 0.5) / 1.5) * 100 + '%');
        speedInput.disabled = !!(model && model.supports_speed === false);

        seedInput.value = String(st.seed || 0);

        // 流式开关的可用性：语速≠1 时后端内部 assert 不允许流式，UI 直接关掉
        const canStream = !!(model && model.supports_stream !== false);
        const degraded = speed !== 1;
        streamSwitch.classList.toggle('is-on', !!st.stream && canStream && !degraded);
        let hint = '边生成边播放，首块到达即出声';
        if (!canStream) hint = '当前模型不支持流式';
        else if (degraded) hint = '语速≠1.00x：已自动关闭流式（后端不支持变速流式）';
        streamRow.classList.toggle('is-disabled', !canStream || degraded);
        streamRow.querySelector('.switch-row__hint').textContent = hint;

        saveSwitch.classList.toggle('is-on', !!st.saveWork);
        costHint.textContent = degraded && st.stream
          ? '语速 ' + speed.toFixed(2) + 'x：本次将按非流式整段合成'
          : '首块约 5 秒出声，长文本才明显';
      }

      function syncAll() {
        syncModes();
        syncVoiceSource();
        syncInstruct();
        syncParams();
        syncText();
      }

      /* ================================================================
         事件绑定
         ================================================================ */

      textArea.addEventListener('input', U.debounce(syncText, 120));

      speedInput.addEventListener('input', function () {
        st.speed = Number(speedInput.value);
        syncParams();
        syncText();
      });

      seedInput.addEventListener('input', function () {
        const n = Number(seedInput.value);
        st.seed = isFinite(n) ? n : 0;
      });

      function toggleStream() {
        const model = currentModel();
        if (model && model.supports_stream === false) {
          U.toast('当前模型不支持流式合成', 'warn');
          return;
        }
        if (Number(st.speed) !== 1) {
          U.toast('语速不为 1.00x 时后端不支持流式，把语速调回 1.00x 即可开启', 'warn');
          return;
        }
        st.stream = !st.stream;
        syncParams();
      }

      streamRow.addEventListener('click', function (e) {
        if (e.target === streamSwitch) return; // switch 自己处理，避免触发两次
        toggleStream();
      });
      streamSwitch.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleStream();
      });

      saveRow.addEventListener('click', function (e) {
        if (e.target === saveSwitch) return;
        st.saveWork = !st.saveWork;
        syncParams();
      });
      saveSwitch.addEventListener('click', function (e) {
        e.stopPropagation();
        st.saveWork = !st.saveWork;
        syncParams();
      });

      instructInput.addEventListener('input', function () {
        st.instruct = instructInput.value;
        // 有预置时，提示语要跟着"是否补充了自定义要求"变化
        if (selectedPresets().length) syncPresetState();
      });

      // AI 写指令：让用户配置的 LLM 根据正文自动拟一条指令/音色描述
      const aiInstructBtn = U.el('button', {
        class: 'btn btn--quiet btn--sm',
        type: 'button',
        title: '读取正文，用你配置的 LLM 自动写一条指令',
        text: 'AI 写指令'
      });
      aiInstructBtn.addEventListener('click', function () {
        generateInstructByAI(aiInstructBtn);
      });

      // 润色：把当前输入框里的指令改写得更 TTS 友好（手写的也能润）
      const polishBtn = U.el('button', {
        class: 'btn btn--quiet btn--sm',
        type: 'button',
        title: '让 LLM 把框里这条指令改写得更好用',
        text: '润色'
      });
      polishBtn.addEventListener('click', function () {
        polishInstructByAI(polishBtn);
      });

      // 逐行写指令：台词本场景，每行一条不同的指令
      const batchBtn = U.el('button', {
        class: 'btn btn--quiet btn--sm',
        type: 'button',
        title: '按行拆分正文，为每一行单独生成指令（广播剧/多角色）',
        text: '逐行写指令'
      });
      batchBtn.addEventListener('click', function () {
        generateLineInstructsByAI(batchBtn);
      });
      const llmSettingBtn = U.el('button', {
        class: 'btn btn--quiet btn--sm',
        type: 'button',
        title: '配置 LLM 接口',
        text: 'LLM 设置'
      });
      llmSettingBtn.addEventListener('click', function () {
        openLlmSettings();
      });

      instructHost.appendChild(U.el('div', { class: 'sect__hd' }, [
        U.el('span', { class: 'sect__title', text: '自然语言指令' }),
        U.el('span', {
          class: 'sect__note',
          style: { marginLeft: 'auto', display: 'flex', gap: '6px', alignItems: 'center' }
        }, [aiInstructBtn, polishBtn, batchBtn, llmSettingBtn])
      ]));
      // 当前生效的预置必须一眼看得到：摘要 chip + 一键清除
      instructHost.appendChild(presetSummary);
      instructHost.appendChild(lineInstructHost);
      instructHost.appendChild(instructInput);
      instructHost.appendChild(instructHint);
      instructHost.appendChild(designHint);
      instructHost.appendChild(
        U.el('div', { class: 'sect__note preset-groups-title', text: '预置指令（同类互斥 · 跨类可组合）' })
      );
      instructHost.appendChild(presetChips);

      /* ================================================================
         校验与提交
         ================================================================ */

      function buildRequest() {
        const model = currentModel();
        if (!model) {
          U.toast('还没有可用模型，请确认后端已载入模型', 'err');
          return null;
        }
        // 直接读输入框而不是 st.text：字数统计是 120ms debounce 的，
        // 用户打完字立刻按 Ctrl+Enter 时 st.text 可能还是旧值（会误判为"没有文本"）
        const text = String(textArea.value || st.text || '').trim();
        st.text = text;
        const isVc = st.mode === 'vc';
        if (!text && !isVc) {
          U.toast('请先输入要合成的文本', 'warn');
          textArea.focus();
          return null;
        }
        if (isVc && !st.vcSourceFile) {
          U.toast('换音需要先上传你自己的录音（源音频）', 'warn');
          return null;
        }
        if (!U.isModeSupported(model, st.mode)) {
          U.toast('当前模型不支持「' + U.modeLabel(st.mode) + '」模式', 'err');
          return null;
        }

        const payload = {
          model_id: model.id,
          text: text,
          mode: st.mode,
          speed: Number(st.speed) || 1,
          seed: Math.round(Number(st.seed) || 0),
          text_frontend: true,
          format: 'wav',
          save_work: !!st.saveWork
        };

        let promptFile = null;

        if (isDescriptionOnlyModel() || qwenDesignMode()) {
          // 纯文字描述：音色完全由 instruct 决定，不需要 speaker/参考音频
          if (!String(st.instruct || '').trim() && !selectedPresets().length) {
            U.toast('这个模式靠文字描述生成音色，请在上方填写音色描述', 'warn');
            instructInput.focus();
            return null;
          }
        } else if (isQwenUmbrella() && st.mode === 'instruct') {
          // 界面此刻只提供「内置音色 / 文字描述」二选一（见 syncVoiceSource），
          // 请求必须与界面一致：选了内置音色就发 spk_id。不能走下面的
          // speakerPickerActive()——它带「音色库里没有同族克隆音色」这条隐含条件，
          // 一旦库里有克隆音色就会偷偷改成发 voice_id，用户选了 A 却合成出 B。
          const spks = Array.isArray(model.preset_spks) ? model.preset_spks : [];
          if (spks.indexOf(st.spkId) === -1) st.spkId = spks[0];
          if (st.spkId) payload.spk_id = st.spkId;
        } else if (speakerPickerActive()) {
          const spks = Array.isArray(model.preset_spks) ? model.preset_spks : [];
          if (!spks.length) {
            U.toast('该模型没有内置音色，请改用克隆模式', 'err');
            return null;
          }
          if (spks.indexOf(st.spkId) === -1) st.spkId = spks[0];
          payload.spk_id = st.spkId;
        } else if (st.voiceSource === 'library') {
          const voice = familyVoices().find(function (v) {
            return v.id === st.voiceId;
          });
          if (!voice) {
            U.toast('请先在音色库为当前模型创建一个音色', 'err');
            st.voiceId = '';
            app.navigate('voices');
            return null;
          }
          payload.voice_id = voice.id;
        } else {
          if (!st.tempFile) {
            U.toast('请先上传临时参考音频', 'warn');
            return null;
          }
          promptFile = st.tempFile;
          const refText = String(st.refText || '').trim();
          if (st.mode === 'zero_shot' && !refText) {
            U.toast('零样本克隆需要填写参考文稿', 'warn');
            return null;
          }
          if (refText) payload.prompt_text = refText;
        }

        if (st.mode === 'instruct') {
          // 预置「隐式生效」：点预置不写进输入框。
          // 预置与自定义文本是**叠加**关系：
          //   只选 1 条且没写自定义 → 用官方原句 text（措辞最准）
          //   选了多条 / 有自定义   → 用 fragment 按 compose 规则拼，自定义排在最后
          const chosen = selectedPresets();
          const custom = String(st.instruct || '').trim();
          const family = model && model.family ? model.family : '';
          let ins;
          if (family === 'qwen3tts') {
            // Qwen3-TTS 的 instruct 是**普通自然语言**，不能带 CV3 的
            // "You are a helpful assistant. …<|endofprompt|>" 包装，
            // 所以只用预置的 fragment（去掉前缀和 EOP）拼，自定义文本排最后。
            const parts = chosen
              .map(function (p) { return String(p.fragment || '').trim(); })
              .filter(Boolean);
            if (custom) parts.push(custom);
            ins = parts.join('，');
          } else if (!chosen.length) {
            ins = custom;
          } else if (chosen.length === 1 && !custom) {
            // 单条且无自定义 → 用官方原句，措辞最准
            ins = String(chosen[0].text || '').trim();
          } else {
            ins = composeInstruct(chosen, custom);
          }
          if (!ins) {
            U.toast('指令模式需要选一个预置指令，或自己填写 instruct 文本', 'warn');
            if (!chosen.length) instructInput.focus();
            return null;
          }
          payload.instruct = ins;
        }

        return {
          payload: payload,
          promptFile: promptFile,
          // 换音：源音频单独上传，不走 prompt_wav
          sourceFile: isVc ? st.vcSourceFile : null,
          model: model,
          mode: st.mode,
          text: text
        };
      }

      function buildJobRequest() {
        const req = buildRequest();
        if (!req) return null;
        // 换音的源音频走 multipart 上传，队列接口没有这个字段，暂不支持排队
        if (st.mode === 'vc') {
          U.toast('换音暂不支持加入任务队列，请直接用「合成」', 'warn');
          return null;
        }
        // 队列接口没有 prompt_wav 字段，临时参考音频无法排队
        if (req.promptFile) {
          U.toast('任务队列只接受音色库里的音色，请先用临时音频在音色库建一个音色', 'warn');
          return null;
        }
        const p = req.payload;
        // 台词本逐行指令：段必须按行切，否则指令和台词对不上
        const hasLineInstructs = Array.isArray(st.lineInstructs) && st.lineInstructs.length > 0;
        const lineCount = String(p.text || '').split('\n').filter(function (x) {
          return x.trim();
        }).length;
        if (hasLineInstructs && st.lineInstructs.length !== lineCount) {
          U.toast(
            '逐行指令有 ' + st.lineInstructs.length + ' 条，但正文有 ' + lineCount +
            ' 行，对不上。请重新生成逐行指令',
            'warn'
          );
          return null;
        }
        return {
          model_id: p.model_id,
          text: p.text,
          mode: p.mode,
          voice_id: p.voice_id || null,
          spk_id: p.spk_id || null,
          prompt_text: null,
          instruct: p.instruct || null,
          speed: p.speed,
          seed: p.seed,
          split: hasLineInstructs ? 'line' : 'auto',
          gap_ms: 250,
          title: '合成 ' + stamp(),
          tags: [],
          line_instructs: hasLineInstructs ? st.lineInstructs : []
        };
      }

      async function submit(asJob) {
        if (busy) return;
        if (asJob) {
          const job = buildJobRequest();
          if (!job) return;
          setBusy(true, '提交队列…');
          try {
            const res = await app.api.createJob(job);
            U.toast('已加入队列：' + (res && res.segments ? res.segments + ' 段' : '已排队'), 'ok');
            if (app.jobs) app.jobs.refresh({ silent: true });
          } catch (e) {
            /* api 层已提示 */
          } finally {
            setBusy(false);
          }
          return;
        }

        const req = buildRequest();
        if (!req) return;

        if (effectiveStream()) {
          await runStreaming(req);
        } else {
          await runOnce(req);
        }
      }

      function setBusy(on, label) {
        busy = on;
        U.setLoading(synthBtn, on);
        jobBtn.disabled = on;
        if (on && label) {
          // is-loading 会把文字变透明，这里用 title 承载阶段信息
          synthBtn.title = label;
        } else {
          synthBtn.title = '';
        }
      }

      /* ================================================================
         一次性合成
         ================================================================ */

      async function runOnce(req) {
        clearResult();
        const started = performance.now();
        setBusy(true, '合成中…');
        resultSub.textContent = '合成中…';
        renderLoading('正在合成，请稍候…');

        try {
          const res = await app.api.tts(req.payload, req.promptFile, undefined, req.sourceFile);
          const blob = await res.blob();
          const meta = readAudioHeaders(res);
          const peaksInfo = await peaksFromBlob(blob);
          if (destroyed) return;
          // 惰性加载模式下，合成成功说明权重已在显存里：就地更新状态条，别一直显示"未加载"
          if (app.markModelLoaded) app.markModelLoaded(req.payload.model_id);
          renderDone({
            blob: blob,
            peaks: peaksInfo.peaks,
            duration: meta.duration || peaksInfo.duration,
            meta: meta,
            elapsedMs: performance.now() - started,
            degraded: false
          });
        } catch (e) {
          renderError(e);
        } finally {
          setBusy(false);
          resultSub.textContent = '就绪';
        }
      }

      /* ================================================================
         流式合成
         ================================================================ */

      async function runStreaming(req) {
        clearResult();
        streamStopRequested = false;
        setBusy(true, '流式合成中…');
        resultSub.textContent = '流式合成中…';

        const panel = buildStreamPanel();
        streamPanel = panel;
        resultBody.appendChild(panel.root);

        streamAbort = new AbortController();
        const abortRef = streamAbort;

        const player = new O.StreamPlayer({
          onState: function (s) {
            panel.setState(s);
          },
          onProgress: function (info) {
            panel.setProgress(info);
          },
          onEnd: function (result) {
            streamRef = null;
            if (destroyed) return;
            const meta = streamMeta || {};
            renderDone({
              blob: result.wav,
              peaks: result.peaks,
              duration: result.durationSec,
              meta: meta,
              // 流式只统计"生成"耗时，不把后面的播放时间算进去
              elapsedMs: panel.startedAt
                ? (panel.readDoneAt || performance.now()) - panel.startedAt
                : 0,
              degraded: false
            });
            setBusy(false);
            resultSub.textContent = '流式完成';
          },
          onError: function (err) {
            streamRef = null;
            if (destroyed) return;
            renderError(err);
            setBusy(false);
            resultSub.textContent = '失败';
          }
        });
        streamRef = player;

        try {
          const res = await app.api.ttsStream(req.payload, req.promptFile, { signal: abortRef.signal });
          panel.meta = readAudioHeaders(res);
          streamMeta = panel.meta;
          panel.startedAt = performance.now();

          // speed != 1.0 时后端不支持流式：仍然给 PCM，但一次性到齐，
          // 并通过 X-Speed-Degraded 标记出来。这里只做提示，不改播放链路
          // （PCM 分块与否都能被 StreamPlayer 正确排程）。
          if (panel.meta.speedDegraded) {
            U.toast('语速不为 1.0，已自动切换为整段合成', 'warn');
            panel.markDegraded();
          }

          if (!O.StreamPlayer.isPcm(res)) {
            // 契约：speed != 1.0 时后端会降级成整段 wav
            const blob = await res.blob();
            const peaksInfo = await peaksFromBlob(blob);
            if (destroyed) return;
            renderDone({
              blob: blob,
              peaks: peaksInfo.peaks,
              duration: panel.meta.duration || peaksInfo.duration,
              meta: panel.meta,
              elapsedMs: performance.now() - panel.startedAt,
              degraded: true
            });
            streamRef = null;
            setBusy(false);
            resultSub.textContent = '已按非流式返回';
            return;
          }

          await player.start(res);
          if (destroyed) return;
          if (streamStopRequested) return; // 停止路径已经自己出结果了

          // start() 在"网络读完"时就返回，音频还在播：先放开按钮，
          // 结果等 onEnd（播放排空）再落位。
          if (!player.finished) {
            panel.readDoneAt = performance.now();
            setBusy(false);
            resultSub.textContent = '流式播放中…';
          }
        } catch (e) {
          if (e && e.kind === 'abort') {
            // 用户主动停止：结果已由上面的分支处理，这里只兜底恢复按钮
            setBusy(false);
          } else {
            renderError(e);
            setBusy(false);
            resultSub.textContent = '失败';
          }
        } finally {
          streamAbort = null;
          streamPanel = null;
        }
      }

      /** 流式播放中的面板：LIVE 标识 + 播放进度 + 缓冲状态 + 停止 */
      function buildStreamPanel() {
        const playFill = U.el('div', { class: 'stream-panel__played' });
        const bufFill = U.el('div', { class: 'stream-panel__buffered' });
        const track = U.el('div', { class: 'stream-panel__track' }, [bufFill, playFill]);
        const timeEl = U.el('div', { class: 'stream-panel__time', text: '0:00.0' });
        const stateEl = U.el('div', { class: 'stream-panel__state' }, [
          U.el('span', { class: 'dot' }),
          U.el('span', { text: '连接中' })
        ]);
        const chunkEl = U.el('span', { class: 'u-dim', text: '已收 0 块' });
        const noteEl = U.el('div', {
          class: 'stream-panel__note',
          style: { display: 'none' },
          text: '语速不为 1.0：后端已降级为整段合成，数据一次到齐（播放仍然正常）'
        });

        const stopBtn = U.el('button', { class: 'btn btn--sm btn--ghost', type: 'button' }, [
          U.icon('stop', 10),
          U.el('span', { text: '停止' })
        ]);
        stopBtn.addEventListener('click', function () {
          stopStreaming();
        });

        const root = U.el('div', { class: 'stream-panel' }, [
          U.el('div', { class: 'stream-panel__hd' }, [
            U.el('div', { class: 'stream-panel__live' }, [U.el('i'), U.el('span', { text: 'LIVE' })]),
            timeEl
          ]),
          track,
          noteEl,
          U.el('div', { class: 'stream-panel__ft' }, [stateEl, chunkEl, U.el('span', { style: { marginLeft: 'auto' } }, [stopBtn])])
        ]);

        const api = {
          root: root,
          meta: null,
          startedAt: 0,
          _ended: false,
          markDegraded: function () {
            noteEl.style.display = '';
          },
          ended: function () {
            return api._ended;
          },
          setState: function (s) {
            const map = {
              preparing: '准备中',
              receiving: '接收中',
              playing: '播放中',
              buffering: '缓冲中',
              ended: '已完成',
              stopped: '已停止',
              error: '出错'
            };
            stateEl.className = 'stream-panel__state';
            if (s === 'buffering') stateEl.classList.add('is-buffering');
            if (s === 'playing' || s === 'receiving') stateEl.classList.add('is-playing');
            stateEl.lastChild.textContent = map[s] || s;
            if (s === 'ended' || s === 'stopped' || s === 'error') {
              api._ended = true;
              stopBtn.disabled = true;
            }
          },
          setProgress: function (info) {
            const total = info.expectedSec > 0 ? info.expectedSec : Math.max(info.bufferedSec, 0.1);
            const playedPct = U.clamp(info.playedSec / total, 0, 1) * 100;
            const bufPct = U.clamp(info.bufferedSec / total, 0, 1) * 100;
            playFill.style.width = playedPct.toFixed(2) + '%';
            bufFill.style.width = bufPct.toFixed(2) + '%';
            timeEl.textContent = U.fmtClock(info.playedSec) + (info.expectedSec > 0 ? ' / ' + U.fmtClock(info.expectedSec) : '');
            chunkEl.textContent = '已收 ' + info.chunks + ' 块';
            if (info.buffering) api.setState('buffering');
            else if (stateEl.textContent === '缓冲中' || stateEl.textContent === '连接中' || stateEl.textContent === '接收中') {
              api.setState('playing');
            }
          }
        };
        return api;
      }

      /**
       * 停止流式播放 —— "停止"结果的唯一出口。
       * 两种时机都要能收尾：
       *   · 还在读流时点停止 → 用已收到的块拼出部分结果
       *   · 读完了、还在播时点停止 → 同样落到部分结果，而不是让界面停在"播放中"
       * silent 用于销毁/清空结果时不渲染。
       */
      function stopStreaming(opts) {
        const o = opts || {};
        const player = streamRef;
        streamStopRequested = true;
        if (player) player.stop();
        if (streamAbort) {
          try {
            streamAbort.abort();
          } catch (e) {
            /* ignore */
          }
        }
        if (o.silent || destroyed || !player) return;
        if (player.finished) return; // 正常播完，onEnd 已经渲染过结果
        streamRef = null;

        if (player.chunks && player.chunks.length) {
          const pcm = U.joinInt16(player.chunks);
          renderDone({
            blob: U.pcm16ToWav(pcm, player.sampleRate),
            peaks: U.peaksFromInt16(pcm, 120),
            duration: pcm.length / player.sampleRate,
            meta: streamMeta || {},
            partial: true
          });
          resultSub.textContent = '已停止（部分音频）';
        } else {
          renderError(new Error('已停止，还没有收到音频数据'));
          resultSub.textContent = '已停止';
        }
        setBusy(false);
      }

      /* ================================================================
         结果渲染
         ================================================================ */

      function clearResult() {
        // 上一次流式播放可能还没播完：静默停掉，避免两路音频叠在一起
        if (streamRef && !streamRef.finished) {
          stopStreaming({ silent: true });
        }
        streamRef = null;
        streamMeta = null;
        if (currentPlayer) {
          currentPlayer.destroy();
          currentPlayer = null;
        }
        if (lastResult && lastResult.url) {
          URL.revokeObjectURL(lastResult.url);
        }
        lastResult = null;
        U.clear(resultBody);
        resultSub.textContent = '尚未合成';
      }

      function renderLoading(message) {
        U.clear(resultBody);
        const started = performance.now();
        const elapsed = U.el('span', { class: 'u-num u-dim', text: '已用 0.0 秒' });
        const bar = U.el('div', { class: 'progress is-indeterminate' }, [U.el('div', { class: 'progress__bar' })]);
        const box = U.el('div', { class: 'result__body', style: { gap: '12px' } }, [
          U.el('div', { class: 'result__placeholder', style: { padding: '0 0 4px' }, text: message }),
          bar,
          U.el('div', { style: { display: 'flex', justifyContent: 'space-between' } }, [
            U.el('span', { class: 'u-dim', style: { fontSize: '11px' }, text: '模型换入显存可能需要十几秒' }),
            elapsed
          ])
        ]);
        resultBody.appendChild(box);

        if (elapsedTimer) clearInterval(elapsedTimer);
        elapsedTimer = setInterval(function () {
          if (destroyed || !elapsed.isConnected) {
            clearInterval(elapsedTimer);
            elapsedTimer = 0;
            return;
          }
          elapsed.textContent = '已用 ' + ((performance.now() - started) / 1000).toFixed(1) + ' 秒';
        }, 100);
      }

      function renderError(err) {
        if (destroyed) return;
        if (currentPlayer) {
          currentPlayer.destroy();
          currentPlayer = null;
        }
        U.clear(resultBody);
        const msg = (err && err.message) || '合成失败';
        resultSub.textContent = '失败';
        resultBody.appendChild(U.el('div', { class: 'result__body' }, [
          U.el('div', { class: 'banner banner--err' }, [
            U.icon('alert', 14),
            U.el('div', {}, [
              U.el('div', { text: msg }),
              err && err.detail
                ? U.el('div', { style: { marginTop: '4px', opacity: '.72', fontSize: '11px' }, text: String(err.detail).slice(0, 200) })
                : null
            ])
          ]),
          U.el('div', { class: 'result__actions' }, [
            U.el('button', {
              class: 'btn btn--ghost btn--sm',
              type: 'button',
              text: '重试',
              on: {
                click: function () {
                  submit(false);
                }
              }
            })
          ])
        ]));
      }

      function renderDone(info) {
        if (destroyed) return;
        if (currentPlayer) {
          currentPlayer.destroy();
          currentPlayer = null;
        }
        U.clear(resultBody);

        const url = URL.createObjectURL(info.blob);
        lastResult = { blob: info.blob, url: url, meta: info.meta, duration: info.duration };
        resultSub.textContent = info.partial ? '已停止（部分音频）' : '合成完成';

        const player = O.createPlayer({ waveClass: 'wave--result' });
        currentPlayer = player;

        const body = U.el('div', { class: 'result__body' });
        const playerHost = U.el('div');
        playerHost.appendChild(player.mount());
        body.appendChild(playerHost);
        player.load({ blob: info.blob, peaks: info.peaks, duration: info.duration });
        setTimeout(function () {
          if (!destroyed && player) player.repaint();
        }, 60);

        const meta = info.meta || {};
        const metaRow = U.el('div', { class: 'result__meta' });
        const pushMeta = function (label, value) {
          if (value === null || value === undefined || value === '') return;
          metaRow.appendChild(U.el('span', {}, [
            U.el('span', { text: label + ' ' }),
            U.el('b', { text: String(value) })
          ]));
        };
        pushMeta('时长', U.fmtClock(info.duration || meta.duration || 0));
        if (meta.rtf !== null && meta.rtf !== undefined) pushMeta('RTF', Number(meta.rtf).toFixed(2));
        if (meta.model) pushMeta('模型', meta.model);
        if (meta.voice) pushMeta('音色', meta.voice);
        if (meta.seed !== null && meta.seed !== undefined && meta.seed !== '') pushMeta('种子', meta.seed);
        if (info.elapsedMs > 0) pushMeta('耗时', U.fmtMs(info.elapsedMs));
        if (metaRow.children.length) body.appendChild(metaRow);

        if (info.degraded) {
          body.appendChild(U.el('div', { class: 'banner' }, [
            U.icon('info', 14),
            U.el('div', {
              text: '后端按非流式整段返回（通常因为语速不为 1.0）。听感一致，只是没有边生成边播。'
            })
          ]));
        }
        if (info.partial) {
          body.appendChild(U.el('div', { class: 'banner banner--warn' }, [
            U.icon('alert', 14),
            U.el('div', { text: '播放被中途停止，这里保存的是已经收到的部分音频。' })
          ]));
        }

        const actions = U.el('div', { class: 'result__actions' });
        const dlName = (meta.voice ? meta.voice.replace(/[\\/:*?"<>|]/g, '') + '-' : 'opentts-') + stamp() + '.wav';
        const dlBtn = U.el('button', { class: 'btn btn--ghost btn--sm', type: 'button' }, [
          U.icon('download', 13),
          U.el('span', { text: '下载 WAV' })
        ]);
        dlBtn.addEventListener('click', function () {
          const a = document.createElement('a');
          a.href = url;
          a.download = dlName;
          document.body.appendChild(a);
          a.click();
          a.remove();
        });
        actions.appendChild(dlBtn);

        // 「存为音色」：把这次生成的声音变成可复用的音色（官方 Voice Design then Clone 的入口）
        if (meta.workId) {
          const saveVoiceBtn = U.el('button', { class: 'btn btn--ghost btn--sm', type: 'button' }, [
            U.icon('mic', 13),
            U.el('span', { text: '存为音色' })
          ]);
          saveVoiceBtn.addEventListener('click', async function () {
            const model = currentModel();
            if (!model) return;
            // VoiceDesign 自己不能当音色用，目标要落到能克隆的模型上
            let target = model.id;
            const all = state.models || [];
            // 纯描述生成的声音（VoiceDesign）没有"音色"可存到它自己身上：
            // 它既不能拿参考音频、也不支持 instruct，存过去只能原样复用。
            // 所以默认落到 CosyVoice3 —— 那里"参考音频 + 指令"成立，之后能继续改情绪/语速。
            const designOnly = isDescriptionOnlyModel() || qwenDesignMode();
            let targetNote = '';
            if (designOnly) {
              // 优先级：CosyVoice3 > Qwen Base
              // 因为存到 CV3 后还能再用指令改情绪/语速（CV3 的 instruct 接受参考音频+指令），
              // 存到 Qwen Base 就只能原样复用、不能再加指令。
              const cv3 = all.find(function (m) { return m.family === 'cosyvoice3'; });
              const cloneModel = all.find(function (m) {
                return m.family === 'qwen3tts' && (m.capabilities || []).indexOf('zero_shot') !== -1;
              });
              const picked = cv3 || cloneModel || model;
              target = picked.id;
              targetNote = cv3
                ? '会存到「' + cv3.name + '」，之后可以再用指令改情绪/语速。'
                : '会存到「' + picked.name + '」，只能原样复用（该模型不支持指令）。';
            }
            const name = await U.prompt({
              title: '存为音色',
              message: '给这个声音起个名字，之后就能在任何文本上复用它。' + targetNote,
              placeholder: '例如：深夜电台男声',
              confirmText: '保存'
            });
            if (!name) return;
            U.setLoading(saveVoiceBtn, true);
            try {
              const res = await app.api.voiceFromWork({ work_id: meta.workId, name: name, model_id: target });
              U.toast('已存为音色：' + ((res.item && res.item.name) || name), 'ok');
              if (app.refreshVoices) app.refreshVoices({ silent: true });
            } catch (e) {
              // api 层已经 toast 过的 ApiError 不重复提示；其它异常（比如这里以前
              // 把 app.api 写成 api 引发的 ReferenceError）必须让用户看见
              if (!(e instanceof app.api.ApiError)) {
                U.toast('存为音色失败：' + ((e && e.message) || e), 'err');
              }
            } finally {
              if (saveVoiceBtn.isConnected) U.setLoading(saveVoiceBtn, false);
            }
          });
          actions.appendChild(saveVoiceBtn);
        }

        /* --------------------------------------------------------------
           Qwen 重铸
           --------------------------------------------------------------
           用 Qwen3-TTS 把这段音频"照着说一遍"，换来更好的质感。
           不是换音：Qwen 没有 voice conversion，这里是把本段音频当参考音频、
           正文与参考文稿用同一句，让它复述——节奏会漂 5%~9%，语气会略衰减。
           所以只在对 CosyVoice 的结果上提供（对 Qwen 自己的结果重铸没有意义）。
           ------------------------------------------------------------------ */
        const curModel = currentModel();
        const alreadyQwen = (meta.model || '').trim() === 'qwen3-tts';
        if (curModel && curModel.family !== 'qwen3tts' && !alreadyQwen) {
          const rewriteBtn = U.el('button', { class: 'btn btn--ghost btn--sm', type: 'button' }, [
            U.icon('refresh', 13),
            U.el('span', { text: 'Qwen 重铸' })
          ]);
          rewriteBtn.title = '用 Qwen3-TTS 把这段音频照着重说一遍（质感更好，但节奏会略漂）';
          rewriteBtn.addEventListener('click', async function () {
            if (!lastResult || !lastResult.blob) {
              U.toast('没有可重铸的音频', 'warn');
              return;
            }
            const srcText = String(st.text || '').trim();
            if (!srcText) {
              U.toast('重铸需要这段音频的逐字文稿，请确认正文框里的文本正确', 'warn');
              textArea.focus();
              return;
            }
            const ok = await U.confirm({
              title: '用 Qwen 重铸',
              message: '会用 Qwen3-TTS 把这段音频照着重说一遍。\n\n'
                + '· 质感是 Qwen 的（更好）\n'
                + '· 但不是真换音：节奏会漂 5%~9%，语气会略衰减\n'
                + '· 首次需要加载 Qwen 模型（约 10–30 秒）\n\n'
                + '文稿取正文框内容，必须与音频逐字一致。',
              confirmText: '开始重铸'
            });
            if (!ok) return;

            U.setLoading(rewriteBtn, true);
            try {
              const res = await app.api.rewrite(lastResult.blob, {
                text: srcText,
                title: 'Qwen 重铸 · ' + stamp(),
                save_work: true,
                rewrite_of: meta.workId || null
              });
              const blob = await res.blob();
              const newMeta = readAudioHeaders(res);
              const peaksInfo = await peaksFromBlob(blob);
              renderDone({
                blob: blob,
                peaks: peaksInfo.peaks,
                duration: newMeta.duration || peaksInfo.duration,
                meta: newMeta,
                elapsedMs: 0,
                degraded: false
              });
              app.markModelLoaded && app.markModelLoaded('qwen3-tts');
              U.toast('已用 Qwen 重铸完成', 'ok');
            } catch (e) {
              if (!(e instanceof app.api.ApiError)) {
                U.toast('重铸失败：' + ((e && e.message) || e), 'err');
              }
            } finally {
              if (rewriteBtn.isConnected) U.setLoading(rewriteBtn, false);
            }
          });
          actions.appendChild(rewriteBtn);
        }

        if (meta.workId) {
          actions.appendChild(U.el('span', { class: 'pill pill--done' }, [
            U.el('span', { class: 'pill__dot' }),
            '已存入作品库'
          ]));
          actions.appendChild(U.el('button', {
            class: 'btn btn--quiet btn--sm',
            type: 'button',
            text: '查看作品',
            on: {
              click: function () {
                app.navigate('works');
              }
            }
          }));
        } else if (st.saveWork) {
          actions.appendChild(U.el('span', {
            class: 'field__hint',
            text: '作品已提交保存，若作品库未出现请稍等一秒刷新'
          }));
        } else {
          actions.appendChild(U.el('span', { class: 'field__hint', text: '本次未存入作品库（合成前勾选「存入作品库」即可归档）' }));
        }

        actions.appendChild(U.el('button', {
          class: 'btn btn--quiet btn--sm',
          type: 'button',
          text: '重新合成',
          on: {
            click: function () {
              submit(false);
            }
          }
        }));
        body.appendChild(actions);
        resultBody.appendChild(body);
      }

      function renderIdleResult() {
        U.clear(resultBody);
        resultBody.appendChild(U.el('div', { class: 'result__placeholder' }, [
          U.el('div', { text: '合成结果会出现在这里：波形、时长、RTF、下载与归档。' }),
          U.el('div', {
            style: { marginTop: '6px', fontSize: '11px' },
            text: '勾选「流式合成」时，第一块音频到达就开始播放，不用等全文生成完。'
          })
        ]));
      }

      /* ================================================================
         键盘：Ctrl+Enter
         ================================================================ */

      function onKeydown(e) {
        if (!(e.ctrlKey || e.metaKey) || e.key !== 'Enter') return;
        // 合成台是 keepAlive 视图：切页只把节点摘下、不调 destroy，这个 document
        // 级监听会一直活着。不判断挂载状态的话，在作品库/音色库按 Ctrl+Enter
        // 也会静默发起一次合成并存进作品库。
        if (!container.isConnected) return;
        // 有弹窗/抽屉时不要触发合成
        if (document.querySelector('.overlay')) return;
        e.preventDefault();
        submit(false);
      }
      document.addEventListener('keydown', onKeydown);
      cleanups.push(function () {
        document.removeEventListener('keydown', onKeydown);
      });

      /* ================================================================
         模型变化联动
         ================================================================ */

      function onModelChanged() {
        const model = currentModel();
        if (!model) return;
        // 预置措辞按 family 区分（CV2/CV3 完全不同），换族必须清空已选，否则会沿用错误文案
        if (st.presetFamily && st.presetFamily !== model.family) {
          st.presetIds = {};
          st.presetFamily = '';
        }
        if (!U.isModeSupported(model, st.mode)) {
          const first = U.MODE_ORDER.find(function (m) {
            return U.isModeSupported(model, m);
          });
          st.mode = first || 'zero_shot';
        }
        // 音色不通用：换模型后重新挑选同族音色
        const voices = familyVoices();
        if (!voices.some(function (v) { return v.id === st.voiceId; })) {
          st.voiceId = voices.length ? voices[0].id : '';
        }
        if (st.mode === 'sft') {
          const spks = Array.isArray(model.preset_spks) ? model.preset_spks : [];
          if (spks.indexOf(st.spkId) === -1) st.spkId = spks[0] || '';
        }
        syncAll();
      }

      function onVoicesChanged() {
        const voices = familyVoices();
        if (!voices.some(function (v) { return v.id === st.voiceId; })) {
          st.voiceId = voices.length ? voices[0].id : '';
        }
        if (st.mode !== 'sft' && st.voiceSource === 'library') renderLibraryHost();
      }

      function onPresetsChanged() {
        // 换了 family 之后旧的预置 id 可能不复存在：只保留仍然存在的选中项，
        // 避免"看不见却仍在生效"
        const ids = st.presetIds || {};
        const alive = {};
        (state.presets || []).forEach(function (p) {
          if (ids[p.category] === p.id) alive[p.category] = p.id;
        });
        st.presetIds = alive;
        if (st.mode === 'instruct') {
          renderPresets();
          syncPresetState();
        }
      }

      if (app.bus) {
        app.bus.addEventListener('model:changed', onModelChanged);
        app.bus.addEventListener('voices:changed', onVoicesChanged);
        app.bus.addEventListener('presets:changed', onPresetsChanged);
        cleanups.push(function () {
          app.bus.removeEventListener('model:changed', onModelChanged);
          app.bus.removeEventListener('voices:changed', onVoicesChanged);
          app.bus.removeEventListener('presets:changed', onPresetsChanged);
        });
      }

      const onResize = U.debounce(function () {
        if (currentPlayer) currentPlayer.repaint();
      }, 140);
      window.addEventListener('resize', onResize);
      cleanups.push(function () {
        window.removeEventListener('resize', onResize);
      });

      /* ================================================================
         初始渲染
         ================================================================ */

      // 首次进入时补齐默认值
      const initModel = currentModel();
      if (initModel) {
        if (!U.isModeSupported(initModel, st.mode)) {
          st.mode =
            U.MODE_ORDER.find(function (m) {
              return U.isModeSupported(initModel, m);
            }) || 'zero_shot';
        }
        if (st.mode === 'sft') {
          const spks = Array.isArray(initModel.preset_spks) ? initModel.preset_spks : [];
          if (spks.indexOf(st.spkId) === -1) st.spkId = spks[0] || '';
        }
      }

      renderIdleResult();
      syncAll();

      return {
        // keepAlive 视图：根节点交给 app.js 缓存，切回来时原样挂回
        node: container,

        /** 从别的页面切回来：数据可能变了（新建了音色、换了模型），重新同步一遍 */
        onShow: function () {
          try {
            if (!U.isModeSupported(currentModel(), st.mode)) {
              const first = U.MODE_ORDER.find(function (m) {
                return U.isModeSupported(currentModel(), m);
              });
              if (first) st.mode = first;
            }
            syncAll();
            // 让结果区的波形按当前容器宽度重画（切页期间宽度可能变过）
            if (currentPlayer) currentPlayer.repaint();
          } catch (e) {
            /* 恢复失败不影响继续用 */
          }
        },

        destroy: function () {
          destroyed = true;
          if (elapsedTimer) clearInterval(elapsedTimer);
          elapsedTimer = 0;
          stopStreaming();
          streamRef = null;
          if (currentPlayer) {
            currentPlayer.destroy();
            currentPlayer = null;
          }
          if (lastResult && lastResult.url) URL.revokeObjectURL(lastResult.url);
          lastResult = null;
          cleanups.forEach(function (fn) {
            try {
              fn();
            } catch (e) {
              /* ignore */
            }
          });
          cleanups.length = 0;
        }
      };
    }
  };
})();
