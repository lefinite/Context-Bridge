// ContextBridge —— 后台 Service Worker
// 职责：toolbar 点击 / 快捷键 → 打开侧栏 + 切换标注模式；必要时注入 content script。

const CONTENT_SCRIPT_FILES = ['content/content.js'];

// 追踪每个窗口活跃的侧栏连接，以及当前处于标注模式的 tabId
const sidePanelPorts = new Map(); // windowId -> Set<Port>
const inspectingTabs = new Set(); // tabId
const recentCloseAt = new Map();  // windowId -> timestamp (防止侧栏内部 keydown 与 onCommand 双重触发)

function hasOpenSidePanelPort(windowId) {
  const set = sidePanelPorts.get(windowId);
  return Boolean(set && set.size > 0);
}

function pageKeyOf(href) {
  try {
    const u = new URL(href);
    return u.origin + u.pathname;
  } catch (_) {
    return String(href || '').split('#')[0];
  }
}

/** 确保目标标签页已注入 content script（首次安装 / 刚加载的页面可能尚未注入）。 */
async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' }, { frameId: 0 });
    return true;
  } catch (_) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: CONTENT_SCRIPT_FILES,
      });
      return true;
    } catch (err) {
      console.warn('[ContextBridge] 注入 content script 失败：', err);
      return false;
    }
  }
}

/** 读取主框架当前的标注状态。 */
async function getTopFrameState(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'GET_STATE' }, { frameId: 0 });
    return !!(res && res.state);
  } catch (_) {
    return false;
  }
}

/** 向标签页所有 frame 广播明确的开启/关闭指令，避免主框架与 iframe 状态不同步。 */
async function setAnnotationOnTab(tab, nextState) {
  const ok = await ensureContentScript(tab.id);
  if (!ok) {
    inspectingTabs.delete(tab.id);
    return { ok: false, reason: 'page-unavailable' };
  }
  try {
    const pageKey = pageKeyOf(tab.url);
    const type = nextState ? 'START_ANNOTATION' : 'STOP_ANNOTATION';
    await chrome.tabs.sendMessage(tab.id, {
      type,
      topPageKey: pageKey,
    });
    if (nextState) inspectingTabs.add(tab.id);
    else inspectingTabs.delete(tab.id);
    return { ok: true, state: nextState, pageKey };
  } catch (err) {
    inspectingTabs.delete(tab.id);
    return { ok: false, reason: String(err && err.message) };
  }
}

/** 向标签页发送切换标注模式指令，返回 content script 回执。 */
async function toggleAnnotationOnTab(tab) {
  const ok = await ensureContentScript(tab.id);
  if (!ok) {
    inspectingTabs.delete(tab.id);
    return { ok: false, reason: 'page-unavailable' };
  }
  const current = await getTopFrameState(tab.id);
  return setAnnotationOnTab(tab, !current);
}

/** 打开侧栏（必须在用户手势同步调用栈内直接调用，前面不能有任何 await）。 */
function openSidePanel(windowId) {
  return chrome.sidePanel.open({ windowId }).catch((err) => {
    console.warn('[ContextBridge] 打开侧栏失败：', err);
  });
}

/** 关闭指定窗口的侧栏（同步发出关闭指令，不阻塞用户手势）。 */
function closeSidePanel(windowId) {
  const set = sidePanelPorts.get(windowId);
  if (set && set.size > 0) {
    for (const port of set) {
      try {
        port.postMessage({ type: 'CLOSE_SIDEPANEL' });
      } catch (_) {}
    }
  }
  try {
    chrome.runtime.sendMessage({ type: 'CLOSE_SIDEPANEL', windowId }).catch(() => {});
  } catch (_) {}
  if (chrome.sidePanel && typeof chrome.sidePanel.close === 'function') {
    try {
      chrome.sidePanel.close({ windowId }).catch(() => {});
    } catch (_) {}
  }
}

/** 关闭指定窗口内所有标签页的标注模式。 */
async function stopAnnotationInWindow(windowId) {
  try {
    const queryOptions = windowId !== null && windowId !== undefined ? { windowId } : {};
    const tabs = await chrome.tabs.query(queryOptions);
    for (const tab of tabs) {
      inspectingTabs.delete(tab.id);
      try {
        await chrome.tabs.sendMessage(tab.id, { type: 'STOP_ANNOTATION' });
      } catch (_) {
        // 忽略未注入内容脚本的标签页
      }
    }
  } catch (err) {
    console.warn('[ContextBridge] 清理标注模式失败：', err);
  }
}

/** 一键切换：同步判断是否已打开，确保 chrome.sidePanel.open 始终在用户手势同步栈内触发。 */
function togglePanelAndAnnotation(tab) {
  if (!tab) return;
  if (Date.now() - (recentCloseAt.get(tab.windowId) || 0) < 400) {
    return;
  }

  if (hasOpenSidePanelPort(tab.windowId)) {
    recentCloseAt.set(tab.windowId, Date.now());
    closeSidePanel(tab.windowId);
    stopAnnotationInWindow(tab.windowId);
    return;
  }

  openSidePanel(tab.windowId).then(() => {
    setAnnotationOnTab(tab, true);
  });
}

// toolbar 图标点击 / _execute_action 快捷键：一键开启或关闭侧栏与标注
chrome.action.onClicked.addListener((tab) => {
  togglePanelAndAnnotation(tab);
});

// 快捷键 Alt+Shift+B (Mac: Control+Shift+B，可在 chrome://extensions/shortcuts 自定义)：一键开启/关闭侧栏与标注
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'toggle-annotation') return;
  if (tab) {
    togglePanelAndAnnotation(tab);
    return;
  }
  chrome.tabs.query({ active: true, currentWindow: true }).then(([activeTab]) => {
    togglePanelAndAnnotation(activeTab);
  });
});

// 内容脚本 / 侧栏之间的运行时消息中转
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === 'ANNOTATION_STATE' && sender && sender.tab && sender.tab.id) {
    if (msg.state) inspectingTabs.add(sender.tab.id);
    else inspectingTabs.delete(sender.tab.id);
    return false;
  }

  if (msg.type === 'GET_ACTIVE_TAB') {
    chrome.tabs.query({ active: true, currentWindow: true }).then((tabs) => {
      sendResponse({ tab: tabs[0] || null });
    });
    return true;
  }

  if (msg.type === 'TOGGLE_TAB_ANNOTATION' && msg.tabId) {
    chrome.tabs.get(msg.tabId)
      .then((tab) => toggleAnnotationOnTab(tab))
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, reason: String(err && err.message) }));
    return true;
  }

  if (msg.type === 'DIALOG_OPENED' && sender && sender.tab && sender.tab.id) {
    // 通知同一标签页的其他 frame 关闭未保存的弹窗，避免多 frame 同时出现多个弹窗
    chrome.tabs.sendMessage(sender.tab.id, {
      type: 'CLOSE_DIALOG_IF_OTHER',
      sourceFrameToken: msg.sourceFrameToken || '',
    }).catch(() => {});
    return false;
  }

  // 默认不处理，交由各自监听器
  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  inspectingTabs.delete(tabId);
});

// 监听来自侧栏的长连接，在侧栏真正关闭时清理标注模式
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sidepanel-port') return;

  let portWindowId = null;

  port.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'INIT' && msg.windowId !== undefined && msg.windowId !== null) {
      if (portWindowId !== null && portWindowId !== msg.windowId) {
        const oldSet = sidePanelPorts.get(portWindowId);
        if (oldSet) oldSet.delete(port);
      }
      portWindowId = msg.windowId;
      let set = sidePanelPorts.get(portWindowId);
      if (!set) {
        set = new Set();
        sidePanelPorts.set(portWindowId, set);
      }
      set.add(port);
    } else if (msg.type === 'CLOSE_REQUEST') {
      const winId = msg.windowId !== undefined && msg.windowId !== null ? msg.windowId : portWindowId;
      if (winId !== null) {
        recentCloseAt.set(winId, Date.now());
      }
      stopAnnotationInWindow(winId);
    }
  });

  port.onDisconnect.addListener(() => {
    const winId = portWindowId;
    if (winId !== null) {
      const set = sidePanelPorts.get(winId);
      if (set) {
        set.delete(port);
        if (set.size === 0) sidePanelPorts.delete(winId);
      }
    }

    // 延迟 150ms 再检查上下文，避免侧栏卸载瞬间 getContexts 仍返回旧实例导致漏停
    setTimeout(async () => {
      if (winId !== null && hasOpenSidePanelPort(winId)) {
        return;
      }
      if (chrome.runtime.getContexts && winId !== null) {
        try {
          const contexts = await chrome.runtime.getContexts({
            contextTypes: ['SIDE_PANEL'],
            windowIds: [winId],
          });
          if (contexts.length > 0) {
            return;
          }
        } catch (err) {
          console.warn('[ContextBridge] 获取 contexts 失败：', err);
        }
      }

      await stopAnnotationInWindow(winId);
    }, 150);
  });
});

chrome.runtime.onInstalled.addListener(() => {
  console.log('[ContextBridge] 已安装。点击工具栏图标即可开始标注。');
});

