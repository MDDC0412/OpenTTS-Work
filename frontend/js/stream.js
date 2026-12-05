/* ==========================================================================
   OpenTTS 工作站 · stream.js
   --------------------------------------------------------------------------
   /api/tts/stream 的 PCM 流式播放。

   后端返回的是**裸 s16le 小端单声道原始采样**，不是 wav，所以不能塞给
   <audio>。这里做三件事：
     1) fetch 的 response.body.getReader() 逐块读，处理跨块的半个 int16；
     2) Int16Array → Float32Array（/32768）→ AudioBuffer；
     3) AudioBufferSourceNode 顺序排程：记住 nextStartTime，
        每块 start(max(ctx.currentTime, nextStartTime))，再把下一块的起点累加。
   首块到达即 play，不等全部生成完。

   降级：契约规定 speed != 1.0 时后端会返回整段 wav（Content-Type 变化）。
   调用方必须先用 isPcm() 判断，非 PCM 就走普通 <audio> 播放链路。
   ========================================================================== */

(function () {
  'use strict';

  window.OTTS = window.OTTS || {};
  const O = window.OTTS;
  if (O.StreamPlayer) return;
  const U = O.util;

  class StreamPlayer {
    /**
     * opts: {
     *   onState(state),           // preparing|receiving|playing|buffering|ended|stopped|error
     *   onProgress(info),         // {playedSec, bufferedSec, totalSec, chunks, buffering}
     *   onEnd(result),            // {durationSec, chunks, sampleRate, peaks}
     *   onError(err)
     * }
     */
    constructor(opts) {
      this.opts = opts || {};
      this.state = 'idle';
      this.stopped = false;
      this.finished = false;

      this.ctx = null;
      this.gain = null;
      this.reader = null;

      this.sampleRate = 24000;
      this.carry = new Uint8Array(0); // 跨块残留的 1 个字节
      this.sources = [];
      this.chunks = [];               // 原始 Int16 分块，用于结束后转 wav / 算波形
      this.nextStartTime = 0;         // 下一块该排到哪个时间点
      this.firstStartAt = 0;
      this.totalSec = 0;
      this.tickTimer = 0;
      this.headerDuration = 0;
      this.reading = false;           // 是否还在从网络读
    }

    /** Content-Type 判定：后端降级时会是 audio/wav 而不是 audio/pcm */
    static isPcm(response) {
      if (!response || !response.headers) return false;
      const ct = String(response.headers.get('content-type') || '').toLowerCase();
      return ct.indexOf('pcm') !== -1;
    }

    _emitState(next) {
      if (this.state === next) return;
      this.state = next;
      if (typeof this.opts.onState === 'function') this.opts.onState(next);
    }

    /**
     * 开始消费一个 PCM 响应。返回的 Promise 在读取结束后 resolve
     * （正常结束或被 stop() 打断都会 resolve，绝不 reject —— 调用方不用 try 包死）。
     */
    async start(response) {
      if (!response || !response.body) {
        this._fail(new Error('响应没有可读的 body'));
        return;
      }

      const sr = parseInt(response.headers.get('x-sample-rate') || '24000', 10);
      this.sampleRate = isFinite(sr) && sr >= 8000 && sr <= 192000 ? sr : 24000;
      const dur = parseFloat(response.headers.get('x-duration-sec') || '0');
      this.headerDuration = isFinite(dur) && dur > 0 ? dur : 0;

      this._emitState('preparing');

      try {
        this.ctx = U.newAudioContext();
        if (this.ctx.state === 'suspended') {
          try {
            await this.ctx.resume();
          } catch (e) {
            /* 没有用户手势时可能失败，播放会静默，下面用 state 提示 */
          }
        }
        this.gain = this.ctx.createGain();
        this.gain.connect(this.ctx.destination);
      } catch (e) {
        this._fail(e);
        return;
      }

      this.reader = response.body.getReader();
      this.reading = true;
      this._emitState('receiving');
      this._startTick();

      try {
        for (;;) {
          const step = await this.reader.read();
          if (this.stopped) break;
          if (step.done) break;
          if (step.value && step.value.byteLength) this._pushBytes(step.value);
        }
      } catch (e) {
        // 用户点了停止导致 reader 被 cancel：属于预期内
        if (!this.stopped) {
          this._fail(e);
          return;
        }
      } finally {
        this.reading = false;
      }

      if (this.stopped) return;
      if (!this.chunks.length) {
        this._fail(new Error('后端没有返回任何音频数据'));
        return;
      }
      // 读取结束，但播放队列里还有声音；交给 tick 在播完后收尾
      this._emitState('playing');
    }

    /**
     * 按块拼接字节。关键点：一个 int16 是 2 字节，而网络块边界不保证偶数，
     * 所以要把末尾那个孤立的字节留到下一块前面。直接 new Int16Array(view, offset)
     * 还会因为 byteOffset 是奇数而抛异常，因此这里先 slice 成独立 buffer。
     */
    _pushBytes(bytes) {
      let data = bytes;
      if (this.carry.length) {
        const merged = new Uint8Array(this.carry.length + data.length);
        merged.set(this.carry, 0);
        merged.set(data, this.carry.length);
        data = merged;
        this.carry = new Uint8Array(0);
      }

      const usable = data.length - (data.length % 2);
      if (usable < 2) {
        this.carry = data.slice(0);
        return;
      }

      const aligned = data.slice(0, usable);
      const int16 = new Int16Array(aligned.buffer, 0, usable / 2);
      if (usable < data.length) this.carry = data.slice(usable);
      this._schedule(int16);
    }

    /** 把一块 PCM 排进播放队列 */
    _schedule(int16) {
      if (!this.ctx || this.stopped || !int16.length) return;
      const ctx = this.ctx;

      const buffer = ctx.createBuffer(1, int16.length, this.sampleRate);
      const out = buffer.getChannelData(0);
      for (let i = 0; i < int16.length; i++) out[i] = int16[i] / 32768;

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(this.gain);

      // 顺序排程：取「当前时间」和「上一块结束时间」的较大者，
      // 否则 chunk 到得比实时快时会一次性叠在一起播。
      const when = Math.max(ctx.currentTime, this.nextStartTime);
      src.start(when);

      if (!this.firstStartAt) {
        this.firstStartAt = when;
        this._emitState('playing');
      }
      this.nextStartTime = when + buffer.duration;
      this.totalSec += buffer.duration;

      this.chunks.push(int16);

      const self = this;
      src.onended = function () {
        const i = self.sources.indexOf(src);
        if (i >= 0) self.sources.splice(i, 1);
        try {
          src.disconnect();
        } catch (e) {
          /* ignore */
        }
      };
      this.sources.push(src);
    }

    _startTick() {
      this._stopTick();
      const self = this;
      this.tickTimer = setInterval(function () {
        self._tick();
      }, 100);
    }

    _stopTick() {
      if (this.tickTimer) clearInterval(this.tickTimer);
      this.tickTimer = 0;
    }

    _tick() {
      const ctx = this.ctx;
      if (!ctx || this.stopped) return;

      const elapsed = this.firstStartAt ? Math.max(0, ctx.currentTime - this.firstStartAt) : 0;
      const playedSec = Math.min(elapsed, this.totalSec);
      const bufferedSec = this.firstStartAt
        ? Math.max(0, this.nextStartTime - this.firstStartAt)
        : 0;

      // 队列见底 = 正在等下一块（后端生成慢于播放速度）
      const buffering = !this.finished && this.firstStartAt > 0 && ctx.currentTime >= this.nextStartTime - 0.06;

      if (buffering && this.state === 'playing') this._emitState('buffering');
      else if (!buffering && this.state === 'buffering' && !this.finished) this._emitState('playing');

      if (typeof this.opts.onProgress === 'function') {
        this.opts.onProgress({
          playedSec: playedSec,
          bufferedSec: bufferedSec,
          totalSec: this.totalSec,
          expectedSec: this.headerDuration,
          chunks: this.chunks.length,
          buffering: buffering
        });
      }

      // 读取已结束 + 播放队列已经播完 → 收尾
      if (this.reading === false && this.chunks.length && ctx.currentTime >= this.nextStartTime - 0.02) {
        this._finalize();
      }
    }

    _finalize() {
      if (this.finished) return;
      this.finished = true;
      this._stopTick();
      const pcm = U.joinInt16(this.chunks);
      const peaks = U.peaksFromInt16(pcm, 120);
      const result = {
        durationSec: pcm.length / this.sampleRate,
        sampleRate: this.sampleRate,
        chunks: this.chunks.length,
        pcm: pcm,
        peaks: peaks,
        wav: U.pcm16ToWav(pcm, this.sampleRate)
      };
      this._emitState('ended');
      // 播放已经完成，关掉上下文释放音频线程；PCM 数据已经留下来了
      this._closeCtx();
      if (typeof this.opts.onEnd === 'function') this.opts.onEnd(result);
    }

    _fail(err) {
      if (this.stopped) return;
      this.stopped = true;
      this._stopTick();
      this._closeCtx();
      this._emitState('error');
      if (typeof this.opts.onError === 'function') {
        this.opts.onError(err instanceof Error ? err : new Error(String(err)));
      } else {
        U.toast('流式播放失败：' + ((err && err.message) || err), 'err');
      }
    }

    /** 停止：所有排程中的 source 全部 stop()，然后关闭 AudioContext */
    stop() {
      if (this.stopped) return;
      this.stopped = true;
      this._stopTick();

      if (this.reader) {
        try {
          this.reader.cancel();
        } catch (e) {
          /* 已经关闭 */
        }
        this.reader = null;
      }

      for (const src of this.sources) {
        try {
          src.onended = null;
          src.stop();
        } catch (e) {
          /* 已经自然结束的 source 再 stop 会抛，忽略 */
        }
        try {
          src.disconnect();
        } catch (e) {
          /* ignore */
        }
      }
      this.sources.length = 0;

      this._closeCtx();
      this._emitState('stopped');
    }

    _closeCtx() {
      const ctx = this.ctx;
      this.ctx = null;
      this.gain = null;
      if (!ctx) return;
      try {
        const p = ctx.close();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      } catch (e) {
        /* ignore */
      }
    }

    /** 已收到的音频 → wav blob（下载 / 结束后交给普通播放器） */
    toWav() {
      if (!this.chunks.length) return null;
      return U.pcm16ToWav(U.joinInt16(this.chunks), this.sampleRate);
    }

    getPlayedSec() {
      const ctx = this.ctx;
      if (!ctx || !this.firstStartAt) return 0;
      return Math.min(Math.max(0, ctx.currentTime - this.firstStartAt), this.totalSec);
    }
  }

  O.StreamPlayer = StreamPlayer;
})();
