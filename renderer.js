// ═══════════════════════════════════════════
// Snappy Drive — Renderer
// Việc chính: Tải ảnh lên · Tải ảnh về. Còn lại: Buổi đã tải lên · Thư mục trên Drive · Hướng dẫn · Cài đặt · Nhật ký
// ═══════════════════════════════════════════

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

// ─── State ────────────────────────────────
let settings = {};
let selectedFolder = '';
let destNameTouched = false;
let dateTouched = false;
let pendingMonthId = '';
let isRunning = false;
let hasStopped = false;
let lastPhase = 'idle';
let lastConfig = null;
let currentHistoryId = null;
let driveLink = '';
let setupOk = false;
let photosOk = false;
let target = 'drive'; // 'drive' | 'photos'
let fileList = [];
let fileFilter = 'all';
let viewerIndex = -1;
let viewerList = [];
const MAX_LOG_ENTRIES = 800;
const MAX_TILES = 1500;
const MAX_MONTHS = 8;

// ─── Helpers ──────────────────────────────
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text == null ? '' : String(text);
  return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const basename = (p) => p.replace(/\/+$/, '').split('/').pop();
const joinPath = (dir, name) => `${dir.replace(/\/+$/, '')}/${name}`;
const pad = (n) => String(n).padStart(2, '0');
const cleanSegment = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const driveUrl = (id) => `https://drive.google.com/drive/folders/${id}`;
const thumbUrl = (file, size = 256) => `snappy://thumb/?p=${encodeURIComponent(joinPath(selectedFolder, file.name))}&s=${size}&t=${file.mtimeMs || 0}`;
const photoUrl = (file) => `snappy://photo/?p=${encodeURIComponent(joinPath(selectedFolder, file.name))}&t=${file.mtimeMs || 0}`;

function stripLeadingDate(name) {
  return cleanSegment(String(name || '').replace(/^\s*\d{1,2}\s*[./\-_]\s*\d{1,2}(\s*[./\-_]\s*\d{2,4})?[\s\-_]+/, ''));
}
function todayIso() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function parseIso(iso) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ''); return m ? { y: m[1], m: m[2], d: m[3] } : null; }
function formatSize(bytes) {
  if (bytes == null || bytes < 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(bytes < 10 * 1024 ** 3 ? 2 : 1)} GB`;
  return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
}
function formatSpeed(bps) { return bps > 0 ? `${formatSize(bps)}/s` : ''; }
const fileUrl = (dir, f, size = 256) => `snappy://thumb/?p=${encodeURIComponent(joinPath(dir, f.name))}&s=${size}&t=${f.mtimeMs || 0}`;
function formatClock(iso) { if (!iso) return ''; const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
function formatDate(iso) { if (!iso) return ''; const d = new Date(iso); return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}, ${pad(d.getHours())}:${pad(d.getMinutes())}`; }
function formatEta(sec) {
  if (sec == null || !isFinite(sec)) return '';
  if (sec < 60) return `Còn khoảng ${Math.max(1, sec)} giây`;
  const m = Math.round(sec / 60);
  return m < 60 ? `Còn khoảng ${m} phút` : `Còn khoảng ${Math.floor(m / 60)} giờ ${m % 60} phút`;
}
function saveSettings(patch) { Object.assign(settings, patch); window.api.saveSettings(patch); }

let toastTimer = null;
function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

// ═══════════════════════════════════════════
// Kết nối Google Drive (sheet)
// ═══════════════════════════════════════════
const checkInstalled = $('#check-installed');
const checkRemote = $('#check-remote');
const checkConnection = $('#check-connection');
const checkPhotos = $('#check-photos');
const btnInstallHelp = $('#btn-install-help');
const btnCreateRemote = $('#btn-create-remote');
const btnCreatePhotos = $('#btn-create-photos');
const btnReconnect = $('#btn-reconnect');
const btnReconfigure = $('#btn-reconfigure');
const btnRecheck = $('#btn-recheck');
const btnCancelAuth = $('#btn-cancel-auth');
const btnClientId = $('#btn-client-id');
const btnClientJson = $('#btn-client-json');
const configOutputPanel = $('#config-output-panel');
const configOutput = $('#config-output');
const installInstructions = $('#install-instructions');

const openSetup = () => go('settings');
const DEST = () => (target === 'photos' ? 'Photos' : 'Drive');

function setCheckState(el, state, detail) {
  const icons = {
    loading: '<span class="spinner"></span>',
    pass: '<span class="check-pass">✓</span>',
    fail: '<span class="check-fail">✕</span>',
    pending: '<span class="check-pending">○</span>',
  };
  el.querySelector('.check-icon').innerHTML = icons[state] || icons.pending;
  if (detail) el.querySelector('.check-detail').textContent = detail;
}

function setAccount(state, text, name) {
  $('#acc-dot').className = `dot ${state}`;
  $('#acc-status').textContent = text;
  if (name) $('#acc-name').textContent = name;
}

function setSetupOk(ok, message) {
  setupOk = ok;
  $('#setup-alert').classList.toggle('hidden', ok);
  if (!ok) { $('#setup-alert-text').textContent = message || 'Chưa kết nối Google Drive'; setAccount('bad', message || 'Chưa kết nối'); }
  refresh();
}

async function runSetupChecks({ openOnFail = false } = {}) {
  btnRecheck.disabled = true;
  installInstructions.classList.add('hidden');
  for (const b of [btnInstallHelp, btnCreateRemote, btnReconnect, btnReconfigure, btnCreatePhotos]) b.classList.add('hidden');
  setCheckState(checkInstalled, 'loading', 'Đang kiểm tra...');
  setCheckState(checkRemote, 'pending', 'Chờ...');
  setCheckState(checkConnection, 'pending', 'Chờ...');
  setCheckState(checkPhotos, 'pending', 'Chờ...');
  setAccount('', 'Đang kiểm tra…');

  const r = await window.api.checkRcloneFull();
  const fail = (msg) => { btnRecheck.disabled = false; setSetupOk(false, msg); if (openOnFail) openSetup(); };

  if (!r.installed) {
    setCheckState(checkInstalled, 'fail', 'Chưa cài đặt');
    btnInstallHelp.classList.remove('hidden');
    installInstructions.classList.remove('hidden');
    return fail('Chưa cài rclone');
  }
  setCheckState(checkInstalled, 'pass', `Phiên bản ${r.version}`);

  photosOk = !!r.photosExists;
  renderResume();
  setCheckState(checkPhotos, photosOk ? 'pass' : 'pending', photosOk ? 'Đã đăng nhập' : 'Chưa đăng nhập — cần khi chọn tải lên Google Photos');
  btnCreatePhotos.classList.toggle('hidden', photosOk);

  const cidStatus = $('#client-id-status');
  cidStatus.textContent = r.ownClientId ? '✓ Đang dùng làn riêng' : 'Đang dùng chung';
  cidStatus.className = `chip ${r.ownClientId ? 'ok' : 'warn'}`;
  $('#cid-card .cid-lead').classList.toggle('hidden', !!r.ownClientId);
  sharedClient = !!r.remoteExists && !r.ownClientId;
  renderSharedCard();

  if (!r.remoteExists) {
    setCheckState(checkRemote, 'fail', r.errorDetail || 'Chưa kết nối tài khoản');
    btnCreateRemote.classList.remove('hidden');
    return fail('Chưa kết nối tài khoản Google');
  }
  setCheckState(checkRemote, 'pass', 'Đã đăng nhập');
  if (!r.connectionOk) {
    setCheckState(checkConnection, 'fail', r.errorDetail || 'Kết nối thất bại');
    btnReconnect.classList.remove('hidden');
    return fail(r.authFailed ? 'Google Drive cần đăng nhập lại' : 'Chưa kết nối được Google Drive');
  }
  const q = r.quota || {};
  const quotaText = q.used != null ? (q.total ? `Đã dùng ${formatSize(q.used)} / ${formatSize(q.total)}` : `Đã dùng ${formatSize(q.used)}`) : 'Hoạt động tốt';
  setCheckState(checkConnection, 'pass', r.warning || quotaText);
  btnRecheck.disabled = false;
  btnReconfigure.classList.remove('hidden');
  setAccount(r.warning ? 'warn' : 'ok', r.warning ? 'Google đang chậm' : q.total ? `${formatSize(q.used)} / ${formatSize(q.total)}` : 'Đã đăng nhập', 'Google Drive');
  setSetupOk(true);
}

function appendConfigOutput(text) { configOutput.textContent += text; configOutput.scrollTop = configOutput.scrollHeight; }
window.api.onConfigOutput(appendConfigOutput);

async function runSetupAction(btn, busyLabel, intro, fn) {
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner${btn.classList.contains('btn-primary') ? ' light' : ''}"></span> ${busyLabel}`;
  configOutput.textContent = intro;
  configOutputPanel.classList.remove('hidden');
  btnCancelAuth.classList.remove('hidden');
  configOutputPanel.scrollIntoView({ block: 'nearest' });
  const result = await fn();
  btnCancelAuth.classList.add('hidden');
  appendConfigOutput(result.success ? '\n✓ ' + result.message : '\n✕ ' + result.message);
  btn.disabled = false;
  btn.innerHTML = label;
  if (result.success) { await sleep(800); runSetupChecks(); }
  return result.success;
}
btnCreateRemote.addEventListener('click', () => runSetupAction(btnCreateRemote, 'Đang mở...', 'Trình duyệt sẽ mở để đăng nhập Google...\n', window.api.createDriveRemote));
btnCreatePhotos.addEventListener('click', () => runSetupAction(btnCreatePhotos, 'Đang mở...', 'Trình duyệt sẽ mở để cho phép truy cập Google Photos...\n', window.api.createPhotosRemote));
btnReconnect.addEventListener('click', () => runSetupAction(btnReconnect, 'Đang mở...', 'Trình duyệt sẽ mở để đăng nhập lại Google...\n', window.api.reconnectDriveRemote));
btnReconfigure.addEventListener('click', () => runSetupAction(btnReconfigure, 'Đang mở...', 'Trình duyệt sẽ mở để đăng nhập tài khoản mới (kết nối cũ chỉ bị thay khi đăng nhập xong)...\n', window.api.reconfigureDriveRemote));
btnCancelAuth.addEventListener('click', () => window.api.cancelAuth());
btnClientId.addEventListener('click', async () => {
  const id = $('#client-id').value.trim();
  const secret = $('#client-secret').value.trim();
  if (!id || !secret) { toast('Dán cả Client ID và Client Secret'); return; }
  useClientId(id, secret, btnClientId);
});
btnClientJson.addEventListener('click', async () => {
  const r = await window.api.pickClientJson();
  if (r.cancelled) return;
  if (!r.success) { toast(r.message, 5000); return; }
  useClientId(r.id, r.secret, btnClientJson);
});
async function useClientId(id, secret, btn) {
  const ok = await runSetupAction(btn, 'Đang mở...', 'Trình duyệt sẽ mở để đăng nhập. Thấy “Google chưa xác minh ứng dụng này” thì bấm Nâng cao → Đi tới Snappy Drive → Cho phép.\n', () => window.api.setClientId(id, secret));
  if (ok) { $('#client-id').value = ''; $('#client-secret').value = ''; $('#cid-details').open = false; toast('Xong! App đã có làn riêng tới Google', 4000); }
}
$$('[data-url]').forEach((b) => b.addEventListener('click', () => window.api.openUrl(b.dataset.url)));
window.addEventListener('online', () => { if (!setupOk) runSetupChecks(); });
btnInstallHelp.addEventListener('click', () => installInstructions.classList.toggle('hidden'));
$('#link-rclone').addEventListener('click', (e) => { e.preventDefault(); window.api.openUrl('https://rclone.org/downloads/'); });
btnRecheck.addEventListener('click', () => runSetupChecks());
$('#btn-open-setup').addEventListener('click', openSetup);
$('#account').addEventListener('click', openSetup);

// Tốc độ
const speedSettings = () => ({ concurrency: 8, dlTransfers: 8, ...(settings.speed || {}) });
function applySpeed() {
  const sp = speedSettings();
  $('#opt-concurrency').value = String(sp.concurrency);
  $('#opt-dl-transfers').value = String(sp.dlTransfers);
}
for (const [id, key] of [['#opt-concurrency', 'concurrency'], ['#opt-dl-transfers', 'dlTransfers']]) {
  $(id).addEventListener('change', () => { saveSettings({ speed: { ...speedSettings(), [key]: parseInt($(id).value, 10) } }); toast('Đã lưu — áp dụng cho lượt tiếp theo'); });
}

// ═══════════════════════════════════════════
// Trang + tiêu đề + tải lên Google Photos / DRIVE
// ═══════════════════════════════════════════
// Màu nền
function applyTheme() {
  const t = settings.theme === 'dark' || settings.theme === 'system' ? settings.theme : 'light'; // mặc định sáng
  $$('#theme-toggle .seg').forEach((b) => b.classList.toggle('active', b.dataset.theme === t));
}
$$('#theme-toggle .seg').forEach((b) => b.addEventListener('click', () => { saveSettings({ theme: b.dataset.theme }); applyTheme(); }));

const PAGES = {
  upload: { title: 'Tải ảnh lên', sub: 'Chọn thư mục ảnh, chọn nơi lưu, rồi bấm Bắt đầu. Ảnh export xong đến đâu lên Drive đến đó.' },
  browse: { title: 'Chọn thư mục ảnh', sub: 'Bấm đúp để mở thư mục, rồi bấm “Tải lên thư mục này”.', nav: 'upload' },
  download: { title: 'Tải ảnh về', sub: 'Dán link Google Drive người khác gửi để tải về máy.' },
  filter: { title: 'Lọc ảnh khách chọn', sub: 'Dán mã ảnh khách gửi, app chép đúng những ảnh đó ra thư mục Lọc.' },
  history: { title: 'Buổi đã tải lên', sub: 'Lấy lại link gửi khách hoặc tải tiếp buổi còn dở.' },
  drive: { title: 'Thư mục trên Drive', sub: 'Xem, tạo thư mục, chia sẻ và tải về.' },
  guide: { title: 'Hướng dẫn', sub: 'App làm gì và dùng thế nào.' },
  settings: { title: 'Cài đặt', sub: 'Đăng nhập Google và tốc độ.' },
  log: { title: 'Nhật ký', sub: 'Chi tiết từng ảnh, chỉ cần xem khi có lỗi.' },
};
let currentPage = 'upload';
const pageEnter = {};

function go(page) {
  if (!PAGES[page]) return;
  currentPage = page;
  let p = PAGES[page];
  if (page === 'browse' && br.purpose === 'filter') p = { title: 'Chọn thư mục ảnh để lọc', sub: 'Bấm đúp để mở thư mục, rồi bấm “Lọc thư mục này”.', nav: 'filter' };
  if (page === 'browse' && br.purpose === 'replace') p = { title: 'Chọn thư mục bản xuất mới', sub: 'Mở thư mục ảnh vừa xuất lại từ Lightroom, rồi bấm “Dùng bản này để thay”.', nav: 'history' };
  $('#page-title').textContent = p.title;
  $('#page-sub').textContent = p.sub;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.page === (p.nav || page)));
  for (const k of Object.keys(PAGES)) $(`#page-${k}`).classList.toggle('hidden', k !== page);
  if (pageEnter[page]) pageEnter[page]();
  if (typeof renderPageRefresh === 'function') renderPageRefresh();
}
window.api.onMenuGo((page) => (page === 'open-folder' ? chooseFolder() : page === 'refresh' ? refreshPage() : go(page)));

// ─── Làm mới trang đang xem (nút ↻ ở góc phải tiêu đề, hoặc ⌘R) ───
// Trang "Chọn thư mục ảnh" và "Thư mục trên Drive" đã có nút làm mới riêng trên thanh công cụ.
const pageRefresh = {
  upload: async () => { if (selectedFolder) await refreshFolderInfo(); await renderRecent(); },
  browse: () => $('#br-refresh').click(),
  drive: () => $('#dm-refresh').click(),
  download: async () => renderDownloads(await window.api.downloadList()),
  filter: async () => { if (fltIsDrive()) await fltPreview({ refresh: true }); else { flt.photos = null; flt.gridFor = ''; await fltRefresh(); } },
  history: async () => { const s = await window.api.getSettings(); settings.history = s.history; renderHistory(settings.history); },
  settings: async () => { await Promise.all([runSetupChecks(), window.api.tgStatus().then(renderTg)]); },
};
const OWN_REFRESH = new Set(['browse', 'drive']);
function renderPageRefresh() {
  $('#page-refresh').classList.toggle('hidden', !pageRefresh[currentPage] || OWN_REFRESH.has(currentPage));
}
async function refreshPage() {
  const fn = pageRefresh[currentPage];
  if (!fn) return;
  const btn = OWN_REFRESH.has(currentPage) ? null : $('#page-refresh');
  if (btn) { btn.classList.remove('spin'); void btn.offsetWidth; btn.classList.add('spin'); }
  try { await fn(); } catch (e) { toast(`Không làm mới được: ${e.message || e}`); }
}
$('#page-refresh').addEventListener('click', refreshPage);
renderPageRefresh();
$$('.nav-item').forEach((b) => b.addEventListener('click', () => go(b.dataset.page)));
$$('[data-go]').forEach((b) => b.addEventListener('click', () => go(b.dataset.go)));

function setTarget(t, { persist = true } = {}) {
  if (isRunning) { toast('Đang tải lên — dừng trước khi đổi nơi lưu'); return; }
  target = t === 'photos' ? 'photos' : 'drive';
  $$('.target-toggle .pill').forEach((b) => { b.classList.toggle('active', b.dataset.target === target); b.setAttribute('aria-checked', String(b.dataset.target === target)); });
  $('#dest-drive').classList.toggle('hidden', target !== 'drive');
  $('#dest-photos').classList.toggle('hidden', target !== 'photos');
  $$('.drive-only').forEach((el) => el.classList.toggle('hidden', target !== 'drive'));
  if (persist) saveSettings({ target });
  if (target === 'photos' && !photosOk && setupOk) toast('Chưa kết nối Google Photos — vào Cài đặt để kết nối', 3500);
  refresh();
}
$$('.target-toggle .pill').forEach((b) => b.addEventListener('click', () => setTarget(b.dataset.target)));

// ═══════════════════════════════════════════
// Folder ảnh (kéo thả / chọn)
// ═══════════════════════════════════════════
const dropHero = $('#drop-hero');
const workspace = $('#workspace');
const dragOverlay = $('#drag-overlay');

async function setFolder(folderPath, { quiet = false } = {}) {
  if (!folderPath || isRunning) return false;
  if (!(await window.api.validateFolder(folderPath))) {
    if (!quiet) toast('Hãy chọn một folder, không phải file');
    return false;
  }
  const isNew = folderPath !== selectedFolder;
  selectedFolder = folderPath;
  hasStopped = false;
  dropHero.classList.add('hidden');
  workspace.classList.remove('hidden');
  $('#folder-name').textContent = basename(folderPath);
  $('#folder-name').title = folderPath;
  if (isNew) { destNameTouched = false; dateTouched = false; tileMap.clear(); $('#file-grid').innerHTML = ''; }
  if (!destNameTouched) destNameInput.value = stripLeadingDate(basename(folderPath));
  saveSettings({ lastFolder: folderPath });
  await refreshFolderInfo();
  renderRecent();
  if (!dateTouched) await loadShootDate();
  refresh();
  return true;
}

function clearFolder() {
  selectedFolder = '';
  destNameTouched = false;
  dateTouched = false;
  destNameInput.value = '';
  shootDateInput.value = '';
  shootDateHint.textContent = '';
  expectedTotalInput.value = '';
  tileMap.clear();
  $('#file-grid').innerHTML = '';
  fileList = [];
  workspace.classList.add('hidden');
  dropHero.classList.remove('hidden');
  saveSettings({ lastFolder: null });
  refresh();
  renderRecent();
  renderResume();
}

async function chooseFolder() {
  if (isRunning) { go('upload'); return; }
  const folder = await window.api.selectFolder();
  if (folder && (await setFolder(folder))) go('upload');
}

// Khi chưa chạy: đọc danh sách ảnh + trạng thái từ log của folder
// Nơi lưu đang chọn → app chỉ báo "đã lên" đúng với nơi đó
function destHint() {
  if (target === 'photos') return { target: 'photos', albumName: albumName() };
  const m = currentMonth();
  if (!m) return {};
  return directModeCheckbox.checked ? { folderId: m.id } : { parentId: m.id, name: clientFolderName() };
}
let folderInfoSeq = 0;
let lastDestHint = '';
let destHintTimer = null;

async function refreshFolderInfo() {
  if (!selectedFolder || isRunning || hasStopped) return;
  const seq = ++folderInfoSeq;
  const list = await window.api.listFolder(selectedFolder, getStartFromName(), destHint());
  if (seq !== folderInfoSeq || isRunning || hasStopped) return;
  renderFiles(list);
  const done = list.filter((f) => f.status === 'done').length;
  $('#folder-meta').textContent = list.length === 0
    ? 'Folder đang trống — ảnh export vào sẽ tự hiện ở đây'
    : done ? `${list.length} ảnh · ${done} đã có trên ${DEST()}` : `${list.length} ảnh · chưa tải lên`;
  renderIdleProgress(done, list.length);
}
setInterval(() => { if (!document.hidden) refreshFolderInfo(); }, 4000);

dropHero.addEventListener('click', chooseFolder);
dropHero.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); chooseFolder(); } });
$('#btn-choose-folder').addEventListener('click', (e) => { e.stopPropagation(); chooseFolder(); });
$('#btn-go-browse').addEventListener('click', (e) => { e.stopPropagation(); openBrowse('upload'); });

// Thư mục gần đây
async function renderRecent() {
  const ok = [];
  for (const p of [...new Set((settings.history || []).map((h) => h.folderPath))]) {
    if (ok.length < 4 && p !== selectedFolder && (await window.api.validateFolder(p))) ok.push(p);
  }
  $('#recent').classList.toggle('hidden', !ok.length);
  $('#recent-list').replaceChildren(...ok.map((p) => {
    const b = Object.assign(document.createElement('button'), { className: 'btn btn-small', title: p });
    b.append(Object.assign(document.createElement('span'), { textContent: basename(p) }));
    b.addEventListener('click', (e) => { e.stopPropagation(); setFolder(p); });
    return b;
  }));
}

// Nhắc tạo Client ID riêng (Client ID chung của rclone sắp bị khoá)
let sharedClient = false;
let sharedSkipped = false;
function renderSharedCard() { $('#shared-card').classList.toggle('hidden', !sharedClient || sharedSkipped || isRunning); }
function openClientIdGuide() { go('settings'); $('#cid-details').open = true; $('#cid-card').scrollIntoView({ behavior: 'smooth' }); }
$('#btn-shared-skip').addEventListener('click', () => { sharedSkipped = true; renderSharedCard(); });
$('#btn-shared-go').addEventListener('click', openClientIdGuide);

// Nhắc buổi gần đây còn dở dang
let resumeEntry = null;
async function renderResume() {
  let found = null;
  if (!isRunning && !hasStopped) {
    const seen = new Set();
    for (const h of settings.history || []) {
      if (seen.has(h.folderPath)) continue; // chỉ xét lần chạy mới nhất của mỗi thư mục
      seen.add(h.folderPath);
      const left = (h.total || 0) - (h.onDrive || 0);
      if (!h.endedAt || h.completedAt || left <= 0 || h.id === settings.dismissedResume) continue;
      if (Date.now() - new Date(h.startedAt).getTime() > 14 * 86400000) break;
      if (h.target === 'photos' && !photosOk) continue;
      if (await window.api.validateFolder(h.folderPath)) { found = h; break; }
    }
  }
  resumeEntry = found;
  $('#resume-card').classList.toggle('hidden', !found);
  if (!found) return;
  $('#resume-title').textContent = `Buổi “${basename(found.folderPath)}” còn ${found.total - found.onDrive} ảnh chưa lên`;
  $('#resume-sub').textContent = `${formatDate(found.startedAt)} · ${found.driveName || 'Google Drive'}`;
}
$('#btn-resume-skip').addEventListener('click', () => { if (resumeEntry) saveSettings({ dismissedResume: resumeEntry.id }); renderResume(); });
$('#btn-resume-go').addEventListener('click', () => { if (resumeEntry) resumeSession(resumeEntry); });
$('#btn-change-folder').addEventListener('click', chooseFolder);

let dragDepth = 0;
document.addEventListener('dragenter', (e) => {
  e.preventDefault();
  if (isRunning) return;
  dragDepth++;
  if (currentPage === 'upload' && workspace.classList.contains('hidden')) dropHero.classList.add('dragover');
  else dragOverlay.classList.remove('hidden');
});
document.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; dropHero.classList.remove('dragover'); dragOverlay.classList.add('hidden'); }
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropHero.classList.remove('dragover');
  dragOverlay.classList.add('hidden');
  const file = e.dataTransfer.files[0];
  if (file && currentPage === 'filter') { fltDrop(window.api.getPathForFile(file)); return; }
  if (file && !isRunning) setFolder(window.api.getPathForFile(file)).then((ok) => { if (ok) go('upload'); });
});

// ═══════════════════════════════════════════
// Đích đến: thư mục tháng + ngày chụp + tên khách
// ═══════════════════════════════════════════
const monthSelect = $('#month-select');
const monthLinkInput = $('#month-link');
const monthNameInput = $('#month-name');
const monthStatus = $('#month-status');
const btnSaveMonth = $('#btn-save-month');
const shootDateInput = $('#shoot-date');
const shootDateHint = $('#shoot-date-hint');
const destNameInput = $('#dest-name');
const expectedTotalInput = $('#expected-total');

const months = () => settings.monthFolders || [];
const currentMonth = () => months().find((m) => m.id === settings.currentMonthId) || null;

function renderMonths({ adding = false } = {}) {
  const list = months();
  const showAdd = adding || list.length === 0;
  $('#month-pick').classList.toggle('hidden', showAdd);
  $('#month-add').classList.toggle('hidden', !showAdd);
  $('#btn-cancel-month').classList.toggle('hidden', list.length === 0);
  $('#month-actions').classList.toggle('hidden', showAdd || !list.length);
  monthSelect.innerHTML = list.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`).join('');
  if (settings.currentMonthId) monthSelect.value = settings.currentMonthId;
  refresh();
}

function suggestMonthName() {
  const p = parseIso(shootDateInput.value) || parseIso(todayIso());
  return `T${Number(p.m)}/${p.y}`;
}

let monthTimer = null;
let monthSeq = 0;
monthLinkInput.addEventListener('input', () => {
  pendingMonthId = '';
  btnSaveMonth.disabled = true;
  clearTimeout(monthTimer);
  const url = monthLinkInput.value.trim();
  if (!url) { monthStatus.innerHTML = ''; return; }
  monthTimer = setTimeout(async () => {
    const seq = ++monthSeq;
    const id = await window.api.validateDriveLink(url);
    if (seq !== monthSeq) return;
    if (!id) { monthStatus.innerHTML = '<span class="bad">Link không hợp lệ — copy link thư mục từ Google Drive</span>'; return; }
    monthStatus.innerHTML = '<span class="wait">Đang kiểm tra quyền truy cập…</span>';
    const r = await window.api.checkFolderAccess(id);
    if (seq !== monthSeq) return;
    if (!r.hasAccess) { monthStatus.innerHTML = `<span class="bad">${escapeHtml(r.error)}</span>`; return; }
    pendingMonthId = id;
    if (!monthNameInput.value.trim()) monthNameInput.value = suggestMonthName();
    monthStatus.innerHTML = '<span class="ok">Có quyền truy cập · đặt tên rồi bấm Lưu</span>';
    btnSaveMonth.disabled = false;
    monthNameInput.focus();
    monthNameInput.select();
  }, 450);
});

function saveMonth() {
  if (!pendingMonthId) return;
  const name = cleanSegment(monthNameInput.value) || suggestMonthName();
  const list = [{ id: pendingMonthId, name }, ...months().filter((m) => m.id !== pendingMonthId)].slice(0, MAX_MONTHS);
  saveSettings({ monthFolders: list, currentMonthId: pendingMonthId });
  pendingMonthId = '';
  monthLinkInput.value = '';
  monthNameInput.value = '';
  monthStatus.innerHTML = '';
  btnSaveMonth.disabled = true;
  renderMonths();
  toast(`Đã lưu thư mục ${name}`);
}
btnSaveMonth.addEventListener('click', saveMonth);
monthNameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveMonth(); });
$('#btn-month-menu').addEventListener('click', () => { renderMonths({ adding: true }); monthLinkInput.focus(); });
$('#btn-cancel-month').addEventListener('click', () => { monthLinkInput.value = ''; monthStatus.innerHTML = ''; renderMonths(); });
$('#btn-open-month').addEventListener('click', () => { const m = currentMonth(); if (m) window.api.openUrl(driveUrl(m.id)); });
monthSelect.addEventListener('change', () => { saveSettings({ currentMonthId: monthSelect.value }); refresh(); });

async function loadShootDate() {
  if (!selectedFolder) return;
  shootDateHint.textContent = 'Đang đọc ngày chụp…';
  const r = await window.api.readShootDate(selectedFolder);
  if (dateTouched) return;
  if (r.date) {
    shootDateInput.value = r.date;
    shootDateHint.textContent = 'Ngày chụp lấy từ thông tin ảnh (EXIF).';
  } else {
    shootDateInput.value = todayIso();
    shootDateHint.textContent = r.images ? 'Ảnh không có ngày chụp — đang dùng hôm nay.' : 'Folder chưa có ảnh — đang dùng hôm nay.';
  }
  refresh();
}
shootDateInput.addEventListener('input', () => { dateTouched = true; shootDateHint.textContent = ''; refresh(); });
destNameInput.addEventListener('input', () => { destNameTouched = true; refresh(); });

const albumInput = $('#album-name');
albumInput.addEventListener('input', () => refresh());
function albumName() { return cleanSegment(albumInput.value) || clientFolderName(); }

function clientFolderName() {
  const p = parseIso(shootDateInput.value);
  const name = cleanSegment(destNameInput.value);
  return p && name ? `${p.d}/${p.m} ${name}` : null;
}

const MONTH_RE = /(?:^|[^a-zà-ỹ])(?:t|th|thg|tháng|thang)\s*\.?\s*0?(\d{1,2})(?!\d)/i; // T11, Tháng 11, T11/2026

function monthMismatch() {
  const m = currentMonth();
  const p = parseIso(shootDateInput.value);
  if (target !== 'drive' || !m || !p || directModeCheckbox.checked) return null;
  const mm = MONTH_RE.exec(m.name);
  const my = /(20\d{2})/.exec(m.name);
  if (!mm || (Number(mm[1]) === Number(p.m) && (!my || my[1] === p.y))) return null;
  const better = months().find((x) => {
    const t = MONTH_RE.exec(x.name);
    const y = /(20\d{2})/.exec(x.name);
    return t && Number(t[1]) === Number(p.m) && (!y || y[1] === p.y);
  });
  return { y: Number(p.y), m: Number(p.m), better };
}

// App tự tìm thư mục của tháng chụp, nằm cạnh thư mục tháng đang dùng (VD 2026 › T11 → 2026 › T12)
const monthLookup = new Map(); // "id|2026-12" -> 'pending' | null | { found, id, name, path }
async function lookupMonth(key, cur, w) {
  monthLookup.set(key, 'pending');
  const r = await window.api.monthFolder(cur.id, w.y, w.m, false);
  if (r.success) monthLookup.set(key, r.result || null); else { monthLookup.set(key, null); setTimeout(() => monthLookup.delete(key), 60000); }
  renderMonthWarning();
}
function useMonth(id, name, year) {
  const label = /20\d{2}/.test(name) ? name : `${name}/${year}`;
  const list = [{ id, name: label }, ...months().filter((m) => m.id !== id)].slice(0, MAX_MONTHS);
  saveSettings({ monthFolders: list, currentMonthId: id });
  renderMonths();
  toast(`Đang lưu vào ${label}`);
}

let monthWarnKey = '';
function renderMonthWarning() {
  const box = $('#month-warning');
  const w = monthMismatch();
  if (!w) { box.classList.add('hidden'); monthWarnKey = ''; return; }
  const cur = currentMonth();
  const key = `${cur.id}|${w.y}-${w.m}`;
  if (!w.better && setupOk && !monthLookup.has(key)) lookupMonth(key, cur, w);
  const hit = w.better ? null : monthLookup.get(key);

  let text = 'Bấm “Thêm” để dán link thư mục đúng tháng.';
  let label = '';
  if (w.better) { text = ''; label = `Chuyển sang ${w.better.name}`; }
  else if (hit === 'pending') text = 'Đang tìm thư mục đúng tháng trên Drive…';
  else if (hit && hit.found) { text = ''; label = `Dùng ${hit.path}`; }
  else if (hit) { text = `Trên Drive chưa có thư mục ${hit.path}.`; label = `Tạo ${hit.name} và dùng`; }

  box.classList.remove('hidden');
  const state = `${key}|${text}|${label}`;
  if (state === monthWarnKey) return; // không vẽ lại khi không đổi, để nút bấm không bị mất
  monthWarnKey = state;
  box.innerHTML = `Ảnh chụp tháng ${w.m}/${w.y} nhưng đang chọn <b>${escapeHtml(cur.name)}</b>. ${escapeHtml(text)}`;
  if (!label) return;
  const b = Object.assign(document.createElement('button'), { className: 'btn btn-small', textContent: label });
  b.addEventListener('click', async () => {
    if (w.better) { saveSettings({ currentMonthId: w.better.id }); renderMonths(); return; }
    if (hit.found) { useMonth(hit.id, hit.name, w.y); return; }
    b.disabled = true;
    b.textContent = 'Đang tạo…';
    const r = await window.api.monthFolder(cur.id, w.y, w.m, true);
    monthLookup.delete(key);
    monthWarnKey = '';
    if (r.success && r.result && r.result.found) useMonth(r.result.id, r.result.name, w.y);
    else { toast(r.message || 'Không tạo được thư mục', 4500); renderMonthWarning(); }
  });
  box.append(document.createElement('br'), b);
}

function renderPathPreview() {
  const el = $('#path-preview');
  if (target === 'photos') {
    const a = albumName();
    el.innerHTML = a ? `Google Photos<span class="sep">›</span><b>${escapeHtml(a)}</b>` : '';
    el.classList.toggle('hidden', !a);
    return;
  }
  const m = currentMonth();
  if (!m) { el.classList.add('hidden'); return; }
  if (directModeCheckbox.checked) {
    el.innerHTML = `Lưu thẳng vào <b>${escapeHtml(m.name)}</b>`;
  } else {
    const client = clientFolderName();
    if (!client) { el.classList.add('hidden'); return; }
    el.innerHTML = `${escapeHtml(m.name)}<span class="sep">›</span><b>${escapeHtml(client)}</b>`;
  }
  el.classList.remove('hidden');
}

// ═══════════════════════════════════════════
// Tuỳ chọn
// ═══════════════════════════════════════════
const directModeCheckbox = $('#direct-mode');
const autoSleepCheckbox = $('#auto-sleep');
const sleepMinutesSelect = $('#sleep-minutes');
const startFromCheckbox = $('#start-from-file-checkbox');
const startFromInput = $('#start-from-file-input');
const overwriteCheckbox = $('#overwrite');

const getStartFromName = () => (startFromCheckbox.checked ? startFromInput.value.trim() : '');
function readOptions() {
  return {
    directMode: directModeCheckbox.checked,
    autoSleep: autoSleepCheckbox.checked,
    sleepMinutes: parseInt(sleepMinutesSelect.value, 10),
    overwrite: overwriteCheckbox.checked,
  };
}
function applyOptions(o = {}) {
  if ('directMode' in o) directModeCheckbox.checked = !!o.directMode;
  if ('autoSleep' in o) autoSleepCheckbox.checked = !!o.autoSleep;
  if (o.sleepMinutes) sleepMinutesSelect.value = String(o.sleepMinutes);
  if ('overwrite' in o) overwriteCheckbox.checked = !!o.overwrite;
}
for (const el of [directModeCheckbox, autoSleepCheckbox, sleepMinutesSelect, overwriteCheckbox]) {
  el.addEventListener('change', () => { saveSettings({ options: readOptions() }); refresh(); });
}
let startFromTimer = null;
startFromCheckbox.addEventListener('change', refreshFolderInfo);
startFromInput.addEventListener('input', () => {
  startFromCheckbox.checked = !!startFromInput.value.trim();
  clearTimeout(startFromTimer);
  startFromTimer = setTimeout(refreshFolderInfo, 400);
});

// ═══════════════════════════════════════════
// Nút Bắt đầu
// ═══════════════════════════════════════════
const btnStart = $('#btn-start');
const startHint = $('#start-hint');

function missingReason() {
  if (!setupOk) return 'Cần kết nối Google Drive (mục Cài đặt)';
  if (!selectedFolder) return 'Bước 1: chọn thư mục ảnh (ô bên trái)';
  if (target === 'photos') {
    if (!photosOk) return 'Cần kết nối Google Photos (mục Cài đặt)';
    if (!albumName()) return 'Nhập tên album hoặc ngày chụp + tên khách';
    return '';
  }
  if (!currentMonth()) return 'Bước 2: dán link thư mục tháng trên Drive';
  if (!directModeCheckbox.checked && !parseIso(shootDateInput.value)) return 'Bước 3: chọn ngày chụp';
  if (!directModeCheckbox.checked && !cleanSegment(destNameInput.value)) return 'Bước 3: nhập tên khách';
  return '';
}

function refresh() {
  $('#client-group').classList.toggle('hidden', target === 'drive' && directModeCheckbox.checked);
  renderMonthWarning();
  renderPathPreview();
  $('#step-2').classList.toggle('done', target === 'photos' ? photosOk && !!albumName() : !!currentMonth());
  $('#step-3').classList.toggle('done', !!clientFolderName());
  if (isRunning) return;
  const hint = JSON.stringify(destHint());
  if (hint !== lastDestHint) { lastDestHint = hint; clearTimeout(destHintTimer); destHintTimer = setTimeout(refreshFolderInfo, 250); }
  const reason = missingReason();
  btnStart.disabled = !!reason;
  startHint.textContent = reason;
}

// ═══════════════════════════════════════════
// Chạy / điều khiển
// ═══════════════════════════════════════════
const btnPause = $('#btn-pause');
const btnCheck = $('#btn-check');
const btnStop = $('#btn-stop');

async function startWith(config) {
  $('#log-container').innerHTML = '';
  renderDone(null);
  const result = await window.api.startMonitoring(config);
  if (!result.success) { startHint.innerHTML = `<span class="bad">${escapeHtml(result.message)}</span>`; return false; }
  lastConfig = config;
  currentHistoryId = result.historyId;
  hasStopped = false;
  setRunningState(true);
  go('upload');
  return true;
}

const START_LABEL = btnStart.innerHTML;
btnStart.addEventListener('click', async () => {
  if (!selectedFolder) return;
  const concurrency = speedSettings().concurrency;
  if (target === 'photos') {
    const album = albumName();
    if (!album) return;
    btnStart.disabled = true;
    saveSettings({ options: readOptions() });
    const ok = await startWith({
      target: 'photos', albumName: album, concurrency,
      folderPath: selectedFolder, driveName: `Album “${album}”`,
      startFromName: getStartFromName(),
      expectedTotal: parseInt(expectedTotalInput.value, 10) || 0,
      ...readOptions(), overwrite: false,
    });
    if (!ok) btnStart.disabled = false;
    return;
  }
  const month = currentMonth();
  if (!month) return;
  btnStart.disabled = true;
  let folderId = month.id;
  let driveName = month.name;
  let linkParentId = null;
  let linkName = null;

  if (!directModeCheckbox.checked) {
    const client = clientFolderName();
    btnStart.innerHTML = '<span class="spinner light"></span>&nbsp; Đang chuẩn bị thư mục…';
    const r = await window.api.resolveDriveTarget(month.id, [client]);
    btnStart.innerHTML = START_LABEL;
    if (!r.success) { startHint.innerHTML = `<span class="bad">${escapeHtml(r.message)}</span>`; btnStart.disabled = false; return; }
    folderId = r.folderId;
    driveName = `${month.name} › ${client}`;
    linkParentId = month.id;
    linkName = client;
    if (r.created) toast(`Đã tạo thư mục “${client}” trên Drive`);
  }

  saveSettings({ options: readOptions() });
  const ok = await startWith({
    target: 'drive',
    concurrency,
    folderPath: selectedFolder,
    folderId,
    driveName,
    linkParentId,
    linkName,
    startFromName: getStartFromName(),
    expectedTotal: parseInt(expectedTotalInput.value, 10) || 0,
    ...readOptions(),
  });
  if (!ok) btnStart.disabled = false;
});

btnPause.addEventListener('click', () => (lastPhase === 'paused' ? window.api.resumeUpload() : window.api.pauseUpload()));
btnCheck.addEventListener('click', () => { window.api.uploadNow(); toast('Đang thử lại và đối chiếu với nơi lưu'); });
btnStop.addEventListener('click', () => (lastPhase === 'stopping' ? window.api.cancelUpload() : window.api.stopMonitoring()));

$('#btn-new-session').addEventListener('click', () => {
  hasStopped = false;
  currentHistoryId = null;
  startFromCheckbox.checked = false;
  startFromInput.value = '';
  renderDone(null);
  setRunningState(false);
  clearFolder();
});
$('#btn-resume-session').addEventListener('click', () => { if (lastConfig) startWith(lastConfig); });
$('#btn-open-local').addEventListener('click', () => { if (lastConfig) window.api.openFolder(lastConfig.folderPath); });
$('#btn-open-drive-side').addEventListener('click', () => { if (driveLink) window.api.openUrl(driveLink); });

function renderRunSummary(config) {
  if (!config) return;
  $('#sum-folder').textContent = basename(config.folderPath);
  $('#sum-folder').title = config.folderPath;
  $('#sum-dest-caption').textContent = config.target === 'photos' ? 'Lên Google Photos' : 'Lên Drive';
  $('#sum-drive').textContent = config.driveName || 'Thư mục Drive';
  $('#sum-drive').title = config.driveName || '';
  const tags = [];
  if (config.expectedTotal) tags.push(`Dự kiến ${config.expectedTotal} ảnh`);
  if (config.autoSleep) tags.push(`Sleep sau ${config.sleepMinutes} phút`);
  if (config.startFromName) tags.push(`Từ ${config.startFromName}`);
  if (config.overwrite) tags.push('Đè file trùng tên');
  if (config.concurrency) tags.push(`${config.concurrency} luồng`);
  $('#sum-options').innerHTML = tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('');
}

function setRunningState(running) {
  isRunning = running;
  renderSharedCard();
  const showSummary = running || hasStopped;
  $('#form-view').classList.toggle('hidden', showSummary);
  $('#run-view').classList.toggle('hidden', !showSummary);
  $('#idle-actions').classList.toggle('hidden', showSummary);
  $('#running-actions').classList.toggle('hidden', !running);
  $('#after-actions').classList.toggle('hidden', running || !hasStopped);
  $('#btn-change-folder').classList.toggle('hidden', showSummary);
  $$('.target-toggle .pill').forEach((b) => { b.disabled = running; });
  $('#run-tip').classList.toggle('hidden', !running);
  if (showSummary) renderRunSummary(lastConfig);
  if (!running) {
    lastPhase = hasStopped ? 'stopped' : 'idle';
    setPhase(lastPhase);
    $('#hero-eta').textContent = '';
    $('#hero-speed').textContent = '';
    renderNotice(null);
    renderResume();
    renderSharedCard();
    if (hasStopped && driveLink) $('#done-actions').classList.remove('hidden');
    if (!hasStopped) refreshFolderInfo();
    refresh();
  }
}

// ═══════════════════════════════════════════
// Tiến độ
// ═══════════════════════════════════════════
const PHASE = {
  idle: { pill: 'Sẵn sàng', label: 'Chưa tải lên' },
  waiting: { pill: 'Chờ ảnh mới', label: 'Đang chờ ảnh mới', sub: 'Đang chờ Lightroom export thêm ảnh' },
  uploading: { pill: 'Đang tải lên', label: 'Đang tải lên', sub: 'Đang tải ảnh lên' },
  verifying: { pill: 'Đang kiểm tra', label: 'Đang đối chiếu', sub: 'Không còn ảnh mới — đang kiểm tra lại với nơi lưu' },
  paused: { pill: 'Tạm dừng', label: 'Tạm dừng', sub: 'Bấm “Tiếp tục” để tải tiếp' },
  done: { pill: 'Hoàn tất', label: 'Hoàn tất', sub: 'Tất cả ảnh đã có ở nơi lưu' },
  stopping: { pill: 'Đang dừng', label: 'Đang dừng', sub: 'Chờ ảnh đang upload chạy xong' },
  stopped: { pill: 'Đã dừng', label: 'Đã dừng', sub: 'Đã dừng theo dõi folder' },
};

function setPhase(phase) {
  const p = PHASE[phase] || PHASE.idle;
  $('#status-pill').className = `status ${phase}`;
  $('#status-text').textContent = p.pill;
  $('#hero').dataset.phase = phase;
  $('#hero-label').textContent = p.label;
}

function setProgress(done, target) {
  $('#hero-done').textContent = done;
  $('#hero-target').textContent = target;
  const pct = target ? Math.min(100, Math.round((done / target) * 100)) : 0;
  $('#progress-fill').style.width = `${pct}%`;
  $('#hero-pct').textContent = `${pct}%`;
}

function renderIdleProgress(done, total) {
  if (isRunning || hasStopped) return;
  setPhase('idle');
  $('#hero-label').textContent = total && done === total ? `Đã có trên ${DEST()}` : done ? 'Đã tải lên một phần' : 'Chưa tải lên';
  setProgress(done, total);
  $('#chips').innerHTML = '';
  $('#done-actions').classList.add('hidden');
  $('#hero-sub').textContent = total === 0
    ? 'Có thể bấm Bắt đầu trước — ảnh export ra sẽ tự tải lên'
    : done === total ? `Tất cả ảnh hiện có đã lên ${DEST()}` : `${total - done} ảnh chưa tải lên`;
}

// Dòng báo nổi bật: vì sao bị dừng / chậm, và bấm vào đâu để xử lý
let noticeAct = null;
$('#btn-notice').addEventListener('click', () => { if (noticeAct) noticeAct(); });
function renderNotice(s) {
  let text = '';
  let label = '';
  noticeAct = null;
  if (s && s.blocked) {
    text = `Đã tạm dừng: ${s.blocked.message}.`;
    if (s.blocked.reason === 'auth') { label = 'Đăng nhập lại'; noticeAct = () => go('settings'); }
  } else if (s && s.folderMissing) {
    text = 'Không thấy thư mục ảnh. Cắm lại ổ cứng, app sẽ tự chạy tiếp.';
  } else if (s && s.throttled) {
    text = 'Google đang giới hạn tốc độ nên chậm hơn bình thường. App vẫn tự thử lại.';
    label = 'Cách khắc phục';
    noticeAct = openClientIdGuide;
  }
  $('#notice').classList.toggle('hidden', !text);
  $('#notice-text').textContent = text;
  $('#btn-notice').textContent = label;
  $('#btn-notice').classList.toggle('hidden', !label);
}

function renderStats(s) {
  driveLink = s.link || driveLink;
  if (!isRunning) return;
  renderNotice(s);
  lastPhase = s.phase;
  setPhase(s.phase);
  setProgress(s.cumulativeUploaded, s.target || s.total);
  $('#folder-meta').textContent = `${s.total} ảnh · ${s.cumulativeUploaded} đã có trên ${DEST()}`;

  let sub = (PHASE[s.phase] || {}).sub || '';
  if (s.phase === 'waiting' && s.total === 0) sub = 'Chờ ảnh đầu tiên từ Lightroom…';
  if (s.phase === 'waiting' && s.expected > s.total && s.total) sub = `Đã có ${s.total}/${s.expected} ảnh dự kiến — đang chờ export thêm`;
  if (s.phase === 'done' && s.failed) sub = `Còn ${s.failed} ảnh lỗi — bấm “Kiểm tra” để thử lại`;
  else if (s.phase === 'done' && s.expected > s.total) sub = `Đã lên đủ ${s.total} ảnh hiện có (dự kiến ${s.expected})`;
  if (s.sessionUploaded) sub += ` · lần này ${s.sessionUploaded} ảnh`;
  $('#hero-sub').textContent = sub;
  $('#hero-eta').textContent = s.phase === 'uploading' ? formatEta(s.etaSec) : '';
  const badge = $('#nav-upload-badge');
  badge.textContent = s.remaining > 0 ? String(s.remaining) : s.phase === 'done' ? '✓' : '';
  badge.classList.toggle('hidden', !badge.textContent);

  const chips = [];
  if (s.active.length) chips.push(['', `${s.active.length} đang tải lên`]);
  if (s.queued) chips.push(['', `${s.queued} đang chờ`]);
  if (s.waitingExport) chips.push(['', `${s.waitingExport} đang export`]);
  if (s.retrying) chips.push(['warn', `${s.retrying} chờ thử lại`]);
  if (s.failed) chips.push(['bad', `${s.failed} lỗi`]);
  if (s.conflicts) chips.push(['warn', `${s.conflicts} trùng tên`]);
  $('#chips').innerHTML = chips.map(([c, t]) => `<span class="chip ${c}">${escapeHtml(t)}</span>`).join('');

  btnPause.textContent = s.phase === 'paused' ? 'Tiếp tục' : 'Tạm dừng';
  btnPause.disabled = s.phase === 'stopping';
  btnCheck.disabled = s.phase === 'stopping' || s.phase === 'paused';
  btnStop.textContent = s.phase === 'stopping' ? 'Huỷ ngay' : s.phase === 'done' ? 'Kết thúc' : 'Dừng';
  btnStop.className = `btn btn-large ${s.phase === 'done' ? 'btn-blue' : 'btn-quiet-red'}`;
}

function renderDone(summary) {
  $('#done-actions').classList.toggle('hidden', !summary);
  if (summary) driveLink = summary.link;
  const photos = (lastConfig && lastConfig.target) === 'photos';
  $('#btn-copy-link').classList.toggle('hidden', photos);
  $('#btn-album').classList.toggle('hidden', photos);
  $('#btn-open-drive').textContent = photos ? 'Mở Google Photos' : 'Mở trên Drive';
  $('#done-note').textContent = photos ? 'Chia sẻ album ngay trong Google Photos' : 'Link xem công khai — khách mở không cần đăng nhập';
}

// Copy link xem công khai cho khách
async function copyPublicLink(historyId, btn) {
  if (!historyId) return;
  const label = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = btn.classList.contains('btn-blue') ? '<span class="spinner light"></span>&nbsp; Đang tạo link…' : 'Đang tạo…'; }
  const r = await window.api.publicLink(historyId);
  if (btn) { btn.disabled = false; btn.innerHTML = label; }
  if (!r.success) { if (!r.cancelled) toast(r.message, 4500); return; }
  await window.api.copyText(r.url);
  toast(r.cached ? 'Đã copy link cho khách' : 'Đã bật “Ai có link đều xem được” và copy link');
}
$('#btn-copy-link').addEventListener('click', (e) => copyPublicLink(currentHistoryId, e.currentTarget));
$('#btn-open-drive').addEventListener('click', () => { if (driveLink) window.api.openUrl(driveLink); });

// ═══════════════════════════════════════════
// Lưới ảnh (cập nhật theo từng ô để thumbnail không nháy)
// ═══════════════════════════════════════════
const collator = new Intl.Collator(undefined, { numeric: true });
let filesDirty = false;
const tileMap = new Map(); // name -> { el, status, mtimeMs }
const STATUS_TEXT = {
  done: '', pending: 'Chưa tải lên', queued: 'Đang chờ', exporting: 'Đang export', uploading: 'Đang tải lên',
  retry: 'Chờ thử lại', failed: 'Lỗi', conflict: 'Không đè',
};
const STATUS_BADGE = { done: '✓', uploading: '↑', retry: '↻', failed: '!', conflict: '!', pending: '', queued: '', exporting: '…' };
const FILTERS = {
  all: () => true,
  pending: (f) => f.status !== 'done',
  error: (f) => ['failed', 'conflict', 'retry'].includes(f.status),
};

function createTile(f) {
  const el = document.createElement('div');
  el.className = 'tile';
  el.tabIndex = 0;
  el.dataset.name = f.name;
  el.innerHTML = '<div class="thumb"><img loading="lazy" decoding="async" alt=""><span class="badge"></span></div><div class="tile-name"></div><div class="tile-sub"></div><div class="tile-size"></div>';
  const img = el.querySelector('img');
  img.addEventListener('error', () => {
    const ext = (f.name.split('.').pop() || '').slice(0, 4);
    img.replaceWith(Object.assign(document.createElement('span'), { className: 'ph', textContent: ext }));
  });
  el.querySelector('.tile-name').textContent = f.name;
  el.title = f.name;
  return el;
}

function updateTile(t, f) {
  if (t.size !== f.size) { t.el.querySelector('.tile-size').textContent = formatSize(f.size); t.size = f.size; }
  if (t.mtimeMs !== f.mtimeMs && f.status !== 'exporting') {
    const img = t.el.querySelector('img');
    if (img) img.src = thumbUrl(f);
    t.mtimeMs = f.mtimeMs;
  }
  if (t.status !== f.status || t.at !== f.at || t.dest !== DEST() || t.error !== f.error) {
    t.dest = DEST();
    t.error = f.error;
    t.el.className = `tile s-${f.status}`;
    const badge = t.el.querySelector('.badge');
    badge.textContent = STATUS_BADGE[f.status] || '';
    badge.style.display = badge.textContent ? '' : 'none';
    t.el.querySelector('.tile-sub').textContent = f.status === 'done' ? (f.at ? `Lên ${DEST()} ${formatClock(f.at)}` : `Đã có trên ${DEST()}`) : f.error ? `${STATUS_TEXT[f.status]}: ${f.error}` : STATUS_TEXT[f.status] || '';
    t.el.title = f.error ? `${f.name}\n${f.error}` : f.name;
    t.status = f.status;
    t.at = f.at;
  }
}

function renderFiles(list) {
  if (list) fileList = list;
  const grid = $('#file-grid');
  const empty = $('#files-empty');
  const done = fileList.filter((f) => f.status === 'done').length;
  $('#files-count').textContent = fileList.length ? `${done}/${fileList.length}` : '';
  // Đang ở trang khác hoặc app bị che: khỏi vẽ, lúc quay lại vẽ một lần
  if (currentPage !== 'upload' || document.hidden) { filesDirty = true; return; }
  filesDirty = false;

  const shown = fileList.filter(FILTERS[fileFilter]).sort((a, b) => collator.compare(a.name, b.name)).slice(0, MAX_TILES);
  $('#list-head').classList.toggle('hidden', viewMode !== 'list' || !shown.length);
  if (!shown.length) {
    grid.classList.add('hidden');
    empty.classList.remove('hidden');
    empty.innerHTML = !fileList.length
      ? (isRunning ? '<b>Chờ ảnh đầu tiên</b>Ảnh Lightroom export vào folder sẽ hiện ở đây.' : '<b>Folder chưa có ảnh</b>Có thể bấm Bắt đầu trước — ảnh export ra sẽ tự tải lên.')
      : fileFilter === 'error' ? '<b>Không có ảnh lỗi</b>' : `<b>Tất cả ảnh đã lên ${DEST()}</b>`;
    return;
  }
  grid.classList.remove('hidden');
  empty.classList.add('hidden');

  const keep = new Set(shown.map((f) => f.name));
  for (const [name, t] of tileMap) if (!keep.has(name)) { t.el.remove(); tileMap.delete(name); }
  let prev = null;
  for (const f of shown) {
    let t = tileMap.get(f.name);
    if (!t) { t = { el: createTile(f), status: null, mtimeMs: null }; tileMap.set(f.name, t); }
    updateTile(t, f);
    const expectedPos = prev ? prev.nextSibling : grid.firstChild;
    if (expectedPos !== t.el) grid.insertBefore(t.el, expectedPos);
    prev = t.el;
  }
  viewerList = shown;
}

pageEnter.upload = () => { if (filesDirty) renderFiles(); };
document.addEventListener('visibilitychange', () => { if (!document.hidden && filesDirty) renderFiles(); });

// ─── Lưới / Danh sách ─────────────────────
let viewMode = 'list';
function setViewMode(mode, { persist = true } = {}) {
  viewMode = mode === 'grid' ? 'grid' : 'list'; // mặc định: danh sách
  $('#file-grid').classList.toggle('list', viewMode === 'list');
  $$('#view-toggle .seg').forEach((b) => b.classList.toggle('active', b.dataset.view === viewMode));
  $('#list-head').classList.toggle('hidden', viewMode !== 'list' || $('#file-grid').classList.contains('hidden'));
  if (persist) saveSettings({ viewMode });
}
$$('#view-toggle .seg').forEach((b) => b.addEventListener('click', () => setViewMode(b.dataset.view)));

$('#file-grid').addEventListener('click', (e) => {
  const tile = e.target.closest('.tile');
  if (tile) openViewer(tile.dataset.name);
});
$('#file-grid').addEventListener('keydown', (e) => {
  const tile = e.target.closest('.tile');
  if (tile && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openViewer(tile.dataset.name); }
});
$$('#file-filter .seg').forEach((b) => b.addEventListener('click', () => {
  fileFilter = b.dataset.filter;
  $$('#file-filter .seg').forEach((x) => x.classList.toggle('active', x === b));
  renderFiles();
}));

// ─── Xem trước ảnh ────────────────────────
const viewer = $('#viewer');
const viewerImg = $('#viewer-img');

function showViewerAt(i) {
  if (viewerPick) { showPickAt(i); return; }
  if (!viewerList.length) return;
  viewerIndex = (i + viewerList.length) % viewerList.length;
  const f = viewerList[viewerIndex];
  viewerImg.src = photoUrl(f);
  $('#viewer-name').textContent = f.name;
  const st = f.status === 'done' ? `Đã lên ${DEST()}` : STATUS_TEXT[f.status] || '';
  $('#viewer-meta').textContent = [formatSize(f.size), st].filter(Boolean).join(' · ');
  $('#viewer-pos').textContent = `${viewerIndex + 1} / ${viewerList.length}`;
}
function openViewer(name) {
  const i = viewerList.findIndex((f) => f.name === name);
  if (i < 0) return;
  viewer.classList.remove('hidden');
  showViewerAt(i);
}
function closeViewer() { viewer.classList.add('hidden'); viewerImg.removeAttribute('src'); viewerPick = false; $('#viewer-pick').classList.add('hidden'); }
$('#viewer-close').addEventListener('click', closeViewer);
$('#viewer-prev').addEventListener('click', () => showViewerAt(viewerIndex - 1));
$('#viewer-next').addEventListener('click', () => showViewerAt(viewerIndex + 1));
$('#viewer-finder').addEventListener('click', () => {
  if (viewerPick) { const p = (flt.photos || [])[viewerIndex]; if (p) window.api.showInFinder(p.abs); return; }
  const f = viewerList[viewerIndex]; if (f) window.api.showInFinder(joinPath(selectedFolder, f.name));
});
viewer.addEventListener('click', (e) => { if (e.target === viewer) closeViewer(); });

document.addEventListener('keydown', (e) => {
  if (!viewer.classList.contains('hidden')) {
    if (viewerPick && (e.key === ' ' || e.key === 'p' || e.key === 'P')) { e.preventDefault(); togglePickInViewer(); return; }
    if (e.key === 'Escape' || e.key === ' ') { e.preventDefault(); closeViewer(); }
    if (e.key === 'ArrowLeft') showViewerAt(viewerIndex - 1);
    if (e.key === 'ArrowRight') showViewerAt(viewerIndex + 1);
    return;
  }
  if (e.metaKey && e.key.toLowerCase() === 'o') { e.preventDefault(); chooseFolder(); }
});

// ─── Nhật ký ──────────────────────────────
const logContainer = $('#log-container');
window.api.onLog((data) => {
  const empty = logContainer.querySelector('.empty');
  if (empty) empty.remove();
  const body = $('#tab-log');
  const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  const entry = document.createElement('div');
  entry.className = `log-entry ${data.type}`;
  entry.innerHTML = `<span class="log-time">${escapeHtml(data.time.slice(-8))}</span><span class="log-msg">${escapeHtml(data.message)}</span>`;
  logContainer.appendChild(entry);
  while (logContainer.childElementCount > MAX_LOG_ENTRIES) logContainer.firstElementChild.remove();
  if (nearBottom) body.scrollTop = body.scrollHeight;
});
$('#btn-clear-logs').addEventListener('click', () => { logContainer.innerHTML = '<div class="empty">Chưa có hoạt động</div>'; });

// ─── Lịch sử ──────────────────────────────
function renderHistory(history) {
  settings.history = history || [];
  const el = $('#history-list');
  if (!settings.history.length) {
    el.innerHTML = '<div class="empty"><b>Chưa có buổi nào</b></div>';
    return;
  }
  el.innerHTML = settings.history.map((h) => {
    const live = !h.endedAt;
    const dot = live ? 'live' : h.completedAt ? 'ok' : (h.onDrive || 0) < (h.total || 0) ? 'part' : '';
    const state = live ? 'đang chạy' : h.completedAt ? 'hoàn tất' : 'đã dừng';
    const finalInfo = h.finalFolderId
      ? ` · <span class="ok">Final: ${h.final ? `${h.final.onDrive || 0}/${h.final.total || 0} ảnh` : 'đã tạo'}</span>`
      : '';
    return `
      <div class="h-item" data-id="${escapeHtml(h.id)}">
        <span class="h-dot ${dot}"></span>
        <div class="h-main">
          <div class="h-name" title="${escapeHtml(h.folderPath)}"><span class="h-tag">${h.target === 'photos' ? 'Google Photos' : 'Drive'}</span>${escapeHtml(h.driveName || h.folderName)}</div>
          <div class="h-meta">${formatDate(h.startedAt)} · ${h.onDrive || 0}/${h.total || 0} ảnh · ${state}${h.publicLink ? ' · đã chia sẻ' : ''}${finalInfo}</div>
        </div>
        <div class="h-actions">
          ${h.target === 'photos' ? '' : '<button class="link-btn" data-act="copy">Copy link khách</button>'}
          ${h.target === 'photos' || live ? '' : `<button class="link-btn" data-act="album">${h.album ? 'Album' : 'Tạo album'}</button>`}
          <button class="link-btn" data-act="filter" title="Điền sẵn thông tin buổi này sang Lọc ảnh khách chọn">Lọc ảnh</button>
          ${h.target === 'photos' || live ? '' : `<button class="link-btn" data-act="final" title="Tải ảnh đã chỉnh (Final) vào thư mục Final trên Drive; có thể tải lại khi khách chưa ưng">${h.finalFolderId ? 'Tải lại Final…' : 'Upload Final…'}</button>`}
          <button class="link-btn" data-act="open">${h.target === 'photos' ? 'Mở Photos' : 'Mở Drive'}</button>
          ${live ? '' : '<button class="link-btn" data-act="reuse" title="Chạy lại với đúng folder và thư mục Drive này">Tải tiếp</button>'}
          ${h.target === 'photos' || live ? '' : '<button class="link-btn" data-act="replace" title="Khách không ưng màu? Sửa trong Lightroom, xuất ra thư mục mới rồi thay — giữ nguyên link cũ">Thay ảnh…</button>'}
          ${live ? '' : '<button class="link-btn danger" data-act="remove" title="Xoá khỏi lịch sử">Xoá</button>'}
        </div>
      </div>`;
  }).join('');
}

$('#history-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const h = settings.history.find((x) => x.id === btn.closest('.h-item').dataset.id);
  if (!h) return;
  const act = btn.dataset.act;
  if (act === 'open') window.api.openUrl(h.link);
  if (act === 'copy') copyPublicLink(h.id, btn);
  if (act === 'album') window.openAlbumDialog(h.id);
  if (act === 'filter') filterFromSession(h);
  if (act === 'final') {
    if (isRunning) { toast('Đang tải lên buổi khác, đợi xong rồi tải Final nhé'); return; }
    if (!setupOk) { toast('Cần kết nối Google Drive trước'); return; }
    br.finalId = h.id;
    openBrowse('final', h.finalFolderPath || (h.folderPath || '').replace(/\/[^/]+\/?$/, '') || '');
  }
  if (act === 'remove') renderHistory(await window.api.removeHistory(h.id));
  if (act === 'reuse') resumeSession(h);
  if (act === 'replace') {
    if (isRunning) { toast('Đang tải lên buổi khác, đợi xong rồi thay ảnh nhé'); return; }
    if (!setupOk) { toast('Cần kết nối Google Drive trước'); return; }
    br.replaceId = h.id;
    openBrowse('replace', (h.folderPath || '').replace(/\/[^/]+\/?$/, '') || '');
  }
});

// ─── Thay ảnh buổi cũ bằng bản xuất mới ───
// Giữ nguyên thư mục Drive và link khách; ảnh trùng tên được thay ngay trong file cũ (album giữ tim của khách).
let repBack = null;
function closeReplace() { if (repBack) { repBack.remove(); repBack = null; } }
async function openReplaceDialog(historyId, folder) {
  const h = settings.history.find((x) => x.id === historyId);
  if (!h) return;
  closeReplace();
  repBack = Object.assign(document.createElement('div'), { className: 'alb-back' });
  repBack.addEventListener('mousedown', (e) => { if (e.target === repBack) closeReplace(); });
  document.body.appendChild(repBack);
  const show = (html) => { repBack.innerHTML = `<div class="alb-box rep-box">${html}</div>`; return repBack.firstElementChild; };
  const title = `<h3>Thay ảnh cho “${escapeHtml(h.linkName || h.driveName || h.folderName)}”</h3>
    <p class="alb-sub">Bản mới: <b>${escapeHtml(basename(folder))}</b>. Thư mục Drive và link gửi khách giữ nguyên.</p>`;
  show(`${title}<div class="rep-loading"><span class="spinner"></span> Đang so với ảnh trên Drive…</div>`);
  const r = await window.api.replacePreview(historyId, folder);
  if (!repBack) return;
  if (!r.success) {
    const b = show(`${title}<div class="alb-err">${escapeHtml(r.message)}</div><div class="alb-actions"><button class="btn" data-x="close">Đóng</button><button class="btn" data-x="pick">Chọn thư mục khác…</button></div>`);
    b.querySelector('[data-x=close]').onclick = closeReplace;
    b.querySelector('[data-x=pick]').onclick = () => { closeReplace(); br.replaceId = historyId; openBrowse('replace', folder.replace(/\/[^/]+\/?$/, '')); };
    return;
  }
  const names = (arr) => escapeHtml(arr.slice(0, 6).join(', ') + (arr.length > 6 ? `, … (+${arr.length - 6})` : ''));
  const warnNone = !r.replace.length
    ? '<div class="alb-err">Không có ảnh nào trùng tên với ảnh trên Drive. Có thể Lightroom đã đổi tên file khi xuất (VD thêm “-2”, “-Edit”). Nếu thay bây giờ, khách sẽ thấy cả ảnh cũ lẫn ảnh mới và mất tim đã thả.</div>' : '';
  const albumNote = h.album ? `<p class="rep-note">Album “${escapeHtml(h.album.title || '')}” sẽ tự cập nhật khi tải xong. Tim khách đã thả trên những ảnh được thay vẫn giữ nguyên.</p>` : '';
  const b = show(`${title}
    <div class="rep-rows">
      <div class="rep-row"><b>${r.replace.length}</b><span>ảnh sẽ được thay bằng bản mới${r.replace.length ? `<small>${names(r.replace)}</small>` : ''}</span></div>
      <div class="rep-row"><b>${r.added.length}</b><span>ảnh mới sẽ được thêm${r.added.length ? `<small>${names(r.added)}</small>` : ''}</span></div>
      <div class="rep-row${r.orphans.length ? ' warn' : ''}"><b>${r.orphans.length}</b><span>ảnh trên Drive không có trong bản mới${r.orphans.length ? `<small>${names(r.orphans.map((f) => f.name))}</small>` : ''}</span></div>
    </div>
    ${r.orphans.length ? `<div class="rep-opts">
      <label class="alb-check"><input type="radio" name="rep-old" value="move" checked> Chuyển vào thư mục con “_Bản cũ” (khách không thấy nữa, vẫn lấy lại được)</label>
      <label class="alb-check"><input type="radio" name="rep-old" value="keep"> Giữ nguyên trên Drive</label>
    </div>` : ''}
    ${warnNone}${albumNote}
    <div class="alb-actions"><button class="btn" data-x="close">Huỷ</button><button class="btn btn-primary" data-x="go">Bắt đầu thay ${r.localCount} ảnh</button></div>`);
  b.querySelector('[data-x=close]').onclick = closeReplace;
  b.querySelector('[data-x=go]').onclick = async (e) => {
    const btn = e.currentTarget;
    if (isRunning) { toast('Đang tải lên buổi khác'); return; }
    btn.disabled = true;
    btn.textContent = 'Đang chuẩn bị…';
    const moveOld = !!b.querySelector('input[name=rep-old][value=move]:checked');
    const p = await window.api.replacePrepare(historyId, folder, { moveOld });
    if (!p.success) { btn.disabled = false; btn.textContent = 'Thử lại'; toast(p.message, 5000); return; }
    closeReplace();
    if ((h.target || 'drive') !== target) setTarget('drive');
    if (!(await setFolder(folder, { quiet: true }))) { toast('Không mở được thư mục ảnh mới'); return; }
    const ok = await startWith({
      target: 'drive', concurrency: speedSettings().concurrency,
      folderPath: folder, folderId: h.driveFolderId, driveName: h.driveName || h.folderName,
      linkParentId: h.linkParentId || null, linkName: h.linkName || null,
      expectedTotal: 0, startFromName: '',
      ...readOptions(), overwrite: true, // chỉ lần này: đè ảnh trùng tên (không đổi tuỳ chọn đã lưu)
    });
    if (ok) toast(p.moved ? `Đang thay ảnh · đã chuyển ${p.moved} ảnh cũ vào “_Bản cũ”` : 'Đang thay ảnh bằng bản mới');
  };
}

// ─── Upload / tải lại ảnh Final vào thư mục con "Final" ──
async function openFinalDialog(historyId, folder) {
  const h = settings.history.find((x) => x.id === historyId);
  if (!h) return;
  closeReplace();
  repBack = Object.assign(document.createElement('div'), { className: 'alb-back' });
  repBack.addEventListener('mousedown', (e) => { if (e.target === repBack) closeReplace(); });
  document.body.appendChild(repBack);
  const show = (html) => { repBack.innerHTML = `<div class="alb-box rep-box">${html}</div>`; return repBack.firstElementChild; };
  const name = h.linkName || h.driveName || h.folderName;
  const title = `<h3>Upload ảnh Final cho “${escapeHtml(name)}”</h3>
    <p class="alb-sub">Thư mục trên máy: <b>${escapeHtml(basename(folder))}</b> → lưu vào thư mục con <b>Final</b> trong thư mục Drive của buổi này.</p>`;
  show(`${title}<div class="rep-loading"><span class="spinner"></span> Đang kiểm tra thư mục Final trên Drive…</div>`);
  const r = await window.api.finalPreview(historyId, folder);
  if (!repBack) return;
  if (!r.success) {
    const b = show(`${title}<div class="alb-err">${escapeHtml(r.message)}</div><div class="alb-actions"><button class="btn" data-x="close">Đóng</button><button class="btn" data-x="pick">Chọn thư mục khác…</button></div>`);
    b.querySelector('[data-x=close]').onclick = closeReplace;
    b.querySelector('[data-x=pick]').onclick = () => { closeReplace(); br.finalId = historyId; openBrowse('final', folder.replace(/\/[^/]+\/?$/, '')); };
    return;
  }
  const names = (arr) => escapeHtml(arr.slice(0, 6).join(', ') + (arr.length > 6 ? `, … (+${arr.length - 6})` : ''));
  const albumNote = h.album ? `<p class="rep-note">Album “${escapeHtml(h.album.title || '')}” trên Snappy Album sẽ tự cập nhật ảnh Final ngay khi tải xong.</p>` : '';
  const summaryHtml = r.exists
    ? `<div class="rep-rows">
        <div class="rep-row"><b>${r.replace.length}</b><span>ảnh trùng tên sẽ được cập nhật bản mới${r.replace.length ? `<small>${names(r.replace)}</small>` : ''}</span></div>
        <div class="rep-row"><b>${r.added.length}</b><span>ảnh mới sẽ được thêm vào Final${r.added.length ? `<small>${names(r.added)}</small>` : ''}</span></div>
        <div class="rep-row${r.orphans.length ? ' warn' : ''}"><b>${r.orphans.length}</b><span>ảnh Final cũ không có trong bản mới${r.orphans.length ? `<small>${names(r.orphans.map((f) => f.name))}</small>` : ''}</span></div>
      </div>
      ${r.orphans.length ? `<div class="rep-opts">
        <label class="alb-check"><input type="radio" name="fin-old" value="move" checked> Chuyển vào thư mục con “_Bản cũ” (khách không thấy bản cũ nữa)</label>
        <label class="alb-check"><input type="radio" name="fin-old" value="keep"> Giữ nguyên trong Final</label>
      </div>` : ''}`
    : `<div class="rep-rows"><div class="rep-row"><b>${r.localCount}</b><span>ảnh sẽ được tải lên thư mục con “Final” mới tạo<small>${names(r.added)}</small></span></div></div>`;
  const b = show(`${title}
    ${summaryHtml}
    ${albumNote}
    <div class="alb-actions"><button class="btn" data-x="close">Huỷ</button><button class="btn btn-primary" data-x="go">${r.exists ? `Tải lại ${r.localCount} ảnh Final` : `Tải lên ${r.localCount} ảnh Final`}</button></div>`);
  b.querySelector('[data-x=close]').onclick = closeReplace;
  b.querySelector('[data-x=go]').onclick = async (e) => {
    const btn = e.currentTarget;
    if (isRunning) { toast('Đang tải lên buổi khác'); return; }
    btn.disabled = true;
    btn.textContent = 'Đang chuẩn bị…';
    const moveOld = !!b.querySelector('input[name=fin-old][value=move]:checked');
    const p = await window.api.finalPrepare(historyId, folder, { moveOld });
    if (!p.success) { btn.disabled = false; btn.textContent = 'Thử lại'; toast(p.message, 5000); return; }
    closeReplace();
    if ((h.target || 'drive') !== target) setTarget('drive');
    if (!(await setFolder(folder, { quiet: true }))) { toast('Không mở được thư mục ảnh Final'); return; }
    const ok = await startWith({
      target: 'drive',
      concurrency: speedSettings().concurrency,
      folderPath: folder,
      folderId: p.finalFolderId,
      driveName: `${h.driveName || h.folderName} › Final`,
      finalForHistoryId: h.id,
      expectedTotal: 0,
      startFromName: '',
      ...readOptions(),
      overwrite: true, // cho phép tải lại đè lên bản Final cũ khi khách chưa ưng
    });
    if (ok) toast(p.moved ? `Đang tải Final · đã chuyển ${p.moved} ảnh cũ vào “_Bản cũ”` : 'Đang tải ảnh Final lên Drive');
  };
}

// Điền sẵn thông tin buổi đã tải lên sang màn Lọc ảnh khách chọn để chỉ cần dán mã
async function filterFromSession(h) {
  if (flt.running) { toast('Đang tải ảnh lọc, đợi xong đã nhé'); return; }
  const hasLocal = h.folderPath && (await window.api.validateFolder(h.folderPath));
  $('#flt-text').value = '';
  flt.result = null;
  if (hasLocal) {
    fltSetSource('local');
    await fltSetFolder(h.folderPath);
    if (flt.mode !== 'paste') fltSetMode('paste');
  } else if (h.target !== 'photos' && (h.driveFolderId || h.link)) {
    const link = h.link || driveUrl(h.driveFolderId);
    fltSetSource('drive');
    flt.link = link;
    flt.driveName = '';
    $('#flt-link').value = link;
    saveSettings({ filterLink: link });
    if (flt.mode !== 'paste') fltSetMode('paste');
    fltPreview();
  } else {
    toast('Không tìm thấy thư mục ảnh trên máy (ổ cứng chưa cắm?)');
    return;
  }
  go('filter');
  $('#flt-text').focus();
}

// Chạy tiếp một buổi cũ với đúng thư mục ảnh và nơi lưu đó
async function resumeSession(h) {
  if (isRunning) { toast('Đang tải lên buổi khác'); return; }
  if (!setupOk) { toast('Cần kết nối Google Drive trước'); return; }
  {
    if (!(await setFolder(h.folderPath, { quiet: true }))) { toast('Không tìm thấy thư mục ảnh (ổ cứng chưa cắm?)'); return; }
    if ((h.target || 'drive') !== target) setTarget(h.target || 'drive');
    startWith({
      target: h.target || 'drive',
      albumName: h.albumName || null,
      concurrency: speedSettings().concurrency,
      folderPath: h.folderPath,
      folderId: h.driveFolderId,
      driveName: h.driveName || h.folderName,
      linkParentId: h.linkParentId || null,
      linkName: h.linkName || null,
      expectedTotal: 0,
      startFromName: '',
      ...readOptions(),
    });
  }
}

// ─── IPC listeners ────────────────────────
window.api.onStatsUpdate(renderStats);
window.api.onFilesUpdate((list) => { if (isRunning) renderFiles(list); });
window.api.onHistoryUpdate(renderHistory);
window.api.onUploadDone(renderDone);
window.api.onUploadSpeed((sp) => { $('#hero-speed').textContent = sp && isRunning ? formatSpeed(sp.speed) : ''; });
window.api.onStatusChange((status) => {
  if (status === 'running') { setRunningState(true); return; }
  if (isRunning) hasStopped = true;
  setRunningState(false);
});

// ═══════════════════════════════════════════
// 01 · Chọn thư mục (duyệt ổ đĩa ngay trong app)
// ═══════════════════════════════════════════
const ICON_FOLDER = '<svg viewBox="0 0 20 20"><path d="M2.8 6A1.6 1.6 0 0 1 4.4 4.4h3.3l1.6 1.7h6.3a1.6 1.6 0 0 1 1.6 1.6v6.7a1.6 1.6 0 0 1-1.6 1.6H4.4a1.6 1.6 0 0 1-1.6-1.6V6Z"/></svg>';
const ICON_DISK = '<svg viewBox="0 0 20 20"><rect x="3" y="5" width="14" height="10" rx="2"/><path d="M6 12h.01M9 12h5"/></svg>';
const ICON_HOME = '<svg viewBox="0 0 20 20"><path d="M3.5 9 10 3.5 16.5 9v7a.5.5 0 0 1-.5.5h-4v-5H8v5H4a.5.5 0 0 1-.5-.5V9Z"/></svg>';
const ICON_FILE = '<svg viewBox="0 0 20 20"><path d="M5.5 2.8h6l3.5 3.5v10.4a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5V3.3a.5.5 0 0 1 .5-.5Z"/><path d="M11.5 2.8v3.5H15"/></svg>';
const BROWSER_IMG = /\.(jpe?g|png|gif|webp|avif|heic|heif|tiff?)$/i;
const MAX_BROWSE_TILES = 400;

const br = { path: '', back: [], fwd: [], data: null, places: null, purpose: 'upload' };
/** Mở trang duyệt thư mục. purpose 'filter': chọn xong thì quay về Lọc ảnh khách chọn */
async function openBrowse(purpose = 'upload', startDir = '') {
  br.purpose = ['filter', 'replace', 'final'].includes(purpose) ? purpose : 'upload';
  const label = { filter: 'Lọc thư mục này', replace: 'Dùng bản này để thay', final: 'Dùng thư mục này làm Final', upload: 'Tải lên thư mục này' }[br.purpose];
  $('#br-use').firstChild.textContent = `${label} `;
  go('browse');
  if (startDir && startDir !== br.path) await browseTo(startDir);
  else if (br.data) renderBrowse();
}

async function browseTo(dir, { push = true } = {}) {
  if (!dir) return;
  const r = await window.api.browseDir(dir);
  if (!r.ok) { toast(r.message || 'Không mở được thư mục'); return; }
  if (push && br.path && br.path !== r.path) { br.back.push(br.path); br.fwd = []; }
  br.path = r.path;
  br.data = r;
  saveSettings({ browsePath: r.path });
  renderBrowse();
}

function renderCrumbs() {
  const el = $('#br-crumbs');
  const parts = br.path.split('/').filter(Boolean);
  const items = [{ name: 'Máy tính', path: '/' }];
  let acc = '';
  for (const p of parts) { acc += `/${p}`; items.push({ name: p, path: acc }); }
  el.innerHTML = '';
  items.forEach((it, i) => {
    if (i) el.appendChild(Object.assign(document.createElement('span'), { className: 'crumb-sep', textContent: '›' }));
    const b = Object.assign(document.createElement('button'), { className: `crumb${i === items.length - 1 ? ' current' : ''}`, textContent: it.name, title: it.path });
    b.addEventListener('click', () => browseTo(it.path));
    el.appendChild(b);
  });
  el.scrollLeft = el.scrollWidth;
}

function renderPlaces() {
  const p = br.places;
  const box = $('#br-places');
  if (!p) { box.innerHTML = ''; return; }
  const row = (it, icon, size) => `<button class="place${br.path === it.path || br.path.startsWith(it.path + '/') && it.path !== p.home ? ' active' : ''}" data-path="${escapeHtml(it.path)}" title="${escapeHtml(it.path)}">${icon}<span class="place-name">${escapeHtml(it.name)}</span>${size ? `<span class="place-size">${size}</span>` : ''}</button>`;
  let html = p.places.map((it, i) => row(it, i === 0 ? ICON_HOME : ICON_FOLDER, i === 0 && p.homeFree ? formatSize(p.homeFree) : '')).join('');
  if (p.volumes.length) {
    html += '<div class="label place-group">Ổ NGOÀI</div>' + p.volumes.map((v) => row(v, ICON_DISK, v.free ? formatSize(v.free) : '')).join('');
  }
  box.innerHTML = html;
}
$('#br-places').addEventListener('click', (e) => { const b = e.target.closest('.place'); if (b) browseTo(b.dataset.path); });

function renderBrowse() {
  const d = br.data;
  if (!d) return;
  renderCrumbs();
  renderPlaces();
  $('#br-back').disabled = !br.back.length;
  $('#br-fwd').disabled = !br.fwd.length;
  $('#br-up').disabled = !d.parent;

  const q = $('#br-filter').value.trim().toLowerCase();
  const match = (n) => !q || n.toLowerCase().includes(q);
  const dirs = d.dirs.filter((x) => match(x.name));
  const imgs = d.images.filter((x) => match(x.name));
  $('#br-count').textContent = d.imageCount
    ? `${d.imageCount} ảnh · ${formatSize(d.totalSize)}${dirs.length ? ` · ${dirs.length} thư mục` : ''}`
    : `${dirs.length} thư mục`;

  const grid = $('#br-grid');
  const frag = document.createDocumentFragment();
  for (const dir of dirs) {
    const el = document.createElement('div');
    el.className = 'bt bt-dir';
    el.tabIndex = 0;
    el.dataset.dir = dir.name;
    el.title = `${dir.name} — bấm đúp để mở`;
    el.innerHTML = `<div class="bt-thumb">${ICON_FOLDER}</div><div class="bt-name"></div>`;
    el.querySelector('.bt-name').textContent = dir.name;
    frag.appendChild(el);
  }
  for (const f of imgs.slice(0, MAX_BROWSE_TILES)) {
    const el = document.createElement('div');
    el.className = 'bt';
    el.title = `${f.name} · ${formatSize(f.size)}`;
    el.innerHTML = '<div class="bt-thumb"><img loading="lazy" decoding="async" alt=""></div><div class="bt-name"></div>';
    const img = el.querySelector('img');
    img.addEventListener('error', () => img.replaceWith(Object.assign(document.createElement('span'), { className: 'ext', textContent: (f.name.split('.').pop() || '').toUpperCase() })));
    img.src = fileUrl(d.path, f, 320);
    el.querySelector('.bt-name').textContent = f.name;
    frag.appendChild(el);
  }
  const hidden = imgs.length - Math.min(imgs.length, MAX_BROWSE_TILES) + (d.imageCount - d.images.length);
  if (hidden > 0) frag.appendChild(Object.assign(document.createElement('div'), { className: 'br-more', textContent: `… và ${hidden} ảnh nữa` }));
  grid.replaceChildren(frag);
  grid.scrollTop = 0;

  const empty = !dirs.length && !imgs.length;
  $('#br-empty').classList.toggle('hidden', !empty);
  grid.classList.toggle('hidden', empty);
  $('#br-empty').innerHTML = q ? '<b>Không có kết quả</b>' : '<b>Thư mục trống</b>Không có ảnh hay thư mục con.';

  // Thanh dưới: thư mục đang mở
  $('#br-dock-name').textContent = basename(d.path) || 'Máy tính';
  $('#br-dock-meta').textContent = d.imageCount ? `${d.imageCount} ảnh · ${formatSize(d.totalSize)}`
    : br.purpose === 'filter' ? 'Chưa có ảnh ở đây — có thể bật “Tìm cả trong thư mục con” sau khi chọn' : 'Chưa có ảnh — vẫn có thể chọn để chờ Lightroom export';
  const firstImg = d.images.find((f) => BROWSER_IMG.test(f.name)) || d.images[0];
  const mkImg = (f, size) => {
    const img = Object.assign(document.createElement('img'), { alt: '', src: fileUrl(d.path, f, size) });
    img.addEventListener('error', () => img.remove());
    return img;
  };
  $('#br-dock-thumb').innerHTML = ICON_FOLDER;
  if (firstImg) { const img = mkImg(firstImg, 256); img.addEventListener('load', () => $('#br-dock-thumb').replaceChildren(img)); }
  $('#br-stack').replaceChildren(...d.images.filter((f) => f !== firstImg).slice(0, 4).map((f) => mkImg(f, 128)));
  $('#br-use').disabled = (br.purpose === 'upload' && isRunning) || d.path === '/';
}

$('#br-grid').addEventListener('dblclick', (e) => {
  const t = e.target.closest('.bt-dir');
  if (t) browseTo(joinPath(br.path, t.dataset.dir));
});
$('#br-grid').addEventListener('keydown', (e) => {
  const t = e.target.closest('.bt-dir');
  if (t && e.key === 'Enter') browseTo(joinPath(br.path, t.dataset.dir));
});
$('#br-back').addEventListener('click', () => { if (br.back.length) { br.fwd.push(br.path); browseTo(br.back.pop(), { push: false }); } });
$('#br-fwd').addEventListener('click', () => { if (br.fwd.length) { br.back.push(br.path); browseTo(br.fwd.pop(), { push: false }); } });
$('#br-up').addEventListener('click', () => { if (br.data && br.data.parent) browseTo(br.data.parent); });
$('#br-refresh').addEventListener('click', () => browseTo(br.path, { push: false }));
$('#br-filter').addEventListener('input', renderBrowse);
$('#br-zoom').addEventListener('input', (e) => {
  $('#br-grid').style.setProperty('--tile', `${e.target.value}px`);
  saveSettings({ browseZoom: Number(e.target.value) });
});
$('#br-use').addEventListener('click', async () => {
  if (br.purpose === 'filter') { if (await fltSetFolder(br.path)) go('filter'); return; }
  if (br.purpose === 'replace') { go('history'); openReplaceDialog(br.replaceId, br.path); return; }
  if (br.purpose === 'final') { go('history'); openFinalDialog(br.finalId, br.path); return; }
  if (isRunning) { go('upload'); return; }
  if (await setFolder(br.path)) go('upload');
});
pageEnter.browse = async () => {
  if (!br.places) { br.places = await window.api.browsePlaces(); renderPlaces(); }
  if (!br.path) {
    const start = settings.browsePath || (settings.lastFolder ? settings.lastFolder.replace(/\/[^/]+\/?$/, '') : '') || br.places.home;
    await browseTo(start, { push: false });
    if (!br.data) await browseTo(br.places.home, { push: false });
  }
};

// ═══════════════════════════════════════════
// 04 · Quản lí Google Drive
// ═══════════════════════════════════════════
const dm = { root: 'my', stack: [], items: [], loading: false, seq: 0 };
const dmSpec = () => {
  const top = dm.stack[dm.stack.length - 1];
  return top ? { id: top.id } : { shared: dm.root === 'shared' };
};
const ICON_IMG = '<svg viewBox="0 0 20 20"><rect x="3" y="4" width="14" height="12" rx="2"/><path d="m3.5 13.5 3.8-3.8 3 3 2-2 4.2 4.2"/></svg>';

async function dmLoad() {
  const seq = ++dm.seq;
  dm.loading = true;
  $('#dm-list').innerHTML = '<div class="empty"><span class="spinner"></span></div>';
  $('#dm-empty').classList.add('hidden');
  renderDmCrumbs();
  const r = await window.api.driveList(dmSpec());
  if (seq !== dm.seq) return;
  dm.loading = false;
  if (!r.success) {
    dm.items = [];
    $('#dm-list').innerHTML = '';
    $('#dm-empty').innerHTML = `<b>Không mở được</b>${escapeHtml(r.message || '')}`;
    $('#dm-empty').classList.remove('hidden');
    return;
  }
  dm.items = r.items;
  renderDm();
}

function renderDmCrumbs() {
  const el = $('#dm-crumbs');
  el.innerHTML = '';
  const items = [{ name: dm.root === 'shared' ? 'Được chia sẻ với tôi' : 'Drive của tôi', idx: 0 }, ...dm.stack.map((s, i) => ({ name: s.name, idx: i + 1 }))];
  items.forEach((it, i) => {
    if (i) el.appendChild(Object.assign(document.createElement('span'), { className: 'crumb-sep', textContent: '›' }));
    const b = Object.assign(document.createElement('button'), { className: `crumb${i === items.length - 1 ? ' current' : ''}`, textContent: it.name });
    b.addEventListener('click', () => { dm.stack = dm.stack.slice(0, it.idx); dmLoad(); });
    el.appendChild(b);
  });
  el.scrollLeft = el.scrollWidth;
  $('#dm-use-month').disabled = !dm.stack.length;
  $('#dm-mkdir').disabled = dm.root === 'shared' && !dm.stack.length;
}

function formatModTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function renderDm() {
  const q = $('#dm-filter').value.trim().toLowerCase();
  const items = dm.items.filter((i) => !q || i.name.toLowerCase().includes(q));
  const dirs = dm.items.filter((i) => i.isDir).length;
  $('#dm-count').textContent = `${dirs} thư mục · ${dm.items.length - dirs} file`;
  const list = $('#dm-list');
  if (!items.length) {
    list.innerHTML = '';
    $('#dm-empty').innerHTML = q ? '<b>Không có kết quả</b>' : '<b>Thư mục trống</b>';
    $('#dm-empty').classList.remove('hidden');
    return;
  }
  $('#dm-empty').classList.add('hidden');
  list.innerHTML = items.map((it) => {
    const i = dm.items.indexOf(it);
    const icon = it.isDir ? ICON_FOLDER : /^image\//.test(it.mime) || /\.(jpe?g|png|arw|nef|cr[23]|dng|raf|heic)$/i.test(it.name) ? ICON_IMG : ICON_FILE;
    return `<div class="dm-row${it.isDir ? ' dir' : ''}" data-i="${i}">
      <span class="dm-icon">${icon}</span>
      <span class="dm-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</span>
      <span class="dm-size">${it.isDir ? '—' : escapeHtml(formatSize(it.size))}</span>
      <span class="dm-time">${escapeHtml(formatModTime(it.modTime))}</span>
      <span class="dm-actions">
        <button class="link-btn" data-act="web">Mở web</button>
        <button class="link-btn" data-act="link">Copy link</button>
        <button class="link-btn" data-act="download">Tải về</button>
        <button class="link-btn danger" data-act="trash">Xoá</button>
      </span>
    </div>`;
  }).join('');
}

$('#dm-list').addEventListener('click', async (e) => {
  const row = e.target.closest('.dm-row');
  if (!row) return;
  const it = dm.items[Number(row.dataset.i)];
  if (!it) return;
  const act = e.target.closest('button[data-act]')?.dataset.act;
  if (!act) {
    if (it.isDir && e.target.closest('.dm-name') && it.id) { dm.stack.push({ id: it.id, name: it.name }); dmLoad(); }
    return;
  }
  if (act === 'web' && it.id) window.api.openUrl(it.isDir ? driveUrl(it.id) : `https://drive.google.com/file/d/${it.id}/view`);
  if (act === 'link') {
    const r = await window.api.drivePublicLink(it);
    if (r.success) toast('Đã bật chia sẻ công khai và copy link');
    else if (!r.cancelled) toast(r.message || 'Không tạo được link', 4500);
  }
  if (act === 'trash') {
    const r = await window.api.driveTrash(it);
    if (r.success) { toast(`Đã chuyển “${it.name}” vào thùng rác`); dmLoad(); }
    else if (!r.cancelled) toast(r.message || 'Không xoá được', 4500);
  }
  if (act === 'download') {
    if (!it.id) { toast('Không lấy được ID của mục này'); return; }
    await startDownload({ id: it.id, isDir: it.isDir, name: it.name, size: it.isDir ? 0 : it.size });
  }
});
$('#dm-list').addEventListener('dblclick', (e) => {
  const row = e.target.closest('.dm-row.dir');
  if (!row || e.target.closest('button')) return;
  const it = dm.items[Number(row.dataset.i)];
  if (it && it.id) { dm.stack.push({ id: it.id, name: it.name }); dmLoad(); }
});
$$('#dm-roots .seg').forEach((b) => b.addEventListener('click', () => {
  dm.root = b.dataset.root;
  dm.stack = [];
  $$('#dm-roots .seg').forEach((x) => x.classList.toggle('active', x === b));
  dmLoad();
}));
$('#dm-refresh').addEventListener('click', dmLoad);
$('#dm-filter').addEventListener('input', renderDm);
$('#dm-mkdir').addEventListener('click', () => {
  $('#dm-mkdir-form').classList.remove('hidden');
  $('#dm-mkdir').classList.add('hidden');
  $('#dm-mkdir-name').value = '';
  $('#dm-mkdir-name').focus();
});
const closeMkdir = () => { $('#dm-mkdir-form').classList.add('hidden'); $('#dm-mkdir').classList.remove('hidden'); };
$('#dm-mkdir-cancel').addEventListener('click', closeMkdir);
async function doMkdir() {
  const name = $('#dm-mkdir-name').value.trim();
  if (!name) return;
  const r = await window.api.driveMkdir(dmSpec(), name);
  if (!r.success) { toast(r.message || 'Không tạo được thư mục', 4500); return; }
  closeMkdir();
  toast(`Đã tạo thư mục “${name}”`);
  dmLoad();
}
$('#dm-mkdir-ok').addEventListener('click', doMkdir);
$('#dm-mkdir-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') doMkdir(); if (e.key === 'Escape') closeMkdir(); });
$('#dm-use-month').addEventListener('click', () => {
  const top = dm.stack[dm.stack.length - 1];
  if (!top) return;
  const list = [{ id: top.id, name: top.name }, ...months().filter((m) => m.id !== top.id)].slice(0, MAX_MONTHS);
  saveSettings({ monthFolders: list, currentMonthId: top.id });
  renderMonths();
  toast(`Đã lưu “${top.name}” làm thư mục tháng`);
});
async function dmQuota() {
  const r = await window.api.driveAbout();
  $('#dm-quota').textContent = r.success && r.used != null ? `· Đã dùng ${formatSize(r.used)}${r.total ? ` / ${formatSize(r.total)}` : ''}` : '';
}
let dmLoaded = false;
pageEnter.drive = () => {
  if (!setupOk) { $('#dm-list').innerHTML = ''; $('#dm-empty').innerHTML = '<b>Chưa kết nối Google Drive</b>Vào Cài đặt để kết nối.'; $('#dm-empty').classList.remove('hidden'); return; }
  if (!dmLoaded) { dmLoaded = true; dmLoad(); dmQuota(); }
};

// ═══════════════════════════════════════════
// 05 · Tải về
// ═══════════════════════════════════════════
let dlList = [];
function renderDlDest() {
  $('#dl-dest-name').textContent = settings.dlDest ? basename(settings.dlDest) : 'Chọn nơi lưu…';
  $('#dl-dest').title = settings.dlDest || '';
}
async function pickDlDest() {
  const d = await window.api.selectDestFolder();
  if (d) { saveSettings({ dlDest: d }); renderDlDest(); }
  return d;
}
$('#dl-dest').addEventListener('click', pickDlDest);

async function startDownload(req) {
  if (!setupOk) { toast('Cần kết nối Google Drive trước'); return false; }
  const destDir = settings.dlDest || (await pickDlDest());
  if (!destDir) return false;
  toast('Đang lấy thông tin…');
  const r = await window.api.downloadStart({ ...req, destDir });
  if (!r.success) { toast(r.message || 'Không tải được', 4500); return false; }
  toast(`Đang tải “${r.job.name}”`);
  go('download');
  return true;
}
$('#dl-start').addEventListener('click', async () => {
  const link = $('#dl-link').value.trim();
  if (!link) { $('#dl-link').focus(); return; }
  const ok = await startDownload({ link, name: $('#dl-name').value.trim() });
  if (ok) { $('#dl-link').value = ''; $('#dl-name').value = ''; }
});
$('#dl-link').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#dl-start').click(); });
$('#dl-clear').addEventListener('click', () => window.api.downloadClear());

function formatEtaShort(sec) {
  if (sec == null || !isFinite(sec)) return '';
  if (sec < 60) return `còn ${Math.max(1, Math.round(sec))} giây`;
  const m = Math.round(sec / 60);
  return m < 60 ? `còn ${m} phút` : `còn ${Math.floor(m / 60)} giờ ${m % 60} phút`;
}
const DL_STATE = { starting: 'Đang chuẩn bị…', running: 'Đang tải', paused: 'Đã tạm dừng', done: 'Hoàn tất', error: 'Lỗi', cancelled: 'Đã huỷ' };
const dlWhen = (iso) => {
  if (!iso) return '';
  const d = new Date(iso); const p = (n) => String(n).padStart(2, '0');
  const today = new Date().toDateString() === d.toDateString();
  return today ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const dlEls = new Map(); // id -> element
function dlElement(j) {
  const el = document.createElement('div');
  el.dataset.id = j.id;
  el.innerHTML = `<div class="dl-top"><span class="dl-name"></span><span class="dl-state"></span>
    <button class="btn btn-small" data-act="pause">Tạm dừng</button><button class="btn btn-small btn-primary" data-act="resume">Tiếp tục</button><button class="link-btn" data-act="retry">Tải tiếp</button><button class="link-btn" data-act="open">Mở thư mục</button><button class="link-btn danger" data-act="cancel">Huỷ</button><button class="link-btn muted" data-act="remove" title="Xoá khỏi danh sách (ảnh trên máy vẫn giữ)">Xoá</button></div>
    <div class="bar"><div class="bar-fill"></div></div><div class="dl-sub"></div><div class="dl-note"></div><div class="dl-err"></div>`;
  return el;
}
function renderDownloads(list) {
  if (list) dlList = list;
  const running = dlList.filter((j) => j.status === 'running' || j.status === 'starting').length;
  const badge = $('#nav-download-badge');
  badge.textContent = running ? String(running) : '';
  badge.classList.toggle('hidden', !running);
  const box = $('#dl-list');
  $('#dl-clear').classList.toggle('hidden', !dlList.some((j) => ['done', 'error', 'cancelled'].includes(j.status)));
  if (!dlList.length) {
    dlEls.clear();
    box.innerHTML = '<div class="card empty"><b>Chưa có lượt tải nào</b>Dán link Google Drive ở trên rồi bấm Tải về.</div>';
    return;
  }
  const ids = new Set(dlList.map((j) => j.id));
  for (const [id, el] of dlEls) if (!ids.has(id)) { el.remove(); dlEls.delete(id); }
  for (const c of [...box.children]) if (!c.dataset.id) c.remove();
  dlList.forEach((j, i) => {
    let el = dlEls.get(j.id);
    if (!el) { el = dlElement(j); dlEls.set(j.id, el); }
    if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);
    const q = (c) => el.querySelector(c);
    const live = j.status === 'running' || j.status === 'starting';
    const pct = j.totalBytes ? Math.min(100, (j.bytes / j.totalBytes) * 100) : j.status === 'done' ? 100 : 0;
    const secs = j.endedAt ? (new Date(j.endedAt) - new Date(j.startedAt)) / 1000 : 0;
    el.className = `card dl-item ${j.status}`;
    q('.dl-name').textContent = j.name;
    q('.dl-name').title = j.destPath;
    q('.dl-state').className = `dl-state ${j.status}`;
    q('.dl-state').textContent = live && j.listing ? 'Đang xem danh sách ảnh…' : `${DL_STATE[j.status] || ''}${(live || j.status === 'paused') && j.totalBytes ? ` · ${pct.toFixed(0)}%` : ''}`;
    q('[data-act="retry"]').classList.toggle('hidden', j.status !== 'error' && j.status !== 'cancelled');
    q('[data-act="pause"]').classList.toggle('hidden', !live);
    q('[data-act="resume"]').classList.toggle('hidden', j.status !== 'paused');
    q('[data-act="cancel"]').classList.toggle('hidden', !live && j.status !== 'paused');
    q('[data-act="remove"]').classList.toggle('hidden', live || j.status === 'paused');
    q('.bar-fill').style.width = `${pct}%`;
    const sub = [
      [dlWhen(j.startedAt), 'when'],
      j.kind === 'folder' && j.totalFiles ? [`${j.files}/${j.totalFiles} ảnh`] : null,
      j.totalBytes ? [live || j.status !== 'done' ? `${formatSize(j.bytes)} / ${formatSize(j.totalBytes)}` : formatSize(j.totalBytes)] : null,
      live && j.speed ? [formatSpeed(j.speed), 'speed'] : null,
      live && j.eta != null ? [formatEtaShort(j.eta)] : null,
      j.status === 'done' && secs > 0 ? [`xong trong ${formatEtaShort(secs).replace('còn ', '')}`] : null,
    ].filter(Boolean);
    q('.dl-sub').replaceChildren(...sub.map(([t, c]) => Object.assign(document.createElement('span'), { textContent: t, className: c || '' })));
    q('.dl-note').textContent = j.note || '';
    q('.dl-note').classList.toggle('hidden', !j.note);
    q('.dl-err').textContent = j.error || '';
    q('.dl-err').classList.toggle('hidden', !j.error);
  });
}
$('#dl-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const j = dlList.find((x) => x.id === btn.closest('.dl-item').dataset.id);
  if (!j) return;
  if (btn.dataset.act === 'cancel') window.api.downloadCancel(j.id);
  if (btn.dataset.act === 'pause') window.api.downloadPause(j.id);
  if (btn.dataset.act === 'resume') window.api.downloadResume(j.id).then((r) => { if (!r.success) toast(r.message || 'Không tải tiếp được', 4500); });
  if (btn.dataset.act === 'remove') window.api.downloadRemove(j.id);
  if (btn.dataset.act === 'retry') window.api.downloadRetry(j.id).then((r) => { if (!r.success) toast(r.message || 'Không tải lại được', 4500); });
  if (btn.dataset.act === 'open') window.api.revealPath(j.destPath);
});
window.api.onDownloadsUpdate(renderDownloads);

// ═══════════════════════════════════════════
// Khởi động
// ═══════════════════════════════════════════
(async () => {
  settings = await window.api.getSettings();
  if (!settings.monthFolders && settings.driveRootId) {
    saveSettings({ monthFolders: [{ id: settings.driveRootId, name: settings.driveRootName || 'Thư mục đã lưu' }], currentMonthId: settings.driveRootId });
  }
  applyOptions(settings.options);
  applySpeed();
  applyTheme();
  window.api.appVersion().then((v) => { $('#version').textContent = `Snappy Drive ${v}`; });
  setViewMode(settings.viewMode, { persist: false });
  if (settings.browseZoom) { $('#br-zoom').value = settings.browseZoom; $('#br-grid').style.setProperty('--tile', `${settings.browseZoom}px`); }
  renderMonths();
  renderHistory(settings.history);
  renderDlDest();
  renderRecent();
  renderDownloads(await window.api.downloadList());

  const state = await window.api.getState();
  setTarget((state.running && state.config && state.config.target) || settings.target || 'drive', { persist: false });
  if (state.running && state.config) {
    lastConfig = state.config;
    currentHistoryId = state.historyId;
    await window.api.validateFolder(state.config.folderPath);
    selectedFolder = state.config.folderPath;
    dropHero.classList.add('hidden');
    workspace.classList.remove('hidden');
    $('#folder-name').textContent = basename(selectedFolder);
    setRunningState(true);
    if (state.stats) renderStats(state.stats);
    renderFiles(state.files);
    renderDone(state.done);
  } else if (settings.lastFolder) {
    await setFolder(settings.lastFolder, { quiet: true });
  }
  refresh();
  // Lần đầu mở app: giải thích app làm gì trước
  if (!state.running && !settings.guideSeen) { go('guide'); saveSettings({ guideSeen: true }); runSetupChecks(); } else { go('upload'); runSetupChecks({ openOnFail: !state.running }); }
})();

// ═══════════════════════════════════════════
// Lọc ảnh khách chọn
// ═══════════════════════════════════════════
const flt = { folder: '', kind: 'jpg', sub: false, mode: 'paste', resize: false, seq: 0, result: null, timer: null, photos: null, picked: new Set(), anchor: -1, onlyPicked: false,
  src: 'local', link: '', dest: '', driveName: '', running: false };
const fltThumb = (abs) => `snappy://thumb/?p=${encodeURIComponent(abs)}&s=128`;
const fltDriveThumb = (id) => `snappy://dthumb/?id=${encodeURIComponent(id)}`;
const fltIsDrive = () => flt.src === 'drive';
const fltReady = () => (fltIsDrive() ? !!flt.driveName : !!flt.folder);

// ─── Nguồn ảnh: thư mục trên máy hoặc link Google Drive ───
function fltSetSource(src, persist = true) {
  flt.src = src === 'drive' ? 'drive' : 'local';
  document.querySelectorAll('#flt-src .seg').forEach((b) => b.classList.toggle('active', b.dataset.src === flt.src));
  document.querySelectorAll('.flt-drive').forEach((el) => el.classList.toggle('hidden', !fltIsDrive()));
  document.querySelectorAll('.flt-local').forEach((el) => el.classList.toggle('hidden', fltIsDrive()));
  const pickBtn = $('#flt-mode [data-mode="pick"]');
  pickBtn.disabled = fltIsDrive();
  pickBtn.title = fltIsDrive() ? 'Tự chọn ảnh chỉ dùng với thư mục trên máy' : '';
  $('#flt-note').textContent = fltIsDrive()
    ? 'Chỉ tải những ảnh khớp mã về máy (không tải cả thư mục), vào thư mục “<tên thư mục Drive> - Lọc” ở nơi lưu, kèm file log. Mỗi ảnh đều được kiểm tra nguyên vẹn.'
    : 'Ảnh được chép vào thư mục “Lọc” bên trong thư mục ảnh, kèm file log. Ảnh gốc giữ nguyên. Lọc lần nữa thì ra “Lọc 2”.';
  if (persist) saveSettings({ filterSource: flt.src });
  flt.result = null;
  if (fltIsDrive() && flt.mode === 'pick') { fltSetMode('paste', false); return; }
  fltRefresh();
}
document.querySelectorAll('#flt-src .seg').forEach((b) => b.addEventListener('click', () => { if (!flt.running) fltSetSource(b.dataset.src); }));
function fltRenderDest() {
  $('#flt-dest-name').textContent = flt.dest ? basename(flt.dest) : 'Chọn nơi lưu…';
  $('#flt-dest').title = flt.dest || 'Ảnh lọc được tải về đây';
}
async function fltPickDest() {
  const d = await window.api.selectDestFolder();
  if (d) { flt.dest = d; saveSettings({ filterDest: d }); fltRenderDest(); }
  return d;
}
$('#flt-dest').addEventListener('click', fltPickDest);
$('#flt-link').addEventListener('input', () => {
  flt.link = $('#flt-link').value.trim();
  flt.driveName = '';
  saveSettings({ filterLink: flt.link });
  clearTimeout(flt.timer);
  flt.timer = setTimeout(fltPreview, 500);
});
$('#flt-link-refresh').addEventListener('click', () => fltPreview({ refresh: true }));
function fltLinkMeta(html, refresh = false) {
  $('#flt-link-meta').innerHTML = html;
  $('#flt-link-refresh').classList.toggle('hidden', !refresh);
}

async function fltSetFolder(p, { quiet = false } = {}) {
  if (!p || !(await window.api.validateFolder(p))) { if (!quiet) toast('Không mở được thư mục này'); return false; }
  flt.folder = p;
  flt.result = null;
  flt.photos = null;
  flt.picked.clear();
  $('#flt-folder-name').textContent = basename(p);
  $('#flt-folder').title = p;
  saveSettings({ filterFolder: p });
  fltRefresh();
  return true;
}
async function fltDrop(p) {
  if (/\.(txt|csv|md)$/i.test(p)) { toast('Mở file .txt bằng nút “Chọn file .txt”'); return; }
  if (fltIsDrive()) fltSetSource('local');
  fltSetFolder(p);
}
$('#flt-folder').addEventListener('click', () => openBrowse('filter', flt.folder ? flt.folder.replace(/\/[^/]+\/?$/, '') || '/' : ''));
$('#flt-folder-finder').addEventListener('click', async (e) => { e.stopPropagation(); const p = await window.api.selectFolder(); if (p) fltSetFolder(p); });
$('#flt-txt').addEventListener('click', async () => {
  const r = await window.api.pickTextFile();
  if (!r) return;
  if (r.error) { toast(r.error); return; }
  $('#flt-text').value = r.text;
  fltPreview();
});
$('#flt-text').addEventListener('input', () => { clearTimeout(flt.timer); flt.timer = setTimeout(fltPreview, 250); });
$('#flt-text').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('#flt-run').click(); } });
$$('#flt-kind .seg').forEach((b) => b.addEventListener('click', () => {
  flt.kind = b.dataset.kind;
  $$('#flt-kind .seg').forEach((x) => x.classList.toggle('active', x === b));
  saveSettings({ filterKind: flt.kind });
  flt.photos = null;
  fltRefresh();
}));
$('#flt-sub').addEventListener('change', (e) => { flt.sub = e.target.checked; saveSettings({ filterSub: flt.sub }); flt.photos = null; fltRefresh(); });
$('#flt-resize').addEventListener('change', (e) => { flt.resize = e.target.checked; saveSettings({ filterResize: flt.resize }); });

async function fltPreview({ refresh = false } = {}) {
  const seq = ++flt.seq;
  const text = $('#flt-text').value;
  if (fltIsDrive()) {
    if (!flt.link) { flt.driveName = ''; fltLinkMeta(''); flt.result = null; fltRender(null, null); return; }
    fltLinkMeta('<span>Đang đọc thư mục Drive…</span>');
    const r = await window.api.filterDrivePreview(flt.link, text, { kind: flt.kind, subfolders: flt.sub, refresh });
    if (seq !== flt.seq) return;
    if (!r.success) { flt.driveName = ''; fltLinkMeta(`<span class="bad">${escapeHtml(r.message)}</span>`, true); flt.result = null; fltRender(null, null); return; }
    flt.driveName = r.folder;
    fltLinkMeta(`<span class="ok">📁 ${escapeHtml(r.folder)}</span><span>· ${r.scanned} ảnh có mã</span>`, true);
    flt.result = null;
    fltRender(text.trim() ? r : null, null);
    return;
  }
  const r = text.trim() ? await window.api.filterPreview(flt.folder, text, { kind: flt.kind, subfolders: flt.sub }) : null;
  if (seq !== flt.seq) return;
  flt.result = null;
  fltRender(r, null);
}

function fltRender(r, done) {
  const groups = r ? r.groups : [];
  const named = groups.filter((g) => g.name);
  $('#flt-parsed').textContent = !r ? '' : !r.total ? 'Chưa thấy mã ảnh nào (mã là dãy 3–6 chữ số).'
    : `Đọc được ${r.total} mã${named.length ? ` · ${named.length} nhóm: ${named.map((g) => `${g.name} (${g.codes.length})`).join(', ')}` : ''}${r.dupes.length ? ` · bỏ ${r.dupes.length} mã ghi trùng` : ''}`;
  $('#flt-result-zoom').classList.add('hidden');
  const drive = fltIsDrive();
  $('#flt-folder-meta').textContent = flt.folder && r && !r.noFolder ? `${r.scanned} ảnh` : '';
  if (!flt.running) {
    $('#flt-run').disabled = !fltReady() || !r || !r.found || !!done;
    $('#flt-run').textContent = r && r.found && !done ? (drive ? `Tải ${r.fileCount} ảnh về` : `Lọc ${r.fileCount} ảnh`) : 'Lọc ảnh';
  }

  const sum = $('#flt-sum');
  if (!fltReady() || !r || !r.total) {
    sum.innerHTML = `<span class="muted">${!fltReady() ? (drive ? 'Dán link thư mục Google Drive, rồi dán mã khách gửi.' : 'Chọn thư mục ảnh, rồi dán mã khách gửi.') : 'Dán mã khách gửi vào ô bên trái.'}</span>`;
    $('#flt-list').innerHTML = '<div class="empty"><b>Xem trước ở đây</b>Mã nào có ảnh, mã nào không có sẽ hiện ra trước khi chép.</div>';
  } else {
    sum.innerHTML = `<b>Có ${r.found}/${r.total} mã</b><span class="muted">${r.fileCount} file</span>`
      + (r.missing.length ? `<span class="chip bad">Không có: ${escapeHtml(r.missing.join(', '))}</span><button class="link-btn" id="flt-copy-miss">Copy mã thiếu</button>` : '<span class="chip ok">Đủ hết</span>');
    const rows = [];
    for (const g of groups) {
      if (g.name) rows.push(`<div class="flt-group">${escapeHtml(g.name)}</div>`);
      for (const c of g.codes) {
        const img = c.files.find((f) => !/\.xmp$/i.test(f.name));
        const attr = !img ? '' : img.id ? ` data-drive="${escapeHtml(img.id)}" title="Bấm để mở trên Google Drive"` : ` data-abs="${escapeHtml(img.abs)}" title="Bấm để xem trong Finder"`;
        const src = !img ? '' : img.id ? fltDriveThumb(img.id) : fltThumb(img.abs);
        rows.push(`<div class="flt-row${c.files.length ? '' : ' miss'}"${attr}>`
          + (img ? `<img class="flt-thumb" loading="lazy" src="${escapeHtml(src)}" alt="">` : '<span class="flt-thumb"></span>')
          + `<span class="flt-code">${escapeHtml(c.code)}</span>`
          + `<span class="flt-files">${c.files.length ? escapeHtml(c.files.map((f) => f.rel).join(' · ')) : 'Không có ảnh này trong thư mục'}</span></div>`);
      }
    }
    $('#flt-list').innerHTML = rows.join('');
    const miss = $('#flt-copy-miss');
    if (miss) miss.addEventListener('click', () => { window.api.copyText(r.missing.join('\n')); toast('Đã copy mã không có, gửi lại khách kiểm tra nhé'); });
  }
  $('#flt-done').classList.toggle('hidden', !done);
  if (done) $('#flt-done-msg').textContent = `Đã ${drive ? 'tải' : 'chép'} ${done.copied} file vào “${basename(done.outDir)}”${done.failed ? ` · ${done.failed} ảnh tải lỗi (xem log)` : ''}`;
}
$('#flt-list').addEventListener('click', (e) => {
  const row = e.target.closest('[data-abs]');
  if (row) { window.api.showInFinder(row.dataset.abs); return; }
  const dr = e.target.closest('[data-drive]');
  if (dr) window.api.openUrl(`https://drive.google.com/file/d/${encodeURIComponent(dr.dataset.drive)}/view`);
});
// Ảnh nhỏ không tải được (Drive chưa có ảnh nhỏ, mất mạng…) → ô trống thay vì biểu tượng ảnh vỡ
$('#flt-list').addEventListener('error', (e) => {
  if (e.target.tagName === 'IMG' && e.target.classList.contains('flt-thumb')) e.target.replaceWith(Object.assign(document.createElement('span'), { className: 'flt-thumb' }));
}, true);
window.api.onFilterProgress((p) => {
  if (!flt.running) return;
  const btn = $('#flt-run');
  if (p.phase === 'listing') btn.textContent = 'Đang đọc thư mục Drive…';
  else if (p.phase === 'resizing') btn.textContent = 'Đang thu nhỏ ảnh…';
  else if (p.phase === 'downloading') btn.textContent = `Đang tải ${p.files || 0}/${p.totalFiles || 0} ảnh${p.totalBytes ? ` · ${Math.min(100, Math.round(((p.bytes || 0) / p.totalBytes) * 100))}%` : ''}`;
});
$('#flt-cancel').addEventListener('click', () => window.api.filterDriveCancel());

async function fltRunDrive() {
  const dest = flt.dest || (await fltPickDest());
  if (!dest) return;
  const btn = $('#flt-run');
  flt.running = true;
  btn.disabled = true;
  btn.textContent = 'Đang chuẩn bị…';
  $('#flt-cancel').classList.remove('hidden');
  const out = $('#flt-out').value.trim();
  const r = await window.api.filterDriveRun(flt.link, $('#flt-text').value, { kind: flt.kind, subfolders: flt.sub, resize: flt.resize, destDir: dest, outName: out && out !== 'Lọc' ? out : '' });
  flt.running = false;
  $('#flt-cancel').classList.add('hidden');
  if (!r.success) { toast(r.message, 4500); fltRefresh(); return; }
  flt.result = r;
  fltRender(r, r);
  toast(r.missing.length ? `Xong, thiếu ${r.missing.length} mã` : `Xong, đã tải ${r.copied} file`);
}

$('#flt-run').addEventListener('click', async () => {
  const btn = $('#flt-run');
  if (btn.disabled) return;
  if (fltIsDrive()) { fltRunDrive(); return; }
  btn.disabled = true;
  btn.textContent = 'Đang chép…';
  btn.textContent = flt.resize ? 'Đang thu nhỏ và chép…' : 'Đang chép…';
  const opts = { kind: flt.kind, subfolders: flt.sub, resize: flt.resize, outName: $('#flt-out').value.trim() || 'Lọc' };
  if (flt.mode === 'pick') opts.files = [...flt.picked];
  const r = await window.api.filterRun(flt.folder, $('#flt-text').value, opts);
  if (!r.success) { toast(r.message, 4000); fltRefresh(); return; }
  flt.result = r;
  if (flt.mode === 'pick') fltRenderPick(r); else fltRender(r, r);
  toast(r.missing.length ? `Xong, thiếu ${r.missing.length} mã` : `Xong, đã chép ${r.copied} file`);
});
$('#flt-open').addEventListener('click', () => { if (flt.result) window.api.openFolder(flt.result.outDir); });
$('#flt-log').addEventListener('click', () => { if (flt.result) window.api.openFolder(flt.result.logPath); });
$('#flt-upload').addEventListener('click', async () => {
  if (!flt.result) return;
  if (isRunning) { toast('Đang tải lên buổi khác'); return; }
  if (await setFolder(flt.result.outDir)) go('upload');
});

pageEnter.filter = () => {
  if (settings.filterZoom && !flt.zoomLoaded) { flt.zoomLoaded = true; fltApplyZoom(settings.filterZoom, { save: false }); }
  if (!flt.dest) { flt.dest = settings.filterDest || settings.dlDest || ''; fltRenderDest(); }
  if (!flt.link && settings.filterLink) { flt.link = settings.filterLink; $('#flt-link').value = flt.link; }
  if ((settings.filterSource || 'local') !== flt.src) fltSetSource(settings.filterSource, false);
  if (settings.filterSub === true && !flt.sub) { flt.sub = true; $('#flt-sub').checked = true; }
  if (settings.filterResize === true && !flt.resize) { flt.resize = true; $('#flt-resize').checked = true; }
  if (settings.filterMode === 'pick' && flt.mode !== 'pick') fltSetMode('pick', false);
  if (!flt.folder) {
    const p = settings.filterFolder || selectedFolder;
    if (p) fltSetFolder(p, { quiet: true }); else fltRefresh();
  }
  if (settings.filterKind && settings.filterKind !== flt.kind) $(`#flt-kind [data-kind="${settings.filterKind}"]`)?.click();
  if (flt.mode === 'paste') $('#flt-text').focus();
};

// ─── Tự chọn ảnh trên lưới ────────────────
function fltRefresh() { if (flt.mode === 'pick') fltLoadPhotos(); else fltPreview(); }
function fltSetMode(mode, persist = true) {
  flt.mode = mode === 'pick' ? 'pick' : 'paste';
  $$('#flt-mode .seg').forEach((b) => b.classList.toggle('active', b.dataset.mode === flt.mode));
  $$('.flt-paste').forEach((el) => el.classList.toggle('hidden', flt.mode !== 'paste'));
  $$('.flt-pick').forEach((el) => el.classList.toggle('hidden', flt.mode !== 'pick'));
  flt.result = null;
  if (persist) saveSettings({ filterMode: flt.mode });
  if (flt.mode === 'paste') { $('#flt-list').classList.remove('flt-grid', 'only-on'); $('#flt-list').innerHTML = ''; flt.gridFor = ''; }
  fltRefresh();
}
$$('#flt-mode .seg').forEach((b) => b.addEventListener('click', () => fltSetMode(b.dataset.mode)));

async function fltLoadPhotos() {
  const seq = ++flt.seq;
  if (flt.folder && !flt.photos) {
    const list = await window.api.filterList(flt.folder, { kind: flt.kind, subfolders: flt.sub });
    if (seq !== flt.seq) return;
    flt.photos = list;
    const keep = new Set(list.map((f) => f.abs));
    for (const a of [...flt.picked]) if (!keep.has(a)) flt.picked.delete(a);
  }
  flt.result = null;
  fltRenderPick(null);
}

// ─── Phóng to / thu nhỏ lưới ảnh (thanh trượt, ⌘+ / ⌘−, chụm 2 ngón trên trackpad) ───
const FLT_ZOOM_MIN = 100;
const FLT_ZOOM_MAX = 560;
flt.zoom = 150;
// Cỡ ảnh nhỏ cần lấy, theo cỡ ô (màn Retina cần gấp đôi)
const fltThumbSize = () => { const px = flt.zoom * (window.devicePixelRatio || 1); return px <= 260 ? 256 : px <= 520 ? 512 : 1024; };
const fltTileSrc = (f) => `snappy://thumb/?p=${encodeURIComponent(f.abs)}&s=${fltThumbSize()}`;
function fltApplyZoom(z, { save = true } = {}) {
  const prevSize = fltThumbSize();
  flt.zoom = Math.round(Math.min(FLT_ZOOM_MAX, Math.max(FLT_ZOOM_MIN, Number(z) || 150)));
  $('#flt-list').style.setProperty('--ftile', `${flt.zoom}px`);
  const sl = $('#flt-zoom');
  if (sl && Number(sl.value) !== flt.zoom) sl.value = String(flt.zoom);
  // Ô to hơn → đổi sang ảnh nét hơn (chỉ khi vượt ngưỡng, không tải lại liên tục)
  if (fltThumbSize() !== prevSize && flt.photos) {
    document.querySelectorAll('#flt-list .flt-tile img').forEach((img) => { const f = flt.photos[img.parentElement.dataset.i]; if (f) img.src = fltTileSrc(f); });
  }
  if (save) { clearTimeout(flt.zoomTimer); flt.zoomTimer = setTimeout(() => saveSettings({ filterZoom: flt.zoom }), 400); }
}
// Giữ nguyên ảnh đang nhìn khi phóng to / thu nhỏ
function fltZoomBy(factor, anchorEl) {
  const box = $('#flt-list');
  const tile = anchorEl || [...box.querySelectorAll('.flt-tile')].find((t) => t.offsetTop + t.offsetHeight > box.scrollTop);
  const before = tile ? tile.getBoundingClientRect().top : 0;
  fltApplyZoom(flt.zoom * factor);
  if (tile) box.scrollTop += tile.getBoundingClientRect().top - before;
}
const fltPickVisible = () => currentPage === 'filter' && flt.mode === 'pick' && flt.photos && flt.photos.length;
$('#flt-result-zoom').addEventListener('input', (e) => { if (e.target.id === 'flt-zoom') fltApplyZoom(e.target.value); });
$('#flt-list').addEventListener('wheel', (e) => {
  if (!e.ctrlKey || !fltPickVisible()) return; // trackpad chụm 2 ngón (hoặc giữ ⌘/Ctrl + lăn chuột)
  e.preventDefault();
  fltZoomBy(Math.exp(-e.deltaY * 0.01), e.target.closest('.flt-tile'));
}, { passive: false });
document.addEventListener('keydown', (e) => {
  if (!fltPickVisible() || !(e.metaKey || e.ctrlKey) || !$('#viewer').classList.contains('hidden')) return;
  if (e.key === '=' || e.key === '+') { e.preventDefault(); fltZoomBy(1.25); }
  else if (e.key === '-') { e.preventDefault(); fltZoomBy(0.8); }
  else if (e.key === '0') { e.preventDefault(); fltApplyZoom(150); }
});

function fltRenderPick(done) {
  const photos = flt.photos || [];
  $('#flt-result-zoom').classList.toggle('hidden', !(flt.folder && photos.length));
  const box = $('#flt-list');
  box.classList.add('flt-grid');
  box.classList.toggle('only-on', flt.onlyPicked);
  const key = `${flt.folder}|${flt.kind}|${flt.sub}|${photos.length}`;
  if (!flt.folder || !photos.length) {
    flt.gridFor = '';
    box.classList.remove('flt-grid');
    box.innerHTML = `<div class="empty"><b>${flt.folder ? 'Thư mục không có ảnh ' + (flt.kind === 'raw' ? 'RAW' : flt.kind === 'jpg' ? 'JPG' : '') : 'Chọn thư mục ảnh'}</b>Ảnh sẽ hiện ở đây để bạn bấm chọn.</div>`;
  } else if (flt.gridFor !== key) {
    flt.gridFor = key;
    box.style.setProperty('--ftile', `${flt.zoom}px`);
    box.innerHTML = photos.map((f, i) => `<div class="flt-tile" data-i="${i}" title="${escapeHtml(f.rel)}"><img loading="lazy" decoding="async" src="${escapeHtml(fltTileSrc(f))}" alt=""><span class="ck">✓</span><span class="nm">${escapeHtml(f.name.replace(/\.[^.]+$/, ''))}</span></div>`).join('');
  }
  $$('#flt-list .flt-tile').forEach((t) => t.classList.toggle('on', flt.picked.has(photos[t.dataset.i].abs)));
  const n = flt.picked.size;
  $('#flt-picked').textContent = String(n);
  $('#flt-only').textContent = flt.onlyPicked ? 'Xem tất cả ảnh' : 'Chỉ xem ảnh đã chọn';
  $('#flt-sum').innerHTML = flt.folder && photos.length ? `<b>Đã chọn ${n}/${photos.length} ảnh</b><span class="muted">${flt.onlyPicked ? 'Đang xem ảnh đã chọn' : 'Bấm để chọn · chụm 2 ngón hoặc ⌘+ để phóng to'}</span>` : '<span class="muted">Chọn thư mục ảnh ở bên trái.</span>';
  $('#flt-run').disabled = !n || !!done;
  $('#flt-run').textContent = n && !done ? `Chép ${n} ảnh đã chọn` : 'Chép ảnh đã chọn';
  $('#flt-folder-meta').textContent = flt.folder && flt.photos ? `${photos.length} ảnh` : '';
  $('#flt-done').classList.toggle('hidden', !done);
  if (done) $('#flt-done-msg').textContent = `Đã chép ${done.copied} file vào “${basename(done.outDir)}”`;
}

function fltToggle(i, on) {
  const f = flt.photos[i];
  if (!f) return;
  const want = on === undefined ? !flt.picked.has(f.abs) : on;
  if (want) flt.picked.add(f.abs); else flt.picked.delete(f.abs);
}
$('#flt-list').addEventListener('click', (e) => {
  if (flt.mode !== 'pick') return;
  const t = e.target.closest('.flt-tile');
  if (!t) return;
  const i = Number(t.dataset.i);
  if (e.shiftKey && flt.anchor >= 0) {
    const on = flt.picked.has(flt.photos[flt.anchor].abs);
    for (let k = Math.min(i, flt.anchor); k <= Math.max(i, flt.anchor); k++) fltToggle(k, on);
  } else { fltToggle(i); flt.anchor = i; }
  flt.result = null;
  fltRenderPick(null);
});
$('#flt-list').addEventListener('dblclick', (e) => {
  const t = flt.mode === 'pick' && e.target.closest('.flt-tile');
  if (t) openPickViewer(Number(t.dataset.i));
});
$('#flt-clear').addEventListener('click', () => { flt.picked.clear(); flt.onlyPicked = false; fltRenderPick(null); });
$('#flt-only').addEventListener('click', () => { flt.onlyPicked = !flt.onlyPicked; fltRenderPick(null); });
const fltCode = (name) => (name.replace(/\.[^.]+$/, '').match(/\d{3,6}/) || [name.replace(/\.[^.]+$/, '')])[0];
$('#flt-copycodes').addEventListener('click', () => {
  if (!flt.picked.size) { toast('Chưa chọn ảnh nào'); return; }
  const codes = (flt.photos || []).filter((f) => flt.picked.has(f.abs)).map((f) => fltCode(f.name));
  window.api.copyText(codes.join(', '));
  toast(`Đã copy ${codes.length} mã`);
});

// Xem to để chọn: dùng chung khung xem ảnh
let viewerPick = false;
function openPickViewer(i) {
  viewerPick = true;
  $('#viewer-pick').classList.remove('hidden');
  viewer.classList.remove('hidden');
  showPickAt(i);
}
function showPickAt(i) {
  const list = flt.photos || [];
  if (!list.length) return;
  viewerIndex = (i + list.length) % list.length;
  const f = list[viewerIndex];
  const on = flt.picked.has(f.abs);
  viewerImg.src = `snappy://photo/?p=${encodeURIComponent(f.abs)}`;
  $('#viewer-name').textContent = f.name;
  $('#viewer-meta').textContent = on ? '✓ Đã chọn' : 'Chưa chọn';
  $('#viewer-pos').textContent = `${viewerIndex + 1} / ${list.length} · đã chọn ${flt.picked.size}`;
  const b = $('#viewer-pick');
  b.textContent = on ? '✓ Đã chọn (phím cách)' : 'Chọn ảnh này (phím cách)';
  b.classList.toggle('pick-on', on);
}
function togglePickInViewer() { fltToggle(viewerIndex); flt.anchor = viewerIndex; showPickAt(viewerIndex); fltRenderPick(null); }
$('#viewer-pick').addEventListener('click', togglePickInViewer);

// ─── Thông báo Telegram ───────────────────────────────────
const tgUi = { status: null, mode: 'private', lastUrl: '', editing: false };

function renderTg(st) {
  if (!st) return;
  tgUi.status = st;
  const chip = $('#tg-chip');
  const err = st.lastError;
  chip.textContent = st.pairing ? 'Đang chờ Start…' : st.connected ? (err ? 'Có trục trặc' : '✓ Đang bật') : 'Chưa kết nối';
  chip.className = `chip ${st.connected ? (err ? 'warn' : 'ok') : ''}`;
  const showSetup = !st.connected || tgUi.editing;
  $('#tg-setup').classList.toggle('hidden', !showSetup);
  $('#tg-on').classList.toggle('hidden', showSetup);
  $('#tg-wait').classList.toggle('hidden', !st.pairing);
  $('#tg-back-row').classList.toggle('hidden', !(st.connected && tgUi.editing) || st.pairing);
  $('#tg-token').placeholder = st.hasToken ? `Để trống = dùng bot cũ${st.botName ? ` @${st.botName}` : ''}` : 'Dán mã bot vào đây';
  if (!st.connected) return;
  $('#tg-where').textContent = st.chatType === 'private' ? `Gửi riêng cho ${st.chatTitle}` : `Gửi vào nhóm “${st.chatTitle}”`;
  $('#tg-detail').textContent = err || `Qua bot @${st.botName}${st.pending ? ` · ${st.pending} tin chờ gửi bù` : ''}`;
  $('#tg-detail').classList.toggle('tg-err', !!err);
  const p = st.prefs;
  document.querySelectorAll('#tg-card [data-ev]').forEach((el) => { el.checked = p.events[el.dataset.ev] !== false; });
  $('#tg-daily-at').value = p.dailyAt || '22:00';
  $('#tg-commands').checked = !!p.commands;
  $('#tg-hide').checked = !!p.hideNames;
}

function tgButtons(disabled) {
  document.querySelectorAll('#tg-connect-me, #tg-connect-group').forEach((b) => { b.disabled = disabled; });
}

async function tgConnect(mode) {
  tgUi.mode = mode;
  const tokenEl = $('#tg-token');
  const token = tokenEl.value.trim();
  if (!token && !(tgUi.status && tgUi.status.hasToken)) { toast('Dán mã bot BotFather gửi vào ô số 2 trước đã'); tokenEl.focus(); return; }
  tgButtons(true);
  const pending = window.api.tgConnect(token, mode);
  setTimeout(async () => renderTg(await window.api.tgStatus()), 1200);
  const r = await pending;
  tgButtons(false);
  if (r.url) tgUi.lastUrl = r.url;
  if (r.success) {
    tokenEl.value = '';
    tgUi.editing = false;
    toast('Đã kết nối Telegram — xem tin chào trong điện thoại');
    renderTg(r.status);
  } else {
    if (r.message && r.message !== 'Đã huỷ') toast(r.message, 4000);
    renderTg(await window.api.tgStatus());
  }
}

$('#tg-connect-me').addEventListener('click', () => tgConnect('private'));
$('#tg-connect-group').addEventListener('click', () => tgConnect('group'));
$('#tg-cancel').addEventListener('click', () => window.api.tgCancel());
$('#tg-open-again').addEventListener('click', () => { if (tgUi.lastUrl) window.api.openUrl(tgUi.lastUrl); });
$('#tg-token').addEventListener('keydown', (e) => { if (e.key === 'Enter') tgConnect('private'); });
$('#tg-test').addEventListener('click', async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  const r = await window.api.tgTest();
  b.disabled = false;
  toast(r.success ? 'Đã gửi tin thử — xem điện thoại' : r.message, r.success ? 2200 : 4000);
});
$('#tg-reconnect').addEventListener('click', () => { tgUi.editing = true; renderTg(tgUi.status); $('#tg-token').focus(); });
$('#tg-back').addEventListener('click', () => { tgUi.editing = false; renderTg(tgUi.status); });
$('#tg-disconnect').addEventListener('click', async () => {
  if (!confirm('Ngắt kết nối Telegram? App sẽ quên mã bot; bot vẫn còn trong Telegram của bạn.')) return;
  tgUi.editing = false;
  renderTg(await window.api.tgDisconnect());
});
async function tgSavePrefs(patch) { renderTg(await window.api.tgPrefs(patch)); }
document.querySelectorAll('#tg-card [data-ev]').forEach((el) => el.addEventListener('change', () => tgSavePrefs({ events: { [el.dataset.ev]: el.checked } })));
$('#tg-daily-at').addEventListener('change', (e) => { if (e.target.value) tgSavePrefs({ dailyAt: e.target.value }); });
$('#tg-commands').addEventListener('change', (e) => tgSavePrefs({ commands: e.target.checked }));
$('#tg-hide').addEventListener('change', (e) => tgSavePrefs({ hideNames: e.target.checked }));
window.api.onTgStatus(renderTg);
window.api.tgStatus().then(renderTg);
