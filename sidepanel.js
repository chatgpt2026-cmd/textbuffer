// === 儲存層：chrome.storage.sync (跨電腦同步) ===
// 設計：拆成 meta (頁籤結構/設定) + 每個框一筆 (textbuffer_box_<id>)
// 避開 sync 的 8KB/筆 限制；每框最大 8KB ≈ 2700 中文字

const META_KEY = 'textbuffer_meta';
const BOX_PREFIX = 'textbuffer_box_';
const OLD_LOCAL_KEY = 'textbuffer_state'; // 舊版 local 鍵，用於移轉
const PERSIST_DEBOUNCE_MS = 1500;

let state = {
  activeIdx: 0,
  tabs: [{ name: '預設', boxIds: [] }],
  settings: { autoSubmit: false },
  boxes: {}, // id -> { title, value, expanded }
  lastModified: null // 本機內容最後編輯時間 (ISO 字串)，用於雙向同步比對
};

// 本機資料一有變動就呼叫：更新編輯時間戳
function touchLocal() {
  state.lastModified = new Date().toISOString();
}
let draggedBox = null;
let metaTimer = null;
const boxTimers = {};

// === 同步層：GitHub Gist (雲端直連，不需每次授權) ===
const GIST_CONFIG_KEY = 'textbuffer_gist_config'; // 存 chrome.storage.local (每台各自填一次)
const GIST_FILENAME = 'textbuffer-sync.json';
const GIST_PUSH_DEBOUNCE_MS = 2000;
let gistConfig = { token: '', gistId: '' };
let gistPushTimer = null;

async function loadGistConfig() {
  try {
    const r = await chrome.storage.local.get(GIST_CONFIG_KEY);
    if (r[GIST_CONFIG_KEY]) gistConfig = r[GIST_CONFIG_KEY];
  } catch (e) { console.error('loadGistConfig error:', e); }
}

async function saveGistConfig() {
  await chrome.storage.local.set({ [GIST_CONFIG_KEY]: gistConfig });
}

function gistConfigured() {
  return !!(gistConfig && gistConfig.token && gistConfig.gistId);
}

// 從 Gist 讀取資料 (回傳 portable 物件，或 null)
async function gistRead() {
  const resp = await fetch('https://api.github.com/gists/' + gistConfig.gistId, {
    headers: {
      'Authorization': 'Bearer ' + gistConfig.token,
      'Accept': 'application/vnd.github+json'
    },
    cache: 'no-store'
  });
  if (!resp.ok) {
    const err = new Error('讀取失敗 HTTP ' + resp.status);
    err.status = resp.status;
    throw err;
  }
  const gist = await resp.json();
  const file = gist.files && gist.files[GIST_FILENAME];
  if (!file) return null; // gist 裡還沒這個檔案
  let content = file.content;
  // GitHub 對大檔案會 truncate，需用 raw_url 重抓完整內容
  if (file.truncated && file.raw_url) {
    const raw = await fetch(file.raw_url, { cache: 'no-store' });
    content = await raw.text();
  }
  if (!content || !content.trim()) return null;
  return JSON.parse(content);
}

// 寫入資料到 Gist
async function gistWrite(data) {
  const json = JSON.stringify(data, null, 2);
  if (!json || json.length < 10) throw new Error('資料異常，拒絕寫入');
  const resp = await fetch('https://api.github.com/gists/' + gistConfig.gistId, {
    method: 'PATCH',
    headers: {
      'Authorization': 'Bearer ' + gistConfig.token,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ files: { [GIST_FILENAME]: { content: json } } })
  });
  if (!resp.ok) {
    const err = new Error('寫入失敗 HTTP ' + resp.status);
    err.status = resp.status;
    throw err;
  }
  return true;
}

function portableSnapshot() {
  return {
    version: 1,
    // 用本機內容編輯時間 (非寫入當下時間)，這樣跨機比對才準確
    lastModified: state.lastModified || new Date().toISOString(),
    activeIdx: state.activeIdx,
    tabs: state.tabs.map(tab => ({
      name: tab.name,
      boxes: (tab.boxIds || []).map(id => {
        const b = state.boxes[id] || {};
        const out = { title: b.title || '', value: b.value || '', expanded: !!b.expanded };
        if (Array.isArray(b.variants) && b.variants.length) out.variants = b.variants.slice();
        return out;
      })
    })),
    settings: state.settings
  };
}

function scheduleGistPush() {
  if (!gistConfigured()) return;
  clearTimeout(gistPushTimer);
  gistPushTimer = setTimeout(flushGistPush, GIST_PUSH_DEBOUNCE_MS);
}

async function flushGistPush() {
  clearTimeout(gistPushTimer);
  if (!gistConfigured()) { setSyncStatus(SYNC_STATE.UNBOUND); return; }

  // 防呆：本機完全沒資料時不推送 (避免空資料覆蓋雲端好資料)
  const snapshot = portableSnapshot();
  const totalBoxes = snapshot.tabs.reduce((s, t) => s + (t.boxes ? t.boxes.length : 0), 0);
  if (totalBoxes === 0) {
    setSyncStatus(SYNC_STATE.OK, { lastSyncAt: Date.now() });
    return;
  }

  setSyncStatus(SYNC_STATE.PENDING);
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await gistWrite(snapshot);
      setSyncStatus(SYNC_STATE.OK, { lastSyncAt: Date.now(), errorMessage: null });
      return;
    } catch (e) {
      lastErr = e;
      console.error(`[textbuffer] Gist 推送第 ${attempt} 次失敗:`, e);
      if (e.status === 401 || e.status === 403) {
        setSyncStatus(SYNC_STATE.ERROR, { errorMessage: 'Token 無效/權限不足' });
        toast('GitHub Token 無效，請點齒輪重新設定', true);
        return;
      }
      if (e.status === 404) {
        setSyncStatus(SYNC_STATE.ERROR, { errorMessage: 'Gist ID 找不到' });
        toast('Gist ID 錯誤，請點齒輪重新設定', true);
        return;
      }
      await new Promise(r => setTimeout(r, 500 * attempt));
    }
  }
  setSyncStatus(SYNC_STATE.ERROR, { errorMessage: (lastErr && lastErr.message) || '推送失敗（已重試 3 次）' });
  toast('同步失敗，但資料安全保存在本機', true);
}

// === 同步狀態機 ===
const SYNC_STATE = {
  UNBOUND: 'unbound',     // ⚪ 灰 - 沒綁定
  OK: 'ok',               // 🟢 綠 - 正常同步
  PENDING: 'pending',     // 🟡 黃閃爍 - 寫入中
  NEED_AUTH: 'need-auth', // 🟡 黃 - 權限失效，需重新授權
  ERROR: 'error'          // 🔴 紅閃爍 - 寫入失敗或檔案不見
};

let syncStatus = {
  state: SYNC_STATE.UNBOUND,
  lastSyncAt: null,
  errorMessage: null,
  fileName: null
};

function setSyncStatus(state, opts) {
  syncStatus.state = state;
  if (opts) {
    if (opts.lastSyncAt !== undefined) syncStatus.lastSyncAt = opts.lastSyncAt;
    if (opts.errorMessage !== undefined) syncStatus.errorMessage = opts.errorMessage;
    if (opts.fileName !== undefined) syncStatus.fileName = opts.fileName;
  }
  updateSyncLight();
}

function updateSyncLight() {
  const light = document.getElementById('sync-light');
  const btn = document.getElementById('btn-bind-file');
  if (!light) return;
  light.classList.remove('ok', 'pending', 'need-auth', 'error', 'unbound');
  light.classList.add(syncStatus.state);
  if (btn) btn.classList.remove('active', 'warning');

  let tip = '';
  switch (syncStatus.state) {
    case SYNC_STATE.OK: {
      const t = syncStatus.lastSyncAt ? new Date(syncStatus.lastSyncAt) : null;
      tip = '🟢 雲端同步正常 (GitHub Gist)';
      if (t) tip += `\n上次同步：${t.toLocaleTimeString()}`;
      tip += `\n(點一下：立即同步)`;
      if (btn) btn.classList.add('active');
      break;
    }
    case SYNC_STATE.PENDING:
      tip = `🟡 正在同步中…`;
      if (btn) btn.classList.add('active');
      break;
    case SYNC_STATE.ERROR:
      tip = `🔴 同步失敗：${syncStatus.errorMessage || '未知錯誤'}\n(點一下：重試)`;
      if (btn) btn.classList.add('warning');
      break;
    case SYNC_STATE.NEED_AUTH:
    case SYNC_STATE.UNBOUND:
    default:
      tip = `⚪ 尚未設定雲端同步\n(點一下：設定 GitHub 同步)`;
  }
  light.title = tip;
}

async function onSyncLightClick() {
  // 未設定 → 開設定
  if (!gistConfigured()) {
    await openGistSettings();
    return;
  }
  // 已設定 → 立即做一次雙向同步 (含失敗重試)
  toast('同步中…');
  await doSmartSync();
}

async function openGistSettings() {
  const token = prompt(
    '【步驟1】GitHub Token（貼上你申請的 token）\n' +
    '申請：github.com → 右上頭像 → Settings → 最下方 Developer settings\n' +
    '→ Personal access tokens → Tokens (classic) → Generate new\n' +
    '→ 只勾「gist」這一項 → 產生後複製貼上這裡。\n\n' +
    '（留空並按確定 = 清除同步設定）',
    gistConfig.token || ''
  );
  if (token === null) return; // 取消

  const gistId = prompt(
    '【步驟2】Gist ID\n' +
    '到 gist.github.com 建一個 gist（內容隨意打一個字、可設 secret）。\n' +
    '建好後看網址 gist.github.com/你的帳號/【這串英數字】← 貼這串。',
    gistConfig.gistId || ''
  );
  if (gistId === null) return;

  gistConfig = { token: token.trim(), gistId: gistId.trim() };
  await saveGistConfig();

  if (!gistConfigured()) {
    setSyncStatus(SYNC_STATE.UNBOUND);
    toast('已清除同步設定');
    return;
  }

  // 測試連線 + 首次智慧同步
  toast('測試連線中…');
  setSyncStatus(SYNC_STATE.PENDING);
  try {
    const fileData = await gistRead(); // 驗證 token/gistId
    const decision = syncDecision(fileData);
    if (decision === 'pull') {
      await pullFromFile(fileData);
      setSyncStatus(SYNC_STATE.OK, { lastSyncAt: Date.now() });
      toast('設定成功，已從雲端載入資料');
    } else if (decision === 'push') {
      await flushGistPush();
      toast('設定成功，已上傳本機資料到雲端');
    } else {
      setSyncStatus(SYNC_STATE.OK, { lastSyncAt: Date.now() });
      toast('設定成功，雲端同步已啟用');
    }
  } catch (e) {
    if (e.status === 401 || e.status === 403) {
      setSyncStatus(SYNC_STATE.ERROR, { errorMessage: 'Token 無效/權限不足' });
      toast('Token 無效或沒勾 gist 權限，請重新設定', true);
    } else if (e.status === 404) {
      setSyncStatus(SYNC_STATE.ERROR, { errorMessage: 'Gist ID 找不到' });
      toast('Gist ID 錯誤，請重新設定', true);
    } else {
      setSyncStatus(SYNC_STATE.ERROR, { errorMessage: e.message });
      toast('連線失敗：' + e.message, true);
    }
  }
}

// 計算本機資料的總框數
function localTotalBoxes() {
  return state.tabs.reduce((s, t) => s + ((t.boxIds && t.boxIds.length) || 0), 0);
}

// 用檔案資料覆蓋本機 (pull)
async function pullFromFile(fileData) {
  await chrome.storage.sync.clear();
  await migrateFromOldLocal(fileData); // 會把 fileData.lastModified 存進 meta
  state.boxes = {};
  await loadAll(); // 重新從 chrome.storage 載入 (含 lastModified)
  document.getElementById('auto-submit').checked = !!state.settings.autoSubmit;
  renderTabs();
  renderBoxes();
}

// 同步決策：比對檔案與本機的時間戳，決定 pull / push / none
function syncDecision(fileData) {
  const fileTime = fileData && fileData.lastModified ? Date.parse(fileData.lastModified) : 0;
  const localTime = state.lastModified ? Date.parse(state.lastModified) : 0;
  const fileBoxes = fileData && fileData.tabs
    ? fileData.tabs.reduce((s, t) => s + ((t.boxes && t.boxes.length) || 0), 0) : 0;
  const localBoxes = localTotalBoxes();

  // 檔案空、本機有 → 推送本機 (保護：不被空檔覆蓋)
  if (fileBoxes === 0 && localBoxes > 0) return 'push';
  // 檔案有、本機空 → 拉取檔案
  if (fileBoxes > 0 && localBoxes === 0) return 'pull';
  // 兩邊都空 → 不動
  if (fileBoxes === 0 && localBoxes === 0) return 'none';
  // 兩邊都有資料 → 比時間戳，新的贏
  if (fileTime > localTime) return 'pull';
  if (localTime > fileTime) return 'push';
  return 'none'; // 時間相同，視為已同步
}

// 智慧雙向同步：讀 Gist → 決策 → pull 或 push
async function doSmartSync() {
  if (!gistConfigured()) { setSyncStatus(SYNC_STATE.UNBOUND); return false; }
  setSyncStatus(SYNC_STATE.PENDING);
  try {
    const fileData = await gistRead();
    const decision = syncDecision(fileData);

    if (decision === 'pull') {
      await pullFromFile(fileData);
      setSyncStatus(SYNC_STATE.OK, { lastSyncAt: Date.now() });
      toast('已從雲端載入最新資料');
    } else if (decision === 'push') {
      await flushGistPush(); // 把本機推到 Gist (自己會設 OK 狀態)
    } else {
      setSyncStatus(SYNC_STATE.OK, { lastSyncAt: Date.now() });
      toast('已是最新，無需同步');
    }
    return true;
  } catch (e) {
    console.error('doSmartSync error:', e);
    if (e.status === 401 || e.status === 403) {
      setSyncStatus(SYNC_STATE.ERROR, { errorMessage: 'Token 無效/權限不足' });
      toast('Token 無效，請點齒輪重設', true);
    } else if (e.status === 404) {
      setSyncStatus(SYNC_STATE.ERROR, { errorMessage: 'Gist ID 找不到' });
      toast('Gist ID 錯誤，請點齒輪重設', true);
    } else {
      setSyncStatus(SYNC_STATE.ERROR, { errorMessage: e.message });
      toast('同步失敗：' + e.message, true);
    }
    return false;
  }
}

function newBoxId() {
  return 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function handleStorageError(e) {
  console.error('Storage error:', e);
  const msg = (e && e.message) ? e.message : String(e);
  if (msg.includes('QUOTA_BYTES_PER_ITEM')) {
    toast('此框內容太長（單框上限約 2700 中文字），同步失敗', true);
  } else if (msg.includes('QUOTA_BYTES')) {
    toast('同步空間已滿（100KB 上限），請刪除一些框', true);
  } else if (msg.includes('MAX_WRITE_OPERATIONS')) {
    toast('同步太頻繁，請稍候', true);
  } else if (msg.includes('MAX_ITEMS')) {
    toast('框的數量過多（上限 512）', true);
  } else {
    toast('同步失敗：' + msg, true);
  }
}

async function init() {
  await loadAll();

  if (!state.tabs || state.tabs.length === 0) {
    state.tabs = [{ name: '預設', boxIds: [] }];
    state.activeIdx = 0;
    await flushMeta();
  }

  const autoToggle = document.getElementById('auto-submit');
  autoToggle.checked = !!state.settings.autoSubmit;
  autoToggle.addEventListener('change', () => {
    state.settings.autoSubmit = autoToggle.checked;
    saveMeta();
    updateInsertButtons();
    toast(autoToggle.checked ? '已開啟自動送出' : '已關閉自動送出');
  });

  renderTabs();
  renderBoxes();

  document.getElementById('btn-add-box').addEventListener('click', addBoxToActive);
  document.getElementById('btn-collapse').addEventListener('click', collapseAllBoxes);
  document.getElementById('btn-export').addEventListener('click', exportData);
  document.getElementById('btn-import').addEventListener('click', importData);
  document.getElementById('btn-bind-file').addEventListener('click', openGistSettings);
  document.getElementById('sync-light').addEventListener('click', onSyncLightClick);
  document.getElementById('search').addEventListener('input', filterBoxes);

  setupGridDragDrop();

  // === 載入 Gist 設定，已設定就自動同步 ===
  try {
    await loadGistConfig();
    if (gistConfigured()) {
      await doSmartSync(); // 開啟工具自動雙向同步 (不需點燈！)
    } else {
      setSyncStatus(SYNC_STATE.UNBOUND);
    }
  } catch (e) {
    console.error('init sync error:', e);
    setSyncStatus(SYNC_STATE.ERROR, { errorMessage: '初始化同步失敗：' + (e.message || '') });
  }
}

async function loadAll() {
  try {
    const metaResult = await chrome.storage.sync.get(META_KEY);

    if (!metaResult[META_KEY]) {
      // sync 沒資料 → 嘗試從舊 local 移轉
      const localResult = await chrome.storage.local.get(OLD_LOCAL_KEY);
      if (localResult[OLD_LOCAL_KEY]) {
        console.log('[textbuffer] migrating from local to sync...');
        await migrateFromOldLocal(localResult[OLD_LOCAL_KEY]);
        toast('已從本機資料移轉到雲端同步');
      }
      // 再讀一次 sync
      const fresh = await chrome.storage.sync.get(META_KEY);
      if (fresh[META_KEY]) {
        await applyMeta(fresh[META_KEY]);
      }
    } else {
      await applyMeta(metaResult[META_KEY]);
    }
  } catch (e) {
    console.error('loadAll error:', e);
    toast('載入失敗：' + e.message, true);
  }
}

async function applyMeta(meta) {
  state.activeIdx = typeof meta.activeIdx === 'number' ? meta.activeIdx : 0;
  state.tabs = Array.isArray(meta.tabs) ? meta.tabs : [{ name: '預設', boxIds: [] }];
  state.settings = meta.settings || { autoSubmit: false };
  state.lastModified = meta.lastModified || null;

  // 確保每個 tab 有 boxIds 陣列
  state.tabs.forEach(t => { if (!Array.isArray(t.boxIds)) t.boxIds = []; });

  // 收集所有 box ID
  const allIds = new Set();
  state.tabs.forEach(tab => tab.boxIds.forEach(id => allIds.add(id)));

  if (allIds.size === 0) {
    state.boxes = {};
    return;
  }

  // 批次讀取所有框
  const keys = [...allIds].map(id => BOX_PREFIX + id);
  const result = await chrome.storage.sync.get(keys);
  state.boxes = {};
  for (const id of allIds) {
    state.boxes[id] = result[BOX_PREFIX + id] || { title: '', value: '', expanded: false };
  }
}

async function migrateFromOldLocal(oldState) {
  const meta = {
    activeIdx: oldState.activeIdx || 0,
    tabs: [],
    settings: oldState.settings || { autoSubmit: false },
    lastModified: oldState.lastModified || new Date().toISOString()
  };
  const boxData = {};

  for (const tab of (oldState.tabs || [])) {
    const tabEntry = { name: tab.name || '預設', boxIds: [] };
    for (const box of (tab.boxes || [])) {
      const id = newBoxId();
      tabEntry.boxIds.push(id);
      const entry = {
        title: box.title || '',
        value: box.value || '',
        expanded: !!box.expanded
      };
      if (Array.isArray(box.variants) && box.variants.length) {
        entry.variants = box.variants.slice();
      } else if (box.series && box.series.from && box.series.to) {
        // 舊格式（series 模板模式）→ 直接展開成 variants
        const from = parseInt(box.series.from) || 1;
        const to = parseInt(box.series.to) || from;
        const template = box.value || '';
        const arr = [];
        for (let n = from; n <= to; n++) arr.push(template.replace(/\{N\}/g, n));
        entry.variants = arr;
      }
      boxData[BOX_PREFIX + id] = entry;
    }
    meta.tabs.push(tabEntry);
  }

  try {
    await chrome.storage.sync.set({ [META_KEY]: meta, ...boxData });
  } catch (e) {
    handleStorageError(e);
    throw e;
  }
}

// === 儲存：debounce 寫入 ===
function saveMeta() {
  touchLocal();
  clearTimeout(metaTimer);
  metaTimer = setTimeout(flushMeta, PERSIST_DEBOUNCE_MS);
  scheduleGistPush();
}

async function flushMeta() {
  clearTimeout(metaTimer);
  const meta = {
    activeIdx: state.activeIdx,
    tabs: state.tabs,
    settings: state.settings,
    lastModified: state.lastModified
  };
  try {
    await chrome.storage.sync.set({ [META_KEY]: meta });
  } catch (e) {
    handleStorageError(e);
  }
}

function saveBox(id) {
  touchLocal();
  clearTimeout(boxTimers[id]);
  boxTimers[id] = setTimeout(() => flushBox(id), PERSIST_DEBOUNCE_MS);
  // 因 lastModified 變了，meta 也要存
  clearTimeout(metaTimer);
  metaTimer = setTimeout(flushMeta, PERSIST_DEBOUNCE_MS);
  scheduleGistPush();
}

async function flushBox(id) {
  clearTimeout(boxTimers[id]);
  if (!state.boxes[id]) return;
  try {
    await chrome.storage.sync.set({ [BOX_PREFIX + id]: state.boxes[id] });
  } catch (e) {
    handleStorageError(e);
  }
}

async function deleteBoxStorage(id) {
  clearTimeout(boxTimers[id]);
  try {
    await chrome.storage.sync.remove(BOX_PREFIX + id);
  } catch (e) {
    console.error('deleteBoxStorage error:', e);
  }
  scheduleGistPush();
}

// === UI ===
function toast(msg, isError) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.toggle('error', !!isError);
  t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 1700);
}

function makeLabel(i) {
  let s = '';
  i = i + 1;
  while (i > 0) {
    i--;
    s = String.fromCharCode(65 + (i % 26)) + s;
    i = Math.floor(i / 26);
  }
  return s;
}

function previewText(s) {
  if (!s) return '';
  return s.replace(/\s+/g, ' ').trim().substring(0, 80);
}

function refreshBoxDisplay(box) {
  const titleDisplay = box.querySelector('.title-display');
  const preview = box.querySelector('.preview');
  const title = box.querySelector('.title-input').value.trim();
  const content = box.querySelector('textarea').value;
  const label = box.querySelector('.label').textContent;

  if (title) {
    titleDisplay.textContent = title;
    titleDisplay.classList.remove('empty');
  } else if (content) {
    titleDisplay.textContent = '(未命名)';
    titleDisplay.classList.add('empty');
  } else {
    titleDisplay.textContent = '空白框 ' + label;
    titleDisplay.classList.add('empty');
  }
  preview.textContent = previewText(content);
  preview.style.display = content ? '' : 'none';
}

function renumberLabels() {
  document.querySelectorAll('.box').forEach((box, idx) => {
    box.querySelector('.label').textContent = makeLabel(idx);
    refreshBoxDisplay(box);
  });
}

function updateInsertButtons() {
  const autoSubmit = state.settings && state.settings.autoSubmit;
  document.querySelectorAll('.insert-btn').forEach(btn => {
    btn.classList.toggle('with-send', autoSubmit);
    btn.innerHTML = autoSubmit ? '插入 <span class="send-mark">↵</span>' : '插入';
    btn.title = autoSubmit ? '插入並自動送出 (Enter)' : '完全取代網頁輸入框內容';
  });
  document.querySelectorAll('.variants-num').forEach(btn => {
    btn.classList.toggle('with-send', autoSubmit);
  });
  document.querySelectorAll('.variant-insert').forEach(btn => {
    btn.classList.toggle('with-send', autoSubmit);
  });
}

function ensureVariantsRow(box) {
  let row = box.querySelector('.variants-row');
  if (!row) {
    row = document.createElement('div');
    row.className = 'variants-row';
    box.querySelector('.card-head').insertAdjacentElement('afterend', row);
  }
  return row;
}

function renderVariantsRow(box, variants) {
  const existing = box.querySelector('.variants-row');
  if (!variants || !variants.length) {
    if (existing) existing.remove();
    return;
  }
  const row = ensureVariantsRow(box);
  row.innerHTML = '';
  const id = box.dataset.id;
  let activeIdx = getActiveVariantIdx(box);
  // 若 activeIdx 落在空變體 → 試著移到第一個有內容的
  if (!(variants[activeIdx] || '').trim()) {
    const firstContent = variants.findIndex(v => v && v.trim());
    if (firstContent >= 0) {
      activeIdx = firstContent;
      if (state.boxes[id]) state.boxes[id].activeIdx = activeIdx;
    }
  }
  variants.forEach((content, idx) => {
    const n = idx + 1;
    const hasContent = content && content.trim();
    const btn = document.createElement('button');
    let cls = 'variants-num';
    if (!hasContent) cls += ' empty';
    if (idx === activeIdx) cls += ' active';
    btn.className = cls;
    btn.textContent = n;
    btn.dataset.n = n;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      // 任何模式：點任一數字 = 設為 active (只有一個會亮起)
      setActiveVariant(box, n);
      // 收合模式：額外觸發插入
      if (!box.classList.contains('expanded')) {
        handleVariantsInsert(box, n);
      }
    });
    btn.title = hasContent
      ? `第 ${n} 個變體 (${content.length} 字)\n編輯模式關閉 = 點按插入；開啟 = 點按切換編輯目標`
      : `第 ${n} 個變體是空的 (先按上方「編輯」按鈕填內容)`;
    row.appendChild(btn);
  });
  updateInsertButtons();
}

// 取得目前 active 變體 index (0-based)
function getActiveVariantIdx(box) {
  const id = box.dataset.id;
  const data = state.boxes[id];
  if (data && typeof data.activeIdx === 'number') {
    const max = Array.isArray(data.variants) ? data.variants.length - 1 : 0;
    return Math.max(0, Math.min(max, data.activeIdx));
  }
  return 0;
}

// 切換 active 變體（持久化到 storage）
function setActiveVariant(box, n) {
  const id = box.dataset.id;
  const data = state.boxes[id];
  if (!data || !Array.isArray(data.variants)) return;
  const idx = Math.max(0, Math.min(data.variants.length - 1, n - 1));

  // 持久化
  data.activeIdx = idx;
  saveBox(id);

  // 更新數字按鈕的 active 狀態 (確保只有一個 .active)
  box.querySelectorAll('.variants-row .variants-num').forEach((btn, i) => {
    btn.classList.toggle('active', i === idx);
  });

  // 更新編輯標籤
  const labelStrong = box.querySelector('.variant-editor-label .active-n');
  if (labelStrong) labelStrong.textContent = (idx + 1);

  // 更新編輯 textarea 內容 (僅當展開時 focus)
  const ta = box.querySelector('.variant-editor');
  if (ta) {
    ta.value = data.variants[idx] || '';
    ta.placeholder = '變體 ' + (idx + 1) + ' 的內容';
    if (box.classList.contains('expanded')) {
      setTimeout(() => {
        try { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) {}
      }, 0);
    }
  }

  updateBoxCount(box);
}

// 統一字數計算（normal 跟 variants 共用）
function updateBoxCount(box) {
  const id = box.dataset.id;
  const data = state.boxes[id];
  const count = box.querySelector('.body-foot .count');
  if (!count) return;
  let text = '';
  if (data && Array.isArray(data.variants) && data.variants.length) {
    const idx = getActiveVariantIdx(box);
    text = data.variants[idx] || '';
  } else if (data) {
    text = data.value || '';
  }
  count.textContent = text.length + ' 字';
}

// 變體框的「編輯/儲存」按鈕文字：展開中=「儲存」，收合=「編輯」
function updateEditToggleLabel(box) {
  const btn = box.querySelector('.edit-toggle');
  if (!btn) return;
  const expanded = box.classList.contains('expanded');
  btn.textContent = expanded ? '完成' : '編輯';
  btn.title = expanded ? '完成編輯並收合 (內容已自動儲存)' : '展開編輯';
}

function applyVariantsUI(box, variants) {
  const countWrap = box.querySelector('.variants-count-wrap');
  const countInput = box.querySelector('.variants-count-input');
  const hint = box.querySelector('.variants-hint');
  const toggle = box.querySelector('.variants-toggle');
  const normalTa = box.querySelector('.normal-text');
  const variantTa = box.querySelector('.variant-editor');
  const editorLabel = box.querySelector('.variant-editor-label');
  const insertBtn = box.querySelector('.variant-insert');

  const enabled = Array.isArray(variants) && variants.length > 0;

  if (enabled) {
    box.classList.add('variants');
    toggle.checked = true;
    countWrap.hidden = false;
    hint.hidden = false;
    countInput.value = variants.length;
    normalTa.hidden = true;
    variantTa.hidden = false;
    editorLabel.hidden = false;
    insertBtn.hidden = false;

    // 確保 activeIdx 在範圍內 (從 state 讀取)
    const id = box.dataset.id;
    let active = (state.boxes[id] && typeof state.boxes[id].activeIdx === 'number')
      ? state.boxes[id].activeIdx : 0;
    if (active < 0 || active >= variants.length) active = 0;
    if (state.boxes[id]) state.boxes[id].activeIdx = active;

    renderVariantsRow(box, variants);
    // 套用 active 變體到 textarea
    variantTa.value = variants[active] || '';
    variantTa.placeholder = '變體 ' + (active + 1) + ' 的內容';
    const labelStrong = editorLabel.querySelector('.active-n');
    if (labelStrong) labelStrong.textContent = (active + 1);
  } else {
    box.classList.remove('variants');
    toggle.checked = false;
    countWrap.hidden = true;
    hint.hidden = true;
    normalTa.hidden = false;
    variantTa.hidden = true;
    editorLabel.hidden = true;
    insertBtn.hidden = true;
    renderVariantsRow(box, null);
  }
  updateBoxCount(box);
  updateInsertButtons();
  updateEditToggleLabel(box);
}

async function handleVariantsInsert(box, n) {
  const id = box.dataset.id;
  const data = state.boxes[id];
  if (!data || !Array.isArray(data.variants)) {
    toast('資料異常：找不到此框的內容', true);
    return;
  }
  const text = data.variants[n - 1];
  if (!text || !text.trim()) {
    toast(`第 ${n} 個變體是空的 (按上方「編輯」填內容)`, true);
    return;
  }
  const autoSubmit = !!(state.settings && state.settings.autoSubmit);
  const result = await insertIntoActiveTab(text, autoSubmit);
  if (!result.ok) {
    if (result.error === 'no_target') toast('找不到輸入框，請先點一下網頁要插入的位置', true);
    else if (result.error === 'no_script') toast('此頁面不支援插入', true);
    else toast('插入失敗：' + (result.error || ''), true);
  }
}

function renderTabs() {
  const tabBar = document.getElementById('tabs');
  tabBar.innerHTML = '';
  state.tabs.forEach((tab, idx) => {
    const el = document.createElement('div');
    el.className = 'tab' + (idx === state.activeIdx ? ' active' : '');
    const nameSpan = document.createElement('span');
    nameSpan.textContent = tab.name;
    const xSpan = document.createElement('span');
    xSpan.className = 'x';
    xSpan.title = '刪除頁籤';
    xSpan.textContent = '×';
    el.appendChild(nameSpan);
    el.appendChild(xSpan);
    el.addEventListener('click', (e) => {
      if (e.target.classList.contains('x')) return;
      switchTab(idx);
    });
    el.addEventListener('dblclick', () => renameTab(idx));
    xSpan.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteTab(idx);
    });
    tabBar.appendChild(el);
  });
  const addBtn = document.createElement('button');
  addBtn.className = 'tab-add';
  addBtn.textContent = '＋';
  addBtn.title = '新增頁籤';
  addBtn.addEventListener('click', addTab);
  tabBar.appendChild(addBtn);
}

function renderBoxes() {
  const grid = document.getElementById('grid');
  grid.innerHTML = '';
  document.getElementById('search').value = '';
  const tab = state.tabs[state.activeIdx];
  if (!tab || !tab.boxIds || tab.boxIds.length === 0) {
    showEmptyState();
    return;
  }
  tab.boxIds.forEach(id => {
    const data = state.boxes[id] || { title: '', value: '', expanded: false };
    addBoxToDom(id, data.value, data.title, data.expanded);
  });
  updateInsertButtons();
}

function showEmptyState() {
  const grid = document.getElementById('grid');
  grid.innerHTML = '';
  const empty = document.createElement('div');
  empty.className = 'empty-state';
  empty.innerHTML = '<div class="big">✏︎</div><div>這個頁籤還沒有框</div><div class="sub">點上方「＋ 新增」開始</div>';
  grid.appendChild(empty);
}

function addBoxToDom(id, value, title, expanded) {
  const empty = document.querySelector('.empty-state');
  if (empty) empty.remove();

  // 一次性遷移：舊資料 series:{from,to} → variants:[]
  const data = state.boxes[id];
  if (data && data.series && !data.variants) {
    const from = parseInt(data.series.from) || 1;
    const to = parseInt(data.series.to) || from;
    const template = data.value || '';
    const arr = [];
    for (let n = from; n <= to; n++) {
      arr.push(template.replace(/\{N\}/g, n));
    }
    data.variants = arr;
    delete data.series;
    flushBox(id); // 立即存
  }

  const grid = document.getElementById('grid');
  const i = grid.querySelectorAll('.box').length;
  const lab = makeLabel(i);
  const box = document.createElement('div');
  box.className = 'box' + (expanded ? ' expanded' : '');
  box.dataset.id = id;
  box.innerHTML = `
    <div class="card-head">
      <span class="drag-handle" title="拖曳排序">⋮⋮</span>
      <span class="label"></span>
      <div class="head-text">
        <div class="title-display"></div>
        <div class="preview"></div>
      </div>
      <button class="insert-btn">插入</button>
      <button class="edit-toggle" title="切換編輯模式">編輯</button>
      <span class="chevron">▾</span>
    </div>
    <div class="card-body">
      <input class="title-input" type="text" placeholder="主題 (方便辨識)">
      <div class="variants-controls">
        <label><input class="variants-toggle" type="checkbox"> 🔢 數字系列</label>
        <div class="variants-count-wrap" hidden>
          數量: <input class="variants-count-input" type="number" min="1" max="99" value="5">
        </div>
      </div>
      <div class="variants-hint" hidden>展開時點上方數字 = 切換編輯哪一個；收合時點數字 = 插入</div>
      <div class="variant-editor-label" hidden>編輯第 <strong class="active-n">1</strong> 個變體</div>
      <textarea class="normal-text" placeholder="貼上或輸入文字內容…"></textarea>
      <textarea class="variant-editor" placeholder="變體內容…" hidden></textarea>
      <div class="body-foot">
        <span class="count">0 字</span>
        <div class="btns">
          <button class="variant-insert" hidden title="插入目前編輯的變體">插入</button>
          <button class="copy"  title="複製內容">複製</button>
          <button class="clear" title="清空內容">清空</button>
          <button class="del"   title="刪除整個框">刪除</button>
        </div>
      </div>
    </div>
  `;
  box.querySelector('.label').textContent = lab;
  const ta = box.querySelector('.normal-text');
  const titleInput = box.querySelector('.title-input');
  const count = box.querySelector('.count');
  if (value) ta.value = value;
  if (title) titleInput.value = title;

  const updateCount = () => { count.textContent = ta.value.length + ' 字'; };
  updateCount();
  refreshBoxDisplay(box);

  // === 變體模式初始化 ===
  applyVariantsUI(box, (state.boxes[id] && state.boxes[id].variants) || null);

  const variantsToggle = box.querySelector('.variants-toggle');
  const variantsCountInput = box.querySelector('.variants-count-input');

  variantsToggle.addEventListener('change', () => {
    state.boxes[id] = state.boxes[id] || { title: '', value: '', expanded: false };
    if (variantsToggle.checked) {
      // OFF → ON: 用目前 value 當第一個變體，補 4 個空的
      if (!Array.isArray(state.boxes[id].variants) || !state.boxes[id].variants.length) {
        const initial = state.boxes[id].value || '';
        state.boxes[id].variants = [initial, '', '', '', ''];
      }
    } else {
      // ON → OFF: 有內容要先問
      const arr = state.boxes[id].variants || [];
      const hasContent = arr.some(v => v && v.trim());
      if (hasContent && !confirm('關閉「數字系列」會刪除所有變體內容，確定?')) {
        variantsToggle.checked = true;
        return;
      }
      delete state.boxes[id].variants;
    }
    applyVariantsUI(box, state.boxes[id].variants || null);
    saveBox(id);
  });

  variantsCountInput.addEventListener('change', () => {
    if (!state.boxes[id] || !Array.isArray(state.boxes[id].variants)) return;
    let newCount = parseInt(variantsCountInput.value) || 1;
    newCount = Math.max(1, Math.min(99, newCount));
    variantsCountInput.value = newCount;
    const current = state.boxes[id].variants;
    if (newCount === current.length) return;
    if (newCount < current.length) {
      const removing = current.slice(newCount);
      const hasContent = removing.some(v => v && v.trim());
      if (hasContent && !confirm(`要移除第 ${newCount + 1} 到第 ${current.length} 個變體? 有內容會一起消失`)) {
        variantsCountInput.value = current.length;
        return;
      }
      state.boxes[id].variants = current.slice(0, newCount);
    } else {
      while (state.boxes[id].variants.length < newCount) {
        state.boxes[id].variants.push('');
      }
    }
    applyVariantsUI(box, state.boxes[id].variants);
    saveBox(id);
  });

  ta.addEventListener('input', () => {
    state.boxes[id] = state.boxes[id] || { title: '', value: '', expanded: false };
    state.boxes[id].value = ta.value;
    updateCount();
    refreshBoxDisplay(box);
    saveBox(id);
  });
  titleInput.addEventListener('input', () => {
    state.boxes[id] = state.boxes[id] || { title: '', value: '', expanded: false };
    state.boxes[id].title = titleInput.value;
    refreshBoxDisplay(box);
    saveBox(id);
  });

  // === 變體編輯 textarea ===
  const variantTa = box.querySelector('.variant-editor');
  variantTa.addEventListener('input', () => {
    const data = state.boxes[id];
    if (!data || !Array.isArray(data.variants)) return;
    const idx = getActiveVariantIdx(box);
    data.variants[idx] = variantTa.value;
    updateBoxCount(box);
    // 更新數字按鈕的「空/有內容」狀態
    const btn = box.querySelector(`.variants-row .variants-num[data-n="${idx + 1}"]`);
    if (btn) {
      const trimmed = variantTa.value.trim();
      btn.classList.toggle('empty', !trimmed);
      btn.title = trimmed
        ? `第 ${idx + 1} 個變體 (${variantTa.value.length} 字)`
        : `第 ${idx + 1} 個變體是空的`;
    }
    saveBox(id);
  });

  const curLabel = () => box.querySelector('.label').textContent;
  const boxName = () => titleInput.value.trim() || ('框 ' + curLabel());

  box.querySelector('.card-head').addEventListener('click', (e) => {
    if (e.target.closest('.insert-btn')) return;
    if (e.target.closest('.drag-handle')) return;
    if (e.target.closest('.edit-toggle')) return;
    // 變體框：只能透過「編輯」按鈕進入編輯模式
    if (box.classList.contains('variants')) return;
    box.classList.toggle('expanded');
    state.boxes[id] = state.boxes[id] || { title: '', value: '', expanded: false };
    state.boxes[id].expanded = box.classList.contains('expanded');
    saveBox(id);
  });

  // 「編輯 ↔ 儲存」開關 (僅變體框)：展開=編輯中(按鈕顯示「儲存」)，點儲存=收合
  box.querySelector('.edit-toggle').addEventListener('click', (e) => {
    e.stopPropagation();
    box.classList.toggle('expanded');
    state.boxes[id] = state.boxes[id] || { title: '', value: '', expanded: false };
    state.boxes[id].expanded = box.classList.contains('expanded');
    updateEditToggleLabel(box);
    saveBox(id);
  });

  // 拖曳
  const handle = box.querySelector('.drag-handle');
  handle.addEventListener('mousedown', () => { box.draggable = true; });
  box.addEventListener('mouseup', () => { box.draggable = false; });
  box.addEventListener('dragstart', (e) => {
    draggedBox = box;
    box.classList.add('dragging');
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ''); } catch (err) {}
  });
  box.addEventListener('dragend', () => {
    box.classList.remove('dragging');
    box.draggable = false;
    draggedBox = null;
    document.querySelectorAll('.box.drop-above, .box.drop-below').forEach(b => {
      b.classList.remove('drop-above', 'drop-below');
    });
  });

  // 插入
  box.querySelector('.insert-btn').addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!ta.value) { toast('框是空的', true); return; }
    const autoSubmit = !!(state.settings && state.settings.autoSubmit);
    const result = await insertIntoActiveTab(ta.value, autoSubmit);
    if (result.ok) {
      // 成功不顯示提示
    } else if (result.error === 'no_target') {
      toast('找不到輸入框，請先點一下網頁要插入的位置', true);
    } else if (result.error === 'no_script') {
      toast('此頁面不支援插入', true);
    } else {
      toast('插入失敗：' + (result.error || ''), true);
    }
  });

  // 變體模式的「插入」按鈕（textarea 下方）
  box.querySelector('.variant-insert').addEventListener('click', async () => {
    const idx = getActiveVariantIdx(box);
    await handleVariantsInsert(box, idx + 1);
  });

  // 取得「當下作用中」的內容（normal 或 variants 的 active）
  function currentText() {
    const data = state.boxes[id];
    if (data && Array.isArray(data.variants) && data.variants.length) {
      return data.variants[getActiveVariantIdx(box)] || '';
    }
    return ta.value;
  }
  function setCurrentText(newText) {
    const data = state.boxes[id];
    if (data && Array.isArray(data.variants) && data.variants.length) {
      const idx = getActiveVariantIdx(box);
      data.variants[idx] = newText;
      variantTa.value = newText;
      updateBoxCount(box);
      // 更新該數字按鈕外觀
      const btn = box.querySelector(`.variants-row .variants-num[data-n="${idx + 1}"]`);
      if (btn) {
        const trimmed = newText.trim();
        btn.classList.toggle('empty', !trimmed);
      }
    } else {
      ta.value = newText;
      state.boxes[id] = state.boxes[id] || {};
      state.boxes[id].value = newText;
      updateCount();
      refreshBoxDisplay(box);
    }
  }

  // 複製：複製當下的內容（normal 或 active variant）
  box.querySelector('.copy').addEventListener('click', async () => {
    const text = currentText();
    if (!text) { toast('內容是空的', true); return; }
    try {
      await navigator.clipboard.writeText(text);
      toast('已複製');
    } catch (e) {
      toast('複製失敗', true);
    }
  });

  // 清空：清空當下的內容
  box.querySelector('.clear').addEventListener('click', () => {
    const text = currentText();
    if (text && !confirm('清空目前內容?')) return;
    setCurrentText('');
    flushBox(id);
  });

  // 刪除
  box.querySelector('.del').addEventListener('click', () => {
    if (!confirm('確定刪除「' + boxName() + '」整個框?')) return;
    const ids = state.tabs[state.activeIdx].boxIds;
    const idx = ids.indexOf(id);
    if (idx >= 0) ids.splice(idx, 1);
    delete state.boxes[id];
    box.remove();
    renumberLabels();
    deleteBoxStorage(id);
    flushMeta();
    toast('已刪除');
    if (!document.querySelectorAll('.box').length) showEmptyState();
  });

  grid.appendChild(box);
  return box;
}

async function insertIntoActiveTab(text, autoSubmit) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) return { ok: false, error: 'no_tab' };
    if (tab.url && /^(chrome|edge|about|chrome-extension):/i.test(tab.url)) {
      return { ok: false, error: 'no_script' };
    }
    try {
      await chrome.tabs.sendMessage(tab.id, { action: 'ping' });
    } catch (e) {
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      } catch (e2) {
        return { ok: false, error: 'no_script' };
      }
    }
    let resp;
    try {
      resp = await chrome.tabs.sendMessage(tab.id, { action: 'insert', text, autoSubmit });
    } catch (e) {
      return { ok: false, error: 'no_target' };
    }
    if (!resp) return { ok: false, error: 'no_target' };
    return resp;
  } catch (e) {
    return { ok: false, error: e.message || 'unknown' };
  }
}

function setupGridDragDrop() {
  const grid = document.getElementById('grid');
  grid.addEventListener('dragover', (e) => {
    if (!draggedBox) return;
    const target = e.target.closest('.box');
    if (!target || target === draggedBox) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = target.getBoundingClientRect();
    const above = e.clientY < rect.top + rect.height / 2;
    document.querySelectorAll('.box.drop-above, .box.drop-below').forEach(b => {
      if (b !== target) b.classList.remove('drop-above', 'drop-below');
    });
    target.classList.toggle('drop-above', above);
    target.classList.toggle('drop-below', !above);
  });
  grid.addEventListener('dragleave', (e) => {
    if (e.target === grid) {
      document.querySelectorAll('.box.drop-above, .box.drop-below').forEach(b => {
        b.classList.remove('drop-above', 'drop-below');
      });
    }
  });
  grid.addEventListener('drop', (e) => {
    if (!draggedBox) return;
    const target = e.target.closest('.box');
    if (!target || target === draggedBox) return;
    e.preventDefault();
    const rect = target.getBoundingClientRect();
    const above = e.clientY < rect.top + rect.height / 2;
    if (above) grid.insertBefore(draggedBox, target);
    else grid.insertBefore(draggedBox, target.nextSibling);
    document.querySelectorAll('.box.drop-above, .box.drop-below').forEach(b => {
      b.classList.remove('drop-above', 'drop-below');
    });
    // 依照新 DOM 順序更新 boxIds
    const newOrder = [];
    document.querySelectorAll('.box').forEach(b => {
      if (b.dataset.id) newOrder.push(b.dataset.id);
    });
    state.tabs[state.activeIdx].boxIds = newOrder;
    renumberLabels();
    flushMeta();
    toast('已重新排序');
  });
}

function addBoxToActive() {
  const id = newBoxId();
  state.boxes[id] = { title: '', value: '', expanded: true };
  state.tabs[state.activeIdx].boxIds.push(id);
  const boxEl = addBoxToDom(id, '', '', true);
  updateInsertButtons();
  boxEl.querySelector('.title-input').focus();
  flushBox(id);
  flushMeta();
}

function collapseAllBoxes() {
  let count = 0;
  document.querySelectorAll('.box.expanded').forEach(box => {
    box.classList.remove('expanded');
    const id = box.dataset.id;
    if (id && state.boxes[id]) {
      state.boxes[id].expanded = false;
      saveBox(id);
    }
    count++;
  });
  if (count > 0) toast('已收合 ' + count + ' 個框');
  else toast('沒有展開的框');
}

function filterBoxes() {
  const q = document.getElementById('search').value.trim().toLowerCase();
  document.querySelectorAll('.box').forEach(box => {
    if (!q) { box.style.display = ''; return; }
    const title = box.querySelector('.title-input').value.toLowerCase();
    const content = box.querySelector('textarea').value.toLowerCase();
    box.style.display = (title.includes(q) || content.includes(q)) ? '' : 'none';
  });
}

function switchTab(idx) {
  if (idx === state.activeIdx) return;
  state.activeIdx = idx;
  renderTabs();
  renderBoxes();
  saveMeta();
}

function addTab() {
  const name = prompt('新頁籤名稱:', '新頁籤');
  if (!name) return;
  state.tabs.push({ name: name.trim(), boxIds: [] });
  state.activeIdx = state.tabs.length - 1;
  renderTabs();
  renderBoxes();
  flushMeta();
}

function renameTab(idx) {
  const newName = prompt('修改頁籤名稱:', state.tabs[idx].name);
  if (!newName) return;
  state.tabs[idx].name = newName.trim();
  renderTabs();
  flushMeta();
}

function deleteTab(idx) {
  if (state.tabs.length === 1) {
    toast('至少要保留一個頁籤', true);
    return;
  }
  if (!confirm('確定刪除頁籤「' + state.tabs[idx].name + '」? 所有內容都會消失')) return;
  // 刪掉此頁籤所有框的儲存
  const tabToDelete = state.tabs[idx];
  for (const boxId of (tabToDelete.boxIds || [])) {
    delete state.boxes[boxId];
    deleteBoxStorage(boxId);
  }
  state.tabs.splice(idx, 1);
  if (state.activeIdx >= state.tabs.length) state.activeIdx = state.tabs.length - 1;
  else if (state.activeIdx > idx) state.activeIdx--;
  renderTabs();
  renderBoxes();
  flushMeta();
}

// === 匯出/匯入 (用舊格式以保持與 HTML 版相容) ===
function exportData() {
  const portable = {
    activeIdx: state.activeIdx,
    tabs: state.tabs.map(tab => ({
      name: tab.name,
      boxes: (tab.boxIds || []).map(id => {
        const b = state.boxes[id] || {};
        const out = { title: b.title || '', value: b.value || '', expanded: !!b.expanded };
        if (Array.isArray(b.variants) && b.variants.length) out.variants = b.variants.slice();
        return out;
      })
    })),
    settings: state.settings
  };
  const blob = new Blob([JSON.stringify(portable, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const date = new Date().toISOString().slice(0,10);
  a.href = url;
  a.download = `文字暫存_${date}.json`;
  a.click();
  URL.revokeObjectURL(url);
  toast('已下載備份');
}

function importData() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data.tabs || !Array.isArray(data.tabs)) throw new Error('格式錯誤');
      if (!confirm('匯入後會覆蓋目前所有同步內容，確定?')) return;

      // 清空 sync 然後重新移轉
      await chrome.storage.sync.clear();
      await migrateFromOldLocal(data);

      // 重新載入
      state.boxes = {};
      await loadAll();
      document.getElementById('auto-submit').checked = !!state.settings.autoSubmit;
      renderTabs();
      renderBoxes();
      toast('已匯入');
    } catch (e) {
      alert('匯入失敗: ' + e.message);
    }
  };
  input.click();
}

init();
