const { app, BrowserWindow, ipcMain, dialog, shell, Notification, clipboard, powerSaveBlocker, Tray, Menu, nativeImage, protocol, net } = require('electron');
const { pathToFileURL } = require('url');
const path = require('path');
const fs = require('fs');
const { execFile, spawn } = require('child_process');
const os = require('os');
const { Uploader, UploadLog, TEXT_LOG_DIR } = require('./uploader');
const { resolveTarget, driveFs, toRclone } = require('./drive-target');
const { folderShootDate } = require('./exif');
const { RcloneRC, isNotFound } = require('./rclone-rc');
const downloads = require('./downloads');

// Fix PATH for macOS .app bundles (Homebrew paths not inherited)
const EXTRA_PATHS = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/homebrew/sbin', '/usr/local/sbin'];
const shellEnv = {
  ...process.env,
  PATH: [...EXTRA_PATHS, process.env.PATH].join(':'),
};

const FOLDER_ID_RE = /^[A-Za-z0-9_-]{10,}$/;
const PHOTOS_REMOTE = 'gphotos';

// ─── Một tiến trình rclone rcd dùng chung cho cả app ─────
// Cờ toàn cục: chunk 32MB cho file lớn, tải xuống 8 luồng/file
const rc = new RcloneRC({
  env: shellEnv,
  flags: ['--drive-chunk-size=32M', '--retries=1', '--low-level-retries=5', '--multi-thread-streams=8', '--multi-thread-cutoff=64M'],
});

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

// ─── Settings & history (userData/settings.json) ─────────
const SETTINGS_KEYS = ['viewMode', 'monthFolders', 'currentMonthId', 'driveRootId', 'driveRootName', 'byMonth', 'destMode', 'lastDriveLink', 'lastFolder', 'options', 'logOpen', 'target', 'browsePath', 'browseZoom', 'dlDest', 'speed'];
const MAX_HISTORY = 30;
let settings = null;

function settingsPath() { return path.join(app.getPath('userData'), 'settings.json'); }

function loadSettings() {
  if (settings) return settings;
  try { settings = JSON.parse(fs.readFileSync(settingsPath(), 'utf-8')); } catch { settings = {}; }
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

function registerImageProtocol() {
  protocol.handle('snappy', async (req) => {
    try {
      const u = new URL(req.url);
      const p = u.searchParams.get('p');
      if (!isAllowedFile(p) || !fs.existsSync(p)) return new Response('not found', { status: 404 });
      if (u.hostname === 'photo' && BROWSER_IMAGE.test(p)) return net.fetch(pathToFileURL(p).toString());
      const size = u.hostname === 'photo' ? 2000 : Math.min(512, Math.max(64, parseInt(u.searchParams.get('s'), 10) || 256));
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
if (!app.requestSingleInstanceLock()) {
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
    backgroundColor: '#0b0b0d',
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

app.whenReady().then(() => { registerImageProtocol(); createWindow(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

app.on('will-quit', () => rc.stop());

app.on('before-quit', (e) => {
  if (forceQuit) return;
  if ((uploader && uploader.isBusy()) || downloads.activeCount() > 0) {
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['Huỷ', 'Thoát'],
      defaultId: 0,
      cancelId: 0,
      message: 'Đang tải lên / tải về',
      detail: 'Thoát bây giờ sẽ dừng việc đang chạy. Ảnh chưa upload xong sẽ được upload ở lần chạy sau.',
    });
    if (choice === 0) { e.preventDefault(); return; }
  }
  forceQuit = true;
  if (uploader) uploader.cancel();
  downloads.cancelAll();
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
  if (uploader) return 'Hãy dừng upload trước';
  if (downloads.activeCount() > 0) return 'Hãy đợi tải về xong (hoặc huỷ) trước';
  return '';
}

const errText = (e) => String((e && (e.stderr || e.message)) || e || '').trim().split('\n').pop()
  .replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d \w+\s*:\s*/, '');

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
function updatePowerBlock(phase) {
  const needAwake = uploader && phase !== 'done' && phase !== 'stopped';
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
    if (!uploader || uploader.phase() !== 'done') return;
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
  updateHistory({ onDrive: summary.onDrive, total: summary.total, uploaded: summary.sessionUploaded, completedAt: new Date().toISOString() }, true);
  send('upload-done', summary);


  if (Notification.isSupported()) {
    const extra = summary.conflicts ? ` · ${summary.conflicts} file trùng tên` : '';
    const n = new Notification({
      title: '✅ Snappy Drive — đã upload xong',
      body: `${summary.onDrive}/${summary.total} ảnh đã có trên Drive${extra}`,
    });
    n.on('click', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } else createWindow(); });
    n.show();
  }
  if (app.dock) app.dock.bounce('informational');

  if (currentConfig?.autoSleep && currentConfig.sleepMinutes > 0) scheduleSleep(currentConfig.sleepMinutes);
}

function onStats(stats) {
  const prevPhase = lastStats?.phase;
  lastStats = stats;
  send('stats-update', stats);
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
  currentHistoryId = null;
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
  }, 1000);
}

// ─── IPC: Settings ───────────────────────────────────────
ipcMain.handle('get-settings', () => loadSettings());

ipcMain.handle('save-settings', (_, patch) => {
  loadSettings();
  if (patch && typeof patch === 'object') {
    for (const k of SETTINGS_KEYS) if (k in patch) settings[k] = patch[k];
  }
  saveSettings();
  return settings;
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

ipcMain.handle('list-folder', (_, folderPath, startFromName = '') => {
  if (typeof folderPath !== 'string' || !allowedFolders.has(path.resolve(folderPath))) return [];
  return UploadLog.listWithStatus(folderPath, startFromName);
});

ipcMain.handle('show-in-finder', (_, filePath) => { if (isAllowedFile(filePath)) shell.showItemInFolder(filePath); });

// Bật chia sẻ "Ai có link đều xem được" cho thư mục khách rồi trả về link
async function makePublicLink({ folderId, parentId, name }) {
  const params = parentId && name
    ? { fs: driveFs(parentId), remote: toRclone(name) }
    : { fs: driveFs(folderId), remote: '' };
  const out = await rc.call('operations/publiclink', params, 60000);
  if (!/^https:\/\//.test(out.url || '')) throw new Error('rclone không trả về link');
  return out.url;
}

ipcMain.handle('public-link', async (_, historyId) => {
  const h = loadSettings().history.find((x) => x.id === historyId);
  if (!h) return { success: false, message: 'Không tìm thấy buổi upload' };
  if (h.target === 'photos') return { success: false, message: 'Album Google Photos không tạo được link chia sẻ từ app — mở Google Photos để chia sẻ' };
  if (h.publicLink) return { success: true, url: h.publicLink, cached: true };
  if (!FOLDER_ID_RE.test(h.driveFolderId || '')) return { success: false, message: 'Thiếu ID thư mục Drive' };
  if (!h.linkParentId) {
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
    const url = await makePublicLink({ folderId: h.driveFolderId, parentId: h.linkParentId, name: h.linkName });
    h.publicLink = url;
    saveSettings();
    send('history-update', settings.history);
    return { success: true, url };
  } catch (e) {
    return { success: false, message: `Không bật được chia sẻ công khai: ${errText(e)}` };
  }
});

ipcMain.handle('read-folder-log', (_, folderPath, startFromName = '') => {
  if (typeof folderPath !== 'string' || !fs.existsSync(folderPath)) {
    return { hasLog: false, cumulativeUploaded: 0, localCount: 0, remaining: 0, totalSessions: 0 };
  }
  return UploadLog.summarize(folderPath, startFromName);
});

ipcMain.handle('select-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], title: 'Chọn folder Lightroom export ra' });
  if (result.canceled) return null;
  return result.filePaths[0];
});

ipcMain.handle('validate-drive-link', (_, url) => extractFolderId(url));

// ─── IPC: Setup checks ──────────────────────────────────
ipcMain.handle('check-rclone-full', async () => {
  const result = { installed: false, version: null, remoteExists: false, connectionOk: false, photosExists: false, quota: null, errorDetail: '' };
  try {
    const out = await rclone(['version'], 10000);
    const m = out.match(/rclone v([^\s]+)/);
    result.installed = true;
    result.version = m ? m[1] : 'unknown';
  } catch { result.errorDetail = 'rclone chưa được cài đặt'; return result; }

  try {
    const { remotes = [] } = await rc.call('config/listremotes', {}, 15000);
    result.remoteExists = remotes.includes('drive');
    result.photosExists = remotes.includes(PHOTOS_REMOTE);
    if (!result.remoteExists) {
      result.errorDetail = `Remote "drive" chưa tồn tại. Hiện có: ${remotes.length ? remotes.join(', ') : '(trống)'}`;
      return result;
    }
  } catch (err) { result.errorDetail = `Lỗi: ${errText(err)}`; return result; }

  try {
    const about = await rc.call('operations/about', { fs: 'drive:' }, 30000);
    result.connectionOk = true;
    result.quota = { used: about.used ?? null, total: about.total ?? null, free: about.free ?? null };
  } catch { result.errorDetail = 'Kết nối Google Drive thất bại. Token có thể đã hết hạn.'; }
  return result;
});

function runRcloneInteractive(args, okMessage) {
  const busy = busyReason();
  if (busy) return Promise.resolve({ success: false, message: busy });
  rc.stop(); // rcd tự chạy lại ở lệnh sau, đọc cấu hình mới
  return new Promise((resolve) => {
    const child = spawn('rclone', args, { stdio: ['ignore', 'pipe', 'pipe'], env: shellEnv });
    let out = '';
    const onData = (d) => { out += d; send('config-output', d.toString()); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', (code) => resolve(code === 0 ? { success: true, message: okMessage } : { success: false, message: `Lỗi: ${out.trim().split('\n').pop() || code}` }));
    child.on('error', (e) => resolve({ success: false, message: e.message }));
  });
}

ipcMain.handle('create-drive-remote', () => runRcloneInteractive(['config', 'create', 'drive', 'drive'], 'Remote "drive" đã tạo thành công!'));

ipcMain.handle('reconfigure-drive-remote', async () => {
  const busy = busyReason();
  if (busy) return { success: false, message: busy };
  rc.stop();
  try { await rclone(['config', 'delete', 'drive'], 10000); } catch { /* chưa có remote */ }
  return runRcloneInteractive(['config', 'create', 'drive', 'drive'], 'Đã cấu hình lại thành công!');
});

ipcMain.handle('reconnect-drive-remote', () => runRcloneInteractive(['config', 'reconnect', 'drive:'], 'Đã kết nối lại thành công!'));

// Google Photos: remote riêng tên "gphotos" (read_only=false để được upload)
ipcMain.handle('create-photos-remote', () => runRcloneInteractive(['config', 'create', PHOTOS_REMOTE, 'google photos', 'read_only=false'], 'Đã kết nối Google Photos!'));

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
    await rc.call('operations/list', { fs: driveFs(folderId), remote: '', opt: { dirsOnly: true, noModTime: true, noMimeType: true } }, 20000);
    return { hasAccess: true };
  } catch {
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

ipcMain.handle('drive-trash', async (_, spec, item) => {
  if (!item || typeof item.name !== 'string') return { success: false };
  const choice = dialog.showMessageBoxSync(mainWindow, {
    type: 'warning', buttons: ['Huỷ', 'Chuyển vào thùng rác'], defaultId: 0, cancelId: 0,
    message: `Chuyển “${item.name}” vào thùng rác Google Drive?`,
    detail: item.isDir ? 'Toàn bộ ảnh bên trong cũng vào thùng rác. Có thể khôi phục trong 30 ngày trên drive.google.com.' : 'Có thể khôi phục trong 30 ngày trên drive.google.com.',
  });
  if (choice !== 1) return { success: false, cancelled: true };
  try {
    const params = { fs: fsForSpec(spec), remote: toRclone(item.name) };
    await rc.call(item.isDir ? 'operations/purge' : 'operations/deletefile', params, 300000);
    return { success: true };
  } catch (e) { return { success: false, message: errText(e) }; }
});

ipcMain.handle('drive-public-link', async (_, spec, item) => {
  if (!item || typeof item.name !== 'string') return { success: false };
  const choice = dialog.showMessageBoxSync(mainWindow, {
    type: 'question', buttons: ['Huỷ', 'Chia sẻ công khai'], defaultId: 1, cancelId: 0,
    message: `Bật “Ai có link đều xem được” cho “${item.name}”?`,
  });
  if (choice !== 1) return { success: false, cancelled: true };
  try {
    const out = await rc.call('operations/publiclink', { fs: fsForSpec(spec), remote: toRclone(item.name) }, 60000);
    clipboard.writeText(out.url);
    return { success: true, url: out.url };
  } catch (e) { return { success: false, message: errText(e) }; }
});

// ─── IPC: Tải về ─────────────────────────────────────────
downloads.init(rc, (list) => send('downloads-update', list));

ipcMain.handle('select-dest-folder', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'], title: 'Chọn nơi lưu file tải về' });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('download-start', async (_, req) => {
  try {
    const speed = loadSettings().speed || {};
    const job = await downloads.start({ ...req, speed: { transfers: speed.dlTransfers, streams: speed.dlStreams } });
    return { success: true, job };
  } catch (e) { return { success: false, message: errText(e) }; }
});
ipcMain.handle('download-cancel', (_, id) => { downloads.cancel(id); return true; });
ipcMain.handle('download-clear', () => { downloads.clearFinished(); return true; });
ipcMain.handle('download-list', () => downloads.list());
ipcMain.handle('reveal-path', (_, p) => {
  if (typeof p === 'string' && path.isAbsolute(p) && fs.existsSync(p)) shell.openPath(p);
});

// ─── IPC: Monitoring ─────────────────────────────────────
ipcMain.handle('get-state', () => ({
  running: !!uploader,
  historyId: currentHistoryId,
  files: uploader ? uploader.getFileList() : [],
  config: currentConfig,
  stats: lastStats,
  done: lastDone,
}));

ipcMain.handle('start-monitoring', (_, config) => {
  if (uploader) return { success: false, message: 'Đang theo dõi rồi' };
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
  uploader.on('blocked', () => {
    if (Notification.isSupported()) new Notification({ title: 'Snappy Drive — Google tạm chặn upload', body: 'Có thể đã hết 750GB/ngày hoặc hết dung lượng. Upload đã tạm dừng.' }).show();
  });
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

  const prev = UploadLog.summarize(currentConfig.folderPath, currentConfig.startFromName);
  if (prev.cumulativeUploaded > 0) sendLog(`📊 Phiên trước: đã upload ${prev.cumulativeUploaded}/${prev.localCount} file`, 'info');

  loadSettings();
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
