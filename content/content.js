/*
 * ContextBridge —— content script
 *
 * 标注 / 元素拾取逻辑移植自原型项目 readifyapp（portal/shell.js 的 inspector），
 * 包括：智能元素拾取(getPreferredElement)、唯一 CSS 选择器构建(buildSelector)、
 * 语义控件识别(isSemanticTarget)、复合控件评分(getCompositeControlScore)、
 * 悬停高亮框、浮动标注弹窗、元素上下文采集。
 *
 * 适配点：readifyapp 运行在父页面、通过 postMessage 驱动 iframe 内注入脚本；
 * 本扩展的 content script 直接运行在目标页面，故改为直接监听 DOM 事件，
 * 并把悬停框 / 标注弹窗放进 Shadow DOM，避免被宿主页面样式污染。
 */
(function () {
  if (window.__annoContentLoaded) return;
  window.__annoContentLoaded = true;

  // ── 页面标识（动态读取，兼容 SPA 路由切换） ────────────────
  const FRAME_TOKEN = 'cb_' + Math.random().toString(36).slice(2, 10);
  const IS_TOP_FRAME = (function () {
    try { return window === window.top; } catch (_) { return false; }
  })();

  /** 与侧栏共用的页面键，保证两侧写同一份存储。 */
  function pageKeyOf(href) {
    try {
      const u = new URL(href || location.href);
      return u.origin + u.pathname;
    } catch (_) {
      return (href || location.href).split('#')[0];
    }
  }

  function getCurrentPageUrl() {
    return location.href;
  }

  function getCurrentPageKey() {
    return pageKeyOf(location.href);
  }

  function getStoragePageKey() {
    if (IS_TOP_FRAME) return getCurrentPageKey();
    return state.topPageKey || getCurrentPageKey();
  }

  const STORAGE_PREFIX = 'anno:list:';

  // ── 状态 ──────────────────────────────────────────────────
  const state = {
    inspecting: false,
    lastHovered: null,
    lastHoverSelector: '',
    hoverRaf: 0,
    pendingHoverTarget: null,
    pendingAnnotation: null, // { selector, meta, element, context, existingIdx, draftDirty }
    topPageKey: '',
    focusRaf: 0,
    focusTimer: 0,
  };

  // ── 选择器构建（移植自 readifyapp） ───────────────────────
  function escapeIdentifier(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') {
      return window.CSS.escape(value);
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, function (char) {
      return '\\' + char;
    });
  }

  function escapeAttribute(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function isUnique(selector) {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch (error) {
      return false;
    }
  }

  function getStableClasses(el) {
    return Array.from(el.classList || []).filter(function (className) {
      return className && className.indexOf('__anno') !== 0 && className.indexOf('anno-') !== 0;
    }).slice(0, 3);
  }

  function getStableClassName(el) {
    return getStableClasses(el).join(' ');
  }

  function getIndexWithinType(el) {
    let index = 1;
    let current = el;
    while ((current = current.previousElementSibling)) {
      if (current.tagName === el.tagName) index += 1;
    }
    return index;
  }

  function buildSegment(el) {
    const tag = el.tagName.toLowerCase();
    const classes = getStableClasses(el).map(function (className) {
      return '.' + escapeIdentifier(className);
    }).join('');
    return tag + classes + ':nth-of-type(' + getIndexWithinType(el) + ')';
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return '';

    if (el.id) {
      const idSelector = '#' + escapeIdentifier(el.id);
      if (isUnique(idSelector)) return idSelector;
    }

    const attrNames = ['data-testid', 'data-test', 'data-qa', 'name', 'aria-label', 'title'];
    const tag = el.tagName.toLowerCase();
    for (let i = 0; i < attrNames.length; i += 1) {
      const attrName = attrNames[i];
      const attrValue = el.getAttribute(attrName);
      if (!attrValue) continue;
      const attrSelector = tag + '[' + attrName + '="' + escapeAttribute(attrValue) + '"]';
      if (isUnique(attrSelector)) return attrSelector;
    }

    const parts = [];
    let current = el;
    while (current && current.nodeType === 1 && current !== document.documentElement) {
      parts.unshift(buildSegment(current));
      const selector = parts.join(' > ');
      if (isUnique(selector)) return selector;

      current = current.parentElement;
      if (current === document.body) {
        parts.unshift('body');
        const bodySelector = parts.join(' > ');
        if (isUnique(bodySelector)) return bodySelector;
        break;
      }
    }

    return parts.join(' > ');
  }

  function isInspectable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.body || el === document.documentElement || el.tagName === 'HTML') return false;

    let current = el;
    while (current && current.nodeType === 1 && current !== document.documentElement) {
      const style = window.getComputedStyle(current);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        Number(style.opacity) <= 0.01 ||
        current.hidden
      ) {
        return false;
      }
      current = current.parentElement;
    }

    const rect = el.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  }

  function hasDataAttribute(el) {
    if (!el || !el.attributes) return false;
    for (let i = 0; i < el.attributes.length; i += 1) {
      if (el.attributes[i].name.indexOf('data-') === 0) return true;
    }
    return false;
  }

  function isSemanticTarget(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (['button', 'a', 'input', 'textarea', 'select', 'label', 'summary', 'option'].indexOf(tag) >= 0) {
      return true;
    }

    const role = (el.getAttribute('role') || '').toLowerCase();
    if (/^(button|link|tab|switch|checkbox|radio|menuitem|option|slider|textbox|combobox|listbox)$/.test(role)) {
      return true;
    }

    const tabindex = el.getAttribute('tabindex');
    if (tabindex !== null && tabindex !== '-1') return true;
    if (el.isContentEditable) return true;
    if (typeof el.onclick === 'function') return true;
    return hasDataAttribute(el);
  }

  function getVisibleRect(el) {
    if (!el || !isInspectable(el)) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return null;
    if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth) {
      return null;
    }
    return rect;
  }

  function isDirectInteractiveChild(parent, child) {
    let current = child.parentElement;
    while (current && current !== parent) {
      if (isSemanticTarget(current)) return false;
      current = current.parentElement;
    }
    return current === parent;
  }

  function getCompositeInteractiveChildren(el) {
    if (!el || el.nodeType !== 1) return [];
    return Array.from(el.querySelectorAll('*')).filter(function (child) {
      return child !== el &&
        isDirectInteractiveChild(el, child) &&
        isSemanticTarget(child) &&
        Boolean(getVisibleRect(child));
    });
  }

  function hasCompositeControlHint(el) {
    if (!el || el.nodeType !== 1) return false;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (/^(group|radiogroup|tablist|toolbar|menubar|menu|listbox)$/.test(role)) return true;
    if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return true;

    const classText = typeof el.className === 'string' ? el.className : '';
    return /(?:^|[-_\s])(?:stepper|segment|segmented|group|controls?|toolbar|tabs?|tablist|switcher|toggle|radio|checkbox|pagination|counter|picker|palette|swatches?|selector|choices?|options?)(?:$|[-_\s])/i.test(classText);
  }

  function getCompositeControlScore(el) {
    const rect = getVisibleRect(el);
    if (!rect) return 0;

    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
    const areaRatio = (rect.width * rect.height) / viewportArea;
    if (areaRatio > 0.28) return 0;

    const children = getCompositeInteractiveChildren(el);
    if (children.length < 2) return 0;

    let score = 8 + Math.min(children.length, 5);
    if (hasCompositeControlHint(el)) score += 8;
    if (rect.width <= 360 && rect.height <= 120) score += 3;
    if (rect.height <= 64) score += 2;
    if (isSemanticTarget(el)) score += 2;
    return score;
  }

  function isContainerLike(el) {
    if (!el || el.nodeType !== 1) return true;
    const rect = el.getBoundingClientRect();
    const childCount = el.children ? el.children.length : 0;
    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
    const areaRatio = (rect.width * rect.height) / viewportArea;
    return childCount > 1 && areaRatio > 0.35;
  }

  function normalizeCopyText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function getDirectCopyText(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.matches && el.matches('input, textarea, select, svg, canvas, script, style, noscript')) return '';
    const directText = Array.from(el.childNodes || [])
      .filter(function (node) { return node.nodeType === 3; })
      .map(function (node) { return node.nodeValue || ''; })
      .join(' ');
    const normalizedDirect = normalizeCopyText(directText);
    const normalizedAll = normalizeCopyText(el.innerText || el.textContent || '');
    if (!normalizedDirect || normalizedDirect !== normalizedAll || normalizedAll.length > 120) return '';

    const meaningfulChildren = Array.from(el.children || []).filter(function (child) {
      const text = normalizeCopyText(child.innerText || child.textContent || '');
      if (!text) return false;
      const style = window.getComputedStyle(child);
      return style.display !== 'none' && style.visibility !== 'hidden';
    });
    return meaningfulChildren.length === 0 ? normalizedAll : '';
  }

  function isTextLeafInsideControl(el) {
    if (!el || el.nodeType !== 1 || !getVisibleRect(el)) return false;
    if (!getDirectCopyText(el)) return false;
    const tag = el.tagName.toLowerCase();
    if (['svg', 'path', 'img', 'picture', 'video', 'canvas', 'input', 'textarea', 'select'].indexOf(tag) >= 0) {
      return false;
    }

    let parent = el.parentElement;
    while (parent && parent !== document.body && parent !== document.documentElement) {
      if (isSemanticTarget(parent) || getCompositeControlScore(parent) > 0) return true;
      parent = parent.parentElement;
    }
    return false;
  }

  /** 智能拾取：从原始 target 出发，找到最值得标注的元素（语义控件优先）。 */
  function getPreferredElement(target) {
    if (!target) return null;
    if (target.nodeType === 3) target = target.parentElement;
    if (!target || target.nodeType !== 1) return null;

    if (isTextLeafInsideControl(target)) {
      return target;
    }

    let bestComposite = null;
    let bestCompositeScore = 0;
    let current = target;
    while (current && current !== document.body && current !== document.documentElement) {
      const compositeScore = getCompositeControlScore(current);
      if (compositeScore > bestCompositeScore) {
        bestComposite = current;
        bestCompositeScore = compositeScore;
      }
      current = current.parentElement;
    }

    if (bestComposite && bestCompositeScore >= 12) {
      return bestComposite;
    }

    current = target;
    while (current && current !== document.body && current !== document.documentElement) {
      if (getVisibleRect(current) && isSemanticTarget(current)) {
        return current;
      }
      current = current.parentElement;
    }

    current = target;
    while (current && current !== document.body && current !== document.documentElement) {
      if (getVisibleRect(current)) {
        const rect = current.getBoundingClientRect();
        if (rect.width >= 8 && rect.height >= 8 && !isContainerLike(current)) {
          return current;
        }
      }
      current = current.parentElement;
    }

    return getVisibleRect(target) && !isContainerLike(target) ? target : null;
  }

  // ── 元素上下文采集（移植自 captureElementContext，并补充表单值） ──
  const STYLE_PROPS = [
    'display', 'flex-direction', 'align-items', 'justify-content',
    'width', 'height', 'padding', 'margin', 'font-size', 'font-weight',
    'color', 'background-color', 'border', 'border-radius',
    'position', 'top', 'left', 'right', 'bottom', 'z-index',
    'overflow', 'gap', 'grid-template-columns', 'opacity',
    'text-align', 'line-height', 'text-decoration'
  ];

  function isNoisyDefaultStyle(prop, val) {
    if (!val) return true;
    switch (prop) {
      case 'position': return val === 'static';
      case 'top':
      case 'left':
      case 'right':
      case 'bottom':
      case 'z-index': return val === 'auto';
      case 'opacity': return val === '1';
      case 'margin':
      case 'padding': return val === '0px';
      case 'border-radius': return val === '0px';
      case 'border': return /^0px\s+none\b/.test(val);
      case 'background-color': return val === 'rgba(0, 0, 0, 0)' || val === 'transparent';
      case 'overflow': return val === 'visible';
      case 'gap': return val === 'normal' || val === '0px';
      case 'grid-template-columns': return val === 'none';
      case 'flex-direction': return val === 'row';
      case 'align-items':
      case 'justify-content': return val === 'normal';
      case 'text-decoration': return /^none\b/.test(val);
      case 'text-align': return val === 'start';
      default: return false;
    }
  }

  function captureElementContext(el) {
    if (!el || el.nodeType !== 1) return null;

    const htmlSnippet = el.outerHTML.length > 2000
      ? el.outerHTML.substring(0, 2000) + '...'
      : el.outerHTML;

    const computedStyle = window.getComputedStyle(el);
    const displayVal = computedStyle.getPropertyValue('display');
    const isFlexOrGrid = displayVal.indexOf('flex') >= 0 || displayVal.indexOf('grid') >= 0;
    const isPositioned = computedStyle.getPropertyValue('position') !== 'static';

    const relevantStyles = {};
    STYLE_PROPS.forEach(function (prop) {
      if (!isFlexOrGrid && (prop === 'flex-direction' || prop === 'align-items' || prop === 'justify-content' || prop === 'gap' || prop === 'grid-template-columns')) {
        return;
      }
      if (!isPositioned && (prop === 'top' || prop === 'left' || prop === 'right' || prop === 'bottom' || prop === 'z-index')) {
        return;
      }
      const val = computedStyle.getPropertyValue(prop);
      if (val && !isNoisyDefaultStyle(prop, val)) {
        relevantStyles[prop] = val;
      }
    });

    const tag = el.tagName.toLowerCase();
    const attributes = {};
    Array.from(el.attributes || []).forEach(function (attr) {
      if (
        !attr.name.startsWith('data-anno') &&
        !attr.name.startsWith('__anno') &&
        attr.name !== 'class' &&
        attr.name !== 'style'
      ) {
        attributes[attr.name] = attr.value;
      }
    });

    const rect = el.getBoundingClientRect();

    return {
      selector: buildSelector(el),
      tagName: el.tagName,
      tag: tag,
      id: el.id || '',
      className: getStableClassName(el),
      fullClassName: typeof el.className === 'string' ? el.className : '',
      ariaLabel: el.getAttribute('aria-label') || '',
      role: el.getAttribute('role') || '',
      title: el.getAttribute('title') || '',
      textContent: (el.textContent || '').replace(/\s+/g, ' ').trim().substring(0, 300),
      directText: getDirectCopyText(el),
      value: tag === 'input' || tag === 'textarea' || tag === 'select' ? (el.value || '') : '',
      placeholder: el.getAttribute('placeholder') || '',
      inputType: tag === 'input' ? (el.getAttribute('type') || 'text') : '',
      href: tag === 'a' ? (el.getAttribute('href') || '') : '',
      attributes: attributes,
      childCount: el.children.length,
      htmlSnippet: htmlSnippet,
      relevantStyles: relevantStyles,
      rect: {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  }

  // ── Shadow DOM overlay：悬停高亮框 + 选中高亮框 + 标注弹窗 ────
  let overlayHost = null;
  let shadowRoot = null;
  let hoverBox = null;
  let selectedBox = null;
  let dialog = null;
  let injectedPageStyle = null;

  const OVERLAY_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }

    .anno-overlay-root {
      position: fixed; inset: 0;
      pointer-events: none;
      z-index: 2147483646;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, Helvetica, Arial, sans-serif;
      color: #1f2937;
    }

    .anno-hover-box,
    .anno-selected-box {
      position: absolute; display: none;
      border: 2px solid rgba(99, 102, 241, 0.95);
      border-radius: 6px;
      background: rgba(99, 102, 241, 0.08);
      box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.16), 0 8px 20px rgba(79, 70, 229, 0.16);
      pointer-events: none;
    }
    .anno-selected-box {
      border-color: #4f46e5;
      background: rgba(99, 102, 241, 0.10);
      box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.22), 0 10px 24px rgba(79, 70, 229, 0.20);
    }
    .anno-selected-box.is-pulse {
      animation: annoFocusPulse 0.45s cubic-bezier(.16,1,.3,1);
    }
    @keyframes annoFocusPulse {
      0% { box-shadow: 0 0 0 10px rgba(99, 102, 241, 0.35); }
      100% { box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.22), 0 10px 24px rgba(79, 70, 229, 0.20); }
    }

    .anno-hover-box__label {
      position: absolute; left: -2px; bottom: calc(100% + 6px);
      max-width: min(360px, 90vw);
      padding: 4px 8px; border-radius: 6px;
      background: rgba(67, 56, 202, 0.96); color: #fff;
      font-size: 11px; font-weight: 600; line-height: 1.25;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      box-shadow: 0 6px 16px rgba(67, 56, 202, 0.24);
    }
    .anno-hover-box__label.is-below {
      bottom: auto; top: calc(100% + 6px);
    }
    .anno-hover-box__label.is-inside {
      bottom: auto; top: 6px; left: 6px;
    }
    .anno-hover-box__label.is-right {
      left: auto; right: -2px;
    }

    .anno-dialog {
      position: absolute; display: none;
      align-items: flex-end; gap: 6px;
      width: min(300px, calc(100vw - 24px));
      padding: 6px 6px 6px 12px;
      background: rgba(255, 255, 255, 0.98);
      backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
      border: 1px solid rgba(15, 23, 42, 0.10);
      border-radius: 14px;
      box-shadow: 0 10px 28px -4px rgba(15, 23, 42, 0.14), 0 4px 10px -2px rgba(15, 23, 42, 0.06);
      pointer-events: auto;
      transition: border-color .15s ease, box-shadow .15s ease;
      animation: annoDialogIn .14s cubic-bezier(.16,1,.3,1);
    }
    .anno-dialog:focus-within {
      border-color: rgba(99, 102, 241, 0.55);
      box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.14), 0 10px 28px -4px rgba(15, 23, 42, 0.14);
    }
    @keyframes annoDialogIn { from { opacity:0; transform: translateY(4px) scale(.98);} to {opacity:1; transform:none;} }

    .anno-dialog__textarea {
      flex: 1;
      min-width: 0;
      min-height: 28px;
      max-height: 160px;
      resize: none;
      border: none;
      padding: 4px 0;
      font: inherit;
      font-size: 13.5px;
      line-height: 20px;
      color: #111827;
      background: transparent;
      outline: none;
      overflow-y: auto;
    }
    .anno-dialog__textarea::placeholder { color: #9ca3af; }

    .anno-dialog__save {
      flex-shrink: 0;
      width: 28px;
      height: 28px;
      border-radius: 50%;
      border: none;
      padding: 0;
      background: #6366f1;
      color: #fff;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background .15s ease, transform .1s ease, opacity .15s ease;
    }
    .anno-dialog__save:hover { background: #4f46e5; }
    .anno-dialog__save:active { transform: scale(.92); }
    .anno-dialog__save.is-empty {
      background: #e5e7eb;
      color: #fff;
    }
    .anno-dialog__save.is-empty:hover { background: #d1d5db; }
  `;

  function ensureOverlay() {
    if (overlayHost && shadowRoot && overlayHost.isConnected) return;
    // 清理扩展热重载后可能残留的旧版遮罩层
    const staleHost = document.getElementById('__anno_overlay_host__');
    if (staleHost && staleHost !== overlayHost) staleHost.remove();
    overlayHost = document.createElement('div');
    overlayHost.id = '__anno_overlay_host__';
    overlayHost.style.cssText = 'all:initial;position:fixed;inset:0;width:0;height:0;overflow:visible;border:0;margin:0;padding:0;z-index:2147483646;';
    shadowRoot = overlayHost.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = OVERLAY_CSS;
    shadowRoot.appendChild(styleEl);

    const root = document.createElement('div');
    root.className = 'anno-overlay-root';
    shadowRoot.appendChild(root);

    hoverBox = document.createElement('div');
    hoverBox.className = 'anno-hover-box';
    hoverBox.innerHTML = '<div class="anno-hover-box__label"></div>';
    root.appendChild(hoverBox);

    selectedBox = document.createElement('div');
    selectedBox.className = 'anno-selected-box';
    selectedBox.innerHTML = '<div class="anno-hover-box__label"></div>';
    root.appendChild(selectedBox);

    dialog = document.createElement('div');
    dialog.className = 'anno-dialog';
    dialog.innerHTML = `
      <textarea class="anno-dialog__textarea" placeholder="添加标注…" rows="1"></textarea>
      <button class="anno-dialog__save is-empty" type="button" title="保存 (Enter)">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>
      </button>
    `;
    root.appendChild(dialog);

    dialog.querySelector('.anno-dialog__save').addEventListener('click', saveCurrentAnnotation);

    const textarea = dialog.querySelector('.anno-dialog__textarea');
    textarea.addEventListener('input', function () {
      syncTextareaUI(textarea);
      if (state.pendingAnnotation) state.pendingAnnotation.draftDirty = true;
    });

    // 对话框内统一处理键盘事件，并阻止向外冒泡触发宿主页面快捷键
    dialog.addEventListener('keydown', function (e) {
      e.stopPropagation();
      e.stopImmediatePropagation();

      if (e.isComposing || e.keyCode === 229) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        cancelAnnotation();
        return;
      }

      const inTextarea = (e.target === textarea);
      if (e.key === 'Enter' && inTextarea && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        saveCurrentAnnotation();
        return;
      }

      // 方向键切换层级：Alt+方向键随时可用；输入框为空或焦点不在输入框时，直接按方向键即可
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const allowPlainArrows = !inTextarea || textarea.value.length === 0;
        if (e.altKey || allowPlainArrows) {
          e.preventDefault();
          if (e.key === 'ArrowUp') selectParentElement();
          else if (e.key === 'ArrowDown') selectChildElement();
          else if (e.key === 'ArrowLeft') selectSiblingElement('left');
          else if (e.key === 'ArrowRight') selectSiblingElement('right');
        }
      }
    });
    dialog.addEventListener('keyup', function (e) {
      e.stopPropagation();
      e.stopImmediatePropagation();
    });
    dialog.addEventListener('keypress', function (e) {
      e.stopPropagation();
      e.stopImmediatePropagation();
    });

    (document.body || document.documentElement).appendChild(overlayHost);
  }

  // ── 页面级样式（仅控制标注模式光标，不污染元素自身样式） ──────
  function ensurePageStyle() {
    if (injectedPageStyle && injectedPageStyle.isConnected) return;
    injectedPageStyle = document.createElement('style');
    injectedPageStyle.id = '__anno_page_style__';
    injectedPageStyle.textContent = `
      html.__anno_inspecting,
      html.__anno_inspecting * { cursor: crosshair !important; }
    `;
    (document.head || document.documentElement).appendChild(injectedPageStyle);
  }

  // ── 悬停框 & 选中框 ───────────────────────────────────────
  function getHoverLabel(payload) {
    const tag = String(payload && payload.tagName || '').toLowerCase();
    const text = String(payload && payload.textContent || '').replace(/\s+/g, ' ').trim();
    const labelText = text ? ' · ' + text.substring(0, 24) : '';
    return (tag || 'element') + labelText + (payload.selector ? ' · ' + payload.selector : '');
  }

  function applyBoxPosition(box, rect, labelText) {
    if (!box || !rect) return;
    box.style.display = 'block';
    box.style.left = rect.left + 'px';
    box.style.top = rect.top + 'px';
    box.style.width = Math.max(1, rect.width) + 'px';
    box.style.height = Math.max(1, rect.height) + 'px';

    const label = box.querySelector('.anno-hover-box__label');
    if (!label) return;
    if (!labelText) {
      label.style.display = 'none';
      return;
    }
    label.style.display = 'block';
    label.textContent = labelText;

    const nearTop = rect.top < 32;
    const nearBottom = (rect.top + rect.height) > (window.innerHeight - 32);
    const nearRight = rect.left > (window.innerWidth - 260);

    label.classList.toggle('is-inside', nearTop && nearBottom);
    label.classList.toggle('is-below', nearTop && !nearBottom);
    label.classList.toggle('is-right', nearRight && !(nearTop && nearBottom));
  }

  function showHover(payload) {
    if (!state.inspecting || (dialog && dialog.style.display === 'flex')) return;
    ensureOverlay();
    const rect = payload && payload.rect;
    if (!rect || !hoverBox) return;
    applyBoxPosition(hoverBox, rect, getHoverLabel(payload));
  }

  function hideHover() {
    if (!hoverBox) return;
    hoverBox.style.display = 'none';
  }

  function showSelectedBox(el, labelText, pulse) {
    if (!el || !el.isConnected) {
      hideSelectedBox();
      return;
    }
    ensureOverlay();
    const rect = el.getBoundingClientRect();
    applyBoxPosition(selectedBox, rect, labelText || '');
    if (pulse) {
      selectedBox.classList.remove('is-pulse');
      void selectedBox.offsetWidth;
      selectedBox.classList.add('is-pulse');
    } else {
      selectedBox.classList.remove('is-pulse');
    }
  }

  function hideSelectedBox() {
    if (state.focusRaf) {
      cancelAnimationFrame(state.focusRaf);
      state.focusRaf = 0;
    }
    if (state.focusTimer) {
      clearTimeout(state.focusTimer);
      state.focusTimer = 0;
    }
    if (selectedBox) {
      selectedBox.style.display = 'none';
      selectedBox.classList.remove('is-pulse');
    }
  }

  function clearHover() {
    state.lastHovered = null;
    state.lastHoverSelector = '';
    hideHover();
  }

  function emitHover(el) {
    if (!state.inspecting || !isInspectable(el)) return;
    const selector = buildSelector(el);
    if (!selector) return;
    const rect = el.getBoundingClientRect();

    state.lastHovered = el;

    if (
      selector === state.lastHoverSelector &&
      Math.abs((el.__annoLastLeft || 0) - rect.left) < 0.5 &&
      Math.abs((el.__annoLastTop || 0) - rect.top) < 0.5 &&
      Math.abs((el.__annoLastWidth || 0) - rect.width) < 0.5 &&
      Math.abs((el.__annoLastHeight || 0) - rect.height) < 0.5
    ) {
      return;
    }

    state.lastHoverSelector = selector;
    el.__annoLastLeft = rect.left;
    el.__annoLastTop = rect.top;
    el.__annoLastWidth = rect.width;
    el.__annoLastHeight = rect.height;

    showHover({
      selector: selector,
      tagName: el.tagName,
      textContent: (el.textContent || '').trim().substring(0, 80),
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    });
  }

  // ── 标注弹窗 ──────────────────────────────────────────────
  function syncTextareaUI(textarea) {
    if (!textarea) return;
    textarea.style.height = 'auto';
    const next = Math.min(Math.max(textarea.scrollHeight, 28), 160);
    textarea.style.height = next + 'px';
    const saveBtn = dialog && dialog.querySelector('.anno-dialog__save');
    if (saveBtn) {
      saveBtn.classList.toggle('is-empty', textarea.value.trim().length === 0);
    }
  }

  function positionDialog(rect) {
    if (!dialog) return;
    const panelWidth = dialog.offsetWidth || Math.min(300, window.innerWidth - 24);
    const panelHeight = dialog.offsetHeight || 44;
    const gap = 12;
    const margin = 12;

    const clamp = function (v, min, max) { return Math.min(Math.max(v, min), max); };
    const maxLeft = Math.max(margin, window.innerWidth - panelWidth - margin);
    const maxTop = Math.max(margin, window.innerHeight - panelHeight - margin);

    if (!rect || typeof rect.left !== 'number') {
      dialog.style.left = maxLeft + 'px';
      dialog.style.top = margin + 'px';
      return;
    }

    let left = rect.right + gap;
    const canPlaceRight = left + panelWidth + margin <= window.innerWidth;
    const canPlaceLeft = rect.left - gap - panelWidth >= margin;

    if (!canPlaceRight && canPlaceLeft) left = rect.left - gap - panelWidth;
    else if (!canPlaceRight) left = clamp(rect.left, margin, maxLeft);

    let top = rect.top;
    const canAlignBeside = canPlaceRight || canPlaceLeft;
    if (!canAlignBeside && rect.bottom + gap + panelHeight <= window.innerHeight - margin) {
      top = rect.bottom + gap;
    } else if (!canAlignBeside && rect.top - gap - panelHeight >= margin) {
      top = rect.top - gap - panelHeight;
    }

    dialog.style.left = clamp(left, margin, maxLeft) + 'px';
    dialog.style.top = clamp(top, margin, maxTop) + 'px';
  }

  function selectElement(el, options) {
    const preserveDraft = Boolean(options && options.preserveDraft);
    ensureOverlay();

    const ctx = captureElementContext(el);
    if (!ctx) return;

    const currentDraft = (preserveDraft && dialog && state.pendingAnnotation && state.pendingAnnotation.draftDirty)
      ? dialog.querySelector('.anno-dialog__textarea').value
      : null;

    showSelectedBox(el, '', false);

    const key = STORAGE_PREFIX + getStoragePageKey();
    chrome.storage.local.get(key, function (result) {
      cache = Array.isArray(result[key]) ? result[key] : [];

      const meta = {
        tagName: ctx.tagName,
        textContent: ctx.textContent.substring(0, 100),
        className: ctx.className,
        id: ctx.id,
        ariaLabel: ctx.ariaLabel,
        title: ctx.title,
        rect: ctx.rect,
      };

      showDialog(ctx.selector, meta, el, ctx, currentDraft);
    });
  }

  function showDialog(selector, meta, element, ctx, preservedDraft) {
    ensureOverlay();
    hideHover();

    // 通知其他 frame 关闭可能打开的弹窗
    try {
      chrome.runtime.sendMessage({ type: 'DIALOG_OPENED', sourceFrameToken: FRAME_TOKEN });
    } catch (_) {}

    const list = readLocalCache();
    const existingIdx = list.findIndex(function (a) { return a.selector === selector; });
    const existing = existingIdx >= 0 ? list[existingIdx] : null;

    const textarea = dialog.querySelector('.anno-dialog__textarea');
    const saveBtn = dialog.querySelector('.anno-dialog__save');

    if (preservedDraft !== null && preservedDraft !== undefined) {
      textarea.value = preservedDraft;
    } else {
      textarea.value = existing ? (existing.description || '') : '';
    }
    if (saveBtn) {
      saveBtn.title = existing ? '更新 (Enter)' : '保存 (Enter)';
    }

    dialog.style.display = 'flex';
    syncTextareaUI(textarea);
    const rect = element ? element.getBoundingClientRect() : (meta && meta.rect);
    positionDialog(rect);
    setTimeout(function () { textarea.focus(); }, 0);

    state.pendingAnnotation = {
      selector: selector,
      meta: meta,
      element: element || null,
      context: ctx || (element ? captureElementContext(element) : null),
      existingIdx: existingIdx,
      draftDirty: preservedDraft !== null && preservedDraft !== undefined,
    };
  }

  function hideDialog() {
    if (dialog) dialog.style.display = 'none';
  }

  function cancelAnnotation() {
    hideSelectedBox();
    hideDialog();
    state.pendingAnnotation = null;
  }

  function buildAnnotationObject(description) {
    const pending = state.pendingAnnotation;
    const ctx = pending.context || {};
    const currentUrl = getCurrentPageUrl();
    const currentKey = getStoragePageKey();
    return {
      id: 'ann_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      description: description,
      selector: pending.selector,
      meta: pending.meta || null,
      context: ctx,
      pageUrl: currentUrl,
      pageTitle: document.title || currentUrl,
      pageKey: currentKey,
      timestamp: new Date().toISOString(),
    };
  }

  function saveCurrentAnnotation() {
    if (!state.pendingAnnotation || !dialog) return;
    const description = dialog.querySelector('.anno-dialog__textarea').value.trim();
    if (!description) { toast('请先输入描述内容', true); return; }

    const isUpdate = state.pendingAnnotation.existingIdx >= 0;
    const annotation = buildAnnotationObject(description);
    persistAnnotation(annotation, state.pendingAnnotation.existingIdx);

    hideSelectedBox();
    hideDialog();
    state.pendingAnnotation = null;
    toast(isUpdate ? '已更新标注' : '已保存到侧栏');
  }

  function copyCurrentContext() {
    if (!state.pendingAnnotation) return;
    const description = dialog.querySelector('.anno-dialog__textarea').value.trim();
    const text = formatAnnotations([buildAnnotationObject(description || '（未填写描述）')]);
    copyText(text).then(function () { toast('元素信息已复制'); });
  }

  // ── 层级与同级调整（ArrowUp / ArrowDown / ArrowLeft / ArrowRight） ───────────────────
  function selectParentElement() {
    if (!state.pendingAnnotation || !state.pendingAnnotation.element) return;
    const parentEl = state.pendingAnnotation.element.parentElement;
    if (parentEl && parentEl !== document.body && parentEl !== document.documentElement) {
      selectElement(parentEl, { preserveDraft: true });
    }
  }

  function selectChildElement() {
    if (!state.pendingAnnotation || !state.pendingAnnotation.element) return;
    const children = Array.from(state.pendingAnnotation.element.children);
    const visibleChild = children.find(isInspectable);
    if (visibleChild) selectElement(visibleChild, { preserveDraft: true });
  }

  function selectSiblingElement(direction) {
    if (!state.pendingAnnotation || !state.pendingAnnotation.element) return;
    const currentEl = state.pendingAnnotation.element;
    const parentEl = currentEl.parentElement;
    if (!parentEl) return;

    const siblings = Array.from(parentEl.children);
    const currentIndex = siblings.indexOf(currentEl);
    if (currentIndex === -1) return;

    if (direction === 'left') {
      for (let i = currentIndex - 1; i >= 0; i--) {
        const sibling = siblings[i];
        if (isInspectable(sibling)) {
          selectElement(sibling, { preserveDraft: true });
          break;
        }
      }
    } else if (direction === 'right') {
      for (let i = currentIndex + 1; i < siblings.length; i++) {
        const sibling = siblings[i];
        if (isInspectable(sibling)) {
          selectElement(sibling, { preserveDraft: true });
          break;
        }
      }
    }
  }

  // ── 存储 ──────────────────────────────────────────────────
  // 本地内存缓存，避免每次都读 chrome.storage；落盘以 pageKey 分组。
  let cache = null;
  function readLocalCache() {
    return cache ? cache : [];
  }

  function persistAnnotation(annotation, existingIdx) {
    const pageKey = getStoragePageKey();
    const key = STORAGE_PREFIX + pageKey;
    chrome.storage.local.get(key, function (result) {
      let list = Array.isArray(result[key]) ? result[key] : [];
      if (Number.isInteger(existingIdx) && existingIdx >= 0 && existingIdx < list.length) {
        list[existingIdx] = Object.assign({}, list[existingIdx], {
          description: annotation.description,
          selector: annotation.selector,
          context: annotation.context,
          meta: annotation.meta,
          timestamp: annotation.timestamp,
        });
      } else {
        const idx = list.findIndex(function (a) { return a.selector === annotation.selector; });
        if (idx >= 0) list[idx] = annotation;
        else list.push(annotation);
      }
      cache = list;
      const patch = {};
      patch[key] = list;
      chrome.storage.local.set(patch, function () {
        try {
          chrome.runtime.sendMessage({ type: 'ANNOTATION_SAVED', pageKey: pageKey, annotation: annotation });
        } catch (_) {}
      });
    });
  }

  // ── 工具 ──────────────────────────────────────────────────
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () { fallbackCopy(text); });
    }
    fallbackCopy(text);
    return Promise.resolve();
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (_) {}
    document.body.removeChild(ta);
  }

  let toastTimer = null;
  function toast(message, isError) {
    ensureOverlay();
    let node = shadowRoot.querySelector('.anno-toast');
    if (!node) {
      node = document.createElement('div');
      node.className = 'anno-toast';
      node.style.cssText = 'position:fixed;left:50%;top:24px;transform:translateX(-50%);' +
        'background:rgba(17,24,39,.94);color:#fff;font-size:13px;font-weight:500;' +
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;' +
        'padding:8px 14px;border-radius:8px;z-index:2147483647;pointer-events:none;' +
        'box-shadow:0 8px 24px rgba(0,0,0,.2);transition:opacity .2s ease,transform .2s ease;opacity:0;';
      shadowRoot.appendChild(node);
    }
    node.textContent = message;
    node.style.background = isError ? 'rgba(220,38,38,.95)' : 'rgba(17,24,39,.94)';
    node.style.opacity = '1';
    node.style.transform = 'translateX(-50%) translateY(0)';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { node.style.opacity = '0'; }, 1600);
  }

  // ── 标注导出文本格式（与 sidepanel.js 保持一致） ──────────
  function formatAnnotations(list) {
    return list.map(function (ann, i) {
      const ctx = ann.context || {};
      const meta = ann.meta || {};
      const tagName = ctx.tagName || meta.tagName || '';
      const tag = ctx.tag || String(tagName).toLowerCase() || 'element';
      const lines = [];
      lines.push('## 标注 ' + (i + 1) + ' · <' + tag + '>');
      lines.push('描述：' + (ann.description || '（无描述）'));
      lines.push('');
      lines.push('- 选择器：' + ann.selector);
      lines.push('- 标签：' + tagName);
      if (ctx.id) lines.push('- id：' + ctx.id);
      if (ctx.className) lines.push('- class：' + ctx.className);
      if (ctx.role) lines.push('- role：' + ctx.role);
      if (ctx.ariaLabel) lines.push('- aria-label：' + ctx.ariaLabel);
      if (ctx.title) lines.push('- title：' + ctx.title);
      if (ctx.value) lines.push('- value：' + ctx.value);
      if (ctx.placeholder) lines.push('- placeholder：' + ctx.placeholder);
      if (ctx.inputType) lines.push('- input[type]：' + ctx.inputType);
      if (ctx.href) lines.push('- href：' + ctx.href);
      const text = ctx.directText || ctx.textContent || meta.textContent || '';
      if (text) lines.push('- 文本：' + text);
      if (ctx.childCount != null) lines.push('- 子元素数：' + ctx.childCount);
      if (ctx.rect) lines.push('- 尺寸：' + ctx.rect.width + '×' + ctx.rect.height + ' @ (' + ctx.rect.left + ', ' + ctx.rect.top + ')');
      const attrs = ctx.attributes || {};
      const attrKeys = Object.keys(attrs).filter(function (k) {
        return ['id', 'class', 'role', 'aria-label', 'title', 'placeholder', 'href', 'type'].indexOf(k) < 0;
      });
      if (attrKeys.length) {
        lines.push('- 其他属性：' + attrKeys.map(function (k) { return k + '="' + attrs[k] + '"'; }).join(', '));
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
        styleKeys.forEach(function (k) { lines.push(k + ': ' + styles[k] + ';'); });
        lines.push('```');
      }
      return lines.join('\n');
    }).join('\n\n---\n\n');
  }

  // ── 监听器 ────────────────────────────────────────────────
  function isOverlayTarget(target) {
    return target === overlayHost || (overlayHost && overlayHost.contains(target));
  }

  function isExtensionAlive() {
    try {
      return Boolean(chrome && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function retireIfInvalidated() {
    if (isExtensionAlive()) return false;
    stopInspecting();
    if (overlayHost && overlayHost.isConnected) overlayHost.remove();
    return true;
  }

  function onPointerMove(e) {
    if (!state.inspecting) return;
    if (retireIfInvalidated()) return;
    if (isOverlayTarget(e.target)) return;
    state.pendingHoverTarget = e.shiftKey
      ? (e.target.nodeType === 3 ? e.target.parentElement : e.target)
      : getPreferredElement(e.target);
    if (!state.pendingHoverTarget) { clearHover(); return; }
    if (state.hoverRaf) return;
    state.hoverRaf = window.requestAnimationFrame(function () {
      state.hoverRaf = 0;
      emitHover(state.pendingHoverTarget);
    });
  }

  function onPointerLeave() {
    if (!state.inspecting) return;
    clearHover();
  }

  function onViewportChange() {
    if (!state.inspecting) return;
    hideHover();
    if (state.pendingAnnotation && state.pendingAnnotation.element && dialog && dialog.style.display === 'flex') {
      const el = state.pendingAnnotation.element;
      if (el.isConnected) {
        showSelectedBox(el, '', false);
        positionDialog(el.getBoundingClientRect());
      } else {
        hideSelectedBox();
      }
    }
  }

  function onClick(e) {
    if (!state.inspecting) return;
    if (retireIfInvalidated()) return;
    if (isOverlayTarget(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const target = e.shiftKey
      ? (e.target.nodeType === 3 ? e.target.parentElement : e.target)
      : getPreferredElement(e.target);
    if (!target) return;

    selectElement(target);
  }

  function onKeyEvent(e) {
    if (!state.inspecting) return;
    if (retireIfInvalidated()) return;

    // 如果事件是在标注对话框/遮罩层内部触发的，交由 dialog 自身处理
    if (isOverlayTarget(e.target)) {
      return;
    }

    // 允许常见浏览器级快捷键与扩展自身快捷键（含 Alt+Shift+B 等）
    if (e.key === 'F5' || e.key === 'F12' || e.metaKey || e.ctrlKey || e.altKey) {
      return;
    }

    // 处理标注插件自己的按键逻辑 (仅在 keydown 事件中处理一次)
    if (e.type === 'keydown') {
      // 1. Esc 键：有标注对话框时取消当前标注/关闭对话框；没有时退出整个标注模式
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (state.pendingAnnotation && dialog && dialog.style.display === 'flex') {
          cancelAnnotation();
        } else {
          stopInspecting();
        }
        return;
      }

      // 2. 元素选择对话框显示时，拦截方向键用于调整选中的 DOM 层级
      if (state.pendingAnnotation && dialog && dialog.style.display === 'flex') {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          if (e.key === 'ArrowUp') selectParentElement();
          else if (e.key === 'ArrowDown') selectChildElement();
          else if (e.key === 'ArrowLeft') selectSiblingElement('left');
          else if (e.key === 'ArrowRight') selectSiblingElement('right');
          return;
        }
      }
    }

    // 对于其他网页上的单键快捷键，一律拦截，避免触发网页自带快捷键（如空格翻页、全屏等）
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  // ── 开关标注模式 ──────────────────────────────────────────
  function blockPageInteraction(e) {
    if (!state.inspecting) return;
    if (retireIfInvalidated()) return;
    if (isOverlayTarget(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function startInspecting() {
    if (state.inspecting) return;
    state.inspecting = true;
    ensurePageStyle();
    ensureOverlay();
    document.documentElement.classList.add('__anno_inspecting');

    document.addEventListener('pointermove', onPointerMove, true);
    document.addEventListener('mouseleave', onPointerLeave, true);
    document.addEventListener('click', onClick, true);
    window.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
    window.addEventListener('resize', onViewportChange, { passive: true });

    document.addEventListener('mousedown', blockPageInteraction, true);
    document.addEventListener('mouseup', blockPageInteraction, true);
    document.addEventListener('pointerdown', blockPageInteraction, true);
    document.addEventListener('pointerup', blockPageInteraction, true);
    document.addEventListener('touchstart', blockPageInteraction, true);
    document.addEventListener('touchend', blockPageInteraction, true);
    document.addEventListener('contextmenu', blockPageInteraction, true);
    document.addEventListener('dblclick', blockPageInteraction, true);

    broadcastState();
  }

  function stopInspecting() {
    if (!state.inspecting) return;
    state.inspecting = false;
    document.documentElement.classList.remove('__anno_inspecting');

    document.removeEventListener('pointermove', onPointerMove, true);
    document.removeEventListener('mouseleave', onPointerLeave, true);
    document.removeEventListener('click', onClick, true);
    window.removeEventListener('scroll', onViewportChange, { capture: true });
    window.removeEventListener('resize', onViewportChange);

    document.removeEventListener('mousedown', blockPageInteraction, true);
    document.removeEventListener('mouseup', blockPageInteraction, true);
    document.removeEventListener('pointerdown', blockPageInteraction, true);
    document.removeEventListener('pointerup', blockPageInteraction, true);
    document.removeEventListener('touchstart', blockPageInteraction, true);
    document.removeEventListener('touchend', blockPageInteraction, true);
    document.removeEventListener('contextmenu', blockPageInteraction, true);
    document.removeEventListener('dblclick', blockPageInteraction, true);

    clearHover();
    cancelAnnotation();

    broadcastState();
  }

  function toggleInspecting() {
    if (state.inspecting) stopInspecting(); else startInspecting();
    return state.inspecting;
  }

  function broadcastState() {
    if (!IS_TOP_FRAME) return;
    try {
      chrome.runtime.sendMessage({ type: 'ANNOTATION_STATE', state: state.inspecting, pageKey: getStoragePageKey() });
    } catch (_) {}
  }

  // ── 定位高亮（侧栏点击时，无论是否处于标注模式都可工作） ──
  function focusBySelector(selector) {
    let el = null;
    try { el = document.querySelector(selector); } catch (_) { el = null; }
    if (!el) return false;

    try { el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' }); } catch (_) {}

    const labelText = getHoverLabel({
      selector: selector,
      tagName: el.tagName,
      textContent: (el.textContent || '').trim().substring(0, 60),
    });

    hideSelectedBox();
    showSelectedBox(el, labelText, true);

    // 在平滑滚动期间持续追踪元素位置，确保高亮框精准贴合
    const trackUntil = performance.now() + 700;
    function trackFrame() {
      if (!el.isConnected) { hideSelectedBox(); return; }
      applyBoxPosition(selectedBox, el.getBoundingClientRect(), labelText);
      if (performance.now() < trackUntil) {
        state.focusRaf = requestAnimationFrame(trackFrame);
      } else {
        state.focusRaf = 0;
      }
    }
    state.focusRaf = requestAnimationFrame(trackFrame);

    state.focusTimer = setTimeout(function () {
      state.focusTimer = 0;
      // 若当前没有正在编辑的标注弹窗，自动收起定位高亮框
      if (!state.pendingAnnotation) {
        hideSelectedBox();
      }
    }, 1900);

    return true;
  }

  // ── 消息接口 ──────────────────────────────────────────────
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return false;
    if (msg.topPageKey) {
      state.topPageKey = msg.topPageKey;
    }
    const currentKey = getStoragePageKey();
    switch (msg.type) {
      case 'PING':
        sendResponse({ ok: true, pageKey: currentKey });
        return false;
      case 'TOGGLE_ANNOTATION':
        sendResponse({ ok: true, state: toggleInspecting(), pageKey: currentKey });
        return false;
      case 'START_ANNOTATION':
        startInspecting();
        sendResponse({ ok: true, state: state.inspecting, pageKey: currentKey });
        return false;
      case 'STOP_ANNOTATION':
        stopInspecting();
        sendResponse({ ok: true, state: state.inspecting, pageKey: currentKey });
        return false;
      case 'GET_STATE':
        sendResponse({ ok: true, state: state.inspecting, pageKey: currentKey });
        return false;
      case 'FOCUS_ANNOTATION': {
        const found = focusBySelector(msg.selector);
        if (found || !msg.onlyIfFound) {
          sendResponse({ ok: true, found: found });
        }
        return false;
      }
      case 'CLOSE_DIALOG_IF_OTHER':
        if (msg.sourceFrameToken && msg.sourceFrameToken !== FRAME_TOKEN && state.pendingAnnotation) {
          cancelAnnotation();
        }
        return false;
      default:
        return false;
    }
  });

  // 提前在 document_start 时注册全局快捷键拦截器，确保我们在网页所有脚本之前拿到事件
  window.addEventListener('keydown', onKeyEvent, true);
  window.addEventListener('keyup', onKeyEvent, true);
  window.addEventListener('keypress', onKeyEvent, true);

  // 页面卸载时清理
  window.addEventListener('beforeunload', function () {
    if (state.inspecting) {
      document.documentElement.classList.remove('__anno_inspecting');
    }
  });
})();
