/* ContextBridge —— 侧栏脚本 */
(function () {
  'use strict';

  const STORAGE_PREFIX = 'anno:list:';

  const el = {
    pageTitle: document.getElementById('pageTitle'),
    toggleBtn: document.getElementById('toggleBtn'),
    toggleText: document.querySelector('#toggleBtn .toggle-btn__text'),
    countNum: document.getElementById('countNum'),
    copyAllBtn: document.getElementById('copyAllBtn'),
    clearBtn: document.getElementById('clearBtn'),
    list: document.getElementById('list'),
  };

  const view = {
    tab: null,           // {id, url, title}
    pageKey: '',
    annotations: [],     // 当前页面的标注列表
    inspecting: false,   // 当前页面是否处于标注模式
  };

  // ── 页面键（与 content.js 保持一致） ─────────────────────
  function pageKeyOf(href) {
    try {
      const u = new URL(href);
      return u.origin + u.pathname;
    } catch (_) {
      return String(href || '').split('#')[0];
    }
  }

  // ── 导出文本格式（与 content.js 的 formatAnnotations 保持一致） ──
  function formatAnnotations(list) {
    return list.map(function (ann, i) {
      const ctx = ann.context || {};
      const meta = ann.meta || {};
      const tagName = ctx.tagName || meta.tagName || '';
      const tag = ctx.tag || String(tagName).toLowerCase() || 'element';
      const lines = [];
      lines.push(`## 标注 ${i + 1} · <${tag}>`);
      lines.push(`描述：${ann.description || '（无描述）'}`);
      lines.push('');
      lines.push(`- 选择器：${ann.selector}`);
      lines.push(`- 标签：${tagName}`);
      if (ctx.id) lines.push(`- id：${ctx.id}`);
      if (ctx.className) lines.push(`- class：${ctx.className}`);
      if (ctx.role) lines.push(`- role：${ctx.role}`);
      if (ctx.ariaLabel) lines.push(`- aria-label：${ctx.ariaLabel}`);
      if (ctx.title) lines.push(`- title：${ctx.title}`);
      if (ctx.value) lines.push(`- value：${ctx.value}`);
      if (ctx.placeholder) lines.push(`- placeholder：${ctx.placeholder}`);
      if (ctx.inputType) lines.push(`- input[type]：${ctx.inputType}`);
      if (ctx.href) lines.push(`- href：${ctx.href}`);
      const text = ctx.directText || ctx.textContent || meta.textContent || '';
      if (text) lines.push(`- 文本：${text}`);
      if (ctx.childCount != null) lines.push(`- 子元素数：${ctx.childCount}`);
      if (ctx.rect) lines.push(`- 尺寸：${ctx.rect.width}×${ctx.rect.height} @ (${ctx.rect.left}, ${ctx.rect.top})`);
      const attrs = ctx.attributes || {};
      const attrKeys = Object.keys(attrs).filter(function (k) {
        return ['id', 'class', 'role', 'aria-label', 'title', 'placeholder', 'href', 'type'].indexOf(k) < 0;
      });
      if (attrKeys.length) {
        lines.push(`- 其他属性：${attrKeys.map(function (k) { return k + '="' + attrs[k] + '"'; }).join(', ')}`);
      }
      lines.push('');
      lines.push('HTML：');
      lines.push('```html');
      lines.push(ctx.htmlSnippet || '');
      lines.push('```');
      const styles = ctx.relevantStyles || {};
      const styleKeys = Object.keys(styles);
      if (styleKeys.length) {
        lines.push('');
        lines.push('关键计算样式：');
        lines.push('```css');
        styleKeys.forEach(function (k) { lines.push(`${k}: ${styles[k]};`); });
        lines.push('```');
      }
      return lines.join('\n');
    }).join('\n\n---\n\n');
  }

  function buildExportText() {
    const header = [
      `# ContextBridge · ${view.tab && view.tab.title || ''}`,
      `页面：${view.tab && view.tab.url || ''}`,
      `标注数：${view.annotations.length}`,
      `生成时间：${new Date().toLocaleString()}`,
      '',
    ].join('\n');
    return header + '\n' + formatAnnotations(view.annotations);
  }

  // ── 工具 ──────────────────────────────────────────────────
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  let toastTimer = null;
  function toast(message, isError) {
    let node = document.querySelector('.toast');
    if (!node) {
      node = document.createElement('div');
      node.className = 'toast';
      document.body.appendChild(node);
    }
    node.textContent = message;
    node.classList.toggle('is-error', !!isError);
    node.classList.add('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { node.classList.remove('is-visible'); }, 1600);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(ta);
      return true;
    }
  }

  // ── 读取 / 写入存储 ──────────────────────────────────────
  function loadAnnotations() {
    return new Promise(function (resolve) {
      const key = STORAGE_PREFIX + view.pageKey;
      chrome.storage.local.get(key, function (result) {
        view.annotations = Array.isArray(result[key]) ? result[key] : [];
        resolve(view.annotations);
      });
    });
  }

  function saveAnnotations(list) {
    return new Promise(function (resolve) {
      const key = STORAGE_PREFIX + view.pageKey;
      const patch = {};
      patch[key] = list;
      chrome.storage.local.set(patch, function () { resolve(); });
    });
  }

  // ── 与 content script 通信 ───────────────────────────────
  function sendToTab(message) {
    if (!view.tab || !view.tab.id) return Promise.reject(new Error('no-tab'));
    const mergedMessage = Object.assign({ topPageKey: view.pageKey }, message);
    return new Promise(function (resolve, reject) {
      chrome.tabs.sendMessage(view.tab.id, mergedMessage, function (response) {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message));
        else resolve(response);
      });
    });
  }

  async function queryState() {
    try {
      const res = await sendToTab({ type: 'GET_STATE' });
      if (res && res.ok) {
        view.inspecting = !!res.state;
        if (res.pageKey && res.pageKey !== view.pageKey) {
          view.pageKey = res.pageKey;
        }
      } else {
        view.inspecting = false;
      }
    } catch (_) {
      view.inspecting = false;
    }
    renderToggle();
  }

  // ── 渲染 ──────────────────────────────────────────────────
  function renderHeader() {
    if (!el.pageTitle) return;
    const title = (view.tab && view.tab.title) || '当前页面';
    el.pageTitle.textContent = title;
    el.pageTitle.title = (view.tab && view.tab.url) || '';
  }

  function renderToggle() {
    if (view.inspecting) {
      el.toggleBtn.classList.remove('is-off');
      el.toggleText.textContent = '停止标注';
    } else {
      el.toggleBtn.classList.add('is-off');
      el.toggleText.textContent = '开始标注';
    }
  }

  function renderList() {
    if (el.countNum) {
      el.countNum.textContent = view.annotations.length;
    }
    const empty = view.annotations.length === 0;
    el.copyAllBtn.disabled = empty;
    el.clearBtn.disabled = empty;

    if (empty) {
      el.list.innerHTML = `
        <div class="empty">
          <div class="empty__icon">
            <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/>
              <path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/>
              <circle cx="12" cy="12" r="3"/>
            </svg>
          </div>
          <p class="empty__title">还没有标注</p>
          <p class="empty__desc">开启标注模式后，在页面上点击任意元素并填写描述，就能采集元素信息。</p>
          <div class="empty__steps">
            <div><b>1.</b> 点击右上角「<b>开始标注</b>」</div>
            <div><b>2.</b> 在页面点击目标元素</div>
            <div><b>3.</b> 填写修改需求后保存</div>
            <div><b>4.</b> 在这里「复制全部」即可送给 AI</div>
          </div>
        </div>`;
      return;
    }

    el.list.innerHTML = view.annotations.map(function (ann, i) {
      const ctx = ann.context || {};
      const meta = ann.meta || {};
      const tag = String(ctx.tagName || meta.tagName || 'el').toLowerCase();
      const text = (ctx.directText || ctx.textContent || meta.textContent || '').replace(/\s+/g, ' ').trim();
      const chips = [];
      if (ctx.id) chips.push(`#${ctx.id}`);
      if (ctx.role) chips.push(`role:${ctx.role}`);
      if (ctx.ariaLabel) chips.push(`aria:${ctx.ariaLabel}`);
      if (ctx.value) chips.push(`val:${ctx.value}`);
      if (ctx.rect) chips.push(`${ctx.rect.width}×${ctx.rect.height}`);

      return `
        <article class="card" data-index="${i}" data-selector="${escapeHtml(ann.selector)}" title="点击在页面中定位该元素">
          <div class="card__top">
            <div class="card__index">${i + 1}</div>
            <div class="card__main">
              <div class="card__head">
                <span class="card__tag">&lt;${escapeHtml(tag)}&gt;</span>
                ${text ? `<span class="card__text">${escapeHtml(text.substring(0, 40))}</span>` : ''}
              </div>
              <div class="card__desc">${escapeHtml(ann.description || '')}</div>
              <div class="card__selector" title="${escapeHtml(ann.selector)}">${escapeHtml(ann.selector)}</div>
              ${chips.length ? `<div class="card__meta">${chips.map(function (c) { return `<span class="card__chip">${escapeHtml(c)}</span>`; }).join('')}</div>` : ''}
            </div>
            <div class="card__actions">
              <button class="card__btn card__btn--copy" data-action="copy" type="button" title="复制这一条">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              </button>
              <button class="card__btn card__btn--del" data-action="delete" type="button" title="删除">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </div>
          </div>
        </article>`;
    }).join('');
  }

  function renderAll() {
    renderHeader();
    renderToggle();
    renderList();
  }

  // ── 刷新当前标签页 ────────────────────────────────────────
  async function refreshTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0] || null;
    view.tab = tab;
    if (tab && tab.url) {
      view.pageKey = pageKeyOf(tab.url);
    }
    await loadAnnotations();
    await queryState();
    renderAll();
  }

  async function reloadListOnly() {
    await loadAnnotations();
    renderList();
  }

  // ── 事件 ──────────────────────────────────────────────────
  el.toggleBtn.addEventListener('click', async function () {
    try {
      const res = await sendToTab({ type: 'TOGGLE_ANNOTATION' });
      if (res && res.ok) {
        view.inspecting = !!res.state;
        renderToggle();
      }
    } catch (err) {
      toast('无法在当前页面标注（可能是浏览器内置页面），请打开普通网页重试', true);
    }
  });

  el.copyAllBtn.addEventListener('click', async function () {
    if (view.annotations.length === 0) return;
    const ok = await copyText(buildExportText());
    toast(ok ? `已复制 ${view.annotations.length} 条标注` : '复制失败', !ok);
  });

  // 两步确认（扩展页面禁止原生 confirm/alert/prompt）
  let clearArmed = false;
  let clearArmTimer = null;
  el.clearBtn.addEventListener('click', async function () {
    if (view.annotations.length === 0) return;
    if (!clearArmed) {
      clearArmed = true;
      const original = el.clearBtn.innerHTML;
      el.clearBtn.innerHTML = '确认清空？';
      el.clearBtn.classList.add('is-armed');
      clearArmTimer = setTimeout(function () {
        clearArmed = false;
        el.clearBtn.innerHTML = original;
        el.clearBtn.classList.remove('is-armed');
      }, 2500);
      return;
    }
    if (clearArmTimer) clearTimeout(clearArmTimer);
    clearArmed = false;
    el.clearBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg> 清空';
    el.clearBtn.classList.remove('is-armed');
    view.annotations = [];
    await saveAnnotations(view.annotations);
    renderList();
    toast('已清空');
  });

  // 列表交互（事件委托）
  el.list.addEventListener('click', async function (e) {
    const card = e.target.closest('.card');
    if (!card) return;
    const index = Number(card.dataset.index);
    const ann = view.annotations[index];
    if (!ann) return;

    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
      e.stopPropagation();
      if (actionBtn.dataset.action === 'copy') {
        await copyText(formatAnnotations([ann]));
        toast('已复制该条标注');
      } else if (actionBtn.dataset.action === 'delete') {
        view.annotations.splice(index, 1);
        await saveAnnotations(view.annotations);
        renderList();
        toast('已删除');
      }
      return;
    }

    // 点击卡片本体 → 定位元素
    try {
      await sendToTab({ type: 'FOCUS_ANNOTATION', selector: ann.selector });
    } catch (_) {
      toast('无法定位，可能元素已不在页面中', true);
    }
  });

  // ── 监听消息（来自 content script） ───────────────────────
  chrome.runtime.onMessage.addListener(function (msg) {
    if (!msg || !msg.type) return;
    if (msg.type === 'ANNOTATION_SAVED') {
      if (msg.pageKey === view.pageKey) reloadListOnly();
    } else if (msg.type === 'ANNOTATION_STATE') {
      if (!msg.pageKey || msg.pageKey === view.pageKey) {
        view.inspecting = !!msg.state;
        renderToggle();
      }
    }
  });

  // 存储变化（同一页面其它来源更新时）
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local') return;
    const key = STORAGE_PREFIX + view.pageKey;
    if (changes[key]) {
      view.annotations = Array.isArray(changes[key].newValue) ? changes[key].newValue : [];
      renderList();
    }
  });

  // 标签页切换 / 导航 → 刷新
  chrome.tabs.onActivated.addListener(function () { refreshTab(); });
  chrome.tabs.onUpdated.addListener(function (tabId, change) {
    if (view.tab && view.tab.id === tabId && (change.url || change.status === 'complete')) {
      refreshTab();
    }
  });

  // 建立长连接，用于向 background 通信并在侧栏关闭时清理标注模式
  let port = null;
  function connectPort() {
    try {
      port = chrome.runtime.connect({ name: 'sidepanel-port' });
      
      // 发送当前窗口 ID
      chrome.windows.getCurrent(function (win) {
        if (port && win && win.id !== undefined) {
          port.postMessage({ type: 'INIT', windowId: win.id });
        }
      });

      port.onDisconnect.addListener(function () {
        port = null;
        // 如果断开连接，尝试重新连接（针对 Service Worker 挂起/重启的情况）
        setTimeout(connectPort, 1000);
      });
    } catch (err) {
      console.warn('[ContextBridge] 连接 background 失败，将在 3 秒后重试：', err);
      setTimeout(connectPort, 3000);
    }
  }
  connectPort();

  // 初始化
  refreshTab();
})();

