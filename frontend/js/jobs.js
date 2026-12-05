/* ==========================================================================
   OpenTTS 工作站 · jobs.js
   --------------------------------------------------------------------------
   任务队列：底部状态条 + 右侧抽屉 + 轮询。

   轮询节流策略（契约要求 1.5 秒）：
     · 有运行中/排队中的任务 → 1500ms
     · 队列空闲             → 6000ms（只为了让状态条能发现"别处提交的任务"）
     · document.hidden      → 完全不发请求，只在可见性恢复时补一次
   ========================================================================== */

(function () {
  'use strict';

  window.OTTS = window.OTTS || {};
  const O = window.OTTS;
  if (O.createJobsController) return;
  const U = O.util;

  const POLL_ACTIVE = 1500;
  const POLL_IDLE = 6000;
  const POLL_HIDDEN = 5000;

  const TERMINAL = { done: 1, failed: 1, canceled: 1 };

  function isTerminal(status) {
    return !!TERMINAL[status];
  }

  class JobsController {
    /**
     * ctx: { api, getModel(id), onCounts(info), onJobDone(job) }
     */
    constructor(ctx) {
      this.ctx = ctx || {};
      this.api = this.ctx.api;
      this.items = [];
      this.timer = 0;
      this.running = false;
      this.destroyed = false;
      this.drawerRef = null;
      this.drawerBody = null;
      this.lastError = '';
      this.busyIds = {};

      this.chip = document.getElementById('queue-chip');
      this.chipText = document.getElementById('queue-text');
      this.badge = document.getElementById('queue-badge');

      this._bindEvents();
      this._renderBar();
    }

    _bindEvents() {
      this._onChipClick = () => this.openDrawer();
      if (this.chip) this.chip.addEventListener('click', this._onChipClick);

      this._onVisibility = () => {
        if (!this.running) return;
        if (!document.hidden) this.refresh({ silent: true });
      };
      document.addEventListener('visibilitychange', this._onVisibility);
    }

    start() {
      if (this.running) return;
      this.running = true;
      this._tick();
    }

    stop() {
      this.running = false;
      this._clearTimer();
    }

    _clearTimer() {
      if (this.timer) clearTimeout(this.timer);
      this.timer = 0;
    }

    _schedule(delay) {
      this._clearTimer();
      if (!this.running || this.destroyed) return;
      const self = this;
      this.timer = setTimeout(function () {
        self._tick();
      }, delay);
    }

    async _tick() {
      if (!this.running || this.destroyed) return;

      // 页面不可见时彻底停掉请求，恢复可见后再补
      if (document.hidden) {
        this._schedule(POLL_HIDDEN);
        return;
      }

      await this.refresh({ silent: true });
      this._schedule(this.hasActive() ? POLL_ACTIVE : POLL_IDLE);
    }

    hasActive() {
      return this.items.some((it) => {
        return it.status === 'running' || it.status === 'pending';
      });
    }

    counts() {
      let running = 0;
      let pending = 0;
      for (const it of this.items) {
        if (it.status === 'running') running += 1;
        else if (it.status === 'pending') pending += 1;
      }
      return { running: running, pending: pending };
    }

    async refresh(opts) {
      const o = opts || {};
      if (this.destroyed) return;
      try {
        const data = await this.api.jobs({ silent: o.silent !== false });
        const items = (data && Array.isArray(data.items)) ? data.items : [];
        this._apply(items);
        this.lastError = '';
      } catch (e) {
        // 轮询失败不打扰用户：状态条已经用连接状态表达了
        this.lastError = e && e.message ? e.message : '队列刷新失败';
        if (this.drawerRef && this.drawerBody) this._renderDrawer();
      }
    }

    _apply(items) {
      const prev = this.items;
      const prevDone = {};
      for (const it of prev) if (isTerminal(it.status) === false) prevDone[it.id] = it.status;

      this.items = items;
      this._renderBar();
      if (this.drawerRef && this.drawerBody) this._renderDrawer();

      // 通知外部：有任务从非终态变成终态
      for (const it of items) {
        if (isTerminal(it.status) && prevDone[it.id] && prevDone[it.id] !== it.status) {
          if (typeof this.ctx.onJobDone === 'function') this.ctx.onJobDone(it);
          this._emit('jobs:done', it);
        }
      }
      this._emit('jobs:changed', items);
    }

    _emit(name, detail) {
      if (!O.bus) return;
      try {
        O.bus.dispatchEvent(new CustomEvent(name, { detail: detail }));
      } catch (e) {
        /* ignore */
      }
    }

    /* ------------------------------------------------------------------
       状态条
       ------------------------------------------------------------------ */

    _renderBar() {
      const { running, pending } = this.counts();
      const active = running > 0 || pending > 0;

      if (this.chip) this.chip.classList.toggle('is-active', active);

      if (this.chipText) {
        if (running > 0) this.chipText.textContent = '运行中';
        else if (pending > 0) this.chipText.textContent = '待处理';
        else this.chipText.textContent = '队列空闲';
      }

      if (this.badge) {
        const n = pending > 0 ? pending : running > 0 ? running : 0;
        this.badge.textContent = String(n);
        this.badge.classList.toggle('is-on', n > 0);
        this.badge.style.display = n > 0 ? '' : 'none';
      }

      if (this.chip) {
        this.chip.title = active
          ? '运行中 ' + running + ' · 待处理 ' + pending + '（点击查看）'
          : '任务队列空闲（点击查看）';
      }

      if (typeof this.ctx.onCounts === 'function') {
        this.ctx.onCounts({ running: running, pending: pending });
      }
    }

    /* ------------------------------------------------------------------
       抽屉
       ------------------------------------------------------------------ */

    openDrawer() {
      if (this.drawerRef) return;
      const self = this;
      const ref = U.drawer({
        title: '任务队列',
        subtitle: '运行中每 1.5 秒刷新',
        onClose: function () {
          self.drawerRef = null;
          self.drawerBody = null;
        }
      });
      this.drawerRef = ref;
      this.drawerBody = ref.body;
      this._renderDrawer();

      // 打开期间立即拉一次，避免看到旧数据
      this.refresh({ silent: true });
    }

    _renderDrawer() {
      const body = this.drawerBody;
      if (!body) return;
      U.clear(body);

      if (!this.items.length) {
        body.appendChild(U.el('div', { class: 'empty', style: { margin: '16px', border: '0' } }, [
          U.el('div', { class: 'empty__icon' }, U.icon('queue', 18)),
          U.el('div', { class: 'empty__title', text: '队列是空的' }),
          U.el('div', {
            class: 'empty__text',
            text: '长文本合成会被拆成多段排队处理。在合成台输入超过 200 字后，点「加入队列」即可。'
          })
        ]));
        return;
      }

      const sorted = this.items.slice(0).sort(function (a, b) {
        const rank = { running: 0, pending: 1, failed: 2, done: 3, canceled: 4 };
        const ra = rank[a.status] == null ? 9 : rank[a.status];
        const rb = rank[b.status] == null ? 9 : rank[b.status];
        if (ra !== rb) return ra - rb;
        const ta = new Date(a.queued_at || 0).getTime();
        const tb = new Date(b.queued_at || 0).getTime();
        return tb - ta;
      });

      for (const job of sorted) {
        body.appendChild(this._jobRow(job));
      }
    }

    _jobRow(job) {
      const self = this;
      const st = U.JOB_STATUS[job.status] || { label: job.status, pill: 'canceled' };
      const progress = job.progress || { done: 0, total: 0 };
      const total = Number(progress.total) || 0;
      const done = Number(progress.done) || 0;
      const pct = total > 0 ? U.clamp(done / total, 0, 1) : 0;

      const model = typeof this.ctx.getModel === 'function' ? this.ctx.getModel(job.model_id) : null;

      const pill = U.el('span', { class: 'pill pill--' + st.pill }, [
        U.el('span', { class: 'pill__dot' }),
        st.label
      ]);

      const title = U.el('div', {
        class: 'job__title',
        text: job.title || job.voice_name || job.id,
        title: job.title || job.id
      });

      const metaBits = [];
      if (model) metaBits.push(model.name || model.id);
      else if (job.model_id) metaBits.push(job.model_id);
      if (job.voice_name) metaBits.push(job.voice_name);
      if (job.mode) metaBits.push(U.modeLabel(job.mode));

      const meta = U.el('div', { class: 'job__meta' });
      metaBits.forEach(function (t, i) {
        if (i) meta.appendChild(U.el('span', { class: 'dot-sep', style: { width: '2px', height: '2px', borderRadius: '50%', background: 'var(--tx-5)' } }));
        meta.appendChild(U.el('span', { text: t }));
      });

      const bar = U.el('div', { class: 'job__bar' });
      const prog = U.el('div', {
        class: 'progress' + (job.status === 'done' ? ' progress--done' : job.status === 'failed' ? ' progress--failed' : '')
      });
      const fill = U.el('div', { class: 'progress__bar' });
      fill.style.width = (pct * 100).toFixed(1) + '%';
      prog.appendChild(fill);
      if (job.status === 'pending' && total === 0) prog.classList.add('is-indeterminate');
      bar.appendChild(prog);
      bar.appendChild(U.el('span', { class: 'job__count', text: total > 0 ? done + '/' + total : '—' }));

      const elapsed = this._elapsedText(job);
      const ft = U.el('div', { class: 'job__ft' });
      if (elapsed) {
        ft.appendChild(U.el('span', { class: 'job__meta', text: elapsed }));
      }
      const actions = U.el('div', { class: 'job__actions' });

      if (job.status === 'pending' || job.status === 'running') {
        const cancelBtn = U.el('button', {
          class: 'btn btn--sm btn--ghost',
          type: 'button',
          text: job.status === 'pending' ? '取消' : '中止',
          title: job.status === 'running' ? '请求后端中止该任务' : '取消排队中的任务'
        });
        cancelBtn.addEventListener('click', function () {
          self._cancel(job, cancelBtn);
        });
        actions.appendChild(cancelBtn);
      } else {
        if (job.work_id) {
          const openBtn = U.el('button', {
            class: 'btn btn--sm btn--ghost',
            type: 'button',
            text: '查看作品'
          });
          openBtn.addEventListener('click', function () {
            if (typeof self.ctx.goWorks === 'function') self.ctx.goWorks(job.work_id);
          });
          actions.appendChild(openBtn);
        }
        const delBtn = U.el('button', {
          class: 'btn btn--sm btn--quiet',
          type: 'button',
          title: '删除这条记录'
        }, U.icon('trash', 13));
        delBtn.addEventListener('click', function () {
          self._delete(job, delBtn);
        });
        actions.appendChild(delBtn);
      }
      ft.appendChild(actions);

      const root = U.el('div', { class: 'job' }, [
        U.el('div', { class: 'job__hd' }, [title, pill]),
        meta,
        bar,
        ft
      ]);

      if (job.error) {
        root.appendChild(U.el('div', { class: 'job__err', text: String(job.error) }));
      }
      return root;
    }

    _elapsedText(job) {
      const started = job.started_at ? new Date(job.started_at).getTime() : 0;
      const finished = job.finished_at ? new Date(job.finished_at).getTime() : 0;
      const queued = job.queued_at ? new Date(job.queued_at).getTime() : 0;
      if (started && finished) return '耗时 ' + U.fmtMs(finished - started);
      if (started && job.status === 'running') return '已用 ' + U.fmtMs(Date.now() - started);
      if (queued && job.status === 'pending') return '已等待 ' + U.fmtMs(Date.now() - queued);
      if (queued) return U.fmtRel(job.queued_at);
      return '';
    }

    async _cancel(job, btn) {
      U.setLoading(btn, true);
      try {
        await this.api.cancelJob(job.id);
        U.toast('已请求取消', 'ok');
        await this.refresh({ silent: true });
      } catch (e) {
        /* api 层已 toast */
        U.setLoading(btn, false);
      }
    }

    async _delete(job, btn) {
      const ok = await U.confirm({
        title: '删除任务记录',
        message: '仅删除队列里的这条记录，不会删除已生成的音频。确定继续？',
        confirmText: '删除',
        danger: true
      });
      if (!ok) return;
      U.setLoading(btn, true);
      try {
        await this.api.deleteJob(job.id);
        await this.refresh({ silent: true });
      } catch (e) {
        U.setLoading(btn, false);
      }
    }

    destroy() {
      this.destroyed = true;
      this.stop();
      if (this.chip) this.chip.removeEventListener('click', this._onChipClick);
      document.removeEventListener('visibilitychange', this._onVisibility);
      if (this.drawerRef) {
        this.drawerRef.close();
        this.drawerRef = null;
        this.drawerBody = null;
      }
      if (this.refreshOnce) clearTimeout(this.refreshOnce);
    }
  }

  O.createJobsController = function (ctx) {
    return new JobsController(ctx);
  };
})();
