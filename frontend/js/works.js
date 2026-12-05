/* ==========================================================================
   OpenTTS 工作站 · works.js
   --------------------------------------------------------------------------
   作品库：列表（不是纯网格，要能横向对比参数）+ 展开详情 + 播放/下载/重命名/删除。
   分页用契约的 limit/offset，搜索用 q；搜索走 debounce，避免每个字都打后端。
   ========================================================================== */

(function () {
  'use strict';

  window.OTTS = window.OTTS || {};
  const O = window.OTTS;
  if (!O.views) O.views = {};
  if (O.views.works) return;

  const U = O.util;
  const PAGE_SIZE = 20;

  O.views.works = {
    title: '作品库',
    subtitle: '每次合成的原文与参数都留档，方便复现',

    mount: function (root, app) {
      const container = U.el('div', { class: 'view__inner' });
      root.appendChild(container);

      let destroyed = false;
      let offset = 0;
      let total = 0;
      let query = '';
      let items = [];
      let loading = false;
      let expandedId = null;
      let player = null;
      const cleanups = [];

      const searchInput = U.el('input', {
        class: 'input',
        type: 'search',
        placeholder: '按标题搜索…',
        attrs: { 'aria-label': '按标题搜索作品' }
      });

      const countEl = U.el('div', { class: 'toolbar__count', text: '' });
      const listHost = U.el('div');
      const pagerHost = U.el('div');

      const toolbar = U.el('div', { class: 'toolbar' }, [
        U.el('div', { class: 'toolbar__title', text: '作品' }),
        countEl,
        U.el('div', { class: 'toolbar__right' }, [
          U.el('div', { class: 'search' }, [U.icon('search', 13), searchInput]),
          U.el('button', {
            class: 'btn btn--ghost btn--sm',
            type: 'button',
            title: '刷新列表',
            on: {
              click: function () {
                load({ silent: false });
              }
            }
          }, [U.icon('refresh', 13), U.el('span', { text: '刷新' })])
        ])
      ]);

      container.appendChild(toolbar);
      container.appendChild(listHost);
      container.appendChild(pagerHost);

      /* ---------------------------------------------------------------
         数据
         --------------------------------------------------------------- */

      async function load(opts) {
        const o = opts || {};
        if (loading) return;
        loading = true;
        renderSkeleton();
        try {
          const data = await app.api.works({ limit: PAGE_SIZE, offset: offset, q: query }, { silent: o.silent });
          if (destroyed) return;
          items = (data && Array.isArray(data.items)) ? data.items : [];
          total = (data && typeof data.total === 'number') ? data.total : items.length;

          // 展开的项如果不在当前页，收起播放器，避免播放已移除的节点
          if (expandedId && !items.some(function (it) { return it.id === expandedId; })) {
            closePlayer();
            expandedId = null;
          }
          render();
        } catch (e) {
          if (destroyed) return;
          U.clear(listHost);
          listHost.appendChild(U.el('div', { class: 'banner banner--err', style: { marginTop: '8px' } }, [
            U.icon('alert', 14),
            U.el('div', { text: '作品列表加载失败：' + ((e && e.message) || '未知错误') }),
            U.el('div', { class: 'banner__action' }, [
              U.el('button', {
                class: 'btn btn--sm btn--ghost',
                type: 'button',
                text: '重试',
                on: { click: function () { load({ silent: false }); } }
              })
            ])
          ]));
        } finally {
          loading = false;
        }
      }

      function renderSkeleton() {
        U.clear(listHost);
        const wrap = U.el('div', { class: 'wtable' });
        for (let i = 0; i < 5; i++) {
          const row = U.el('div', { class: 'wrow', style: { cursor: 'default' } }, [
            U.el('div', { class: 'skel', style: { width: '24px', height: '24px', borderRadius: '50%' } }),
            U.el('div', { class: 'skel c-wave', style: { height: '26px' } }),
            U.el('div', {}, [
              U.el('div', { class: 'skel', style: { height: '11px', width: (36 + i * 9) + '%' } }),
              U.el('div', { class: 'skel', style: { height: '8px', width: '22%', marginTop: '6px' } })
            ]),
            U.el('div', { class: 'skel', style: { height: '10px' } }),
            U.el('div', { class: 'skel c-rtf', style: { height: '10px' } }),
            U.el('div', { class: 'skel c-seg', style: { height: '10px' } }),
            U.el('div', { class: 'skel c-time', style: { height: '10px' } }),
            U.el('div', {})
          ]);
          wrap.appendChild(row);
        }
        listHost.appendChild(wrap);
      }

      /* ---------------------------------------------------------------
         播放器（整个视图只保留一个）
         --------------------------------------------------------------- */

      function closePlayer() {
        if (player) {
          player.destroy();
          player = null;
        }
      }

      /* ---------------------------------------------------------------
         渲染
         --------------------------------------------------------------- */

      function render() {
        U.clear(listHost);
        countEl.textContent = query
          ? '搜索「' + query + '」· ' + total + ' 条结果'
          : '共 ' + U.fmtNum(total) + ' 个作品';

        if (!items.length) {
          listHost.appendChild(
            U.el('div', { class: 'empty', style: { marginTop: '8px' } }, [
              U.el('div', { class: 'empty__icon' }, U.icon('disc', 18)),
              U.el('div', {
                class: 'empty__title',
                text: query ? '没有匹配的作品' : '还没有作品'
              }),
              U.el('div', {
                class: 'empty__text',
                text: query
                  ? '换个关键词试试。搜索只匹配标题，不搜正文。'
                  : '在合成台勾选「存入作品库」后合成，结果就会出现在这里，并保留完整原文与参数。'
              }),
              U.el('div', { class: 'empty__actions' }, [
                query
                  ? U.el('button', {
                      class: 'btn btn--ghost',
                      type: 'button',
                      text: '清除搜索',
                      on: {
                        click: function () {
                          searchInput.value = '';
                          query = '';
                          offset = 0;
                          load({ silent: false });
                        }
                      }
                    })
                  : U.el('button', {
                      class: 'btn btn--primary',
                      type: 'button',
                      text: '去合成台',
                      on: {
                        click: function () {
                          app.navigate('synth');
                        }
                      }
                    })
              ])
            ])
          );
          renderPager();
          return;
        }

        const table = U.el('div', { class: 'wtable' });
        table.appendChild(
          U.el('div', { class: 'wthead' }, [
            U.el('span', {}),
            U.el('span', { class: 'c-wave', text: '波形' }),
            U.el('span', { text: '标题 / 模型 / 音色' }),
            U.el('span', { style: { textAlign: 'right' }, text: '时长' }),
            U.el('span', { class: 'c-rtf', style: { textAlign: 'right' }, text: 'RTF' }),
            U.el('span', { class: 'c-seg', style: { textAlign: 'right' }, text: '段' }),
            U.el('span', { class: 'c-time', style: { textAlign: 'right' }, text: '创建时间' }),
            U.el('span', {})
          ])
        );

        items.forEach(function (item) {
          table.appendChild(buildItem(item));
        });

        listHost.appendChild(table);
        renderPager();
      }

      function buildItem(item) {
        const isOpen = expandedId === item.id;

        const playBtn = U.el('button', {
          class: 'wrow__play',
          type: 'button',
          title: isOpen ? '播放 / 暂停' : '展开并播放',
          disabled: false
        }, U.icon(isOpen ? 'pause' : 'play', 12));

        playBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          if (!isOpen) {
            expand(item, true);
            return;
          }
          if (player) player.toggle();
        });

        const waveBox = U.el('div', { class: 'wave wave--thumb c-wave' });
        const canvas = U.el('canvas', { class: 'wave__canvas' });
        waveBox.appendChild(canvas);
        // 契约保证 waveform 固定 120 点；没有就画占位
        requestAnimationFrame(function () {
          if (destroyed || !canvas.isConnected) return;
          if (Array.isArray(item.waveform) && item.waveform.length) {
            U.drawWave(canvas, item.waveform, { progress: 0, gap: 1 });
          }
        });

        const title = U.el('div', { class: 'wrow__title', text: item.title || '未命名作品', title: item.title || '' });
        const meta = U.el('div', { class: 'wrow__meta' });
        const metaBits = [];
        if (item.model_name) metaBits.push(item.model_name);
        else if (item.model_id) metaBits.push(item.model_id);
        if (item.voice_name) metaBits.push(item.voice_name);
        if (item.mode) metaBits.push(U.modeLabel(item.mode));
        metaBits.forEach(function (t, i) {
          if (i) meta.appendChild(U.el('span', { class: 'dot-sep', style: { width: '2px', height: '2px', borderRadius: '50%', background: 'var(--tx-5)', flex: 'none' } }));
          meta.appendChild(U.el('span', { class: 'u-truncate', text: t }));
        });

        const row = U.el('div', { class: 'wrow' }, [
          playBtn,
          waveBox,
          U.el('div', { style: { minWidth: '0' } }, [title, meta]),
          U.el('div', { class: 'wrow__num', text: U.fmtClock(item.duration_sec || 0) }),
          U.el('div', {
            class: 'wrow__num c-rtf',
            text: item.rtf === null || item.rtf === undefined ? '—' : Number(item.rtf).toFixed(2)
          }),
          U.el('div', {
            class: 'wrow__num c-seg',
            text: item.segments === null || item.segments === undefined ? '—' : String(item.segments)
          }),
          U.el('div', { class: 'wrow__time c-time', text: U.fmtTime(item.created_at), title: item.created_at || '' }),
          U.el('div', { class: 'wrow__chev' }, U.icon('chevron', 13))
        ]);

        row.addEventListener('click', function () {
          if (isOpen) collapse();
          else expand(item);
        });

        const wrap = U.el('div', { class: 'witem' + (isOpen ? ' is-open' : '') }, [row]);
        if (isOpen) wrap.appendChild(buildDetail(item, playBtn));
        return wrap;
      }

      function buildDetail(item, playBtn) {
        const detail = U.el('div', { class: 'wdetail' });

        /* 播放器 */
        closePlayer();
        player = O.createPlayer({
          waveClass: 'wave--player',
          onStateChange: function (state) {
            U.clear(playBtn);
            playBtn.appendChild(U.icon(state === 'playing' ? 'pause' : 'play', 12));
          }
        });
        const playerHost = U.el('div');
        playerHost.appendChild(player.mount());
        player.load({
          url: app.api.workAudioUrl(item.id),
          peaks: Array.isArray(item.waveform) ? item.waveform : null,
          duration: item.duration_sec || 0
        });
        detail.appendChild(playerHost);

        /* 完整参数 */
        const params = item.params || {};
        const kvGrid = U.el('div', { class: 'wdetail__grid' });
        const addKv = function (k, v) {
          if (v === null || v === undefined || v === '') return;
          kvGrid.appendChild(
            U.el('div', { class: 'kv' }, [
              U.el('div', { class: 'kv__k', text: k }),
              U.el('div', { class: 'kv__v', text: String(v) })
            ])
          );
        };
        addKv('模型', item.model_name || item.model_id);
        addKv('模式', U.modeLabel(item.mode));
        addKv('音色', item.voice_name || '—');
        addKv('时长', U.fmtDur(item.duration_sec || 0));
        addKv('RTF', item.rtf === null || item.rtf === undefined ? null : Number(item.rtf).toFixed(3));
        addKv('段数', item.segments);
        addKv('语速', params.speed === undefined ? null : Number(params.speed).toFixed(2) + 'x');
        addKv('种子', params.seed);
        addKv('分段', params.split);
        addKv('段间隙', params.gap_ms === undefined ? null : params.gap_ms + ' ms');
        addKv('文本前端', params.text_frontend === undefined ? null : params.text_frontend ? '开启' : '关闭');
        addKv('创建时间', U.fmtTime(item.created_at));
        detail.appendChild(kvGrid);

        if (item.tags && item.tags.length) {
          const tags = U.el('div', { class: 'tags' });
          item.tags.forEach(function (t) {
            tags.appendChild(U.el('span', { class: 'tag', text: t }));
          });
          detail.appendChild(tags);
        }

        /* 原文 */
        detail.appendChild(
          U.el('div', {}, [
            U.el('div', { class: 'wdetail__label', text: '完整原文' }),
            U.el('div', { class: 'wdetail__text', text: item.text || '（没有保存原文）' })
          ])
        );

        /* instruct */
        if (item.instruct) {
          detail.appendChild(
            U.el('div', {}, [
              U.el('div', { class: 'wdetail__label', text: 'instruct 文本' }),
              U.el('div', { class: 'wdetail__text', style: { maxHeight: '120px' }, text: item.instruct })
            ])
          );
        }

        /* 操作 */
        const actions = U.el('div', { class: 'result__actions' });

        const dl = U.el('a', {
          class: 'btn btn--ghost btn--sm',
          href: app.api.workAudioUrl(item.id, true),
          attrs: { download: (item.title || 'work') + '.wav' }
        }, [U.icon('download', 13), U.el('span', { text: '下载 WAV' })]);
        actions.appendChild(dl);

        const renameBtn = U.el('button', { class: 'btn btn--ghost btn--sm', type: 'button' }, [
          U.icon('pencil', 13),
          U.el('span', { text: '重命名' })
        ]);
        renameBtn.addEventListener('click', function () {
          rename(item, renameBtn);
        });
        actions.appendChild(renameBtn);

        const delBtn = U.el('button', { class: 'btn btn--danger btn--sm', type: 'button' }, [
          U.icon('trash', 13),
          U.el('span', { text: '删除' })
        ]);
        delBtn.addEventListener('click', function () {
          remove(item, delBtn);
        });
        actions.appendChild(delBtn);

        detail.appendChild(actions);
        return detail;
      }

      /* ---------------------------------------------------------------
         交互
         --------------------------------------------------------------- */

      function expand(item, autoplay) {
        if (expandedId === item.id) return;
        closePlayer();
        expandedId = item.id;
        render();
        // 展开后自动滚动到可见
        const openNode = listHost.querySelector('.witem.is-open');
        if (openNode && openNode.scrollIntoView) {
          openNode.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
        // 点行内播放键时顺手开始播；浏览器若拦截自动播会由 player 自己提示
        if (autoplay) {
          setTimeout(function () {
            if (!destroyed && player) player.play();
          }, 80);
        }
      }

      function collapse() {
        closePlayer();
        expandedId = null;
        render();
      }

      async function rename(item, btn) {
        const title = await U.prompt({
          title: '重命名作品',
          label: '标题',
          value: item.title || '',
          maxlength: 80,
          confirmText: '保存'
        });
        if (!title || title === item.title) return;
        U.setLoading(btn, true);
        try {
          await app.api.updateWork(item.id, { title: title });
          item.title = title;
          U.toast('已重命名', 'ok');
          render();
        } catch (e) {
          U.setLoading(btn, false);
        }
      }

      async function remove(item, btn) {
        const ok = await U.confirm({
          title: '删除作品',
          message: '将永久删除「' + (item.title || '未命名作品') + '」及其音频文件，无法恢复。',
          confirmText: '删除',
          danger: true
        });
        if (!ok) return;
        U.setLoading(btn, true);
        try {
          await app.api.deleteWork(item.id);
          closePlayer();
          expandedId = null;
          U.toast('已删除', 'ok');
          // 删掉当前页最后一条时回退一页
          if (items.length === 1 && offset >= PAGE_SIZE) offset -= PAGE_SIZE;
          await load({ silent: true });
        } catch (e) {
          U.setLoading(btn, false);
        }
      }

      /* ---------------------------------------------------------------
         分页
         --------------------------------------------------------------- */

      function renderPager() {
        U.clear(pagerHost);
        if (total <= PAGE_SIZE) return;

        const from = total === 0 ? 0 : offset + 1;
        const to = Math.min(offset + PAGE_SIZE, total);

        const prev = U.el('button', {
          class: 'btn btn--ghost btn--sm',
          type: 'button',
          disabled: offset <= 0,
          title: '上一页'
        }, [U.icon('chevronLeft', 12), U.el('span', { text: '上一页' })]);
        prev.addEventListener('click', function () {
          if (offset <= 0) return;
          offset = Math.max(0, offset - PAGE_SIZE);
          load({ silent: true });
        });

        const next = U.el('button', {
          class: 'btn btn--ghost btn--sm',
          type: 'button',
          disabled: offset + PAGE_SIZE >= total,
          title: '下一页'
        }, [U.el('span', { text: '下一页' }), U.icon('chevronRight', 12)]);
        next.addEventListener('click', function () {
          if (offset + PAGE_SIZE >= total) return;
          offset += PAGE_SIZE;
          load({ silent: true });
        });

        pagerHost.appendChild(
          U.el('div', { class: 'pager' }, [
            U.el('div', { class: 'pager__info', text: '第 ' + from + '–' + to + ' 条，共 ' + total + ' 条' }),
            prev,
            next
          ])
        );
      }

      /* ---------------------------------------------------------------
         搜索（debounce）
         --------------------------------------------------------------- */

      const doSearch = U.debounce(function () {
        const v = searchInput.value.trim();
        if (v === query) return;
        query = v;
        offset = 0;
        load({ silent: true });
      }, 320);

      searchInput.addEventListener('input', doSearch);
      searchInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          doSearch.flush();
        } else if (e.key === 'Escape') {
          // 不能只依赖 doSearch.flush()：debounce 定时器已执行时 flush 是空操作，
          // 结果清空了输入框、query 还是旧词，列表继续显示过滤结果。
          searchInput.value = '';
          doSearch.cancel();
          if (query) {
            query = '';
            offset = 0;
            load({ silent: true });
          }
        }
      });

      /* ---------------------------------------------------------------
         外部事件
         --------------------------------------------------------------- */

      function onJobDone() {
        // 队列里刚完成的任务可能刚写出作品：如果当前在第一页且没有搜索，静默刷新
        if (!query && offset === 0) load({ silent: true });
      }
      if (app.bus) {
        app.bus.addEventListener('jobs:done', onJobDone);
        cleanups.push(function () {
          app.bus.removeEventListener('jobs:done', onJobDone);
        });
      }

      const onResize = U.debounce(function () {
        if (player) player.repaint();
      }, 150);
      window.addEventListener('resize', onResize);
      cleanups.push(function () {
        window.removeEventListener('resize', onResize);
      });

      load({ silent: false });

      return {
        destroy: function () {
          destroyed = true;
          closePlayer();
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
