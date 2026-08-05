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

  // ── 页面标识 ──────────────────────────────────────────────
  const PAGE_URL = location.href;

  /** 与侧栏共用的页面键，保证两侧写同一份存储。 */
  function pageKeyOf(href) {
    try {
      const u = new URL(href || location.href);
      return u.origin + u.pathname;
    } catch (_) {
      return (href || location.href).split('#')[0];
    }
  }
  const PAGE_KEY = pageKeyOf(PAGE_URL);
  const STORAGE_PREFIX = 'anno:list:';

  // ── 状态 ──────────────────────────────────────────────────
  const state = {
    inspecting: false,
    lastHovered: null,
    lastHoverSelector: '',
    hoverRaf: 0,
    pendingHoverTarget: null,
    forcedHoverTarget: null,
    forcedHoverPoint: null,
    pendingAnnotation: null, // { selector, meta, element, context, existingIdx }
    topPageKey: PAGE_KEY,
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

  function containsPoint(el, x, y) {
    const rect = getVisibleRect(el);
    if (!rect) return false;
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  function pushUnique(list, el) {
    if (!el || list.indexOf(el) >= 0) return;
    list.push(el);
  }

  function getPointSelectionCandidates(x, y, rawTarget) {
    const candidates = [];
    const seen = [];
    let pointElements = [];

    if (typeof document.elementsFromPoint === 'function') {
      pointElements = document.elementsFromPoint(x, y);
    }
    if (rawTarget) pointElements.unshift(rawTarget);

    pointElements.forEach(function (pointElement) {
      const chain = [];
      let current = pointElement && pointElement.nodeType === 3 ? pointElement.parentElement : pointElement;
      while (current && current !== document.body && current !== document.documentElement) {
        if (seen.indexOf(current) < 0 && containsPoint(current, x, y)) {
          chain.push(current);
          seen.push(current);
        }
        current = current.parentElement;
      }

      chain.forEach(function (el) {
        if (isSemanticTarget(el) || (!isContainerLike(el) && getVisibleRect(el))) {
          pushUnique(candidates, el);
        }
      });

      chain.forEach(function (el) {
        if (getCompositeControlScore(el) > 0) {
          pushUnique(candidates, el);
        }
      });
    });

    return candidates;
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

  function captureElementContext(el) {
    if (!el || el.nodeType !== 1) return null;

    const htmlSnippet = el.outerHTML.length > 2000
      ? el.outerHTML.substring(0, 2000) + '...'
      : el.outerHTML;

    const computedStyle = window.getComputedStyle(el);
    const relevantStyles = {};
    STYLE_PROPS.forEach(function (prop) {
      const val = computedStyle.getPropertyValue(prop);
      if (val) relevantStyles[prop] = val;
    });

    const parentElement = el.parentElement;
    let parentHtmlSnippet = '';
    if (parentElement && parentElement !== document.body && parentElement !== document.documentElement) {
      parentHtmlSnippet = parentElement.outerHTML.length > 1000
        ? parentElement.outerHTML.substring(0, 1000) + '...'
        : parentElement.outerHTML;
    }

    const tag = el.tagName.toLowerCase();
    const attributes = {};
    Array.from(el.attributes || []).forEach(function (attr) {
      if (
        !attr.name.startsWith('data-anno') &&
        !attr.name.startsWith('__anno') &&
        attr.name !== 'data-anno-hover' &&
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
      parentHtmlSnippet: parentHtmlSnippet,
      relevantStyles: relevantStyles,
      rect: {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  }

  // ── Shadow DOM overlay：悬停高亮框 + 标注弹窗 ────────────────
  let overlayHost = null;
  let shadowRoot = null;
  let hoverBox = null;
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

    .anno-hover-box {
      position: absolute; display: none;
      border: 2px solid rgba(99, 102, 241, 0.95);
      border-radius: 8px;
      background: rgba(99, 102, 241, 0.08);
      box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.16), 0 12px 28px rgba(79, 70, 229, 0.18);
      pointer-events: none;
    }
    .anno-hover-box__label {
      position: absolute; left: -2px; bottom: calc(100% + 6px);
      max-width: min(360px, 90vw);
      padding: 5px 8px; border-radius: 7px;
      background: rgba(67, 56, 202, 0.96); color: #fff;
      font-size: 11px; font-weight: 600; line-height: 1.25;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      box-shadow: 0 8px 18px rgba(67, 56, 202, 0.22);
    }

    .anno-dialog {
      position: absolute; display: none;
      flex-direction: column; gap: 8px;
      width: min(340px, calc(100vw - 32px));
      padding: 12px;
      background: rgba(255, 255, 255, 0.92);
      backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
      border: 1px solid rgba(229, 231, 235, 0.8);
      border-radius: 14px;
      box-shadow: 0 12px 30px -4px rgba(0,0,0,.08), 0 20px 40px -8px rgba(0,0,0,.12), inset 0 1px 0 0 rgba(255,255,255,.6);
      pointer-events: auto;
      animation: annoDialogIn .18s cubic-bezier(.16,1,.3,1);
    }
    @keyframes annoDialogIn { from { opacity:0; transform: translateY(6px) scale(.97);} to {opacity:1; transform:none;} }

    .anno-dialog__header { display:flex; align-items:center; justify-content:space-between; gap:8px; }
    .anno-dialog__badge {
      display:flex; align-items:center; gap:6px; min-width:0;
      background: rgba(99,102,241,.06); border:1px solid rgba(99,102,241,.14);
      padding:3px 8px; border-radius:6px; color:#4f46e5; max-width:calc(100% - 28px);
    }
    .anno-dialog__badge svg { flex-shrink:0; opacity:.85; }
    .anno-dialog__selector {
      font-family: "SF Mono","Fira Code",ui-monospace,Menlo,Consolas,monospace;
      font-size: 11.5px; font-weight:550;
      white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
      cursor:pointer; user-select:none; min-width:0;
    }
    .anno-dialog__selector:hover { text-decoration:underline; opacity:.9; }
    .anno-dialog__close {
      flex-shrink:0; width:22px; height:22px; border-radius:50%;
      border:none; background:transparent; color:#6b7280; cursor:pointer;
      display:flex; align-items:center; justify-content:center; transition: all .15s ease;
    }
    .anno-dialog__close:hover { background: rgba(0,0,0,.06); color:#1f2937; }

    .anno-dialog__textarea {
      width:100%; min-height:64px; resize:vertical;
      border:1px solid #e5e7eb; border-radius:8px; padding:8px 10px;
      font: inherit; font-size:13px; line-height:1.5; color:#1f2937;
      background:#fff; outline:none;
    }
    .anno-dialog__textarea:focus { border-color:#6366f1; box-shadow:0 0 0 3px rgba(99,102,241,.16); }

    .anno-dialog__info {
      display:none; flex-direction:column; gap:3px;
      max-height:150px; overflow:auto;
      background:#f9fafb; border:1px solid #f0f0f3; border-radius:8px; padding:8px 10px;
      font-family: "SF Mono","Fira Code",ui-monospace,Menlo,Consolas,monospace;
      font-size:11px; line-height:1.5; color:#4b5563;
    }
    .anno-dialog__info b { color:#374151; font-weight:600; }
    .anno-dialog__info-row { word-break:break-all; }

    .anno-dialog__footer { display:flex; justify-content:flex-end; align-items:center; gap:8px; }
    .anno-dialog__actions { display:flex; gap:8px; }
    .anno-btn {
      display:inline-flex; align-items:center; justify-content:center; gap:4px;
      height:30px; padding:0 12px; font-size:12.5px; font-weight:600;
      border-radius:8px; border:1px solid transparent; cursor:pointer; white-space:nowrap;
      transition: all .15s ease;
    }
    .anno-btn--ghost { background:transparent; border-color:#e5e7eb; color:#4b5563; }
    .anno-btn--ghost:hover { background:#f9fafb; border-color:#d1d5db; }
    .anno-btn--primary { background:#6366f1; border-color:#6366f1; color:#fff; }
    .anno-btn--primary:hover { background:#4f46e5; border-color:#4f46e5; box-shadow:0 4px 10px rgba(99,102,241,.3); transform: translateY(-1px); }
  `;

  function ensureOverlay() {
    if (overlayHost && shadowRoot) return;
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

    dialog = document.createElement('div');
    dialog.className = 'anno-dialog';
    dialog.innerHTML = `
      <div class="anno-dialog__header">
        <div class="anno-dialog__badge" title="点击复制 CSS 选择器">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/></svg>
          <span class="anno-dialog__selector"></span>
        </div>
        <button class="anno-dialog__close" title="取消 (Esc)" type="button">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <textarea class="anno-dialog__textarea" placeholder="描述对这个元素的需求 / 修改建议...&#10;例如：把按钮文字改成「保存」并加 loading 状态" rows="3"></textarea>
      <div class="anno-dialog__info"></div>
      <div class="anno-dialog__footer">
        <div class="anno-dialog__actions">
          <button class="anno-btn anno-btn--ghost anno-dialog__copy" type="button" title="立即复制该元素信息">复制信息</button>
          <button class="anno-btn anno-btn--primary anno-dialog__save" type="button">保存到侧栏</button>
        </div>
      </div>
    `;
    root.appendChild(dialog);

    dialog.querySelector('.anno-dialog__close').addEventListener('click', cancelAnnotation);
    dialog.querySelector('.anno-dialog__save').addEventListener('click', saveCurrentAnnotation);
    dialog.querySelector('.anno-dialog__copy').addEventListener('click', copyCurrentContext);
    dialog.querySelector('.anno-dialog__badge').addEventListener('click', function () {
      const text = dialog.querySelector('.anno-dialog__selector').textContent;
      if (text) copyText(text).then(function () { toast('选择器已复制'); });
    });
    // 阻止对话框内的所有键盘事件向外冒泡到宿主页面，防止触发网页快捷键
    dialog.addEventListener('keydown', function (e) {
      e.stopPropagation();
      e.stopImmediatePropagation();
    });
    dialog.addEventListener('keyup', function (e) {
      e.stopPropagation();
      e.stopImmediatePropagation();
    });
    dialog.addEventListener('keypress', function (e) {
      e.stopPropagation();
      e.stopImmediatePropagation();
    });

    const textarea = dialog.querySelector('.anno-dialog__textarea');
    textarea.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveCurrentAnnotation(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancelAnnotation(); }
    });

    (document.body || document.documentElement).appendChild(overlayHost);
  }

  function destroyOverlay() {
    if (overlayHost && overlayHost.parentNode) overlayHost.parentNode.removeChild(overlayHost);
    overlayHost = null; shadowRoot = null; hoverBox = null; dialog = null;
  }

  // ── 页面级样式（光标 / hover / 选中描边） ──────────────────
  function ensurePageStyle() {
    if (injectedPageStyle) return;
    injectedPageStyle = document.createElement('style');
    injectedPageStyle.id = '__anno_page_style__';
    injectedPageStyle.textContent = `
      html.__anno_inspecting,
      html.__anno_inspecting * { cursor: crosshair !important; }
      [data-anno-hover] { outline: 2px solid #6366f1 !important; outline-offset: 2px !important; background-color: rgba(99,102,241,0.10) !important; }
      .anno-selected { outline: 2px solid #6366f1 !important; outline-offset: 2px !important; }
    `;
    (document.head || document.documentElement).appendChild(injectedPageStyle);
  }

  // ── 悬停框 ────────────────────────────────────────────────
  function getHoverLabel(payload) {
    const tag = String(payload && payload.tagName || '').toLowerCase();
    const text = String(payload && payload.textContent || '').replace(/\s+/g, ' ').trim();
    const labelText = text ? ' · ' + text.substring(0, 24) : '';
    return (tag || 'element') + labelText + (payload.selector ? ' · ' + payload.selector : '');
  }

  function showHover(payload) {
    if (!state.inspecting || (dialog && dialog.style.display === 'flex')) return;
    ensureOverlay();
    const rect = payload && payload.rect;
    if (!rect || !hoverBox) return;
    const label = hoverBox.querySelector('.anno-hover-box__label');
    if (label) label.textContent = getHoverLabel(payload);
    hoverBox.style.display = 'block';
    hoverBox.style.left = rect.left + 'px';
    hoverBox.style.top = rect.top + 'px';
    hoverBox.style.width = Math.max(1, rect.width) + 'px';
    hoverBox.style.height = Math.max(1, rect.height) + 'px';
  }

  function hideHover() {
    if (!hoverBox) return;
    hoverBox.style.display = 'none';
  }

  function clearHover() {
    if (state.lastHovered) {
      try { state.lastHovered.removeAttribute('data-anno-hover'); } catch (_) {}
    }
    state.lastHovered = null;
    state.lastHoverSelector = '';
    state.forcedHoverTarget = null;
    state.forcedHoverPoint = null;
    hideHover();
  }

  function emitHover(el) {
    if (!state.inspecting || !isInspectable(el)) return;
    const selector = buildSelector(el);
    if (!selector) return;
    const rect = el.getBoundingClientRect();

    if (state.lastHovered !== el) {
      if (state.lastHovered) {
        try { state.lastHovered.removeAttribute('data-anno-hover'); } catch (_) {}
      }
      try { el.setAttribute('data-anno-hover', ''); } catch (_) {}
      state.lastHovered = el;
    }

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
  function positionDialog(rect) {
    if (!dialog) return;
    const panelWidth = 340;
    const panelHeight = dialog.offsetHeight || 220;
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

  function renderInfoPreview(ctx) {
    const info = dialog.querySelector('.anno-dialog__info');
    if (!info || !ctx) { if (info) info.style.display = 'none'; return; }
    const rows = [];
    rows.push('<div class="anno-dialog__info-row"><b>选择器</b> ' + escapeHtml(ctx.selector) + '</div>');
    rows.push('<div class="anno-dialog__info-row"><b>标签</b> &lt;' + escapeHtml(ctx.tag) + '&gt;' + (ctx.id ? ' #' + escapeHtml(ctx.id) : '') + '</div>');
    if (ctx.directText || ctx.textContent) {
      rows.push('<div class="anno-dialog__info-row"><b>文本</b> ' + escapeHtml((ctx.directText || ctx.textContent).substring(0, 80)) + '</div>');
    }
    if (ctx.value) rows.push('<div class="anno-dialog__info-row"><b>值</b> ' + escapeHtml(ctx.value) + '</div>');
    if (ctx.placeholder) rows.push('<div class="anno-dialog__info-row"><b>placeholder</b> ' + escapeHtml(ctx.placeholder) + '</div>');
    if (ctx.ariaLabel) rows.push('<div class="anno-dialog__info-row"><b>aria-label</b> ' + escapeHtml(ctx.ariaLabel) + '</div>');
    if (ctx.role) rows.push('<div class="anno-dialog__info-row"><b>role</b> ' + escapeHtml(ctx.role) + '</div>');
    if (ctx.href) rows.push('<div class="anno-dialog__info-row"><b>href</b> ' + escapeHtml(ctx.href) + '</div>');
    rows.push('<div class="anno-dialog__info-row"><b>尺寸</b> ' + ctx.rect.width + '×' + ctx.rect.height + ' @ (' + ctx.rect.left + ', ' + ctx.rect.top + ')</div>');
    info.innerHTML = rows.join('');
    info.style.display = 'flex';
  }

  function selectElement(el) {
    ensureOverlay();
    const prev = document.querySelectorAll('.anno-selected');
    prev.forEach(function (n) { n.classList.remove('anno-selected'); });
    try { el.classList.add('anno-selected'); } catch (_) {}

    const ctx = captureElementContext(el);
    if (!ctx) return;

    const key = STORAGE_PREFIX + (state.topPageKey || PAGE_KEY);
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

      showDialog(ctx.selector, meta, el, ctx);
    });
  }

  function showDialog(selector, meta, element, ctx) {
    ensureOverlay();
    hideHover();

    const list = readLocalCache();
    const existingIdx = list.findIndex(function (a) { return a.selector === selector; });
    const existing = existingIdx >= 0 ? list[existingIdx] : null;

    dialog.querySelector('.anno-dialog__selector').textContent = selector;
    dialog.querySelector('.anno-dialog__textarea').value = existing ? (existing.description || '') : '';
    renderInfoPreview(ctx || (element ? captureElementContext(element) : null));

    dialog.style.display = 'flex';
    positionDialog(meta && meta.rect);
    setTimeout(function () { dialog.querySelector('.anno-dialog__textarea').focus(); }, 0);

    state.pendingAnnotation = {
      selector: selector,
      meta: meta,
      element: element || null,
      context: ctx || (element ? captureElementContext(element) : null),
      existingIdx: existingIdx,
    };
  }

  function hideDialog() {
    if (dialog) dialog.style.display = 'none';
  }

  function clearIframeSelection() {
    document.querySelectorAll('.anno-selected').forEach(function (el) {
      el.classList.remove('anno-selected');
    });
  }

  function cancelAnnotation() {
    clearIframeSelection();
    hideDialog();
    state.pendingAnnotation = null;
  }

  function buildAnnotationObject(description) {
    const pending = state.pendingAnnotation;
    const ctx = pending.context || {};
    return {
      id: 'ann_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      description: description,
      selector: pending.selector,
      meta: pending.meta || null,
      context: ctx,
      pageUrl: PAGE_URL,
      pageTitle: document.title || PAGE_URL,
      pageKey: PAGE_KEY,
      timestamp: new Date().toISOString(),
    };
  }

  function saveCurrentAnnotation() {
    if (!state.pendingAnnotation || !dialog) return;
    const description = dialog.querySelector('.anno-dialog__textarea').value.trim();
    if (!description) { toast('请先输入描述内容', true); return; }

    const annotation = buildAnnotationObject(description);
    persistAnnotation(annotation, state.pendingAnnotation.existingIdx);

    clearIframeSelection();
    hideDialog();
    state.pendingAnnotation = null;
    toast('已保存到侧栏');
  }

  function copyCurrentContext() {
    if (!state.pendingAnnotation) return;
    const description = dialog.querySelector('.anno-dialog__textarea').value.trim();
    const text = formatAnnotations([buildAnnotationObject(description || '（未填写描述）')]);
    copyText(text).then(function () { toast('元素信息已复制'); });
  }

  // ── 层级与同级调整（ArrowUp / ArrowDown / ArrowLeft / ArrowRight） ───────────────────
  function isElementVisible(el) {
    try {
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && el.getBoundingClientRect().width > 1;
    } catch (_) {
      return false;
    }
  }

  function selectParentElement() {
    if (!state.pendingAnnotation || !state.pendingAnnotation.element) return;
    const parentEl = state.pendingAnnotation.element.parentElement;
    if (parentEl && parentEl !== document.body && parentEl !== document.documentElement) {
      selectElement(parentEl);
    }
  }

  function selectChildElement() {
    if (!state.pendingAnnotation || !state.pendingAnnotation.element) return;
    const children = Array.from(state.pendingAnnotation.element.children);
    const visibleChild = children.find(isElementVisible);
    if (visibleChild) selectElement(visibleChild);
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
        if (isElementVisible(sibling)) {
          selectElement(sibling);
          break;
        }
      }
    } else if (direction === 'right') {
      for (let i = currentIndex + 1; i < siblings.length; i++) {
        const sibling = siblings[i];
        if (isElementVisible(sibling)) {
          selectElement(sibling);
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
    const key = STORAGE_PREFIX + (state.topPageKey || PAGE_KEY);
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
          chrome.runtime.sendMessage({ type: 'ANNOTATION_SAVED', pageKey: (state.topPageKey || PAGE_KEY), annotation: annotation });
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

  function onPointerMove(e) {
    if (!state.inspecting) return;
    if (isOverlayTarget(e.target)) return;
    if (
      state.forcedHoverTarget &&
      state.forcedHoverPoint &&
      Math.abs(e.clientX - state.forcedHoverPoint.x) <= 4 &&
      Math.abs(e.clientY - state.forcedHoverPoint.y) <= 4 &&
      containsPoint(state.forcedHoverTarget, e.clientX, e.clientY)
    ) {
      state.pendingHoverTarget = state.forcedHoverTarget;
    } else {
      state.forcedHoverTarget = null;
      state.forcedHoverPoint = null;
      state.pendingHoverTarget = e.shiftKey
        ? (e.target.nodeType === 3 ? e.target.parentElement : e.target)
        : getPreferredElement(e.target);
    }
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

  function onClick(e) {
    if (!state.inspecting) return;
    if (isOverlayTarget(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const target = state.forcedHoverTarget && containsPoint(state.forcedHoverTarget, e.clientX, e.clientY)
      ? state.forcedHoverTarget
      : (e.shiftKey ? (e.target.nodeType === 3 ? e.target.parentElement : e.target) : getPreferredElement(e.target));
    if (!target) return;

    selectElement(target);
  }

  function onKeyEvent(e) {
    if (!state.inspecting) return;

    // 如果事件是在标注对话框/遮罩层内部触发的，放行，不做任何拦截
    if (isOverlayTarget(e.target)) {
      return;
    }

    // 允许浏览器级控制快捷键：刷新页面 (F5, Cmd+R, Ctrl+R)、打开开发者工具 (F12, Cmd+Opt+I, Ctrl+Shift+I) 等
    const isReload = e.key === 'F5' ||
      ((e.key === 'r' || e.key === 'R') && (e.metaKey || e.ctrlKey));
    const isDevTools = e.key === 'F12' ||
      ((e.key === 'i' || e.key === 'I') && (
        (e.metaKey && e.altKey) || (e.ctrlKey && e.shiftKey)
      ));
    if (isReload || isDevTools) {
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

    // 对于其他所有网页上的按键事件，一律拦截，阻止传播和默认行为（彻底禁用网页所有快捷键和键盘导航，如 PPT 换页、全屏等）
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  // ── 开关注标注模式 ────────────────────────────────────────
  function blockPageInteraction(e) {
    if (!state.inspecting) return;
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

    document.removeEventListener('mousedown', blockPageInteraction, true);
    document.removeEventListener('mouseup', blockPageInteraction, true);
    document.removeEventListener('pointerdown', blockPageInteraction, true);
    document.removeEventListener('pointerup', blockPageInteraction, true);
    document.removeEventListener('touchstart', blockPageInteraction, true);
    document.removeEventListener('touchend', blockPageInteraction, true);
    document.removeEventListener('contextmenu', blockPageInteraction, true);
    document.removeEventListener('dblclick', blockPageInteraction, true);

    clearHover();
    clearIframeSelection();
    cancelAnnotation();

    broadcastState();
  }

  function toggleInspecting() {
    if (state.inspecting) stopInspecting(); else startInspecting();
    return state.inspecting;
  }

  function broadcastState() {
    try {
      chrome.runtime.sendMessage({ type: 'ANNOTATION_STATE', state: state.inspecting, pageKey: (state.topPageKey || PAGE_KEY) });
    } catch (_) {}
  }

  // ── 定位高亮（侧栏点击时） ────────────────────────────────
  function focusBySelector(selector) {
    let el = null;
    try { el = document.querySelector(selector); } catch (_) { el = null; }
    if (!el) { toast('未在页面上找到该元素', true); return; }
    try { el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' }); } catch (_) {}
    const prev = document.querySelectorAll('.anno-selected');
    prev.forEach(function (n) { n.classList.remove('anno-selected'); });
    el.classList.add('anno-selected');
    const rect = el.getBoundingClientRect();
    ensureOverlay();
    showHover({ selector: selector, tagName: el.tagName, textContent: (el.textContent || '').trim().substring(0, 60), rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } });
    setTimeout(hideHover, 1800);
  }

  // ── 消息接口 ──────────────────────────────────────────────
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return false;
    if (msg.topPageKey) {
      state.topPageKey = msg.topPageKey;
    }
    const currentKey = state.topPageKey || PAGE_KEY;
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
      case 'FOCUS_ANNOTATION':
        focusBySelector(msg.selector);
        sendResponse({ ok: true });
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
