/* ==========================================================================
   OpenTTS 工作站 · util.js
   --------------------------------------------------------------------------
   职责：格式化、DOM 助手、波形绘制与音频编解码、提示/弹窗/抽屉。
   这一层不碰网络、不碰业务状态，纯工具。
   ========================================================================== */

(function () {
  'use strict';

  window.OTTS = window.OTTS || {};
  const O = window.OTTS;
  if (O.util) return; // 防止模块被重复执行（file:// 兜底加载可能出现）

  const SVG_NS = 'http://www.w3.org/2000/svg';

  /* ======================================================================
     1. 数字与时间格式化
     ====================================================================== */

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  /** 秒 → 0:04.3 / 1:23.4 / 1:02:03（播放器读数，等宽） */
  function fmtClock(sec) {
    let s = Number(sec);
    if (!isFinite(s) || s < 0) s = 0;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rest = s - h * 3600 - m * 60;
    if (h > 0) return h + ':' + pad2(m) + ':' + pad2(Math.floor(rest));
    return m + ':' + (rest < 10 ? '0' : '') + rest.toFixed(1);
  }

  /** 秒 → 中文本地化时长（"4.28 秒" / "1 分 24 秒"） */
  function fmtDur(sec) {
    const s = Number(sec);
    if (!isFinite(s) || s < 0) return '—';
    if (s < 60) return (s < 10 ? s.toFixed(2) : s.toFixed(1)) + ' 秒';
    const m = Math.floor(s / 60);
    const rest = Math.round(s % 60);
    if (m < 60) return rest ? m + ' 分 ' + rest + ' 秒' : m + ' 分';
    const h = Math.floor(m / 60);
    return h + ' 小时 ' + (m % 60) + ' 分';
  }

  /** 秒 → 计时器（录音用，固定 mm:ss） */
  function fmtTimer(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60);
  }

  /** 字节 → 3.4 MB */
  function fmtBytes(n) {
    const b = Number(n);
    if (!isFinite(b) || b <= 0) return '—';
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(b < 10240 ? 1 : 0) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / 1048576).toFixed(1) + ' MB';
    return (b / 1073741824).toFixed(2) + ' GB';
  }

  /** ISO 时间 → 今天 11:42 / 12-05 11:42 / 2025-12-05 11:42 */
  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    const now = new Date();
    const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (d.toDateString() === now.toDateString()) return '今天 ' + hm;
    const md = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    if (d.getFullYear() === now.getFullYear()) return md + ' ' + hm;
    return d.getFullYear() + '-' + md + ' ' + hm;
  }

  /** ISO 时间 → 3 分钟前 */
  function fmtRel(iso) {
    if (!iso) return '—';
    const t = new Date(iso).getTime();
    if (isNaN(t)) return '—';
    const diff = (Date.now() - t) / 1000;
    if (diff < 10) return '刚刚';
    if (diff < 60) return Math.floor(diff) + ' 秒前';
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
    if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
    if (diff < 86400 * 7) return Math.floor(diff / 86400) + ' 天前';
    return fmtTime(iso);
  }

  /** 毫秒 → 1.2 秒（耗时展示） */
  function fmtMs(ms) {
    const v = Number(ms);
    if (!isFinite(v) || v < 0) return '—';
    if (v < 1000) return Math.round(v) + ' 毫秒';
    return (v / 1000).toFixed(v < 10000 ? 2 : 1) + ' 秒';
  }

  function fmtNum(n) {
    const v = Number(n);
    if (!isFinite(v)) return '0';
    return v.toLocaleString('zh-CN');
  }

  /* ======================================================================
     2. 异步与节流
     ====================================================================== */

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** debounce：搜索框/字数统计这类"等用户停手再算"的场景 */
  function debounce(fn, wait) {
    let timer = 0;
    let lastArgs = null;
    const wrapped = function () {
      lastArgs = arguments;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = 0;
        fn.apply(null, lastArgs);
      }, wait);
    };
    wrapped.cancel = function () {
      if (timer) clearTimeout(timer);
      timer = 0;
    };
    wrapped.flush = function () {
      if (timer) {
        clearTimeout(timer);
        timer = 0;
        fn.apply(null, lastArgs);
      }
    };
    return wrapped;
  }

  function throttle(fn, wait) {
    let last = 0;
    let timer = 0;
    return function () {
      const now = Date.now();
      const args = arguments;
      const remain = wait - (now - last);
      if (remain <= 0) {
        last = now;
        fn.apply(null, args);
      } else if (!timer) {
        timer = setTimeout(() => {
          timer = 0;
          last = Date.now();
          fn.apply(null, args);
        }, remain);
      }
    };
  }

  /* ======================================================================
     3. DOM 助手
     ====================================================================== */

  /**
   * el('div', {class:'x', text:'hi', on:{click:fn}, attrs:{'aria-label':'y'}}, [子节点])
   * 一律用 textContent / 子节点，不拼 innerHTML —— 防 XSS，也防用户文本里的
   * < > & 把结构撑坏。
   */
  function el(tag, props, children) {
    const node = document.createElement(tag);
    applyProps(node, props);
    append(node, children);
    return node;
  }

  function applyProps(node, props) {
    if (!props) return node;
    for (const key in props) {
      const val = props[key];
      if (key === 'class') {
        if (val) node.className = val;
      } else if (key === 'text') {
        if (val !== null && val !== undefined) node.textContent = String(val);
      } else if (key === 'on') {
        for (const type in val) node.addEventListener(type, val[type]);
      } else if (key === 'attrs') {
        for (const a in val) {
          if (val[a] !== null && val[a] !== undefined && val[a] !== false) {
            node.setAttribute(a, String(val[a]));
          }
        }
      } else if (key === 'data') {
        for (const d in val) node.dataset[d] = String(val[d]);
      } else if (key === 'style') {
        if (typeof val === 'string') node.style.cssText = val;
        else Object.assign(node.style, val);
      } else if (val === null || val === undefined || val === false) {
        continue;
      } else if (val === true) {
        node.setAttribute(key, '');
      } else if (key in node) {
        node[key] = val;
      } else {
        node.setAttribute(key, String(val));
      }
    }
    return node;
  }

  function append(node, children) {
    if (children === null || children === undefined || children === false) return node;
    if (Array.isArray(children)) {
      for (const c of children) append(node, c);
      return node;
    }
    node.appendChild(children instanceof Node ? children : document.createTextNode(String(children)));
    return node;
  }

  function frag(children) {
    return append(document.createDocumentFragment(), children);
  }

  function $ (sel, root) {
    return (root || document).querySelector(sel);
  }

  function $$ (sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  }

  /** 清空节点（不用 innerHTML=''，避免影响已注册的事件监听器泄漏理解） */
  function clear(node) {
    if (!node) return node;
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  /** 绑事件并返回解绑函数，便于视图销毁时统一清理 */
  function on(target, type, handler, opts) {
    target.addEventListener(type, handler, opts);
    return function off() {
      target.removeEventListener(type, handler, opts);
    };
  }

  function setText(node, text) {
    if (node && node.textContent !== String(text)) node.textContent = String(text);
    return node;
  }

  function setLoading(btn, loading) {
    if (!btn) return;
    btn.classList.toggle('is-loading', !!loading);
    btn.disabled = !!loading;
  }

  /* ======================================================================
     4. 内联 SVG 图标
     ----------------------------------------------------------------------
     不引图标库：全部手写 path，24x24 网格，1.6 描边。
     f:true 表示填充型（播放/暂停这种需要"实心"才看得清的）。
     ====================================================================== */

  const ICONS = {
    play: { f: true, p: ['M8.4 5.2v13.6a.9.9 0 0 0 1.4.76l10.2-6.8a.9.9 0 0 0 0-1.52L9.8 4.44a.9.9 0 0 0-1.4.76Z'] },
    pause: { f: true, p: ['M8 4.8h2.6v14.4H8zM13.4 4.8H16v14.4h-2.6z'] },
    stop: { f: true, p: ['M8 6h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z'] },
    mic: { p: ['M12 3.2a2.8 2.8 0 0 0-2.8 2.8v6.2a2.8 2.8 0 0 0 5.6 0V6A2.8 2.8 0 0 0 12 3.2Z', 'M5.5 11.2a6.5 6.5 0 0 0 13 0', 'M12 17.7V21', 'M9 21h6'] },
    waveform: { p: ['M3 12h2.6', 'M8.3 7.6v8.8', 'M12 4.6v14.8', 'M15.7 8.6v6.8', 'M21 12h-2.6'] },
    sliders: { p: ['M3 7h10.6', 'M19 7h2', 'M3 17h3.4', 'M11.6 17H21'], c: [[16.4, 7, 2.4], [8.6, 17, 2.4]] },
    disc: { c: [[12, 12, 8.5], [12, 12, 2.6]] },
    list: { p: ['M3.5 6.5h17', 'M3.5 12h17', 'M3.5 17.5h10'] },
    download: { p: ['M12 3.6v10.8', 'M12 14.4 7.9 10.3', 'M12 14.4l4.1-4.1', 'M4.5 19.6h15'] },
    upload: { p: ['M12 20.2V9.4', 'M12 9.4 7.9 13.5', 'M12 9.4l4.1 4.1', 'M4.5 4.4h15'] },
    trash: { p: ['M4 6.5h16', 'M9.5 6.5V4.6h5v1.9', 'M6.4 6.5 7.5 20h9l1.1-13.5', 'M10.2 10.4v6', 'M13.8 10.4v6'] },
    pencil: { p: ['M4 20h4.2L19.4 8.8a1.6 1.6 0 0 0 0-2.2l-2-2a1.6 1.6 0 0 0-2.2 0L4 15.8V20Z'] },
    x: { p: ['M6 6l12 12', 'M18 6 6 18'] },
    chevron: { p: ['M6.5 9.5 12 15l5.5-5.5'] },
    chevronLeft: { p: ['M14.5 6.5 9 12l5.5 5.5'] },
    chevronRight: { p: ['M9.5 6.5 15 12l-5.5 5.5'] },
    search: { c: [[11, 11, 6.6]], p: ['M15.9 16.6 20.6 21.3'] },
    refresh: { p: ['M20 12a8 8 0 1 1-2.35-5.66', 'M20.4 4.2v4.6h-4.6'] },
    plus: { p: ['M12 5v14', 'M5 12h14'] },
    check: { p: ['M5 12.6 9.5 17 19 6.6'] },
    alert: { p: ['M12 4.2 21 19.8H3L12 4.2Z', 'M12 9.6v4.2', 'M12 16.6h.01'] },
    info: { c: [[12, 12, 8.6]], p: ['M12 11v5.4', 'M12 8.1h.01'] },
    record: { f: true, c: [[12, 12, 5.4]] },
    clock: { c: [[12, 12, 8.5]], p: ['M12 7.4V12l3.2 2'] },
    speaker: { p: ['M4 9.6h3.4L12 5.8v12.4l-4.6-3.8H4z', 'M15.2 9.4a3.8 3.8 0 0 1 0 5.2', 'M17.8 6.9a7.4 7.4 0 0 1 0 10.2'] },
    link: { p: ['M13.6 4.4h6v6', 'M19.6 4.4 11 13', 'M9.2 5.4H6.1A1.7 1.7 0 0 0 4.4 7.1v10.8a1.7 1.7 0 0 0 1.7 1.7h10.8a1.7 1.7 0 0 0 1.7-1.7v-3.1'] },
    copy: { p: ['M9 7.6h8.4A1.6 1.6 0 0 1 19 9.2v8.4a1.6 1.6 0 0 1-1.6 1.6H9a1.6 1.6 0 0 1-1.6-1.6V9.2A1.6 1.6 0 0 1 9 7.6Z', 'M6.6 15.4A1.6 1.6 0 0 1 5 13.8V5.4A1.6 1.6 0 0 1 6.6 3.8h8.4A1.6 1.6 0 0 1 16.6 5.4'] },
    queue: { p: ['M4 6.5h16', 'M4 12h16', 'M4 17.5h9'], c: [] },
    folder: { p: ['M3.6 7.4a1.8 1.8 0 0 1 1.8-1.8h3.4l2 2.2h7.8a1.8 1.8 0 0 1 1.8 1.8v8.8a1.8 1.8 0 0 1-1.8 1.8H5.4a1.8 1.8 0 0 1-1.8-1.8V7.4Z'] }
  };

  function icon(name, size) {
    const def = ICONS[name] || ICONS.info;
    const s = size || 16;
    const node = document.createElementNS(SVG_NS, 'svg');
    node.setAttribute('width', s);
    node.setAttribute('height', s);
    node.setAttribute('viewBox', '0 0 24 24');
    node.setAttribute('aria-hidden', 'true');
    node.setAttribute('focusable', 'false');
    if (def.f) {
      node.setAttribute('fill', 'currentColor');
      node.setAttribute('stroke', 'none');
    } else {
      node.setAttribute('fill', 'none');
      node.setAttribute('stroke', 'currentColor');
      node.setAttribute('stroke-width', '1.6');
      node.setAttribute('stroke-linecap', 'round');
      node.setAttribute('stroke-linejoin', 'round');
    }
    (def.p || []).forEach((d) => {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      node.appendChild(p);
    });
    (def.c || []).forEach((c) => {
      const circle = document.createElementNS(SVG_NS, 'circle');
      circle.setAttribute('cx', c[0]);
      circle.setAttribute('cy', c[1]);
      circle.setAttribute('r', c[2]);
      node.appendChild(circle);
    });
    return node;
  }

  /* ======================================================================
     5. 提示条 / 弹窗 / 抽屉
     ====================================================================== */

  const TOAST_ICON = { err: 'alert', ok: 'check', warn: 'alert', info: 'info' };

  /**
   * toast(message, type, durationMs)
   * 所有网络失败必须走这里（契约要求"不允许静默失败"）。
   * 同一文案在 1.5 秒内重复出现时只计数，避免轮询把屏幕刷满。
   */
  function toast(message, type, duration) {
    const host = document.getElementById('toast-host');
    if (!host) return;
    const kind = type || 'err';
    const msg = String(message == null ? '' : message);
    if (!msg) return;

    const now = Date.now();
    const dup = Array.prototype.find.call(host.children, function (n) {
      return n.dataset.msg === msg && now - Number(n.dataset.at || 0) < 1500;
    });
    if (dup) {
      dup.dataset.at = String(now);
      return;
    }

    const box = el('div', {
      class: 'toast toast--' + kind,
      attrs: { role: 'status' },
      data: { msg: msg, at: String(now) }
    });
    box.appendChild(el('span', { class: 'toast__icon' }, icon(TOAST_ICON[kind] || 'info', 15)));
    box.appendChild(el('div', { class: 'toast__msg', text: msg }));

    const close = el('button', {
      class: 'toast__close',
      type: 'button',
      title: '关闭',
      attrs: { 'aria-label': '关闭提示' }
    }, icon('x', 12));
    box.appendChild(close);

    let timer = 0;
    const remove = function () {
      if (timer) clearTimeout(timer);
      timer = 0;
      if (!box.parentNode) return;
      box.classList.add('is-leaving');
      setTimeout(() => box.remove(), 200);
    };
    const arm = function (ms) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(remove, ms);
    };

    close.addEventListener('click', remove);
    box.addEventListener('mouseenter', () => {
      if (timer) clearTimeout(timer);
    });
    box.addEventListener('mouseleave', () => arm(kind === 'err' ? 6000 : 3200));

    host.appendChild(box);
    // 最多同时 4 条，超出丢最早的
    while (host.children.length > 4) host.firstElementChild.remove();
    arm(duration || (kind === 'err' ? 6500 : 3600));
  }

  /* ======================================================================
     5. 浮层（弹窗 / 抽屉）
     ====================================================================== */

  // 浮层栈：modal 与 drawer 都往 document 上挂 capture 阶段的 keydown，
  // 而 stopPropagation() 拦不住同一节点上的其它监听器（那需要
  // stopImmediatePropagation）。所以按「只有栈顶响应 Esc」判定，
  // 避免一次 Esc 同时关掉确认框和它下面的任务队列抽屉。
  const overlayStack = [];

  function pushOverlay(token) {
    overlayStack.push(token);
  }

  function popOverlay(token) {
    const i = overlayStack.lastIndexOf(token);
    if (i !== -1) overlayStack.splice(i, 1);
  }

  function isTopOverlay(token) {
    return overlayStack.length > 0 && overlayStack[overlayStack.length - 1] === token;
  }

  /** 通用弹窗骨架；返回 { overlay, close } */
  function modalShell(builder) {
    let closed = false;
    const token = {};
    const overlay = el('div', { class: 'overlay overlay--center' });
    const dialog = el('div', {
      class: 'modal',
      attrs: { role: 'dialog', 'aria-modal': 'true' }
    });
    overlay.appendChild(dialog);

    const api = {
      dialog: dialog,
      close: function (result) {
        if (closed) return;
        closed = true;
        popOverlay(token);
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        if (builder.resolve) builder.resolve(result);
      }
    };

    function onKey(e) {
      if (e.key !== 'Escape' || !isTopOverlay(token)) return;
      e.stopPropagation();
      e.preventDefault();
      api.close(builder.dismissValue);
    }

    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) api.close(builder.dismissValue);
    });

    builder.build(dialog, api);
    document.body.appendChild(overlay);
    pushOverlay(token);
    document.addEventListener('keydown', onKey, true);
    return api;
  }

  /** 二次确认；danger 时确认键变红 */
  function confirm(opts) {
    const o = typeof opts === 'string' ? { message: opts } : opts || {};
    return new Promise(function (resolve) {
      const builder = {
        resolve: resolve,
        dismissValue: false,
        build: function (dialog, api) {
          dialog.appendChild(el('div', { class: 'modal__hd', text: o.title || '请确认' }));
          dialog.appendChild(el('div', { class: 'modal__body', text: o.message || '' }));
          const ft = el('div', { class: 'modal__ft' });
          const cancel = el('button', {
            class: 'btn btn--ghost',
            type: 'button',
            text: o.cancelText || '取消'
          }, null);
          cancel.addEventListener('click', () => api.close(false));
          const ok = el('button', {
            class: 'btn ' + (o.danger ? 'btn--danger' : 'btn--primary'),
            type: 'button',
            text: o.confirmText || '确认'
          }, null);
          ok.addEventListener('click', () => api.close(true));
          ft.appendChild(cancel);
          ft.appendChild(ok);
          dialog.appendChild(ft);
          setTimeout(() => ok.focus(), 30);
        }
      };
      modalShell(builder);
    });
  }

  /** 输入弹窗（重命名）；返回 Promise<string|null> */
  function prompt(opts) {
    const o = opts || {};
    return new Promise(function (resolve) {
      const builder = {
        resolve: resolve,
        dismissValue: null,
        build: function (dialog, api) {
          dialog.appendChild(el('div', { class: 'modal__hd', text: o.title || '输入' }));
          const body = el('div', { class: 'modal__body' });
          const field = el('div', { class: 'field' });
          if (o.label) field.appendChild(el('label', { class: 'field__label', text: o.label }));
          const input = el('input', {
            class: 'input',
            type: 'text',
            value: o.value || '',
            placeholder: o.placeholder || '',
            attrs: { maxlength: o.maxlength || 200, spellcheck: 'false' }
          });
          field.appendChild(input);
          if (o.hint) field.appendChild(el('div', { class: 'field__hint', text: o.hint }));
          body.appendChild(field);
          dialog.appendChild(body);

          const ft = el('div', { class: 'modal__ft' });
          const cancel = el('button', { class: 'btn btn--ghost', type: 'button', text: '取消' });
          cancel.addEventListener('click', () => api.close(null));
          const ok = el('button', {
            class: 'btn btn--primary',
            type: 'button',
            text: o.confirmText || '保存'
          });
          const submit = function () {
            const v = input.value.trim();
            if (!v) {
              input.classList.add('is-invalid');
              input.focus();
              return;
            }
            api.close(v);
          };
          ok.addEventListener('click', submit);
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submit();
            }
          });
          ft.appendChild(cancel);
          ft.appendChild(ok);
          dialog.appendChild(ft);

          setTimeout(() => {
            input.focus();
            input.select();
          }, 40);
        }
      };
      modalShell(builder);
    });
  }

  /**
   * 右侧抽屉；返回 { overlay, body, close, setSubtitle, onClose }
   * 每次调用创建独立的浮层，互不干扰（音色新建抽屉 / 任务队列抽屉可以并存）。
   */
  function drawer(opts) {
    const o = opts || {};
    const overlay = el('div', { class: 'overlay' });
    const panel = el('div', {
      class: 'drawer',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': o.title || '面板' },
      style: o.width ? { width: o.width } : null
    });

    const hd = el('div', { class: 'drawer__hd' });
    const titles = el('div', { style: { minWidth: '0', flex: '1' } });
    titles.appendChild(el('div', { class: 'drawer__title', text: o.title || '' }));
    const sub = el('div', { class: 'drawer__sub', text: o.subtitle || '' });
    titles.appendChild(sub);
    hd.appendChild(titles);

    const closeBtn = el('button', {
      class: 'btn btn--icon',
      type: 'button',
      title: '关闭（Esc）'
    }, icon('x', 15));
    hd.appendChild(closeBtn);

    const body = el('div', { class: 'drawer__body' });
    const ft = o.footer ? el('div', { class: 'drawer__ft' }, o.footer) : null;

    panel.appendChild(hd);
    panel.appendChild(body);
    if (ft) panel.appendChild(ft);
    overlay.appendChild(panel);

    let closed = false;
    const token = {};
    const api = {
      overlay: overlay,
      body: body,
      footer: ft,
      close: function () {
        if (closed) return;
        closed = true;
        popOverlay(token);
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        if (typeof o.onClose === 'function') o.onClose();
      },
      setSubtitle: function (t) {
        sub.textContent = String(t || '');
      }
    };

    function onKey(e) {
      if (e.key !== 'Escape' || !isTopOverlay(token)) return;
      e.stopPropagation();
      e.preventDefault();
      api.close();
    }

    closeBtn.addEventListener('click', api.close);
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) api.close();
    });
    document.body.appendChild(overlay);
    pushOverlay(token);
    document.addEventListener('keydown', onKey, true);
    return api;
  }

  /* ======================================================================
     6. 波形
     ====================================================================== */

  const themeColorCache = {};

  /** 读 CSS 变量（缓存：绘制发生在 rAF 里，不能每次都 getComputedStyle） */
  function themeColor(name, fallback) {
    if (themeColorCache[name]) return themeColorCache[name];
    let v = '';
    try {
      v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    } catch (e) {
      v = '';
    }
    const out = v || fallback || '#888';
    themeColorCache[name] = out;
    return out;
  }

  function pathRoundRect(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  /**
   * 画上下对称的圆角竖条波形。
   * peaks: 0..1 的峰值数组（长度不限，120 是契约里的缩略图点数）
   * opts.progress: 0..1，已播放比例（右侧用 accent 高亮）
   */
  function drawWave(canvas, peaks, opts) {
    if (!canvas) return;
    const o = opts || {};
    const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
    const cssW = Math.max(1, Math.round((rect && rect.width) || canvas.clientWidth || 120));
    const cssH = Math.max(1, Math.round((rect && rect.height) || canvas.clientHeight || 32));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const data = Array.isArray(peaks) && peaks.length ? peaks : null;
    if (!data) return;

    const idle = o.color || themeColor('--tx-3', '#767e82');
    const played = o.playedColor || themeColor('--accent', '#e9a63c');
    const gap = o.gap === undefined ? 1 : o.gap;
    const radius = o.radius === undefined ? 1.4 : o.radius;
    const minBar = o.minBar === undefined ? 1.5 : o.minBar;
    const progress = clamp(Number(o.progress) || 0, 0, 1);

    const count = data.length;
    // 缩略图只有 100 多像素宽，120 根条会糊成一块：
    // 按像素密度把峰值合并到合适的槽位数（每根条至少 2.6px），保留峰值而不是平均。
    const slots = Math.max(4, Math.min(count, Math.floor(cssW / 2.6)));
    const values = new Array(slots);
    for (let i = 0; i < slots; i++) {
      const from = Math.floor((i * count) / slots);
      const to = Math.max(from + 1, Math.floor(((i + 1) * count) / slots));
      let peak = 0;
      for (let j = from; j < to && j < count; j++) {
        const a = Math.abs(Number(data[j]) || 0);
        if (a > peak) peak = a;
      }
      values[i] = peak;
    }

    const slot = cssW / slots;
    const barW = Math.max(1, slot - gap);
    const mid = cssH / 2;
    const maxH = Math.max(2, cssH - 2);

    for (let i = 0; i < slots; i++) {
      let a = values[i];
      if (a > 1) a = 1;
      const bh = Math.max(minBar, a * maxH);
      const x = i * slot + (slot - barW) / 2;
      const y = mid - bh / 2;
      // 用竖条中心点的位置判断是否已播放，避免进度线穿过条块时的锯齿
      ctx.fillStyle = (x + barW / 2) / cssW <= progress ? played : idle;
      pathRoundRect(ctx, x, y, barW, bh, radius);
      ctx.fill();
    }
  }

  /**
   * 从 AudioBuffer 现算峰值包络（长度 points）。
   * 会在每个格子里抽样，避免 10 分钟音频首屏卡住。
   * 结果做归一化：不同录音电平的缩略图才有一致可读的观感。
   */
  function peaksFromAudioBuffer(buffer, points) {
    const n = Math.max(8, points || 120);
    const len = buffer.length;
    const channels = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
    const step = len / n;
    const out = new Array(n);
    let max = 0;

    for (let i = 0; i < n; i++) {
      const start = Math.floor(i * step);
      const end = Math.min(len, Math.floor((i + 1) * step));
      const stride = Math.max(1, Math.floor((end - start) / 600));
      let peak = 0;
      for (let c = 0; c < channels.length; c++) {
        const data = channels[c];
        for (let j = start; j < end; j += stride) {
          const v = data[j] < 0 ? -data[j] : data[j];
          if (v > peak) peak = v;
        }
      }
      out[i] = peak;
      if (peak > max) max = peak;
    }

    const scale = max > 0 ? 1 / max : 1;
    for (let i = 0; i < n; i++) out[i] = Math.min(1, out[i] * scale);
    return out;
  }

  /** 由 16bit PCM 数组算峰值（流式播放结束后用） */
  function peaksFromInt16(int16, points) {
    const n = Math.max(8, points || 120);
    const len = int16.length;
    const step = len / n;
    const out = new Array(n);
    let max = 0;
    for (let i = 0; i < n; i++) {
      const start = Math.floor(i * step);
      const end = Math.min(len, Math.floor((i + 1) * step));
      const stride = Math.max(1, Math.floor((end - start) / 600));
      let peak = 0;
      for (let j = start; j < end; j += stride) {
        const v = int16[j] < 0 ? -int16[j] : int16[j];
        if (v > peak) peak = v;
      }
      out[i] = peak / 32768;
      if (out[i] > max) max = out[i];
    }
    const scale = max > 0 ? 1 / max : 1;
    for (let i = 0; i < n; i++) out[i] = Math.min(1, out[i] * scale);
    return out;
  }

  /* ======================================================================
     7. 音频编解码
     ----------------------------------------------------------------------
     后端的参考音频只吃 wav/mp3/flac/m4a，而 MediaRecorder 在 Chromium 上
     只会吐 webm/opus，所以录音必须在本机解码后重编码成 16bit PCM WAV 再上传。
     ====================================================================== */

  function floatToInt16(f32) {
    const out = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      let s = f32[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  /** 16bit 单声道 PCM → WAV Blob（自己写 RIFF 头，不依赖任何库） */
  function pcm16ToWav(int16, sampleRate) {
    const sr = Math.round(Number(sampleRate) || 24000);
    const dataLen = int16.length * 2;
    const buffer = new ArrayBuffer(44 + dataLen);
    const view = new DataView(buffer);

    const writeStr = function (offset, str) {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataLen, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);       // fmt chunk 长度
    view.setUint16(20, 1, true);        // PCM
    view.setUint16(22, 1, true);        // 单声道
    view.setUint32(24, sr, true);       // 采样率
    view.setUint32(28, sr * 2, true);   // 字节率 = 采样率 * 声道 * 位深/8
    view.setUint16(32, 2, true);        // 块对齐
    view.setUint16(34, 16, true);       // 位深
    writeStr(36, 'data');
    view.setUint32(40, dataLen, true);

    let off = 44;
    for (let i = 0; i < int16.length; i++, off += 2) view.setInt16(off, int16[i], true);
    return new Blob([buffer], { type: 'audio/wav' });
  }

  /** AudioBuffer → WAV（多声道下混为单声道：CosyVoice 只关心人声） */
  function audioBufferToWav(buffer) {
    const channels = Math.min(buffer.numberOfChannels, 2);
    const len = buffer.length;
    const mono = new Float32Array(len);
    for (let c = 0; c < channels; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < len; i++) mono[i] += data[i] / channels;
    }
    return pcm16ToWav(floatToInt16(mono), buffer.sampleRate);
  }

  /** 多个 Int16Array 首尾拼接 */
  function joinInt16(list) {
    let total = 0;
    for (const a of list) total += a.length;
    const out = new Int16Array(total);
    let off = 0;
    for (const a of list) {
      out.set(a, off);
      off += a.length;
    }
    return out;
  }

  let decodeSeq = 0;

  /** 解码任意浏览器支持的音频 → AudioBuffer（用完即关，避免 AudioContext 泄漏） */
  async function decodeAudio(arrayBuffer) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error('当前浏览器不支持 Web Audio');
    const ctx = new Ctx();
    decodeSeq += 1;
    try {
      // 有些实现会 detach 传入的 ArrayBuffer，这里给一份副本更安全
      const copy = arrayBuffer.slice(0);
      return await new Promise(function (resolve, reject) {
        const p = ctx.decodeAudioData(copy, resolve, reject);
        if (p && typeof p.then === 'function') p.then(resolve, reject);
      });
    } finally {
      try {
        await ctx.close();
      } catch (e) {
        /* 关闭失败不影响已解出的 buffer */
      }
    }
  }

  function newAudioContext() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error('当前浏览器不支持 Web Audio API');
    return new Ctx();
  }

  /* ======================================================================
     8. 剪贴板
     ====================================================================== */

  async function copyText(text) {
    const value = String(text == null ? '' : text);
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch (e) {
      /* 落到下面的兜底 */
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e) {
      return false;
    }
  }

  /* ======================================================================
     9. 业务枚举（模型能力 / 模式 / 任务状态）
     ====================================================================== */

  const MODES = {
    zero_shot: { key: 'zero_shot', label: '零样本克隆', short: '零样本', need: '参考音频 + 参考文稿' },
    cross_lingual: { key: 'cross_lingual', label: '跨语种', short: '跨语种', need: '参考音频' },
    instruct: { key: 'instruct', label: '自然语言控制', short: '指令', need: '参考音频 + 指令文本' },
    sft: { key: 'sft', label: '预置音色', short: '预置', need: '预置说话人' },
    // 换音：保留源音频的表演（内容/韵律/情绪/语速），只替换音色
    vc: { key: 'vc', label: '换音', short: '换音', need: '源音频（你的录音）+ 目标音色' }
  };

  const MODE_ORDER = ['zero_shot', 'cross_lingual', 'instruct', 'sft', 'vc'];

  const FAMILIES = {
    cosyvoice: 'CosyVoice 1',
    cosyvoice2: 'CosyVoice 2',
    cosyvoice3: 'CosyVoice 3',
    qwen3tts: 'Qwen3-TTS'
  };

  const JOB_STATUS = {
    pending: { label: '排队中', pill: 'pending' },
    running: { label: '合成中', pill: 'running' },
    done: { label: '已完成', pill: 'done' },
    failed: { label: '失败', pill: 'failed' },
    canceled: { label: '已取消', pill: 'canceled' }
  };

  function familyLabel(family) {
    return FAMILIES[family] || family || '未知模型';
  }

  function modeLabel(mode) {
    return (MODES[mode] && MODES[mode].label) || mode || '—';
  }

  function capabilitiesOf(model) {
    if (!model) return [];
    return Array.isArray(model.capabilities) ? model.capabilities : [];
  }

  /**
   * 判断某个模型是否支持某个模式。
   * 关键点：sft 除了声明能力，还必须有 preset_spks ——
   * cosyvoice2/3 声明了 capabilities 里没有 sft，但也可能出现"有 sft 却无预置音色"
   * 的畸形数据；只要没有 speaker 就不允许选，避免出现"选了预置音色却无处可选"的死路。
   */
  function isModeSupported(model, mode) {
    if (!model) return false;
    const caps = capabilitiesOf(model);
    if (mode === 'sft') {
      const spks = Array.isArray(model.preset_spks) ? model.preset_spks : [];
      return caps.indexOf('sft') !== -1 && spks.length > 0;
    }
    return caps.indexOf(mode) !== -1;
  }

  /** 置灰原因（放在 title 里，用户 hover 就知道为什么不能点） */
  function modeLockReason(model, mode) {
    if (!model) return '尚未选择模型';
    const caps = capabilitiesOf(model);
    if (mode === 'sft') {
      if (caps.indexOf('sft') === -1) {
        return '只有 CosyVoice 1（SFT 模型）提供预置说话人';
      }
      return '该模型没有内置预置音色（preset_spks 为空）';
    }
    if (caps.indexOf(mode) !== -1) return '';
    if (model.family === 'cosyvoice') return 'CosyVoice 1 只支持预置音色模式';
    return '当前模型未声明该能力';
  }

  /* ======================================================================
     10. 导出
     ====================================================================== */

  O.util = {
    // 格式
    clamp: clamp,
    pad2: pad2,
    fmtClock: fmtClock,
    fmtDur: fmtDur,
    fmtTimer: fmtTimer,
    fmtBytes: fmtBytes,
    fmtTime: fmtTime,
    fmtRel: fmtRel,
    fmtMs: fmtMs,
    fmtNum: fmtNum,
    // 异步
    sleep: sleep,
    debounce: debounce,
    throttle: throttle,
    // DOM
    el: el,
    frag: frag,
    $: $,
    $$: $$,
    clear: clear,
    on: on,
    setText: setText,
    setLoading: setLoading,
    icon: icon,
    // 覆盖层
    toast: toast,
    confirm: confirm,
    prompt: prompt,
    drawer: drawer,
    /**
     * 通用居中弹窗：U.modal({ build(dialog, api), resolve, dismissValue })
     * 需要自定义表单时用它（confirm/prompt 是它的两个固定形态）。
     */
    modal: modalShell,
    copyText: copyText,
    // 波形
    drawWave: drawWave,
    peaksFromAudioBuffer: peaksFromAudioBuffer,
    peaksFromInt16: peaksFromInt16,
    themeColor: themeColor,
    // 音频
    floatToInt16: floatToInt16,
    pcm16ToWav: pcm16ToWav,
    audioBufferToWav: audioBufferToWav,
    joinInt16: joinInt16,
    decodeAudio: decodeAudio,
    newAudioContext: newAudioContext,
    // 枚举
    MODES: MODES,
    MODE_ORDER: MODE_ORDER,
    FAMILIES: FAMILIES,
    JOB_STATUS: JOB_STATUS,
    familyLabel: familyLabel,
    modeLabel: modeLabel,
    capabilitiesOf: capabilitiesOf,
    isModeSupported: isModeSupported,
    modeLockReason: modeLockReason
  };

  O.ui = {
    toast: toast,
    confirm: confirm,
    prompt: prompt,
    drawer: drawer,
    icon: icon,
    copyText: copyText,
    setLoading: setLoading
  };
})();
