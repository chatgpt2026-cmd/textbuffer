// 逐分頁側邊欄 (v6: 穩定版)
// 修正：點圖示「一律開啟」，不再依賴記憶狀態做 toggle (避免 reload 後狀態卡死叫不出來)
// per-tab 隔離靠 onActivated 切換時 enable/disable 達成
// 關閉側邊欄請用側邊欄右上角的 X

const SESSION_KEY = 'enabledTabs';
let enabledTabs = new Set();

function saveEnabled() {
  chrome.storage.session.set({ [SESSION_KEY]: [...enabledTabs] }).catch(() => {});
}

// SW 啟動：只設定行為，不還原舊狀態 (reload 後側邊欄全關，狀態歸零最穩)
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});

// 點工具列圖示 = 開啟「目前分頁」的側邊欄 (synchronous，一律開啟)
chrome.action.onClicked.addListener((tab) => {
  if (!tab || !tab.id) return;
  const tabId = tab.id;
  enabledTabs.add(tabId);
  chrome.sidePanel.setOptions({ tabId, path: 'sidepanel.html', enabled: true }).catch(() => {});
  chrome.sidePanel.open({ tabId }).catch(e => console.error('open error:', e));
  saveEnabled();
});

// 切換分頁：啟用過的分頁顯示側邊欄，沒啟用的隱藏 (per-tab 隔離)
chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (!tabId) return;
  if (enabledTabs.has(tabId)) {
    chrome.sidePanel.setOptions({ tabId, path: 'sidepanel.html', enabled: true }).catch(() => {});
  } else {
    chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
  }
});

// 新分頁：預設關閉 (避免繼承顯示)
chrome.tabs.onCreated.addListener((tab) => {
  if (tab && tab.id) {
    chrome.sidePanel.setOptions({ tabId: tab.id, enabled: false }).catch(() => {});
  }
});

// 分頁關閉：清除紀錄
chrome.tabs.onRemoved.addListener((tabId) => {
  if (enabledTabs.has(tabId)) {
    enabledTabs.delete(tabId);
    saveEnabled();
  }
});
