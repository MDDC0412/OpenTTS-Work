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
      // 因按钮 disabled（loading）而掉焦时，暂存一次「请求结束后把焦点还回去」；
      // 只还原一次就清空，避免之后每 1.5 秒都把焦点从别处抢回抽屉
      this.pendingFocus = null;
      this.lastError = '';
      this.busyIds = {};
      // 正在等待接口返回的动作：'jobId:cancel' / 'jobId:delete'。
      // 轮询每 1.5 秒整块重建抽屉，必须靠它把 loading 态还原回去，
      // 否则转圈中的按钮会变回普通按钮，用户可以重复点。
      this.pendingActs = {};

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
          self.pendingFocus = null;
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

      // 轮询会整块重建：先记住滚动位置和当前焦点（哪条任务的哪个按钮），
      // 重建后还回去。否则 .drawer__body 每 1.5 秒弹回顶部，Tab 到的按钮也丢焦点。
      const scrollTop = body.scrollTop;
      const focus = this._captureFocus(body);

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
        body.scrollTop = 0;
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

      // 还原滚动位置（内容变短时浏览器会自动夹到合法范围）
      body.scrollTop = scrollTop;
      if (focus) {
        const node = this._findActionButton(body, focus);
        if (node && !node.disabled) {
          node.focus({ preventScroll: true });
          this.pendingFocus = null;   // 只还一次
        } else if (!node) {
          this.pendingFocus = null;   // 那一行已经没了，别再追
        }
        // 仍在 loading（disabled）就先留着，等请求结束那次重建再还
      }
    }

    /**
     * 重建前取「该把焦点放回哪」。
     *
     * 用户此刻焦点就在某个任务按钮上 → 跟着他；焦点在抽屉里其他地方 → 不抢；
     * 焦点已经离开抽屉（典型是按钮变 disabled 掉到 body）→ 只在有更上层浮层
     * 打开时放弃，否则用 pendingFocus 做一次性还原。
     */
    _captureFocus(body) {
      const active = document.activeElement;
      if (active && body.contains(active)) {
        const data = active.dataset;
        if (data && data.jobId && data.action) {
          return { id: data.jobId, action: data.action };
        }
        // 焦点被用户挪到抽屉里的其它控件（比如关闭按钮）：不要抢回来
        this.pendingFocus = null;
        return null;
      }
      // 有确认框等更上层浮层时，绝不能把焦点抢回抽屉
      if (document.querySelectorAll('.overlay').length > 1) {
        this.pendingFocus = null;
        return null;
      }
      return this.pendingFocus || null;
    }

    /** 重建后按 data-job-id + data-action 找回同一个按钮（手工比对，避免拼选择器被 id 里的引号搞坏） */
    _findActionButton(body, focus) {
      const list = body.querySelectorAll('[data-job-id][data-action]');
      for (const node of list) {
        if (node.dataset.jobId === focus.id && node.dataset.action === focus.action) return node;
      }
      return null;
    }

    _actKey(job, action) {
      return String(job.id) + ':' + action;
    }

    _setPending(job, action, on) {
      const key = this._actKey(job, action);
      if (on) {
        this.pendingActs[key] = true;
        // 紧接着按钮会被 U.setLoading 置 disabled、焦点掉到 body，记下来等请求结束还回去
        this.pendingFocus = { id: String(job.id), action: action };
      } else {
        delete this.pendingActs[key];
      }
    }

    _isPending(job, action) {
      return !!this.pendingActs[this._actKey(job, action)];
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
          title: job.status === 'running' ? '请求后端中止该任务' : '取消排队中的任务',
          data: { jobId: job.id, action: 'cancel' }
        });
        // 上一次轮询重建时请求还没回来：继续保持转圈 + 禁用
        if (this._isPending(job, 'cancel')) U.setLoading(cancelBtn, true);
        cancelBtn.addEventListener('click', function () {
          self._cancel(job, cancelBtn);
        });
        actions.appendChild(cancelBtn);
      } else {
        if (job.work_id) {
          const openBtn = U.el('button', {
            class: 'btn btn--sm btn--ghost',
            type: 'button',
            text: '查看作品',
            data: { jobId: job.id, action: 'open' }
          });
          openBtn.addEventListener('click', function () {
            if (typeof self.ctx.goWorks === 'function') self.ctx.goWorks(job.work_id);
          });
          actions.appendChild(openBtn);
        }
        const delBtn = U.el('button', {
          class: 'btn btn--sm btn--quiet',
          type: 'button',
          title: '删除这条记录',
          data: { jobId: job.id, action: 'delete' }
        }, U.icon('trash', 13));
        if (this._isPending(job, 'delete')) U.setLoading(delBtn, true);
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
      this._setPending(job, 'cancel', true);
      U.setLoading(btn, true);
      try {
        await this.api.cancelJob(job.id);
        U.toast('已请求取消', 'ok');
        await this.refresh({ silent: true });
      } catch (e) {
        /* api 层已 toast */
        U.setLoading(btn, false);
      } finally {
        // 请求结束才撤 loading：上面的 refresh 重建抽屉时按钮仍是转圈态
        this._setPending(job, 'cancel', false);
        if (this.drawerRef && this.drawerBody) this._renderDrawer();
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
      this._setPending(job, 'delete', true);
      U.setLoading(btn, true);
      try {
        await this.api.deleteJob(job.id);
        await this.refresh({ silent: true });
      } catch (e) {
        U.setLoading(btn, false);
      } finally {
        this._setPending(job, 'delete', false);
        if (this.drawerRef && this.drawerBody) this._renderDrawer();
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
