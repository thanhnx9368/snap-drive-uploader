const { app, BrowserWindow, ipcMain, dialog, shell, Notification, clipboard, powerSaveBlocker, Tray, Menu, nativeImage, nativeTheme, protocol, net, safeStorage } = require('electron');
const { pathToFileURL } = require('url');
const path = require('path');
const fs = require('fs');
const { execFile, spawn } = require('child_process');
const os = require('os');
const { Uploader, UploadLog, TEXT_LOG_DIR } = require('./uploader');
const { resolveTarget, driveFs, toRclone } = require('./drive-target');
const { folderShootDate } = require('./exif');
const { RcloneRC, isAuth, isRateLimit, friendly } = require('./rclone-rc');
const { RcloneAuth, hasToken } = require('./rclone-auth');
const { DriveApi } = require('./drive-api');
const downloads = require('./downloads');
const photoFilter = require('./photo-filter');
const { DriveFilter } = require('./drive-filter');
const { previewReplace, moveOrphans, ensureFinalFolder, previewFinal, OLD_DIR } = require('./replace');
const { Telegram } = require('./telegram');
const { Notifier, mergePrefs } = require('./telegram-notify');
const crypto = require('crypto');

// Fix PATH for macOS .app bundles (Homebrew paths not inherited)
const EXTRA_PATHS = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/homebrew/sbin', '/usr/local/sbin'];
const shellEnv = {
  ...process.env,
  PATH: [...EXTRA_PATHS, process.env.PATH].join(':'),
};

const FOLDER_ID_RE = /^[A-Za-z0-9_-]{10,}$/;
const PHOTOS_REMOTE = 'gphotos';

// ─── Một tiến trình rclone rcd dùng chung cho cả app ─────
// Chỉ lo phần tải lên + duyệt Drive; tải về thì gọi thẳng Google (drive-download.js)
const rc = new RcloneRC({
  env: shellEnv,
  flags: ['--drive-chunk-size=32M', '--retries=1', '--low-level-retries=15'],
});
const auth = new RcloneAuth({ env: shellEnv });
const driveApi = new DriveApi(rc);
const driveFilter = new DriveFilter(driveApi);
let filterBusy = false; // đang lọc (chép hoặc tải từ Drive)

let mainWindow = null;
let uploader = null;
let currentConfig = null;
let lastStats = null;
let lastDone = null;
let sleepTimer = null;
let powerBlockId = null;
let forceQuit = false;
let tray = null;
let currentHistoryId = null;
let finalParentHistoryId = null;

// ─── Settings & history (userData/settings.json) ─────────
const SETTINGS_KEYS = ['theme', 'dismissedResume', 'guideSeen', 'viewMode', 'monthFolders', 'currentMonthId', 'driveRootId', 'driveRootName', 'byMonth', 'destMode', 'lastDriveLink', 'lastFolder', 'options', 'logOpen', 'target', 'browsePath', 'browseZoom', 'dlDest', 'speed', 'filterFolder', 'filterKind', 'filterSub', 'filterMode', 'filterResize', 'filterSource', 'filterLink', 'filterDest', 'filterZoom'];
const MAX_HISTORY = 30;
let settings = null;

function settingsPath() { return path.join(app.getPath('userData'), 'settings.json'); }

function loadSettings() {
  if (settings) return settings;
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath(), 'utf-8'));
  } catch {
    // File hỏng: giữ lại một bản để cứu, không ghi đè mất danh sách thư mục tháng
    try { if (fs.existsSync(settingsPath())) fs.copyFileSync(settingsPath(), settingsPath() + '.hong'); } catch { /* skip */ }
    settings = {};
  }
  if (!settings || typeof settings !== 'object') settings = {};
  if (!Array.isArray(settings.history)) settings.history = [];
  // Buổi nào còn "đang chạy" từ lần mở trước (app bị tắt ngang) → đánh dấu đã dừng
  for (const h of settings.history) if (!h.endedAt) h.endedAt = h.startedAt;
  return settings;
}

function saveSettings() {
  try {
    const tmp = settingsPath() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf-8');
    fs.renameSync(tmp, settingsPath());
  } catch { /* skip */ }
}

function updateHistory(patch, persist = false) {
  if (finalParentHistoryId) {
    const h = loadSettings().history.find((x) => x.id === finalParentHistoryId);
    if (h) h.final = { ...(h.final || {}), ...patch };
    if (persist) { saveSettings(); send('history-update', settings.history); }
    return;
  }
  if (!currentHistoryId) return;
  const h = loadSettings().history.find((x) => x.id === currentHistoryId);
  if (h) Object.assign(h, patch);
  if (persist) { saveSettings(); send('history-update', settings.history); }
}

// ─── Tray (thanh menu macOS) ─────────────────────────────
function showWindow() {
  if (mainWindow) { mainWindow.show(); mainWindow.focus(); } else createWindow();
}

function updateTray(stats) {
  if (!stats || stats.phase === 'stopped') {
    if (tray) { tray.destroy(); tray = null; }
    return;
  }
  if (!tray) {
    tray = new Tray(nativeImage.createEmpty());
    tray.setToolTip('Snappy Drive');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Mở Snappy Drive', click: showWindow },
      { type: 'separator' },
      { label: 'Thoát', click: () => app.quit() },
    ]));
  }
  const n = `${stats.cumulativeUploaded}/${stats.target || stats.total}`;
  const icon = { done: '✓', paused: '⏸', verifying: '🔎', stopping: '⏹' }[stats.phase];
  tray.setTitle(icon ? `☁️ ${icon} ${n}` : `☁️ ${n}`);
}

// Cho phép chạy thử với thư mục dữ liệu riêng (không đụng cài đặt thật)
if (process.env.SNAPPY_USER_DATA) app.setPath('userData', process.env.SNAPPY_USER_DATA);
rc.pidFile = path.join(app.getPath('userData'), 'rclone.pid');

// ─── Thumbnail & xem trước ảnh: snappy://thumb?p=...&s=256, snappy://photo?p=... ──
protocol.registerSchemesAsPrivileged([
  { scheme: 'snappy', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

const allowedFolders = new Set(); // chỉ phục vụ ảnh trong folder người dùng đã chọn
const thumbCache = new Map();
const MAX_THUMBS = 800;
const BROWSER_IMAGE = /\.(jpe?g|png|gif|webp|avif)$/i;

function isAllowedFile(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return false;
  return allowedFolders.has(path.dirname(path.resolve(p)));
}

async function makeThumb(p, size) {
  const st = fs.statSync(p);
  const key = `${p}|${st.mtimeMs}|${size}`;
  if (thumbCache.has(key)) return thumbCache.get(key);
  const img = await nativeImage.createThumbnailFromPath(p, { width: size, height: size });
  const buf = img.toJPEG(82);
  thumbCache.set(key, buf);
  if (thumbCache.size > MAX_THUMBS) thumbCache.delete(thumbCache.keys().next().value);
  return buf;
}

// Ảnh nhỏ của file trên Drive (chỉ những file vừa liệt kê khi lọc theo link)
async function driveThumb(id) {
  const link = driveFilter.thumbs.get(id);
  if (!link || !/^https:\/\/[a-z0-9.-]+\.(googleusercontent|google)\.com\//.test(link)) return new Response('not found', { status: 404 });
  const key = `drive|${id}`;
  if (thumbCache.has(key)) return new Response(thumbCache.get(key), { headers: { 'content-type': 'image/jpeg' } });
  const token = await driveApi.token();
  const res = await net.fetch(link.replace(/=s\d+$/, '=s256'), { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return new Response('no thumb', { status: 404 });
  const buf = Buffer.from(await res.arrayBuffer());
  thumbCache.set(key, buf);
  if (thumbCache.size > MAX_THUMBS) thumbCache.delete(thumbCache.keys().next().value);
  return new Response(buf, { headers: { 'content-type': res.headers.get('content-type') || 'image/jpeg', 'cache-control': 'max-age=3600' } });
}

function registerImageProtocol() {
  protocol.handle('snappy', async (req) => {
    try {
      const u = new URL(req.url);
      if (u.hostname === 'dthumb') return driveThumb(u.searchParams.get('id'));
      const p = u.searchParams.get('p');
      if (!isAllowedFile(p) || !fs.existsSync(p)) return new Response('not found', { status: 404 });
      if (u.hostname === 'photo' && BROWSER_IMAGE.test(p)) return net.fetch(pathToFileURL(p).toString());
      const size = u.hostname === 'photo' ? 2000 : Math.min(1024, Math.max(64, parseInt(u.searchParams.get('s'), 10) || 256));
      let buf = null;
      try { buf = await makeThumb(p, size); } catch { /* QuickLook không đọc được */ }
      if (!buf || !buf.length) {
        // Không tạo được thumbnail (VD ngoài macOS) → trả thẳng ảnh gốc nếu trình duyệt đọc được
        if (BROWSER_IMAGE.test(p)) return net.fetch(pathToFileURL(p).toString());
        return new Response('no thumb', { status: 404 });
      }
      return new Response(buf, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'max-age=86400' } });
    } catch {
      return new Response('error', { status: 404 });
    }
  });
}

// ─── Single instance ─────────────────────────────────────
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
  });
}

// ─── Window ──────────────────────────────────────────────
const APP_ICON = path.join(__dirname, 'assets', 'icon.png');

function createWindow() {
  // Khi chạy bằng npm start, Dock hiện icon Electron mặc định → đổi sang logo Snappy
  if (!app.isPackaged && app.dock) { try { app.dock.setIcon(APP_ICON); } catch { /* skip */ } }
  mainWindow = new BrowserWindow({
    icon: APP_ICON,
    width: 1320,
    height: 860,
    minWidth: 1040,
    minHeight: 660,
    title: 'Snappy Drive',
    titleBarStyle: 'hiddenInset',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#161618' : '#f5f5f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.loadFile('index.html');
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(() => {
  if (!gotLock) return;
  applyTheme();
  buildMenu();
  registerImageProtocol();
  createWindow();
  initTelegram();
  setTimeout(() => downloads.resumeInterrupted(), 4000); // tải tiếp các lượt đang dở lúc tắt app
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

app.on('will-quit', () => { auth.cancel(); rc.stop(); if (tg) tg.stop(); });
// Bị tắt bằng tín hiệu (tắt máy, kill…): ghi nốt log rồi dọn rclone nền, không để sót tiến trình
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    try { if (uploader) uploader.cancel(); downloads.shutdown(); auth.cancel(); } catch { /* vẫn phải thoát */ }
    rc.stop();
    app.exit(0);
  });
}
process.on('exit', () => rc.stop());

// ─── Sáng / tối ──────────────────────────────────────────
function applyTheme() {
  const t = loadSettings().theme;
  nativeTheme.themeSource = t === 'dark' || t === 'system' ? t : 'light'; // mặc định sáng
}

// ─── Thanh menu tiếng Việt ───────────────────────────────
function buildMenu() {
  const to = (page) => () => { showWindow(); send('menu-go', page); };
  const nav = (label, page, accelerator) => ({ label, accelerator, click: to(page) });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Snappy Drive', submenu: [
      { role: 'about', label: 'Giới thiệu Snappy Drive' }, { type: 'separator' },
      nav('Cài đặt…', 'settings', 'CmdOrCtrl+,'), { type: 'separator' },
      { role: 'hide', label: 'Ẩn Snappy Drive' }, { role: 'hideOthers', label: 'Ẩn các app khác' }, { role: 'unhide', label: 'Hiện tất cả' }, { type: 'separator' },
      { role: 'quit', label: 'Thoát Snappy Drive' },
    ] },
    { label: 'Tệp', submenu: [nav('Chọn thư mục ảnh…', 'open-folder', 'CmdOrCtrl+O'), { type: 'separator' }, { role: 'close', label: 'Đóng cửa sổ' }] },
    { label: 'Sửa', submenu: [
      { role: 'undo', label: 'Hoàn tác' }, { role: 'redo', label: 'Làm lại' }, { type: 'separator' },
      { role: 'cut', label: 'Cắt' }, { role: 'copy', label: 'Sao chép' }, { role: 'paste', label: 'Dán' }, { role: 'selectAll', label: 'Chọn tất cả' },
    ] },
    { label: 'Đi tới', submenu: [
      { label: 'Làm mới trang này', accelerator: 'CmdOrCtrl+R', click: () => send('menu-go', 'refresh') }, { type: 'separator' },
      nav('Tải ảnh lên', 'upload', 'CmdOrCtrl+1'), nav('Tải ảnh về', 'download', 'CmdOrCtrl+2'), nav('Lọc ảnh khách chọn', 'filter', 'CmdOrCtrl+6'),
      nav('Buổi đã tải lên', 'history', 'CmdOrCtrl+3'), nav('Thư mục trên Drive', 'drive', 'CmdOrCtrl+4'), nav('Nhật ký', 'log', 'CmdOrCtrl+5'),
    ] },
    { label: 'Cửa sổ', submenu: [
      { role: 'minimize', label: 'Thu nhỏ' }, { role: 'zoom', label: 'Phóng to' }, { role: 'togglefullscreen', label: 'Toàn màn hình' },
      ...(app.isPackaged ? [] : [{ type: 'separator' }, { role: 'toggleDevTools' }]),
    ] },
    { label: 'Trợ giúp', submenu: [nav('Hướng dẫn', 'guide', 'CmdOrCtrl+Shift+/')] },
  ]));
}

app.on('before-quit', (e) => {
  if (forceQuit) return;
  if ((uploader && uploader.isBusy()) || downloads.activeCount() > 0) {
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['Huỷ', 'Thoát'],
      defaultId: 0,
      cancelId: 0,
      message: 'Đang tải lên / tải về',
      detail: 'Thoát bây giờ sẽ dừng việc đang chạy. Ảnh chưa upload xong sẽ được upload ở lần chạy sau; ảnh đang tải về dở sẽ tự tải tiếp khi mở lại app.',
    });
    if (choice === 0) { e.preventDefault(); return; }
  }
  forceQuit = true;
  if (uploader) uploader.cancel();
  downloads.shutdown();
});

// ─── Helpers ─────────────────────────────────────────────
function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function pad(n) { return n.toString().padStart(2, '0'); }
function formatFullTime(d) {
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function localDateStr(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }

function getLogDir() {
  const base = currentConfig?.folderPath && fs.existsSync(currentConfig.folderPath)
    ? path.join(currentConfig.folderPath, TEXT_LOG_DIR)
    : path.join(app.getPath('userData'), 'logs');
  try { fs.mkdirSync(base, { recursive: true }); } catch { /* skip */ }
  return base;
}

function logToFile(message) {
  const now = new Date();
  try {
    fs.appendFileSync(path.join(getLogDir(), `upload-log-${localDateStr(now)}.txt`), `[${formatFullTime(now)}] ${message}\n`);
  } catch { /* ổ bị rút */ }
}

function sendLog(message, type = 'info') {
  logToFile(message);
  send('log', { message, type, time: formatFullTime(new Date()) });
}

function rclone(args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile('rclone', args, { timeout, env: shellEnv, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; reject(err); } else resolve(stdout);
    });
  });
}

// Lệnh cấu hình (đăng nhập Google) chạy bằng rclone riêng → tắt rcd trước để rcd không ghi đè rclone.conf cũ
function busyReason() {
  // Đang tạm dừng và không còn ảnh nào đang gửi (VD hết hạn đăng nhập) thì đăng nhập lại được ngay
  if (uploader && !(uploader.paused && uploader.active.size === 0)) return 'Hãy dừng tải lên trước';
  if (downloads.activeCount() > 0) return 'Hãy đợi tải về xong (hoặc huỷ) trước';
  if (auth.busy) return 'Đang chờ đăng nhập ở trình duyệt';
  return '';
}

const errText = friendly;

function extractFolderId(url) {
  if (typeof url !== 'string') return null;
  const patterns = [/\/folders\/([a-zA-Z0-9_-]+)/, /[?&]id=([a-zA-Z0-9_-]+)/];
  for (const p of patterns) {
    const m = url.match(p);
    if (m && FOLDER_ID_RE.test(m[1])) return m[1];
  }
  return null;
}

// ─── Power / sleep ───────────────────────────────────────
let uploadPhase = 'stopped';
function updatePowerBlock(phase) {
  if (phase) uploadPhase = phase;
  const uploading = uploader && uploadPhase !== 'done' && uploadPhase !== 'stopped';
  const needAwake = uploading || downloads.activeCount() > 0 || filterBusy;
  if (needAwake && powerBlockId === null) {
    powerBlockId = powerSaveBlocker.start('prevent-app-suspension');
  } else if (!needAwake && powerBlockId !== null) {
    powerSaveBlocker.stop(powerBlockId);
    powerBlockId = null;
  }
}

function cancelSleepTimer() {
  if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = null; }
}

function scheduleSleep(minutes) {
  cancelSleepTimer();
  sendLog(`😴 Máy sẽ sleep sau ${minutes} phút nếu không có ảnh mới`, 'info');
  sleepTimer = setTimeout(() => {
    sleepTimer = null;
    if (!uploader || uploader.phase() !== 'done' || downloads.activeCount() > 0) return;
    sendLog('😴 Đã xong và không có ảnh mới — cho máy sleep', 'warn');
    stopUploader();
    setTimeout(() => execFile('pmset', ['sleepnow'], () => {}), 3000);
  }, minutes * 60 * 1000);
}

// ─── Uploader wiring ─────────────────────────────────────
function stopUploader() {
  if (uploader) uploader.stop();
}

function onDone(summary) {
  lastDone = summary;
  updateHistory({ onDrive: summary.onDrive, total: summary.total, uploaded: summary.sessionUploaded, ...(summary.failed ? {} : { completedAt: new Date().toISOString() }) }, true);
  send('upload-done', summary);
  if (notifier) { notifier.onDone(summary); setTimeout(checkGoogle, 5000); }
  if (!summary.failed) {
    if (finalParentHistoryId) snappyAlbum.onFinalUploadDone(finalParentHistoryId);
    else snappyAlbum.onUploadDone(currentHistoryId);
  }

  if (Notification.isSupported()) {
    const extra = summary.conflicts ? ` · ${summary.conflicts} file trùng tên` : '';
    const n = new Notification({
      title: summary.failed ? `⚠️ Snappy Drive — còn ${summary.failed} ảnh lỗi` : '✅ Snappy Drive — đã upload xong',
      body: `${summary.onDrive}/${summary.total} ảnh đã có trên ${currentConfig?.target === 'photos' ? 'Google Photos' : 'Drive'}${extra}`,
    });
    n.on('click', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } else createWindow(); });
    n.show();
  }
  if (app.dock) app.dock.bounce('informational');

  if (!summary.failed && currentConfig?.autoSleep && currentConfig.sleepMinutes > 0) scheduleSleep(currentConfig.sleepMinutes);
}

function onStats(stats) {
  const prevPhase = lastStats?.phase;
  lastStats = stats;
  send('stats-update', stats);
  if (notifier) notifier.onStats(stats);
  updatePowerBlock(stats.phase);
  updateTray(stats);
  updateHistory({ uploaded: stats.sessionUploaded, total: stats.total, onDrive: stats.cumulativeUploaded });
  if (stats.phase !== 'done') {
    if (sleepTimer) { cancelSleepTimer(); sendLog('⏰ Có ảnh mới — huỷ hẹn giờ sleep', 'info'); }
    if (prevPhase === 'done') { lastDone = null; send('upload-done', null); }
  }
  if (app.dock) app.dock.setBadge(stats.remaining > 0 ? String(stats.remaining) : '');
}

function onStopped() {
  sendLog('⏹ Đã dừng theo dõi', 'info');
  updateHistory({ endedAt: new Date().toISOString() }, true);
  if (notifier) notifier.onStopped(lastStats);
  currentHistoryId = null;
  finalParentHistoryId = null;
  updateTray(null);
  cancelSleepTimer();
  uploader = null;
  updatePowerBlock('stopped');
  if (app.dock) app.dock.setBadge('');
  send('status-change', 'stopped');
}

// Tốc độ upload (MB/s) lấy từ rclone mỗi giây
let speedTimer = null;
function startSpeedPolling() {
  if (speedTimer) return;
  speedTimer = setInterval(async () => {
    if (!uploader) { clearInterval(speedTimer); speedTimer = null; send('upload-speed', null); return; }
    const st = await rc.stats('upload');
    if (st) send('upload-speed', { speed: st.speed || 0, bytes: st.bytes || 0 });
    if (st && notifier) notifier.onBytes(st.bytes || 0);
  }, 1000);
}

// ─── IPC: Settings ───────────────────────────────────────
// Phần Telegram (mã bot đã mã hoá) không gửi sang giao diện
const forRenderer = (s) => { const { telegram, ...rest } = s; return rest; };
ipcMain.handle('get-settings', () => forRenderer(loadSettings()));

ipcMain.handle('save-settings', (_, patch) => {
  loadSettings();
  if (patch && typeof patch === 'object') {
    for (const k of SETTINGS_KEYS) if (k in patch) settings[k] = patch[k];
    if ('theme' in patch) applyTheme();
  }
  saveSettings();
  return forRenderer(settings);
});

// ─── Thay ảnh buổi cũ bằng bản xuất mới (xem replace.js) ──
const replaceTarget = (historyId) => {
  const h = (loadSettings().history || []).find((x) => x.id === historyId);
  if (!h || h.target === 'photos' || !FOLDER_ID_RE.test(h.driveFolderId || '')) throw new Error('Chỉ thay được ảnh của buổi lưu trên Google Drive');
  return h;
};
ipcMain.handle('replace-preview', async (_, historyId, folder) => {
  try {
    const h = replaceTarget(historyId);
    if (!isDir(folder)) return { success: false, message: 'Không mở được thư mục ảnh mới' };
    if (path.resolve(folder) === path.resolve(h.folderPath || '')) return { success: false, message: 'Đây là thư mục ảnh cũ của buổi này. Hãy chọn thư mục vừa xuất lại từ Lightroom' };
    return { success: true, ...(await previewReplace(driveApi, h.driveFolderId, folder)) };
  } catch (e) { return { success: false, message: errText(e) }; }
});
ipcMain.handle('replace-prepare', async (_, historyId, folder, { moveOld = true } = {}) => {
  try {
    const h = replaceTarget(historyId);
    if (!isDir(folder)) return { success: false, message: 'Không mở được thư mục ảnh mới' };
    if (uploader && uploader.isBusy()) return { success: false, message: 'Đang tải lên buổi khác' };
    let moved = 0;
    if (moveOld) {
      const p = await previewReplace(driveApi, h.driveFolderId, folder); // đọc lại ngay trước khi chuyển
      ({ moved } = await moveOrphans(driveApi, h.driveFolderId, p.orphans));
      if (moved) sendLog(`📦 Đã chuyển ${moved} ảnh cũ không còn trong bản mới vào “${OLD_DIR}”`, 'info');
    }
    return { success: true, moved };
  } catch (e) { return { success: false, message: errText(e) }; }
});

// ─── Upload / tải lại ảnh Final vào thư mục con "Final" của buổi chính ──
ipcMain.handle('final-preview', async (_, historyId, folder) => {
  try {
    const h = replaceTarget(historyId);
    if (!isDir(folder)) return { success: false, message: 'Không mở được thư mục ảnh Final' };
    if (path.resolve(folder) === path.resolve(h.folderPath || '')) return { success: false, message: 'Đây là thư mục ảnh gốc của buổi này. Hãy chọn thư mục ảnh đã chỉnh (Final)' };
    return { success: true, ...(await previewFinal(driveApi, h.driveFolderId, h.finalFolderId || null, folder)) };
  } catch (e) { return { success: false, message: errText(e) }; }
});
ipcMain.handle('final-prepare', async (_, historyId, folder, { moveOld = true } = {}) => {
  try {
    const h = replaceTarget(historyId);
    if (!isDir(folder)) return { success: false, message: 'Không mở được thư mục ảnh Final' };
    if (uploader && uploader.isBusy()) return { success: false, message: 'Đang tải lên buổi khác' };
    const dir = await ensureFinalFolder(driveApi, h.driveFolderId, h.finalFolderId || null);
    let finalLink = h.finalLink || '';
    if (!finalLink || h.finalFolderId !== dir.id) {
      try { finalLink = await driveApi.publicLink(dir.id); } catch { finalLink = `https://drive.google.com/drive/folders/${dir.id}`; }
    }
    let moved = 0;
    if (moveOld && !dir.created) {
      const p = await previewReplace(driveApi, dir.id, folder);
      ({ moved } = await moveOrphans(driveApi, dir.id, p.orphans));
      if (moved) sendLog(`📦 Đã chuyển ${moved} ảnh Final cũ không còn trong bản mới vào “${OLD_DIR}”`, 'info');
    }
    h.finalFolderId = dir.id;
    h.finalLink = finalLink;
    h.finalFolderPath = folder;
    saveSettings();
    send('history-update', settings.history);
    return { success: true, finalFolderId: dir.id, finalLink, created: dir.created, moved };
  } catch (e) { return { success: false, message: errText(e) }; }
});

ipcMain.handle('remove-history', (_, id) => {
  loadSettings();
  settings.history = id ? settings.history.filter((h) => h.id !== id || h.id === currentHistoryId) : settings.history.filter((h) => h.id === currentHistoryId);
  saveSettings();
  return settings.history;
});

// ─── IPC: Folder ─────────────────────────────────────────
ipcMain.handle('validate-folder', (_, folderPath) => {
  try {
    const ok = typeof folderPath === 'string' && fs.statSync(folderPath).isDirectory();
    if (ok) allowedFolders.add(path.resolve(folderPath));
    return ok;
  } catch { return false; }
});

// Nơi lưu đang chọn ứng với danh sách "đã upload" nào. null = thư mục khách chưa từng được tạo
function destKeyFor(folderPath, dest = {}) {
  if (dest.target === 'photos') return UploadLog.keyFor(dest);
  if (dest.folderId) return UploadLog.keyFor({ folderId: dest.folderId });
  if (!dest.parentId || !dest.name) return null;
  const h = loadSettings().history.find((x) => x.linkParentId === dest.parentId && x.linkName === dest.name && x.driveFolderId);
  return h ? UploadLog.keyFor({ folderId: h.driveFolderId }) : UploadLog.findDest(folderPath, dest.parentId, dest.name);
}

ipcMain.handle('list-folder', (_, folderPath, startFromName = '', dest = {}) => {
  if (typeof folderPath !== 'string' || !allowedFolders.has(path.resolve(folderPath))) return [];
  return UploadLog.listWithStatus(folderPath, startFromName, destKeyFor(folderPath, dest || {}), dest && dest.target === 'photos');
});

ipcMain.handle('show-in-finder', (_, filePath) => { if (isAllowedFile(filePath)) shell.showItemInFolder(filePath); });

// Bật chia sẻ "Ai có link đều xem được" cho thư mục khách (theo ID) rồi trả về link
// remote = hỏi từ Telegram: không có ai ngồi máy để bấm xác nhận
async function publicLinkFor(historyId, { remote = false } = {}) {
  const h = loadSettings().history.find((x) => x.id === historyId);
  if (!h) return { success: false, message: 'Không tìm thấy buổi upload' };
  if (h.target === 'photos') return { success: false, message: 'Album Google Photos không tạo được link chia sẻ từ app — mở Google Photos để chia sẻ' };
  if (h.publicLink) return { success: true, url: h.publicLink, cached: true };
  if (!FOLDER_ID_RE.test(h.driveFolderId || '')) return { success: false, message: 'Thiếu ID thư mục Drive' };
  if (!h.linkParentId) {
    if (remote) return { success: false, message: 'đây là thư mục có sẵn (có thể chứa ảnh khách khác), mở app để chia sẻ' };
    // Upload thẳng vào thư mục có sẵn (có thể là cả thư mục tháng) → hỏi trước khi mở công khai
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['Huỷ', 'Chia sẻ công khai'],
      defaultId: 0,
      cancelId: 0,
      message: `Chia sẻ công khai “${h.driveName || 'thư mục này'}”?`,
      detail: 'Ai có link đều xem được toàn bộ ảnh trong thư mục này, kể cả ảnh của khách khác nếu có.',
    });
    if (choice !== 1) return { success: false, cancelled: true };
  }
  try {
    const url = await driveApi.publicLink(h.driveFolderId);
    h.publicLink = url;
    saveSettings();
    send('history-update', settings.history);
    return { success: true, url };
  } catch (e) {
    return { success: false, message: `Không bật được chia sẻ công khai: ${errText(e)}` };
  }
}
ipcMain.handle('public-link', (_, historyId) => publicLinkFor(historyId));

// Snappy Album: tạo / cập nhật album cho khách (xem snappy-album.js)
const snappyAlbum = require('./snappy-album').register({
  ipcMain, safeStorage, loadSettings, saveSettings, send, publicLinkFor, sendLog,
  copyText: (t) => clipboard.writeText(t),
  nativeImage, userData: app.getPath('userData'),
});

ipcMain.handle('select-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], title: 'Chọn folder Lightroom export ra' });
  if (result.canceled) return null;
  return result.filePaths[0];
});

ipcMain.handle('validate-drive-link', (_, url) => extractFolderId(url));

// ─── IPC: Setup checks ──────────────────────────────────
ipcMain.handle('check-rclone-full', async () => {
  const result = { installed: false, version: null, remoteExists: false, connectionOk: false, warning: '', ownClientId: false, photosExists: false, quota: null, errorDetail: '' };
  try {
    const out = await rclone(['version'], 10000);
    const m = out.match(/rclone v([^\s]+)/);
    result.installed = true;
    result.version = m ? m[1] : 'unknown';
  } catch { result.errorDetail = 'rclone chưa được cài đặt'; return result; }

  try {
    const dump = await rc.call('config/dump', {}, 15000); // có token: chỉ dùng ở đây, không gửi sang giao diện
    const remotes = Object.keys(dump);
    const local = dump.drive && dump.drive.type !== 'drive'; // chạy thử với remote giả
    result.remoteExists = local || hasToken(dump.drive);
    result.ownClientId = !!(dump.drive && dump.drive.client_id);
    if (loadSettings().driveOwnClient !== result.ownClientId) { settings.driveOwnClient = result.ownClientId; saveSettings(); }
    result.photosExists = hasToken(dump[PHOTOS_REMOTE]);
    if (!result.remoteExists) {
      result.errorDetail = remotes.includes('drive') ? 'Chưa đăng nhập xong Google Drive' : 'Chưa kết nối Google Drive';
      return result;
    }
  } catch (err) { result.errorDetail = `Lỗi: ${errText(err)}`; return result; }

  try {
    const about = await rc.call('operations/about', { fs: 'drive:' }, 30000);
    result.connectionOk = true;
    result.quota = { used: about.used ?? null, total: about.total ?? null, free: about.free ?? null };
  } catch (e) {
    // Chỉ coi là mất kết nối khi đăng nhập hỏng thật; Google chậm / mạng chập chờn thì vẫn cho dùng
    if (isAuth(e)) { result.authFailed = true; result.errorDetail = friendly(e); }
    else { result.connectionOk = true; result.warning = isRateLimit(e) ? 'Google đang giới hạn tốc độ — nên tạo Client ID riêng' : `Chưa kiểm tra được: ${friendly(e)}`; }
  }
  return result;
});

// ─── Đăng nhập Google (xem rclone-auth.js) ───────────────
async function login(remote, values, okMessage) {
  const busy = busyReason();
  if (busy) return { success: false, message: busy };
  rc.stop(); // rcd tự chạy lại ở lệnh sau, đọc cấu hình mới
  const r = await auth.login(remote, values, (s) => send('config-output', s));
  rc.stop();
  driveApi.forgetToken(); // token cũ có thể của tài khoản khác
  if (r.success && remote === 'drive') {
    // Client ID riêng ở chế độ Testing: Google bắt đăng nhập lại sau 7 ngày → nhớ lúc đăng nhập để nhắc trước
    loadSettings().driveLoginAt = Date.now();
    saveSettings();
    if (notifier) notifier.authOk();
  }
  return r.success ? { success: true, message: okMessage } : r;
}
const DRIVE_BASE = { type: 'drive', scope: 'drive' };

ipcMain.handle('create-drive-remote', () => login('drive', DRIVE_BASE, 'Đã kết nối Google Drive!'));
ipcMain.handle('reconnect-drive-remote', () => login('drive', {}, 'Đã kết nối lại thành công!'));
// Đổi tài khoản: giữ Client ID riêng, bỏ các thiết lập gắn với tài khoản cũ
ipcMain.handle('reconfigure-drive-remote', () => login('drive', { ...DRIVE_BASE, team_drive: null, root_folder_id: null }, 'Đã đổi tài khoản thành công!'));
// Đã có Client ID riêng thì Google Photos dùng luôn, khỏi phụ thuộc Client ID chung
ipcMain.handle('create-photos-remote', async () => {
  let own = {};
  try {
    const { client_id, client_secret } = (await rc.call('config/dump', {}, 10000)).drive || {};
    if (client_id && client_secret) own = { client_id, client_secret };
  } catch { /* chưa có thì dùng chung */ }
  return login(PHOTOS_REMOTE, { type: 'google photos', read_only: 'false', ...own }, 'Đã kết nối Google Photos!');
});
ipcMain.handle('cancel-auth', () => { auth.cancel(); return true; });

ipcMain.handle('set-client-id', (_, id, secret) => {
  const cid = String(id || '').trim();
  const sec = String(secret || '').trim();
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(cid)) return { success: false, message: 'Client ID phải có dạng ….apps.googleusercontent.com' };
  if (!/^[\w-]{10,}$/.test(sec)) return { success: false, message: 'Client Secret không hợp lệ' };
  return login('drive', { ...DRIVE_BASE, client_id: cid, client_secret: sec }, 'Đã dùng Client ID riêng!');
});

// Google cho tải file JSON chứa cả hai mã → chọn file là xong, khỏi copy từng dòng
ipcMain.handle('pick-client-json', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters: [{ name: 'File JSON của Google', extensions: ['json'] }], title: 'Chọn file client_secret….json vừa tải từ Google' });
  if (r.canceled) return { cancelled: true };
  try {
    const j = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf-8'));
    const c = j.installed || j.web || j;
    if (!c.client_id || !c.client_secret) throw new Error('thiếu mã');
    if (j.web) return { success: false, message: 'File này là loại “Web application”. Hãy tạo lại loại “Desktop app”.' };
    return { success: true, id: c.client_id, secret: c.client_secret };
  } catch { return { success: false, message: 'File không đúng. Hãy chọn file JSON tải từ mục Clients của Google.' }; }
});

// Thư mục của tháng khác, cạnh thư mục tháng đang dùng. create = chỉ khi người dùng bấm "Tạo"
ipcMain.handle('month-folder', async (_, monthId, year, month, create) => {
  if (!FOLDER_ID_RE.test(monthId || '') || !(month >= 1 && month <= 12) || !(year >= 2000 && year < 2100)) return { success: false };
  try { return { success: true, result: await driveApi.monthFolder(monthId, year, month, { create: create === true }) }; }
  catch (e) { return { success: false, message: friendly(e) }; }
});

ipcMain.handle('app-version', () => app.getVersion());

// ─── Lọc ảnh khách chọn (xem photo-filter.js) ────────────
const isDir = (p) => { try { return typeof p === 'string' && path.isAbsolute(p) && fs.statSync(p).isDirectory(); } catch { return false; } };
const filterOpts = (o) => ({ kind: ['all', 'jpg', 'raw'].includes(o && o.kind) ? o.kind : 'jpg', subfolders: !!(o && o.subfolders === true), resize: !!(o && o.resize === true), outName: String((o && o.outName) || 'Lọc').slice(0, 80) });

ipcMain.handle('filter-preview', (_, folder, text, opts) => {
  const t = String(text || '').slice(0, 200000);
  if (!isDir(folder)) {
    const p = photoFilter.parseCodes(t); // chưa chọn thư mục: chỉ đọc mã
    return { noFolder: true, groups: p.groups.map((g) => ({ name: g.name, codes: g.codes.map((code) => ({ code, files: [] })) })), total: p.codes.length, dupes: p.dupes, found: 0, missing: [], fileCount: 0, scanned: 0 };
  }
  const r = photoFilter.preview(folder, t, filterOpts(opts));
  for (const g of r.groups) for (const c of g.codes) for (const f of c.files) allowedFolders.add(path.dirname(f.abs)); // để hiện ảnh nhỏ
  return r;
});

ipcMain.handle('filter-run', async (_, folder, text, opts) => {
  if (!isDir(folder)) return { success: false, message: 'Chọn thư mục ảnh trước' };
  if (filterBusy) return { success: false, message: 'Đang lọc' };
  filterBusy = true;
  try {
    const r = opts && Array.isArray(opts.files)
      ? await photoFilter.runFiles(folder, opts.files.slice(0, 20000), filterOpts(opts))
      : await photoFilter.run(folder, String(text || '').slice(0, 200000), filterOpts(opts));
    allowedFolders.add(r.outDir);
    if (notifier) notifier.filterDone({ copied: r.copied, missing: Array.isArray(r.missing) ? r.missing.length : r.missing, outName: path.basename(r.outDir) });
    return { success: true, ...r };
  } catch (e) {
    return { success: false, message: /ENOSPC/.test(e.code || e.message) ? 'Ổ đĩa đã đầy' : e.message };
  } finally { filterBusy = false; }
});

// ─── Lọc ngay trên link Google Drive (xem drive-filter.js) ─
ipcMain.handle('filter-drive-preview', async (_, link, text, opts) => {
  try {
    const t = String(text || '').slice(0, 200000);
    const o = filterOpts(opts);
    return { success: true, ...(await driveFilter.preview(String(link || ''), t, { kind: o.kind, subfolders: o.subfolders, refresh: !!(opts && opts.refresh) })) };
  } catch (e) { return { success: false, message: e.message }; }
});
ipcMain.handle('filter-drive-run', async (_, link, text, opts) => {
  if (filterBusy) return { success: false, message: 'Đang lọc' };
  const destDir = opts && opts.destDir;
  if (!isDir(destDir)) return { success: false, message: 'Chọn nơi lưu trên máy trước' };
  filterBusy = true;
  updatePowerBlock();
  try {
    const o = filterOpts(opts);
    const speed = loadSettings().speed || {};
    const r = await driveFilter.run(String(link || ''), String(text || '').slice(0, 200000), {
      ...o, destDir, outName: opts && opts.outName ? o.outName : '', connections: Math.min(32, Math.max(1, parseInt(speed.dlTransfers, 10) || 8)),
    }, (p) => send('filter-progress', p));
    allowedFolders.add(r.outDir);
    if (notifier) notifier.filterDone({ copied: r.copied, missing: r.missing.length, outName: path.basename(r.outDir) });
    return { success: true, ...r };
  } catch (e) {
    return { success: false, message: /ENOSPC/.test(e.code || e.message) ? 'Ổ đĩa đã đầy' : e.message };
  } finally { filterBusy = false; updatePowerBlock(); }
});
ipcMain.handle('filter-drive-cancel', () => { driveFilter.cancel(); return true; });

// Mọi ảnh trong thư mục, để tự chọn trên lưới
ipcMain.handle('filter-list', (_, folder, opts) => {
  if (!isDir(folder)) return [];
  const list = photoFilter.listPhotos(folder, filterOpts(opts));
  for (const f of list) allowedFolders.add(path.dirname(f.abs));
  return list;
});

ipcMain.handle('pick-text-file', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters: [{ name: 'Danh sách mã', extensions: ['txt', 'csv', 'md'] }], title: 'Chọn file danh sách mã ảnh' });
  if (r.canceled) return null;
  try {
    const p = r.filePaths[0];
    if (fs.statSync(p).size > 1024 * 1024) return { error: 'File quá lớn' };
    return { text: fs.readFileSync(p, 'utf-8'), name: path.basename(p) };
  } catch (e) { return { error: e.message }; }
});

ipcMain.handle('open-url', (_, url) => {
  if (typeof url === 'string' && /^https:\/\//.test(url)) return shell.openExternal(url);
  return null;
});

ipcMain.handle('copy-text', (_, text) => { if (typeof text === 'string') clipboard.writeText(text); });

ipcMain.handle('open-folder', (_, folderPath) => {
  if (typeof folderPath === 'string' && fs.existsSync(folderPath)) return shell.openPath(folderPath);
  return null;
});

// Tìm (hoặc tạo) thư mục đích trong thư mục Drive gốc, VD ["2026", "T11", "14/11 Bảo An"]
ipcMain.handle('resolve-drive-target', async (_, rootId, segments) => {
  if (!FOLDER_ID_RE.test(rootId || '')) return { success: false, message: 'Thư mục gốc không hợp lệ' };
  if (!Array.isArray(segments) || !segments.length) return { success: false, message: 'Hãy nhập tên thư mục trên Drive' };
  try {
    const r = await resolveTarget(rc, rootId, segments);
    return { success: true, ...r };
  } catch (e) {
    return { success: false, message: `Không tạo được thư mục trên Drive: ${errText(e)}` };
  }
});

ipcMain.handle('read-shoot-date', (_, folderPath) => {
  if (typeof folderPath !== 'string') return { date: null, images: 0 };
  return folderShootDate(folderPath);
});

ipcMain.handle('check-folder-access', async (_, folderId) => {
  if (!FOLDER_ID_RE.test(folderId || '')) return { hasAccess: false, error: 'Folder ID không hợp lệ.' };
  try {
    await rc.call('operations/list', { fs: driveFs(folderId), remote: '', opt: { dirsOnly: true, noModTime: true, noMimeType: true } }, 60000);
    return { hasAccess: true };
  } catch (e) {
    if (isRateLimit(e) || isAuth(e)) return { hasAccess: false, error: friendly(e) };
    return { hasAccess: false, error: 'Không có quyền truy cập folder này hoặc folder không tồn tại.' };
  }
});

// ─── IPC: Duyệt thư mục trên máy (màn Chọn thư mục) ──────
const IMAGE_RE = /\.(jpe?g|png|heic|heif|tiff?|webp|nef|arw|cr2|cr3|dng|orf|rw2|pef|raf|srw)$/i;
const MAX_BROWSE_IMAGES = 600;

function diskFree(p) {
  try { const st = fs.statfsSync(p); return st.bavail * st.bsize; } catch { return null; }
}

ipcMain.handle('browse-places', () => {
  const home = os.homedir();
  const places = [
    { name: 'Thư mục nhà', path: home },
    { name: 'Desktop', path: path.join(home, 'Desktop') },
    { name: 'Ảnh', path: path.join(home, 'Pictures') },
    { name: 'Tải về', path: path.join(home, 'Downloads') },
  ].filter((p) => fs.existsSync(p.path));
  const volumes = [];
  try {
    for (const v of fs.readdirSync('/Volumes')) {
      const vp = path.join('/Volumes', v);
      try { if (fs.statSync(vp).isDirectory()) volumes.push({ name: v, path: vp, free: diskFree(vp) }); } catch { /* ổ vừa rút */ }
    }
  } catch { /* không phải macOS */ }
  return { places, volumes, home, homeFree: diskFree(home) };
});

ipcMain.handle('browse-dir', (_, dirPath) => {
  if (typeof dirPath !== 'string' || !path.isAbsolute(dirPath)) return { ok: false, message: 'Đường dẫn không hợp lệ' };
  const dir = path.resolve(dirPath);
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return { ok: false, message: e.code === 'EACCES' || e.code === 'EPERM' ? 'Không có quyền mở thư mục này' : 'Không mở được thư mục' }; }
  const dirs = [];
  const images = [];
  let totalSize = 0;
  let imageCount = 0;
  for (const name of names) {
    if (name.startsWith('.')) continue;
    let st;
    try { st = fs.statSync(path.join(dir, name)); } catch { continue; }
    if (st.isDirectory()) dirs.push({ name });
    else if (st.isFile() && IMAGE_RE.test(name)) {
      imageCount++;
      totalSize += st.size;
      if (images.length < MAX_BROWSE_IMAGES) images.push({ name, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
    }
  }
  const cmp = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
  dirs.sort(cmp);
  images.sort(cmp);
  allowedFolders.add(dir); // để hiện thumbnail qua snappy://
  const parent = path.dirname(dir);
  return { ok: true, path: dir, parent: parent === dir ? null : parent, dirs, images, imageCount, totalSize };
});

// ─── IPC: Quản lí Google Drive ───────────────────────────
// spec: { id?: string, shared?: boolean } → chuỗi fs rclone
function fsForSpec(spec = {}) {
  if (spec.id && FOLDER_ID_RE.test(spec.id)) return driveFs(spec.id);
  if (spec.shared) return 'drive,shared_with_me=true:';
  return 'drive:';
}

ipcMain.handle('drive-list', async (_, spec) => {
  try {
    const out = await rc.call('operations/list', { fs: fsForSpec(spec), remote: '', opt: { noMimeType: false } }, 120000);
    const items = (out.list || []).map((i) => ({
      name: i.Name, id: i.ID || null, isDir: !!i.IsDir, size: i.Size, modTime: i.ModTime || null, mime: i.MimeType || '',
    }));
    items.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { success: true, items };
  } catch (e) {
    return { success: false, message: errText(e) };
  }
});

ipcMain.handle('drive-about', async () => {
  try {
    const a = await rc.call('operations/about', { fs: 'drive:' }, 30000);
    return { success: true, used: a.used ?? null, total: a.total ?? null, trashed: a.trashed ?? null };
  } catch (e) { return { success: false, message: errText(e) }; }
});

ipcMain.handle('drive-mkdir', async (_, spec, name) => {
  const clean = String(name || '').replace(/[\u0000-\u001f]/g, '').trim();
  if (!clean) return { success: false, message: 'Nhập tên thư mục' };
  if (spec && spec.shared && !spec.id) return { success: false, message: 'Không tạo thư mục ở mục “Được chia sẻ”' };
  try {
    await rc.call('operations/mkdir', { fs: fsForSpec(spec), remote: toRclone(clean) });
    return { success: true };
  } catch (e) { return { success: false, message: errText(e) }; }
});

ipcMain.handle('drive-trash', async (_, item) => {
  if (!item || typeof item.name !== 'string' || !FOLDER_ID_RE.test(item.id || '')) return { success: false, message: 'Không lấy được ID của mục này' };
  const choice = dialog.showMessageBoxSync(mainWindow, {
    type: 'warning', buttons: ['Huỷ', 'Chuyển vào thùng rác'], defaultId: 0, cancelId: 0,
    message: `Chuyển “${item.name}” vào thùng rác Google Drive?`,
    detail: item.isDir ? 'Toàn bộ ảnh bên trong cũng vào thùng rác. Có thể khôi phục trong 30 ngày trên drive.google.com.' : 'Có thể khôi phục trong 30 ngày trên drive.google.com.',
  });
  if (choice !== 1) return { success: false, cancelled: true };
  try {
    await driveApi.trash(item.id); // theo ID: không nhầm khi có hai mục trùng tên
    return { success: true };
  } catch (e) { return { success: false, message: errText(e) }; }
});

ipcMain.handle('drive-public-link', async (_, item) => {
  if (!item || typeof item.name !== 'string' || !FOLDER_ID_RE.test(item.id || '')) return { success: false, message: 'Không lấy được ID của mục này' };
  const choice = dialog.showMessageBoxSync(mainWindow, {
    type: 'question', buttons: ['Huỷ', 'Chia sẻ công khai'], defaultId: 1, cancelId: 0,
    message: `Bật “Ai có link đều xem được” cho “${item.name}”?`,
  });
  if (choice !== 1) return { success: false, cancelled: true };
  try {
    const url = await driveApi.publicLink(item.id);
    clipboard.writeText(url);
    return { success: true, url };
  } catch (e) { return { success: false, message: errText(e) }; }
});

// ─── IPC: Tải về ─────────────────────────────────────────
downloads.init(driveApi, (list) => { send('downloads-update', list); updatePowerBlock(); }, { file: path.join(app.getPath('userData'), 'downloads.json') });

ipcMain.handle('select-dest-folder', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'], title: 'Chọn nơi lưu file tải về' });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('download-start', async (_, req) => {
  try {
    const speed = loadSettings().speed || {};
    const job = await downloads.start({ ...req, speed: { transfers: speed.dlTransfers } });
    return { success: true, job };
  } catch (e) { return { success: false, message: errText(e) }; }
});
ipcMain.handle('download-cancel', (_, id) => { downloads.cancel(id); return true; });
ipcMain.handle('download-retry', async (_, id) => {
  try { return { success: true, job: await downloads.retry(id) }; } catch (e) { return { success: false, message: errText(e) }; }
});
ipcMain.handle('download-pause', (_, id) => { downloads.pause(id); return true; });
ipcMain.handle('download-resume', async (_, id) => {
  try { return { success: true, job: await downloads.resume(id) }; } catch (e) { return { success: false, message: errText(e) }; }
});
ipcMain.handle('download-remove', (_, id) => { downloads.remove(id); return true; });
ipcMain.handle('download-clear', () => { downloads.clearFinished(); return true; });
ipcMain.handle('download-list', () => downloads.list());
ipcMain.handle('reveal-path', (_, p) => {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return;
  // File thì chỉ ra trong Finder (không mở file tải từ người khác), thư mục thì mở
  if (fs.existsSync(p)) { if (fs.statSync(p).isDirectory()) shell.openPath(p); else shell.showItemInFolder(p); }
  else if (fs.existsSync(path.dirname(p))) shell.openPath(path.dirname(p));
});

// ─── Thông báo Telegram (xem telegram.js, telegram-notify.js) ─────
let tg = null;
let notifier = null;
let googleCheckAt = 0;
const TG_COMMANDS = [
  { command: 'trangthai', description: 'Máy đang upload gì' },
  { command: 'link', description: 'Lấy link gửi khách (kèm tên khách)' },
  { command: 'homnay', description: 'Tóm tắt hôm nay' },
  { command: 'drive', description: 'Dung lượng Google Drive' },
  { command: 'tamdung', description: 'Tạm dừng upload' },
  { command: 'tieptuc', description: 'Chạy tiếp upload' },
];

function tgSettings() {
  const s = loadSettings();
  if (!s.telegram || typeof s.telegram !== 'object') s.telegram = {};
  return s.telegram;
}

// Mã bot cất trong Keychain của Mac (safeStorage), file cài đặt chỉ giữ bản đã mã hoá
function tgToken() {
  const t = tgSettings();
  if (!t.tokenEnc) return '';
  try { return safeStorage.decryptString(Buffer.from(t.tokenEnc, 'base64')); } catch { return ''; }
}

function tgStatus() {
  const t = tgSettings();
  return {
    connected: !!(tg && tg.ready),
    hasToken: !!t.tokenEnc,
    botName: t.botName || '',
    chatTitle: t.chatTitle || '',
    chatType: t.chatType || '',
    prefs: mergePrefs(t.prefs || {}),
    lastError: tg ? tg.lastError : '',
    pending: tg ? tg.queue.filter((m) => m.op === 'send').length : 0,
    pairing: !!(tg && tg.pair),
  };
}

function applyTelegram() {
  const t = tgSettings();
  tg.setToken(tgToken());
  tg.setChat(t.chatId || null);
  if (tg.ready) { tg.startPolling(); tg._kick(); } else if (!tg.pair) tg.stopPolling();
  send('tg-status', tgStatus());
}

// Kiểm tra đăng nhập Google + dung lượng Drive (chỉ khi đã bật Telegram, tối đa 1 lần / 3 giờ)
async function checkGoogle(force = false) {
  if (!tg || !tg.ready || auth.busy) return;
  if (!force && Date.now() - googleCheckAt < 3 * 60 * 60 * 1000) return;
  googleCheckAt = Date.now();
  try {
    const a = await rc.call('operations/about', { fs: 'drive:' }, 30000);
    notifier.authOk();
    notifier.quota({ used: a.used, total: a.total });
  } catch (e) {
    if (isAuth(e)) notifier.authFailed(friendly(e));
  }
}

function initTelegram() {
  tg = new Telegram({ queueFile: path.join(app.getPath('userData'), 'telegram-queue.json'), apiBase: process.env.SNAPPY_TG_API || undefined });
  notifier = new Notifier({
    tg,
    prefs: () => tgSettings().prefs || {},
    deps: {
      state: () => tgSettings().state || {},
      saveState: (patch) => { const t = tgSettings(); t.state = { ...(t.state || {}), ...patch }; saveSettings(); },
      history: () => loadSettings().history,
      getJob: () => {
        if (!uploader) return null;
        if (finalParentHistoryId) {
          const p = loadSettings().history.find((h) => h.id === finalParentHistoryId);
          return p ? { ...p, driveName: `${p.driveName || p.folderName} › Final`, link: uploader.driveLink, publicLink: p.finalLink || p.publicLink } : null;
        }
        return currentHistoryId ? loadSettings().history.find((h) => h.id === currentHistoryId) : null;
      },
      getStats: () => (uploader ? lastStats : null),
      pause: () => { if (!uploader) return { ok: false }; uploader.pause(); return { ok: true }; },
      resume: () => { if (!uploader) return { ok: false }; uploader.resume(); return { ok: true }; },
      publicLink: (id) => publicLinkFor(id, { remote: true }),
      driveAbout: async () => { try { const a = await rc.call('operations/about', { fs: 'drive:' }, 30000); return { used: a.used, total: a.total }; } catch { return null; } },
      loginInfo: () => ({ at: loadSettings().driveLoginAt || 0, own: !!settings.driveOwnClient }),
      botName: () => tgSettings().botName || '',
    },
  });
  tg.on('status', () => send('tg-status', tgStatus()));
  tg.on('unauthorized', () => send('tg-status', tgStatus()));
  tg.on('command', ({ cmd }) => { if (cmd === 'tamdung' || cmd === 'tieptuc') sendLog(cmd === 'tamdung' ? '📱 Lệnh từ Telegram: tạm dừng' : '📱 Lệnh từ Telegram: chạy tiếp', 'info'); });
  applyTelegram();
  setInterval(() => { try { notifier.tick(); } catch { /* skip */ } checkGoogle(); }, 60 * 1000);
  setTimeout(() => checkGoogle(), 2 * 60 * 1000);
}

ipcMain.handle('tg-status', () => tgStatus());

// Dán mã bot → kiểm tra → mở Telegram để bấm Start (mode: 'private' | 'group')
ipcMain.handle('tg-connect', async (_, token, mode) => {
  if (!tg) return { success: false, message: 'App chưa sẵn sàng' };
  const t = tgSettings();
  let tok = String(token || '').trim();
  if (!tok) tok = tgToken(); // kết nối lại với mã đã lưu
  if (!Telegram.validToken(tok)) return { success: false, message: 'Mã bot không đúng dạng. Mã có dạng 123456789:ABC… (BotFather gửi sau khi tạo bot).' };
  if (!safeStorage.isEncryptionAvailable()) return { success: false, message: 'Máy chưa cho app dùng Keychain để cất mã bot' };
  const probe = new Telegram({ apiBase: process.env.SNAPPY_TG_API || undefined });
  probe.setToken(tok);
  let me;
  try { me = await probe.getMe(); } catch (e) {
    return { success: false, message: e.network ? 'Không kết nối được Telegram — kiểm tra mạng' : 'Telegram không nhận mã này. Kiểm tra lại mã bot trong tin nhắn của BotFather.' };
  }
  const sameToken = tok === tgToken();
  tg.stopPolling();
  tg.setChat(null);
  if (!sameToken) tg.clearQueue();
  t.tokenEnc = safeStorage.encryptString(tok).toString('base64');
  t.botName = me.username || '';
  delete t.chatId;
  saveSettings();
  tg.setToken(tok);
  const code = crypto.randomBytes(6).toString('hex');
  const url = `https://t.me/${encodeURIComponent(me.username)}?${mode === 'group' ? 'startgroup' : 'start'}=${code}`;
  const wait = tg.waitForPair(code, 5 * 60 * 1000);
  send('tg-status', tgStatus());
  // Chạy thử với Telegram giả: không mở Telegram thật, ghi link ra file cho bộ test
  if (process.env.SNAPPY_TG_API) fs.writeFileSync(path.join(app.getPath('userData'), 'tg-open-url.txt'), url);
  else shell.openExternal(url);
  try {
    const chat = await wait;
    Object.assign(t, { chatId: chat.id, chatTitle: chat.title, chatType: chat.type });
    saveSettings();
    applyTelegram();
    tg.api('setMyCommands', { commands: TG_COMMANDS }).catch(() => {});
    await tg.sendNow(`👋 Đã kết nối <b>Snappy Drive</b> trên máy ${os.hostname().replace(/\.local$/, '').replace(/[<>&]/g, '')}.\nTừ giờ upload xong, có lỗi hay cần đăng nhập lại sẽ báo ở đây.\n\n${notifier.helpText()}`).catch(() => {});
    return { success: true, status: tgStatus(), url };
  } catch (e) {
    applyTelegram();
    return { success: false, message: e.message, url };
  }
});

ipcMain.handle('tg-cancel', () => { if (tg) tg.cancelPair(); return true; });

ipcMain.handle('tg-test', async () => {
  if (!tg || !tg.ready) return { success: false, message: 'Chưa kết nối Telegram' };
  try {
    await tg.sendNow(`🔔 Tin thử từ Snappy Drive — lúc ${formatFullTime(new Date())}.\n${notifier.statusText()}`);
    return { success: true };
  } catch (e) {
    return { success: false, message: e.network ? 'Không kết nối được Telegram' : e.code === 403 ? 'Bot bị chặn hoặc đã bị xoá khỏi nhóm — bấm Kết nối lại' : e.message };
  }
});

ipcMain.handle('tg-prefs', (_, patch) => {
  const t = tgSettings();
  const cur = mergePrefs(t.prefs || {});
  if (patch && typeof patch === 'object') {
    if (patch.events && typeof patch.events === 'object') for (const k of Object.keys(cur.events)) if (k in patch.events) cur.events[k] = !!patch.events[k];
    if (typeof patch.dailyAt === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(patch.dailyAt)) cur.dailyAt = patch.dailyAt;
    if ('hideNames' in patch) cur.hideNames = !!patch.hideNames;
    if ('commands' in patch) cur.commands = !!patch.commands;
  }
  t.prefs = cur;
  saveSettings();
  return tgStatus();
});

ipcMain.handle('tg-disconnect', () => {
  if (tg) { tg.stop(); tg.clearQueue(); tg.setToken(''); tg.setChat(null); }
  const t = tgSettings();
  const prefs = t.prefs;
  settings.telegram = prefs ? { prefs } : {};
  saveSettings();
  return tgStatus();
});

// ─── IPC: Monitoring ─────────────────────────────────────
ipcMain.handle('get-state', () => ({
  running: !!uploader,
  historyId: currentHistoryId || finalParentHistoryId,
  files: uploader ? uploader.getFileList() : [],
  config: currentConfig,
  stats: lastStats,
  done: lastDone,
}));

ipcMain.handle('start-monitoring', (_, config) => {
  if (uploader) return { success: false, message: 'Đang theo dõi rồi' };
  if (auth.busy) return { success: false, message: 'Đang chờ đăng nhập Google ở trình duyệt' };
  if (!config || typeof config.folderPath !== 'string' || !fs.existsSync(config.folderPath)) {
    return { success: false, message: 'Folder không tồn tại' };
  }
  const target = config.target === 'photos' ? 'photos' : 'drive';
  const albumName = String(config.albumName || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200);
  if (target === 'drive' && !FOLDER_ID_RE.test(config.folderId || '')) return { success: false, message: 'Folder ID không hợp lệ' };
  if (target === 'photos' && !albumName) return { success: false, message: 'Hãy nhập tên album' };

  allowedFolders.add(path.resolve(config.folderPath));
  currentConfig = {
    target,
    albumName: target === 'photos' ? albumName : null,
    concurrency: Math.min(32, Math.max(1, parseInt(config.concurrency, 10) || 8)),
    folderPath: config.folderPath,
    folderId: target === 'drive' ? config.folderId : null,
    overwrite: !!config.overwrite,
    autoSleep: !!config.autoSleep,
    sleepMinutes: Number(config.sleepMinutes) || 0,
    startFromName: (config.startFromName || '').trim(),
    expectedTotal: Math.max(0, parseInt(config.expectedTotal, 10) || 0),
    linkParentId: FOLDER_ID_RE.test(config.linkParentId || '') ? config.linkParentId : null,
    linkName: typeof config.linkName === 'string' ? config.linkName.slice(0, 300) : null,
    driveName: String(config.driveName || '').slice(0, 200),
  };
  lastDone = null;
  lastStats = null;

  const dest = target === 'photos'
    ? { dstFs: `${PHOTOS_REMOTE}:`, dstPrefix: `album/${toRclone(albumName)}/`, canReplace: false, link: 'https://photos.google.com/albums' }
    : { dstFs: driveFs(currentConfig.folderId), dstPrefix: '', canReplace: true, link: `https://drive.google.com/drive/folders/${currentConfig.folderId}` };
  uploader = new Uploader({ ...currentConfig, ...dest, rc, statsGroup: 'upload' });
  uploader.on('blocked', ({ message }) => {
    if (Notification.isSupported()) new Notification({ title: 'Snappy Drive — upload đã tạm dừng', body: message }).show();
  });
  uploader.on('blocked', (b) => { if (notifier) notifier.onBlocked(b); });
  uploader.on('log', (msg, type) => sendLog(msg, type));
  uploader.on('stats', onStats);
  uploader.on('done', onDone);
  uploader.on('files', (files) => send('files-update', files));
  uploader.once('stopped', onStopped);

  send('status-change', 'running');
  sendLog('▶ Bắt đầu theo dõi — ảnh sẽ được upload ngay khi export xong');
  sendLog(`📂 Folder: ${currentConfig.folderPath}`);
  sendLog(target === 'photos' ? `🖼 Google Photos — album “${albumName}”` : `🔗 Drive: ${config.driveName ? config.driveName + ' — ' : ''}${uploader.driveLink}`);
  sendLog(`⚡ ${currentConfig.concurrency} luồng song song qua một tiến trình rclone`);
  if (currentConfig.startFromName) sendLog(`⏭ Chỉ upload từ "${currentConfig.startFromName}" trở đi`, 'info');
  if (currentConfig.overwrite) sendLog('⚠️ Upload đè đang BẬT: file trùng tên trên Drive sẽ bị thay', 'warn');

  const prev = UploadLog.summarize(currentConfig.folderPath, currentConfig.startFromName, UploadLog.keyFor(currentConfig));
  if (prev.cumulativeUploaded > 0) sendLog(`📊 Phiên trước: đã upload ${prev.cumulativeUploaded}/${prev.localCount} file`, 'info');

  loadSettings();
  const finalForHistoryId = typeof config.finalForHistoryId === 'string' ? config.finalForHistoryId : null;
  if (finalForHistoryId) {
    const parentH = settings.history.find((x) => x.id === finalForHistoryId);
    if (!parentH) { stopUploader(); return { success: false, message: 'Không tìm thấy buổi gốc để gắn Final' }; }
    finalParentHistoryId = finalForHistoryId;
    currentHistoryId = null;
    parentH.finalFolderId = currentConfig.folderId;
    parentH.finalFolderPath = currentConfig.folderPath;
    parentH.final = {
      ...(parentH.final || {}),
      folderId: currentConfig.folderId,
      folderPath: currentConfig.folderPath,
      link: uploader.driveLink,
      startedAt: new Date().toISOString(),
      endedAt: null,
      completedAt: null,
      uploaded: 0,
      total: 0,
      onDrive: 0,
    };
    saveSettings();
    send('history-update', settings.history);
    if (notifier) notifier.onStart({ ...parentH, driveName: `${parentH.driveName || parentH.folderName} › Final`, link: uploader.driveLink });
    uploader.start();
    startSpeedPolling();
    return { success: true, historyId: finalParentHistoryId };
  }
  finalParentHistoryId = null;
  currentHistoryId = `job_${Date.now()}`;
  settings.history.unshift({
    id: currentHistoryId,
    folderPath: currentConfig.folderPath,
    folderName: path.basename(currentConfig.folderPath),
    target,
    albumName: currentConfig.albumName,
    driveFolderId: currentConfig.folderId,
    driveName: currentConfig.driveName,
    linkParentId: currentConfig.linkParentId,
    linkName: currentConfig.linkName,
    link: uploader.driveLink,
    startedAt: new Date().toISOString(),
    endedAt: null,
    uploaded: 0,
    total: 0,
    onDrive: 0,
  });
  settings.history = settings.history.slice(0, MAX_HISTORY);
  saveSettings();
  send('history-update', settings.history);
  if (notifier) notifier.onStart(settings.history[0]);

  uploader.start();
  startSpeedPolling();
  return { success: true, historyId: currentHistoryId };
});

ipcMain.handle('stop-monitoring', () => {
  stopUploader();
  return { success: true };
});

ipcMain.handle('cancel-upload', () => {
  if (uploader) {
    sendLog('🛑 Huỷ ngay — dừng mọi upload đang chạy', 'warn');
    uploader.cancel();
  }
  return { success: true };
});

ipcMain.handle('pause-upload', () => { if (uploader) uploader.pause(); return { success: true }; });
ipcMain.handle('resume-upload', () => { if (uploader) uploader.resume(); return { success: true }; });

ipcMain.handle('upload-now', () => {
  if (!uploader) return { success: false, message: 'Chưa có phiên theo dõi' };
  sendLog('🔎 Kiểm tra ngay: thử lại file lỗi và đối chiếu với Drive', 'info');
  uploader.forceCheck();
  return { success: true };
});
