'use strict';

(() => {
  const host = window.hudHost;
  const hud = document.getElementById('hud');

  const ui = {
    tab: 'layers',
    filter: '',
    expanded: new Set(),
    status: '',
    statusTimer: null,
  };

  let state = {
    ready: false,
    fps: 0,
    base: null,
    animations: [],
    allSlots: [],
    slotGroups: [],
    hiddenSlots: [],
    status: '',
  };

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function setStatus(msg) {
    ui.status = msg || '';
    const el = hud.querySelector('.hud-status');
    if (el) el.textContent = ui.status;
    if (ui.statusTimer) clearTimeout(ui.statusTimer);
    if (ui.status) {
      ui.statusTimer = setTimeout(() => {
        ui.status = '';
        const cur = hud.querySelector('.hud-status');
        if (cur) cur.textContent = '';
      }, 2400);
    }
  }

  function renderLayersHtml() {
    const hiddenSet = new Set(state.hiddenSlots || []);
    const q = ui.filter.trim().toLowerCase();
    const groupsHtml = [];

    for (const g of state.slotGroups || []) {
      const groupHit = !q || g.key.toLowerCase().includes(q);
      const matchedNames = groupHit ? g.names : g.names.filter((n) => n.toLowerCase().includes(q));
      if (matchedNames.length === 0) continue;
      const hiddenCount = g.names.filter((n) => hiddenSet.has(n)).length;
      const allHidden = hiddenCount === g.names.length;
      const partHidden = hiddenCount > 0 && !allHidden;
      const isExpanded = ui.expanded.has(g.key) || (!!q && !groupHit);
      const badge = g.isBg ? '<span class="hud-badge">背景/特效</span>' : '';
      const countText = partHidden ? `${hiddenCount}/${g.names.length}` : `${g.names.length}`;

      let childrenHtml = '';
      if (isExpanded) {
        childrenHtml =
          '<div class="hud-slot-children">' +
          matchedNames
            .map((name) => {
              const checked = hiddenSet.has(name) ? ' checked' : '';
              const dim = checked ? ' is-hidden' : '';
              return `<label class="hud-slot-item${dim}"><input type="checkbox" data-slot="${escapeHtml(name)}"${checked} /><span>${escapeHtml(name)}</span></label>`;
            })
            .join('') +
          '</div>';
      }

      groupsHtml.push(
        `<div class="hud-group">` +
          `<div class="hud-group-row${allHidden ? ' is-hidden' : ''}">` +
            `<button type="button" class="hud-exp" data-expand="${escapeHtml(g.key)}" title="展开/收起">${isExpanded ? '▾' : '▸'}</button>` +
            `<label class="hud-group-label">` +
              `<input type="checkbox" data-group="${escapeHtml(g.key)}"${allHidden ? ' checked' : ''}${partHidden ? ' data-indeterminate="1"' : ''} />` +
              `<span class="hud-group-name">${escapeHtml(g.key)}</span>` +
              `<span class="hud-count">(${countText})</span>` +
              badge +
            `</label>` +
          `</div>` +
          childrenHtml +
        `</div>`
      );
    }

    return (
      `<div class="hud-toolbar">` +
        `<button type="button" class="hud-btn" data-action="preset-bg">去背景预设</button>` +
        `<button type="button" class="hud-btn" data-action="show-all">全部显示</button>` +
        `<button type="button" class="hud-btn hud-btn-primary" data-action="save-hidden">保存到配置</button>` +
        `<button type="button" class="hud-btn" data-action="copy-hidden">复制</button>` +
      `</div>` +
      `<div class="hud-hint">勾选 = 隐藏（已隐藏 ${hiddenSet.size}/${(state.allSlots || []).length}）<span class="hud-status">${escapeHtml(ui.status)}</span></div>` +
      `<input type="text" class="hud-search" placeholder="搜索分组或槽位名…" value="${escapeHtml(ui.filter)}" />` +
      `<div class="hud-list">${groupsHtml.join('') || '<div class="hud-empty">无匹配图层</div>'}</div>`
    );
  }

  function render() {
    const prevList = hud.querySelector('.hud-list');
    const prevScroll = prevList ? prevList.scrollTop : 0;
    const activeSearch = document.activeElement && document.activeElement.classList.contains('hud-search');
    const selStart = activeSearch ? document.activeElement.selectionStart : null;

    const dragBar =
      `<div class="hud-drag">` +
        `<span class="hud-drag-title">图层 / 动作调试（<span class="hud-fps">${Number(state.fps || 0).toFixed(0)}</span> fps）</span>` +
        `<button type="button" class="hud-close" data-action="close" title="关闭">✕</button>` +
      `</div>`;

    if (!state.ready) {
      hud.innerHTML = dragBar + `<div class="hud-empty">等待模型加载…</div>`;
      return;
    }

    const isQ = state.view === 'q';
    const tabs = isQ ? '' :
      `<div class="hud-head">` +
        `<div class="hud-tabs">` +
          `<button type="button" class="hud-tab${ui.tab === 'layers' ? ' active' : ''}" data-tab="layers">图层 (${state.allSlots.length})</button>` +
          `<button type="button" class="hud-tab${ui.tab === 'anims' ? ' active' : ''}" data-tab="anims">动作 (${state.animations.length})</button>` +
        `</div>` +
      `</div>`;

    let body = '';
    if (!isQ && ui.tab === 'layers') {
      body = renderLayersHtml();
    } else {
      const rows = (state.animations || [])
        .map((name) => {
          const mark = name === state.base ? ' [base]' : '';
          return `<button type="button" data-anim="${escapeHtml(name)}">${escapeHtml(name)}${mark}</button>`;
        })
        .join('');
      body =
        (isQ ? '<div class="hud-hint">Q 版动作 · 单击试播，播放结束后回到待机</div>' :
          `<div class="hud-hint">点击试播（叠加在 ${escapeHtml(String(state.base))} 之上）</div>`) +
        `<div class="hud-list">${rows}</div>`;
    }

    hud.innerHTML = dragBar + tabs + body;
    for (const cb of hud.querySelectorAll('input[data-indeterminate="1"]')) {
      cb.indeterminate = true;
    }
    const nextList = hud.querySelector('.hud-list');
    if (nextList) nextList.scrollTop = prevScroll;
    if (activeSearch) {
      const nextSearch = hud.querySelector('input.hud-search');
      if (nextSearch) {
        nextSearch.focus();
        if (typeof selStart === 'number') nextSearch.setSelectionRange(selStart, selStart);
      }
    }
  }

  function applyState(next) {
    if (!next) return;
    if (next.fpsOnly) {
      state.fps = next.fps;
      const el = hud.querySelector('.hud-fps');
      if (el) el.textContent = Number(state.fps || 0).toFixed(0);
      return;
    }
    state = { ...state, ...next };
    if (next.status) setStatus(next.status);
    render();
  }

  hud.addEventListener('click', async (e) => {
    const tabBtn = e.target.closest('button[data-tab]');
    if (tabBtn) {
      ui.tab = tabBtn.dataset.tab;
      render();
      return;
    }
    const expBtn = e.target.closest('button[data-expand]');
    if (expBtn) {
      const key = expBtn.dataset.expand;
      if (ui.expanded.has(key)) ui.expanded.delete(key);
      else ui.expanded.add(key);
      render();
      return;
    }
    const actBtn = e.target.closest('button[data-action]');
    if (actBtn) {
      const act = actBtn.dataset.action;
      if (act === 'close') {
        host.close();
      } else if (act === 'copy-hidden') {
        const text = JSON.stringify(state.serializedHiddenSlots || [], null, 2);
        try {
          await navigator.clipboard.writeText(text);
          setStatus('已复制 JSON');
        } catch {
          setStatus('复制失败');
        }
      } else {
        host.sendAction({ type: act });
      }
      return;
    }
    const animBtn = e.target.closest('button[data-anim]');
    if (animBtn) {
      host.sendAction({ type: 'play-anim', name: animBtn.dataset.anim });
    }
  });

  hud.addEventListener('change', (e) => {
    const groupCb = e.target.closest('input[data-group]');
    if (groupCb) {
      host.sendAction({ type: 'toggle-group', key: groupCb.dataset.group, hidden: groupCb.checked });
      return;
    }
    const slotCb = e.target.closest('input[data-slot]');
    if (slotCb) {
      host.sendAction({ type: 'toggle-slot', name: slotCb.dataset.slot, hidden: slotCb.checked });
    }
  });

  hud.addEventListener('input', (e) => {
    const search = e.target.closest('input.hud-search');
    if (search) {
      ui.filter = search.value;
      render();
    }
  });

  window.addEventListener('keydown', (e) => {
    const tag = String((e.target && e.target.tagName) || '').toUpperCase();
    if (e.key === 'Escape') {
      host.close();
    } else if ((e.key === 'd' || e.key === 'D') && tag !== 'INPUT' && tag !== 'TEXTAREA') {
      host.close();
    }
  });

  host.onState(applyState);
  host.getState().then(applyState);
})();
