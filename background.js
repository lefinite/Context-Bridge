// ContextBridge —— 后台 Service Worker
// 职责：toolbar 点击 / 快捷键 → 打开侧栏 + 切换标注模式；必要时注入 content script。

const CONTENT_SCRIPT_FILES = ['content/content.js'];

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
    await chrome.tabs.sendMessage(tabId, { type: 'PING' });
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

/** 向标签页发送切换标注模式指令，返回 content script 回执。 */
async function toggleAnnotationOnTab(tab) {
  const ok = await ensureContentScript(tab.id);
  if (!ok) {
    return { ok: false, reason: 'page-unavailable' };
  }
  try {
    const pageKey = pageKeyOf(tab.url);
    const res = await chrome.tabs.sendMessage(tab.id, { 
      type: 'TOGGLE_ANNOTATION', 
      topPageKey: pageKey 
    });
    return { ok: true, state: res && res.state };
  } catch (err) {
    return { ok: false, reason: String(err && err.message) };
  }
}

/** 打开侧栏（需用户手势，action.onClicked / onCommand 都满足）。 */
async function openSidePanel(windowId) {
  try {
    await chrome.sidePanel.open({ windowId });
  } catch (err) {
    console.warn('[ContextBridge] 打开侧栏失败：', err);
  }
}

// toolbar 图标点击：展开侧栏 + 切换标注模式
chrome.action.onClicked.addListener(async (tab) => {
  await openSidePanel(tab.windowId);
  await toggleAnnotationOnTab(tab);
});

// 快捷键 Ctrl+Shift+A：切换标注模式，并展开侧栏
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-annotation') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  await openSidePanel(tab.windowId);
  await toggleAnnotationOnTab(tab);
});

// 内容脚本 / 侧栏之间的运行时消息中转（当前直连为主，这里做兜底转发）
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'GET_ACTIVE_TAB') {
    chrome.tabs.query({ active: true, currentWindow: true }).then((tabs) => {
      sendResponse({ tab: tabs[0] || null });
    });
    return true;
  }
  // 默认不处理，交由各自监听器
  return false;
});

// 监听来自侧栏的长连接，在侧栏关闭时清理标注模式
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'sidepanel-port') {
    let portWindowId = null;
    port.onMessage.addListener((msg) => {
      if (msg && msg.type === 'INIT') {
        portWindowId = msg.windowId;
      }
    });

    port.onDisconnect.addListener(async () => {
      // 检查当前窗口是否还有打开的侧栏（防止 Service Worker 挂起/重启导致的误判）
      if (chrome.runtime.getContexts && portWindowId !== null) {
        try {
          const contexts = await chrome.runtime.getContexts({
            contextTypes: ['SIDE_PANEL'],
            windowIds: [portWindowId]
          });
          if (contexts.length > 0) {
            // 侧栏仍然打开，无需处理
            return;
          }
        } catch (err) {
          console.warn('[ContextBridge] 获取 contexts 失败：', err);
        }
      }

      // 侧栏已关闭，关闭该窗口下所有标签页的的标注模式
      try {
        const queryOptions = portWindowId !== null ? { windowId: portWindowId } : {};
        const tabs = await chrome.tabs.query(queryOptions);
        for (const tab of tabs) {
          try {
            await chrome.tabs.sendMessage(tab.id, { type: 'STOP_ANNOTATION' });
          } catch (_) {
            // 忽略未注入内容脚本的标签页
          }
        }
      } catch (err) {
        console.warn('[ContextBridge] 清理标注模式失败：', err);
      }
    });
  }
});

chrome.runtime.onInstalled.addListener(() => {
  console.log('[ContextBridge] 已安装。点击工具栏图标即可开始标注。');
});

