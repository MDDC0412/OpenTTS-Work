/* ==========================================================================
   OpenTTS 工作站 · player.js
   --------------------------------------------------------------------------
   <audio> 播放 + 波形可视化 + 播放头。
   一个 Player 实例 = 一个 <audio> + 一块 canvas；视图销毁时必须 destroy()，
   否则 object URL 与 AudioContext 会一直挂着。
   ========================================================================== */

(function () {
  'use strict';

  window.OTTS = window.OTTS || {};
  const O = window.OTTS;
  if (O.Player) return;
  const U = O.util;

  class Player {
    /**
     * opts: { waveClass, onStateChange(state), onEnd(), autoPeaks }
     * state: 'idle' | 'loading' | 'ready' | 'playing' | 'paused' | 'ended'
     */
    constructor(opts) {
      const o = opts || {};
      this.opts = o;
      this.root = null;
      this.canvas = null;
      this.audio = document.createElement('audio');
      this.audio.preload = 'metadata';
      this.audio.crossOrigin = 'anonymous';

      this.objectUrl = '';
      this.peaks = null;
      this.duration = 0;
      this.progress = 0; // 0..1
      this.state = 'idle';
      this.destroyed = false;
      this.ctx = null;
      this.raf = 0;
      this.loadSeq = 0;
      this.peaksLoading = false;
    }

    /** 构建 DOM 并返回根节点；由视图插进自己的容器 */
    mount() {
      const playBtn = U.el('button', {
        class: 'player__btn',
        type: 'button',
        title: '播放 / 暂停',
        attrs: { 'aria-label': '播放或暂停' }
      }, U.icon('play', 14));

      const wave = U.el('div', {
        class: 'wave ' + (this.opts.waveClass || 'wave--player'),
        attrs: { role: 'slider', 'aria-label': '播放进度', tabindex: '0' }
      });
      this.canvas = U.el('canvas', { class: 'wave__canvas' });
      wave.appendChild(this.canvas);

      const now = U.el('span', { class: 'now', text: '0:00.0' });
      const total = U.el('span', { class: 'total', text: '0:00.0' });
      const time = U.el('div', { class: 'player__time' }, [
        now,
        U.el('span', { class: 'sep', text: '/' }),
        total
      ]);

      this.playBtn = playBtn;
      this.waveEl = wave;
      this.nowEl = now;
      this.totalEl = total;

      const root = U.el('div', { class: 'player' }, [playBtn, U.el('div', { class: 'player__wave' }, wave), time]);
      this.root = root;

      playBtn.addEventListener('click', () => this.toggle());

      // 波形点击 = 拖动到该位置；键盘左右箭头微调
      wave.addEventListener('click', (e) => {
        const rect = wave.getBoundingClientRect();
        if (!rect.width) return;
        this.seekTo((e.clientX - rect.left) / rect.width);
      });
      wave.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          this.seekTo(this.progress + (e.key === 'ArrowRight' ? 0.02 : -0.02));
        } else if (e.key === ' ') {
          e.preventDefault();
          this.toggle();
        }
      });

      this.audio.addEventListener('loadedmetadata', () => this._syncDuration());
      this.audio.addEventListener('durationchange', () => this._syncDuration());
      // 首帧可能在元素插入布局之前绘制（宽高还是 0），
      // 这里用尺寸变化 + 媒体事件兜底重绘，保证"时间文案"和"波形进度"始终同源同步
      this.audio.addEventListener('loadeddata', () => this._paint());
      this.audio.addEventListener('canplay', () => this._paint());
      this.audio.addEventListener('seeked', () => this._syncProgressFromAudio());
      if (window.ResizeObserver) {
        this._ro = new ResizeObserver(() => {
          if (!this.destroyed) this._paint();
        });
        this._ro.observe(wave);
      }
      // play/pause 只在 mount 时注册一次，避免反复重排时叠加监听
      this.audio.addEventListener('play', () => {
        this._setState('playing');
      });
      this.audio.addEventListener('pause', () => {
        if (this.state === 'playing') this._setState('paused');
      });
      this.audio.addEventListener('ended', () => {
        this._setState('ended');
        this.progress = 1;
        this._paint();
        if (typeof this.opts.onEnd === 'function') this.opts.onEnd();
      });
      this.audio.addEventListener('error', () => {
        // 音频文件不存在（契约允许 audio_url 存在但 GET 404）
        this._setState('ready');
        U.toast('音频加载失败，文件可能已被删除', 'err');
      });

      this._paint();
      return root;
    }

    /** 载入音源：input = {url} 或 {blob}，可选 peaks/duration/title */
    async load(input) {
      const seq = ++this.loadSeq;
      const it = input || {};
      this._teardownSource();
      this.peaks = Array.isArray(it.peaks) && it.peaks.length ? it.peaks.slice(0) : null;
      this.duration = Number(it.duration) || 0;
      this.progress = 0;
      this._paint();

      if (it.blob) {
        this.objectUrl = URL.createObjectURL(it.blob);
        this.audio.src = this.objectUrl;
      } else if (it.url) {
        this.audio.src = it.url;
      } else {
        this._setState('idle');
        return;
      }

      this._setState('loading');
      this.audio.load();
      // 新音源必须从 0 开始，避免沿用上一次的播放位置（会让时间与波形对不上）
      try {
        this.audio.currentTime = 0;
      } catch (e) {
        /* 元数据未就绪时忽略 */
      }

      // 没有现成 peaks 时，解码一遍现算（契约里 /api/works 有 120 点，合成结果没有）
      if (!this.peaks && this.opts.autoPeaks !== false) {
        await this._computePeaks(seq);
      }
      if (seq !== this.loadSeq || this.destroyed) return;

      await this._waitMetadata(seq);
      if (seq !== this.loadSeq || this.destroyed) return;

      this._syncDuration();
      this._paint();
      this._setState('ready');
    }

    async _computePeaks(seq) {
      this.peaksLoading = true;
      try {
        const res = await fetch(this.audio.src);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const buf = await res.arrayBuffer();
        const decoded = await U.decodeAudio(buf);
        if (seq !== this.loadSeq || this.destroyed) return;
        this.peaks = U.peaksFromAudioBuffer(decoded, 120);
        if (!this.duration) this.duration = decoded.duration;
        this._paint();
      } catch (e) {
        // 拿不到 peaks 就退化成"只有播放头"，不影响播放本身
        this.peaks = null;
      } finally {
        this.peaksLoading = false;
      }
    }

    _waitMetadata(seq) {
      if (this.audio.readyState >= 1) return Promise.resolve();
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          this.audio.removeEventListener('loadedmetadata', finish);
          this.audio.removeEventListener('error', finish);
          clearTimeout(timer);
          resolve();
        };
        // 3 秒等不到就放行，播放时依然会正常加载
        const timer = setTimeout(finish, 3000);
        this.audio.addEventListener('loadedmetadata', finish);
        this.audio.addEventListener('error', finish);
        if (seq !== this.loadSeq) finish();
      });
    }

    _syncDuration() {
      const d = this.audio.duration;
      if (isFinite(d) && d > 0) this.duration = d;
      if (this.totalEl) this.totalEl.textContent = U.fmtClock(this.duration);
    }

    /** 原生 seek（键盘/系统控件）后把进度和文案拉回同一步调 */
    _syncProgressFromAudio() {
      if (this.duration > 0 && isFinite(this.audio.currentTime)) {
        this.progress = U.clamp(this.audio.currentTime / this.duration, 0, 1);
      }
      this._paint();
    }

    play() {
      if (this.destroyed || !this.audio.src) return Promise.resolve();
      if (this.state === 'ended' && this.audio.currentTime >= this.duration - 0.05) {
        this.audio.currentTime = 0;
      }
      const p = this.audio.play();
      if (p && typeof p.catch === 'function') {
        return p.catch(() => {
          // 浏览器自动播放策略拦截
          this._setState('paused');
          U.toast('浏览器阻止了播放，请点击播放按钮', 'warn');
        });
      }
      return Promise.resolve();
    }

    pause() {
      this.audio.pause();
    }

    toggle() {
      if (this.audio.paused) {
        this.play();
      } else {
        this.pause();
      }
    }

    stop() {
      this.audio.pause();
      try {
        this.audio.currentTime = 0;
      } catch (e) {
        /* 元数据未就绪时忽略 */
      }
      this.progress = 0;
      this._paint();
      this._setState('ready');
    }

    seekTo(ratio) {
      const r = U.clamp(Number(ratio) || 0, 0, 1);
      if (!this.duration) return;
      this.audio.currentTime = r * this.duration;
      this.progress = r;
      this._paint();
    }

    setPeaks(peaks, duration) {
      this.peaks = peaks || null;
      if (duration) {
        this.duration = Number(duration) || this.duration;
        this._syncDuration();
      }
      this._paint();
    }

    _setState(next) {
      if (this.state === next) return;
      this.state = next;
      const playing = next === 'playing';
      if (this.playBtn) {
        U.clear(this.playBtn);
        this.playBtn.appendChild(U.icon(playing ? 'pause' : 'play', 14));
        this.playBtn.disabled = next === 'idle' || next === 'loading';
      }
      if (playing) this._loop();
      else this._stopLoop();
      if (typeof this.opts.onStateChange === 'function') this.opts.onStateChange(next);
    }

    _loop() {
      this._stopLoop();
      const tick = () => {
        if (this.destroyed || this.audio.paused) {
          this._stopLoop();
          return;
        }
        if (this.duration > 0) {
          this.progress = U.clamp(this.audio.currentTime / this.duration, 0, 1);
          this._paint();
        }
        this.raf = requestAnimationFrame(tick);
      };
      this.raf = requestAnimationFrame(tick);
    }

    _stopLoop() {
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
    }

    _paint() {
      if (!this.canvas) return;
      if (this.nowEl) this.nowEl.textContent = U.fmtClock(this.progress * (this.duration || 0));
      if (this.totalEl) this.totalEl.textContent = U.fmtClock(this.duration || 0);
      if (this.peaks && this.peaks.length) {
        U.drawWave(this.canvas, this.peaks, { progress: this.progress });
      } else {
        // 没有波形数据：至少画一条播放进度线，别留一块死黑
        const ctx = this.canvas.getContext('2d');
        const rect = this.canvas.getBoundingClientRect();
        const w = Math.max(1, rect.width);
        const h = Math.max(1, rect.height);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        if (this.canvas.width !== Math.round(w * dpr)) this.canvas.width = Math.round(w * dpr);
        if (this.canvas.height !== Math.round(h * dpr)) this.canvas.height = Math.round(h * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = U.themeColor('--bg-4', '#212527');
        ctx.fillRect(0, h / 2 - 2, w, 4);
        if (this.progress > 0) {
          ctx.fillStyle = U.themeColor('--accent', '#e9a63c');
          ctx.fillRect(0, h / 2 - 2, w * this.progress, 4);
        }
      }
    }

    /** 浏览器窗口尺寸变化时重绘（视图会把它挂到 resize 上） */
    repaint() {
      this._paint();
    }

    _teardownSource() {
      this._stopLoop();
      this.audio.pause();
      if (this.objectUrl) {
        URL.revokeObjectURL(this.objectUrl);
        this.objectUrl = '';
      }
      try {
        this.audio.removeAttribute('src');
        this.audio.load();
      } catch (e) {
        /* ignore */
      }
      this.state = 'idle';
    }

    destroy() {
      this.destroyed = true;
      if (this._ro) {
        try {
          this._ro.disconnect();
        } catch (e) {
          /* ignore */
        }
        this._ro = null;
      }
      this._teardownSource();
      if (this.ctx) {
        try {
          this.ctx.close();
        } catch (e) {
          /* ignore */
        }
        this.ctx = null;
      }
      if (this.root && this.root.parentNode) this.root.remove();
      this.peaks = null;
      this.root = null;
      this.canvas = null;
    }
  }

  O.Player = Player;
  O.createPlayer = function (opts) {
    return new Player(opts);
  };
})();
