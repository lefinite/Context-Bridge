/* ContextBridge —— 侧栏脚本 */
(function () {
  'use strict';

  const STORAGE_PREFIX = 'anno:list:';

  const el = {
    toggleBtn: document.getElementById('toggleBtn'),
    toggleText: document.querySelector('#toggleBtn .toggle-btn__text'),
    copyAllBtn: document.getElementById('copyAllBtn'),
    copyAllText: document.querySelector('#copyAllBtn .copy-all-text'),
    clearBtn: document.getElementById('clearBtn'),
    shortcutBtn: document.getElementById('shortcutBtn'),
    list: document.getElementById('list'),
  };

  const CLEAR_BTN_DEFAULT_HTML = el.clearBtn.innerHTML;
  const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');

  const view = {
    windowId: null,
    tab: null,           // {id, url, title}
    pageKey: '',
    annotations: [],     // 当前页面的标注列表
    inspecting: false,   // 当前页面是否处于标注模式
    editingIndex: -1,    // 正在内联编辑的标注索引
    shortcut: null,      // Chrome 实际生效的主快捷键（null=未加载, ''=未设置）
    shortcuts: [],       // 所有已绑定的扩展快捷键（含 toggle-annotation 与 _execute_action）
  };

  function parseShortcutKeys(shortcut) {
    if (!shortcut) return [];
    if (shortcut.includes('+')) {
      return shortcut.split('+').map(function (s) { return s.trim(); }).filter(Boolean);
    }
    const keys = [];
    const mods = ['⌘', '⌃', '⌥', '⇧'];
    let rest = shortcut.trim();
    while (rest.length > 0 && mods.indexOf(rest[0]) >= 0) {
      keys.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest) keys.push(rest);
    return keys;
  }

  function matchesShortcutEvent(e, shortcut) {
    const keys = parseShortcutKeys(shortcut);
    if (!keys.length) return false;
    let wantCtrl = false;
    let wantMeta = false;
    let wantAlt = false;
    let wantShift = false;
    let mainKey = '';
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === '⌃' || k === 'Ctrl' || k === 'MacCtrl') wantCtrl = true;
      else if (k === '⌘' || k === 'Command') wantMeta = true;
      else if (k === '⌥' || k === 'Alt') wantAlt = true;
      else if (k === '⇧' || k === 'Shift') wantShift = true;
      else mainKey = k;
    }
    if (!mainKey) return false;
    if (Boolean(e.ctrlKey) !== wantCtrl) return false;
    if (Boolean(e.metaKey) !== wantMeta) return false;
    if (Boolean(e.altKey) !== wantAlt) return false;
    if (Boolean(e.shiftKey) !== wantShift) return false;

    const code = e.code || '';
    const key = e.key || '';
    if (/^[a-zA-Z]$/.test(mainKey)) {
      const upper = mainKey.toUpperCase();
      return code === 'Key' + upper || key.toUpperCase() === upper;
    }
    if (/^[0-9]$/.test(mainKey)) {
      return code === 'Digit' + mainKey || key === mainKey;
    }
    const lower = mainKey.toLowerCase();
    if (lower === 'space') return code === 'Space';
    if (lower === 'comma' || mainKey === ',') return code === 'Comma';
    if (lower === 'period' || mainKey === '.') return code === 'Period';
    if (lower === 'left' || lower === 'right' || lower === 'up' || lower === 'down') {
      return code.toLowerCase() === 'arrow' + lower;
    }
    return code.toLowerCase() === lower || key.toLowerCase() === lower;
  }

  function openShortcutSettings() {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  }

  async function loadShortcut() {
    if (!chrome.commands || !chrome.commands.getAll) return;
    try {
      const commands = await chrome.commands.getAll();
      const toggleCmd = commands.find(function (c) { return c.name === 'toggle-annotation'; });
      const actionCmd = commands.find(function (c) { return c.name === '_execute_action'; });
      const allShortcuts = [];
      if (toggleCmd && toggleCmd.shortcut) allShortcuts.push(toggleCmd.shortcut);
      if (actionCmd && actionCmd.shortcut && allShortcuts.indexOf(actionCmd.shortcut) < 0) {
        allShortcuts.push(actionCmd.shortcut);
      }
      view.shortcuts = allShortcuts;

      const next = allShortcuts[0] || '';
      const changed = view.shortcut !== next;
      view.shortcut = next;
      if (el.shortcutBtn) {
        el.shortcutBtn.title = next
          ? `修改快捷键（当前：${next}）`
          : '设置快捷键（当前未绑定）';
      }
      if (changed && view.annotations.length === 0) {
        renderList();
      }
    } catch (_) {}
  }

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
      if (!view.pageKey) {
        view.annotations = [];
        resolve(view.annotations);
        return;
      }
      const key = STORAGE_PREFIX + view.pageKey;
      chrome.storage.local.get(key, function (result) {
        view.annotations = Array.isArray(result[key]) ? result[key] : [];
        resolve(view.annotations);
      });
    });
  }

  function saveAnnotations(list) {
    return new Promise(function (resolve) {
      if (!view.pageKey) { resolve(); return; }
      const key = STORAGE_PREFIX + view.pageKey;
      const patch = {};
      patch[key] = list;
      chrome.storage.local.set(patch, function () { resolve(); });
    });
  }

  // ── 与 content script 通信 ───────────────────────────────
  function sendToTab(message, options) {
    if (!view.tab || !view.tab.id) return Promise.reject(new Error('no-tab'));
    const mergedMessage = Object.assign({ topPageKey: view.pageKey }, message);
    return new Promise(function (resolve, reject) {
      const cb = function (response) {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message));
        else resolve(response);
      };
      if (options) chrome.tabs.sendMessage(view.tab.id, mergedMessage, options, cb);
      else chrome.tabs.sendMessage(view.tab.id, mergedMessage, cb);
    });
  }

  async function queryState() {
    try {
      const res = await sendToTab({ type: 'GET_STATE' }, { frameId: 0 });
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
  let clearArmed = false;
  let clearArmTimer = null;

  function resetClearArm() {
    if (clearArmTimer) {
      clearTimeout(clearArmTimer);
      clearArmTimer = null;
    }
    if (clearArmed) {
      clearArmed = false;
      el.clearBtn.innerHTML = CLEAR_BTN_DEFAULT_HTML;
      el.clearBtn.classList.remove('is-armed');
    }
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
    const count = view.annotations.length;
    const empty = count === 0;
    if (el.copyAllText) {
      el.copyAllText.textContent = empty ? '复制全部' : `复制全部 (${count})`;
    }
    el.copyAllBtn.disabled = empty;
    el.clearBtn.disabled = empty;
    if (empty) resetClearArm();

    if (empty) {
      const fallback = IS_MAC ? '⌃⇧B' : 'Alt+Shift+B';
      const rawShortcut = view.shortcut === null ? fallback : view.shortcut;
      const keys = parseShortcutKeys(rawShortcut);
      const shortcutInner = keys.length
        ? `<span>按</span><span class="empty__keys">${keys.map(function (k) { return `<kbd class="empty__key">${escapeHtml(k)}</kbd>`; }).join('')}</span><span>开关</span>`
        : '<span>设置快捷键</span>';
      el.list.innerHTML = `
        <div class="empty">
          <div class="empty__visual" aria-hidden="true">
            <svg viewBox="0 0 120 80" width="120" height="80" fill="none">
              <rect x="10" y="10" width="100" height="60" rx="10" fill="#ffffff" stroke="#e6e8f0" stroke-width="1.2"/>
              <circle cx="21" cy="20" r="2" fill="#e2e4ee"/>
              <circle cx="28" cy="20" r="2" fill="#e2e4ee"/>
              <circle cx="35" cy="20" r="2" fill="#e2e4ee"/>
              <line x1="11" y1="28" x2="109" y2="28" stroke="#f0f1f6" stroke-width="1"/>
              <rect x="20" y="36" width="32" height="5" rx="2.5" fill="#eceef5"/>
              <rect x="20" y="46" width="24" height="4" rx="2" fill="#f2f3f8"/>
              <rect x="58" y="35" width="42" height="24" rx="5" fill="rgba(99,102,241,0.08)" stroke="#6366f1" stroke-width="1.25" stroke-dasharray="3 2.5"/>
              <rect x="65" y="44" width="28" height="5" rx="2.5" fill="rgba(99,102,241,0.28)"/>
              <circle cx="58" cy="35" r="2" fill="#ffffff" stroke="#6366f1" stroke-width="1.2"/>
              <circle cx="100" cy="35" r="2" fill="#ffffff" stroke="#6366f1" stroke-width="1.2"/>
              <circle cx="58" cy="59" r="2" fill="#ffffff" stroke="#6366f1" stroke-width="1.2"/>
              <path d="M95 54L104 60.5L99.5 61.5L97.5 66L95 54Z" fill="#6366f1" stroke="#ffffff" stroke-width="1.3" stroke-linejoin="round"/>
            </svg>
          </div>
          <p class="empty__title">暂无标注</p>
          <button type="button" class="empty__shortcut" data-action="open-shortcuts" title="点击自定义快捷键">
            ${shortcutInner}
          </button>
        </div>`;
      return;
    }

    el.list.innerHTML = view.annotations.map(function (ann, i) {
      const ctx = ann.context || {};
      const meta = ann.meta || {};
      const tag = String(ctx.tagName || meta.tagName || 'el').toLowerCase();
      const text = (ctx.directText || ctx.textContent || meta.textContent || '').replace(/\s+/g, ' ').trim();
      const targetLabel = text || ctx.ariaLabel || ctx.placeholder || ctx.title || `<${tag}>`;

      const isEditing = view.editingIndex === i;
      const descBlock = isEditing
        ? `<div class="card__edit-box">
             <textarea class="card__edit-input" rows="2">${escapeHtml(ann.description || '')}</textarea>
             <div class="card__edit-actions">
               <button class="card__edit-btn" data-action="cancel-edit" type="button">取消</button>
               <button class="card__edit-btn card__edit-btn--save" data-action="save-edit" type="button">保存</button>
             </div>
           </div>`
        : `<div class="card__desc">${escapeHtml(ann.description || '')}</div>`;

      return `
        <article class="card" data-index="${i}" data-selector="${escapeHtml(ann.selector)}" title="点击在页面中定位该元素">
          <div class="card__header">
            <span class="card__index">${i + 1}</span>
            <span class="card__target">${escapeHtml(targetLabel.substring(0, 40))}</span>
            <div class="card__actions">
              <button class="card__btn" data-action="edit" type="button" title="编辑">
                <svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
              </button>
              <button class="card__btn card__btn--copy" data-action="copy" type="button" title="复制">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              </button>
              <button class="card__btn card__btn--del" data-action="delete" type="button" title="删除">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </div>
          </div>
          ${descBlock}
        </article>`;
    }).join('');

    if (view.editingIndex >= 0) {
      const input = el.list.querySelector('.card__edit-input');
      if (input) {
        autoResizeEditInput(input);
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }
  }

  function autoResizeEditInput(input) {
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = input.scrollHeight + 'px';
  }

  function renderAll() {
    renderToggle();
    renderList();
  }

  // ── 刷新当前标签页 ────────────────────────────────────────
  async function refreshTab() {
    resetClearArm();
    view.editingIndex = -1;
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0] || null;
    view.tab = tab;
    view.pageKey = (tab && tab.url) ? pageKeyOf(tab.url) : '';
    await loadAnnotations();
    await queryState();
    renderAll();
  }

  async function reloadListOnly() {
    view.editingIndex = -1;
    await loadAnnotations();
    renderList();
  }

  async function commitInlineEdit(index, card) {
    const input = card && card.querySelector('.card__edit-input');
    if (!input) return;
    const nextDesc = input.value.trim();
    if (!nextDesc) {
      toast('描述不能为空', true);
      input.focus();
      return;
    }
    if (view.annotations[index]) {
      view.annotations[index].description = nextDesc;
      view.annotations[index].timestamp = new Date().toISOString();
      view.editingIndex = -1;
      await saveAnnotations(view.annotations);
      renderList();
      toast('已更新');
    }
  }

  // ── 事件 ──────────────────────────────────────────────────
  el.toggleBtn.addEventListener('click', async function () {
    if (!view.tab || !view.tab.id) {
      toast('未检测到活动标签页', true);
      return;
    }
    try {
      const res = await new Promise(function (resolve, reject) {
        chrome.runtime.sendMessage(
          { type: 'TOGGLE_TAB_ANNOTATION', tabId: view.tab.id },
          function (response) {
            const err = chrome.runtime.lastError;
            if (err) reject(new Error(err.message));
            else resolve(response);
          }
        );
      });
      if (res && res.ok) {
        view.inspecting = !!res.state;
        renderToggle();
      } else {
        toast('无法在当前页面标注（可能是浏览器内置页面）', true);
      }
    } catch (_) {
      toast('无法在当前页面标注（可能是浏览器内置页面）', true);
    }
  });

  el.copyAllBtn.addEventListener('click', async function () {
    if (view.annotations.length === 0) return;
    const ok = await copyText(buildExportText());
    toast(ok ? `已复制 ${view.annotations.length} 条标注` : '复制失败', !ok);
  });

  // 两步确认（扩展页面禁止原生 confirm/alert/prompt）
  el.clearBtn.addEventListener('click', async function () {
    if (view.annotations.length === 0) return;
    if (!clearArmed) {
      clearArmed = true;
      el.clearBtn.textContent = '确认清空？';
      el.clearBtn.classList.add('is-armed');
      clearArmTimer = setTimeout(resetClearArm, 2500);
      return;
    }
    resetClearArm();
    view.editingIndex = -1;
    view.annotations = [];
    await saveAnnotations(view.annotations);
    renderList();
    toast('已清空');
  });

  if (el.shortcutBtn) {
    el.shortcutBtn.addEventListener('click', openShortcutSettings);
  }

  // 列表交互（事件委托）
  el.list.addEventListener('click', async function (e) {
    const shortcutTrigger = e.target.closest('[data-action="open-shortcuts"]');
    if (shortcutTrigger) {
      openShortcutSettings();
      return;
    }

    const card = e.target.closest('.card');
    if (!card) return;
    const index = Number(card.dataset.index);
    const ann = view.annotations[index];
    if (!ann) return;

    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
      e.stopPropagation();
      const action = actionBtn.dataset.action;
      if (action === 'copy') {
        await copyText(formatAnnotations([ann]));
        toast('已复制该条标注');
      } else if (action === 'delete') {
        view.annotations.splice(index, 1);
        if (view.editingIndex === index) view.editingIndex = -1;
        else if (view.editingIndex > index) view.editingIndex -= 1;
        await saveAnnotations(view.annotations);
        renderList();
        toast('已删除');
      } else if (action === 'edit') {
        view.editingIndex = (view.editingIndex === index) ? -1 : index;
        renderList();
      } else if (action === 'save-edit') {
        await commitInlineEdit(index, card);
      } else if (action === 'cancel-edit') {
        view.editingIndex = -1;
        renderList();
      }
      return;
    }

    // 正在编辑该卡片时不触发定位
    if (e.target.closest('.card__edit-box')) return;

    // 点击卡片本体 → 定位元素（先查主框架，未命中时再广播子 frame）
    try {
      let res = await sendToTab({ type: 'FOCUS_ANNOTATION', selector: ann.selector }, { frameId: 0 });
      if (!res || !res.found) {
        try {
          res = await sendToTab({ type: 'FOCUS_ANNOTATION', selector: ann.selector, onlyIfFound: true });
        } catch (_) {
          res = null;
        }
      }
      if (!res || !res.found) {
        toast('未在页面上找到该元素', true);
      }
    } catch (_) {
      toast('无法定位，请刷新页面后重试', true);
    }
  });

  el.list.addEventListener('input', function (e) {
    if (e.target.classList && e.target.classList.contains('card__edit-input')) {
      autoResizeEditInput(e.target);
    }
  });

  el.list.addEventListener('keydown', function (e) {
    if (!e.target.classList || !e.target.classList.contains('card__edit-input')) return;
    if (e.isComposing || e.keyCode === 229) return;
    const card = e.target.closest('.card');
    if (!card) return;
    const index = Number(card.dataset.index);
    if (e.key === 'Escape') {
      e.preventDefault();
      view.editingIndex = -1;
      renderList();
    } else if (e.key === 'Enter' && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      commitInlineEdit(index, card);
    }
  });

  // ── 监听消息（来自 content script / background） ──────────
  chrome.runtime.onMessage.addListener(function (msg) {
    if (!msg || !msg.type) return;
    if (msg.type === 'ANNOTATION_SAVED') {
      if (msg.pageKey === view.pageKey) reloadListOnly();
    } else if (msg.type === 'ANNOTATION_STATE') {
      if (!msg.pageKey || msg.pageKey === view.pageKey) {
        view.inspecting = !!msg.state;
        renderToggle();
      }
    } else if (msg.type === 'CLOSE_SIDEPANEL') {
      if (msg.windowId == null || view.windowId === null || msg.windowId === view.windowId) {
        closeSidePanel();
      }
    }
  });

  // 存储变化（同一页面其它来源更新时）
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local' || !view.pageKey) return;
    const key = STORAGE_PREFIX + view.pageKey;
    if (changes[key]) {
      view.annotations = Array.isArray(changes[key].newValue) ? changes[key].newValue : [];
      if (view.editingIndex >= view.annotations.length) view.editingIndex = -1;
      renderList();
    }
  });

  // 标签页切换 / 导航 → 刷新（限定当前窗口）
  chrome.tabs.onActivated.addListener(function (activeInfo) {
    if (view.windowId !== null && activeInfo.windowId !== view.windowId) return;
    refreshTab();
  });
  chrome.tabs.onUpdated.addListener(function (tabId, change) {
    if (view.tab && view.tab.id === tabId && (change.url || change.status === 'complete')) {
      refreshTab();
    }
  });

  // 建立长连接，用于向 background 通信并在侧栏关闭时清理标注模式
  let port = null;
  let closing = false;
  function closeSidePanel() {
    closing = true;
    window.close();
  }
  function connectPort() {
    if (closing) return;
    try {
      port = chrome.runtime.connect({ name: 'sidepanel-port' });

      port.onMessage.addListener(function (msg) {
        if (msg && msg.type === 'CLOSE_SIDEPANEL') {
          closeSidePanel();
        }
      });

      // 发送当前窗口 ID
      chrome.windows.getCurrent(function (win) {
        if (win && win.id !== undefined) {
          view.windowId = win.id;
          if (port) {
            port.postMessage({ type: 'INIT', windowId: win.id });
          }
        }
      });

      port.onDisconnect.addListener(function () {
        port = null;
        if (closing) return;
        // 如果断开连接，尝试重新连接（针对 Service Worker 挂起/重启的情况）
        setTimeout(connectPort, 1000);
      });
    } catch (err) {
      console.warn('[ContextBridge] 连接 background 失败，将在 3 秒后重试：', err);
      setTimeout(connectPort, 3000);
    }
  }
  connectPort();

  // 侧栏获得焦点时，Chrome 可能不会把扩展快捷键派发给 background.commands.onCommand，
  // 因此在侧栏内部直接监听所有已绑定的扩展快捷键来触发关闭。
  window.addEventListener('keydown', function (e) {
    if (e.isComposing || e.keyCode === 229) return;
    const candidates = view.shortcuts.length
      ? view.shortcuts
      : (view.shortcut === null ? [IS_MAC ? '⌃⇧B' : 'Alt+Shift+B'] : []);
    const matched = candidates.some(function (sc) { return matchesShortcutEvent(e, sc); });
    if (!matched) return;
    e.preventDefault();
    e.stopPropagation();
    if (port) {
      try {
        port.postMessage({ type: 'CLOSE_REQUEST', windowId: view.windowId });
      } catch (_) {}
    }
    closeSidePanel();
  }, true);

  window.addEventListener('focus', loadShortcut);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) loadShortcut();
  });

  // 初始化
  loadShortcut();
  refreshTab();
})();

