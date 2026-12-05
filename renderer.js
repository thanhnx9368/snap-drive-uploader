// ═══════════════════════════════════════════
// Snappy Drive — Renderer
// 7 trang: Chọn thư mục · Tải lên · Đã tải lên · Quản lí Drive · Tải về · Nhật ký · Cài đặt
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
  return div.innerHTML;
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
  setCheckState(checkInstalled, 'pass', `Phiên bản ${r.version} · chạy một tiến trình nền`);

  photosOk = !!r.photosExists;
  setCheckState(checkPhotos, photosOk ? 'pass' : 'fail', photosOk ? 'Đã kết nối (remote “gphotos”)' : 'Chưa kết nối — cần khi chọn chế độ PHOTOS');
  btnCreatePhotos.classList.toggle('hidden', photosOk);

  if (!r.remoteExists) {
    setCheckState(checkRemote, 'fail', 'Chưa kết nối tài khoản');
    btnCreateRemote.classList.remove('hidden');
    return fail('Chưa kết nối tài khoản Google');
  }
  setCheckState(checkRemote, 'pass', 'Đã kết nối (remote “drive”)');
  if (!r.connectionOk) {
    setCheckState(checkConnection, 'fail', r.errorDetail || 'Kết nối thất bại');
    btnReconnect.classList.remove('hidden');
    return fail('Mất kết nối Google Drive');
  }
  const q = r.quota || {};
  const quotaText = q.used != null ? (q.total ? `Đã dùng ${formatSize(q.used)} / ${formatSize(q.total)}` : `Đã dùng ${formatSize(q.used)}`) : 'Hoạt động tốt';
  setCheckState(checkConnection, 'pass', quotaText);
  btnRecheck.disabled = false;
  btnReconfigure.classList.remove('hidden');
  setAccount('ok', q.total ? `${formatSize(q.used)} / ${formatSize(q.total)}` : 'Đã đăng nhập', 'Google Drive');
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
  const result = await fn();
  appendConfigOutput(result.success ? '\n✓ ' + result.message : '\n✕ ' + result.message);
  btn.disabled = false;
  btn.innerHTML = label;
  if (result.success) { await sleep(800); runSetupChecks(); }
}
btnCreateRemote.addEventListener('click', () => runSetupAction(btnCreateRemote, 'Đang mở...', 'Trình duyệt sẽ mở để đăng nhập Google...\n', window.api.createDriveRemote));
btnCreatePhotos.addEventListener('click', () => runSetupAction(btnCreatePhotos, 'Đang mở...', 'Trình duyệt sẽ mở để cho phép truy cập Google Photos...\n', window.api.createPhotosRemote));
btnReconnect.addEventListener('click', () => runSetupAction(btnReconnect, 'Đang mở...', 'Trình duyệt sẽ mở để đăng nhập lại Google...\n', window.api.reconnectDriveRemote));
btnReconfigure.addEventListener('click', () => runSetupAction(btnReconfigure, 'Đang mở...', 'Đang xoá cấu hình cũ, trình duyệt sẽ mở để đăng nhập tài khoản mới...\n', window.api.reconfigureDriveRemote));
btnInstallHelp.addEventListener('click', () => installInstructions.classList.toggle('hidden'));
$('#link-rclone').addEventListener('click', (e) => { e.preventDefault(); window.api.openUrl('https://rclone.org/downloads/'); });
$('#link-client-id').addEventListener('click', (e) => { e.preventDefault(); window.api.openUrl('https://rclone.org/drive/#making-your-own-client-id'); });
btnRecheck.addEventListener('click', () => runSetupChecks());
$('#btn-open-setup').addEventListener('click', openSetup);
$('#account').addEventListener('click', openSetup);

// Tốc độ
const speedSettings = () => ({ concurrency: 8, dlTransfers: 8, dlStreams: 8, ...(settings.speed || {}) });
function applySpeed() {
  const sp = speedSettings();
  $('#opt-concurrency').value = String(sp.concurrency);
  $('#opt-dl-transfers').value = String(sp.dlTransfers);
  $('#opt-dl-streams').value = String(sp.dlStreams);
}
for (const [id, key] of [['#opt-concurrency', 'concurrency'], ['#opt-dl-transfers', 'dlTransfers'], ['#opt-dl-streams', 'dlStreams']]) {
  $(id).addEventListener('change', () => { saveSettings({ speed: { ...speedSettings(), [key]: parseInt($(id).value, 10) } }); toast('Đã lưu — áp dụng cho lượt tiếp theo'); });
}

// ═══════════════════════════════════════════
// Trang + tiêu đề + chế độ PHOTOS / DRIVE
// ═══════════════════════════════════════════
const PAGES = {
  browse: { num: '01', eyebrow: 'BƯỚC 1 · CHỌN ẢNH', title: 'Chọn thư mục ảnh', sub: 'Bấm đúp để mở thư mục, hoặc kéo thả thư mục từ Finder vào đây.' },
  upload: { num: '02', eyebrow: 'BƯỚC 2 · TẢI LÊN', title: 'Tải ảnh lên', sub: 'Ảnh export xong đến đâu được đẩy lên đến đó — nhiều ảnh cùng lúc.' },
  history: { num: '03', eyebrow: 'LỊCH SỬ', title: 'Đã tải lên', sub: 'Các buổi upload gần đây · copy link cho khách hoặc upload tiếp.' },
  drive: { num: '04', eyebrow: 'GOOGLE DRIVE', title: 'Quản lí Google Drive', sub: 'Duyệt thư mục, tạo thư mục tháng, chia sẻ link và tải về.' },
  download: { num: '05', eyebrow: 'TẢI VỀ', title: 'Tải về từ Drive', sub: 'Dán link file hoặc thư mục — tải nhiều luồng song song.' },
  log: { num: '06', eyebrow: 'NHẬT KÝ', title: 'Nhật ký', sub: 'Chi tiết từng ảnh, lỗi và lần thử lại.' },
  settings: { num: '07', eyebrow: 'CÀI ĐẶT', title: 'Cài đặt', sub: 'Kết nối Google Drive / Google Photos và tốc độ.' },
};
let currentPage = 'browse';
const pageEnter = {};

function go(page) {
  if (!PAGES[page]) return;
  currentPage = page;
  const p = PAGES[page];
  $('#page-num').textContent = p.num;
  $('#page-eyebrow').textContent = p.eyebrow;
  $('#page-title').textContent = p.title;
  $('#page-sub').textContent = p.sub;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
  for (const k of Object.keys(PAGES)) $(`#page-${k}`).classList.toggle('hidden', k !== page);
  if (pageEnter[page]) pageEnter[page]();
}
$$('.nav-item').forEach((b) => b.addEventListener('click', () => go(b.dataset.page)));

function setTarget(t, { persist = true } = {}) {
  if (isRunning) { toast('Đang upload — dừng trước khi đổi nơi lưu'); return; }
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
}

async function chooseFolder() {
  if (isRunning) { go('upload'); return; }
  const folder = await window.api.selectFolder();
  if (folder && (await setFolder(folder))) go('upload');
}

// Khi chưa chạy: đọc danh sách ảnh + trạng thái từ log của folder
async function refreshFolderInfo() {
  if (!selectedFolder || isRunning || hasStopped) return;
  const list = await window.api.listFolder(selectedFolder, getStartFromName());
  renderFiles(list);
  const done = list.filter((f) => f.status === 'done').length;
  $('#folder-meta').textContent = list.length === 0
    ? 'Folder đang trống — ảnh export vào sẽ tự hiện ở đây'
    : done ? `${list.length} ảnh · ${done} đã có trên ${DEST()}` : `${list.length} ảnh · chưa upload`;
  renderIdleProgress(done, list.length);
}
setInterval(() => { if (!document.hidden) refreshFolderInfo(); }, 4000);

dropHero.addEventListener('click', chooseFolder);
dropHero.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); chooseFolder(); } });
$('#btn-choose-folder').addEventListener('click', (e) => { e.stopPropagation(); chooseFolder(); });
$('#btn-go-browse').addEventListener('click', (e) => { e.stopPropagation(); go('browse'); });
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

function monthMismatch() {
  const m = currentMonth();
  const p = parseIso(shootDateInput.value);
  if (target !== 'drive' || !m || !p || directModeCheckbox.checked) return null;
  const mm = /T\s*(\d{1,2})\b/i.exec(m.name);
  if (!mm || Number(mm[1]) === Number(p.m)) return null;
  const better = months().find((x) => {
    const t = /T\s*(\d{1,2})\b/i.exec(x.name);
    const y = /(20\d{2})/.exec(x.name);
    return t && Number(t[1]) === Number(p.m) && (!y || y[1] === p.y);
  });
  return { shootMonth: Number(p.m), better };
}

function renderMonthWarning() {
  const box = $('#month-warning');
  const w = monthMismatch();
  if (!w) { box.classList.add('hidden'); return; }
  box.innerHTML = `Ảnh chụp tháng ${w.shootMonth} nhưng đang chọn <b>${escapeHtml(currentMonth().name)}</b>. `
    + (w.better ? `<button class="link-btn" id="btn-switch-month">Chuyển sang ${escapeHtml(w.better.name)}</button>` : 'Bấm “Thêm” để lưu thư mục tháng đúng.');
  box.classList.remove('hidden');
  const sw = $('#btn-switch-month');
  if (sw) sw.addEventListener('click', () => { saveSettings({ currentMonthId: w.better.id }); renderMonths(); });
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
    el.innerHTML = `Upload thẳng vào <b>${escapeHtml(m.name)}</b>`;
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
  if (!selectedFolder) return 'Kéo thả hoặc chọn folder ảnh';
  if (target === 'photos') {
    if (!photosOk) return 'Cần kết nối Google Photos (mục Cài đặt)';
    if (!albumName()) return 'Nhập tên album hoặc ngày chụp + tên khách';
    return '';
  }
  if (!currentMonth()) return 'Dán link thư mục tháng trên Drive';
  if (!directModeCheckbox.checked && !parseIso(shootDateInput.value)) return 'Chọn ngày chụp';
  if (!directModeCheckbox.checked && !cleanSegment(destNameInput.value)) return 'Nhập tên khách';
  return '';
}

function refresh() {
  $('#client-group').classList.toggle('hidden', target === 'drive' && directModeCheckbox.checked);
  renderMonthWarning();
  renderPathPreview();
  if (isRunning) return;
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
btnCheck.addEventListener('click', () => { window.api.uploadNow(); toast('Đang thử lại và đối chiếu với Drive'); });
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
    if (hasStopped && driveLink) $('#done-actions').classList.remove('hidden');
    if (!hasStopped) refreshFolderInfo();
    refresh();
  }
}

// ═══════════════════════════════════════════
// Tiến độ
// ═══════════════════════════════════════════
const PHASE = {
  idle: { pill: 'Sẵn sàng', label: 'Chưa upload' },
  waiting: { pill: 'Chờ ảnh mới', label: 'Đang chờ ảnh mới', sub: 'Đang chờ Lightroom export thêm ảnh' },
  uploading: { pill: 'Đang upload', label: 'Đang upload', sub: 'Đang tải ảnh lên Google Drive' },
  verifying: { pill: 'Đang kiểm tra', label: 'Đang đối chiếu', sub: 'Không còn ảnh mới — đang kiểm tra lại với Drive' },
  paused: { pill: 'Tạm dừng', label: 'Tạm dừng', sub: 'Bấm “Tiếp tục” để upload tiếp' },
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
  $('#hero-label').textContent = total && done === total ? `Đã có trên ${DEST()}` : done ? 'Đã upload một phần' : 'Chưa upload';
  setProgress(done, total);
  $('#chips').innerHTML = '';
  $('#done-actions').classList.add('hidden');
  $('#hero-sub').textContent = total === 0
    ? 'Có thể bấm Bắt đầu trước — ảnh export ra sẽ tự upload'
    : done === total ? `Tất cả ảnh hiện có đã lên ${DEST()}` : `${total - done} ảnh chưa upload`;
}

function renderStats(s) {
  driveLink = s.link || driveLink;
  if (!isRunning) return;
  lastPhase = s.phase;
  setPhase(s.phase);
  setProgress(s.cumulativeUploaded, s.target || s.total);
  $('#folder-meta').textContent = `${s.total} ảnh · ${s.cumulativeUploaded} đã có trên ${DEST()}`;

  let sub = (PHASE[s.phase] || {}).sub || '';
  if (s.phase === 'waiting' && s.total === 0) sub = 'Chờ ảnh đầu tiên từ Lightroom…';
  if (s.phase === 'done' && s.expected > s.total) sub = `Đã lên đủ ${s.total} ảnh hiện có (dự kiến ${s.expected})`;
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
  btnCheck.disabled = s.phase === 'stopping';
  btnStop.textContent = s.phase === 'stopping' ? 'Huỷ ngay' : s.phase === 'done' ? 'Kết thúc' : 'Dừng';
  btnStop.className = `btn btn-large ${s.phase === 'done' ? 'btn-blue' : 'btn-quiet-red'}`;
}

function renderDone(summary) {
  $('#done-actions').classList.toggle('hidden', !summary);
  if (summary) driveLink = summary.link;
  const photos = (lastConfig && lastConfig.target) === 'photos';
  $('#btn-copy-link').classList.toggle('hidden', photos);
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
const tileMap = new Map(); // name -> { el, status, mtimeMs }
const STATUS_TEXT = {
  done: '', pending: 'Chưa upload', queued: 'Đang chờ', exporting: 'Đang export', uploading: 'Đang tải lên',
  retry: 'Chờ thử lại', failed: 'Lỗi', conflict: 'Trùng tên ở nơi lưu',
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
  if (t.status !== f.status || t.at !== f.at) {
    t.el.className = `tile s-${f.status}`;
    const badge = t.el.querySelector('.badge');
    badge.textContent = STATUS_BADGE[f.status] || '';
    badge.style.display = badge.textContent ? '' : 'none';
    t.el.querySelector('.tile-sub').textContent = f.status === 'done' ? (f.at ? `Lên ${DEST()} ${formatClock(f.at)}` : `Đã có trên ${DEST()}`) : STATUS_TEXT[f.status] || '';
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

  const shown = fileList.filter(FILTERS[fileFilter]).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })).slice(0, MAX_TILES);
  $('#list-head').classList.toggle('hidden', viewMode !== 'list' || !shown.length);
  if (!shown.length) {
    grid.classList.add('hidden');
    empty.classList.remove('hidden');
    empty.innerHTML = !fileList.length
      ? (isRunning ? '<b>Chờ ảnh đầu tiên</b>Ảnh Lightroom export vào folder sẽ hiện ở đây.' : '<b>Folder chưa có ảnh</b>Có thể bấm Bắt đầu trước — ảnh export ra sẽ tự upload.')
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
function closeViewer() { viewer.classList.add('hidden'); viewerImg.removeAttribute('src'); }
$('#viewer-close').addEventListener('click', closeViewer);
$('#viewer-prev').addEventListener('click', () => showViewerAt(viewerIndex - 1));
$('#viewer-next').addEventListener('click', () => showViewerAt(viewerIndex + 1));
$('#viewer-finder').addEventListener('click', () => { const f = viewerList[viewerIndex]; if (f) window.api.showInFinder(joinPath(selectedFolder, f.name)); });
viewer.addEventListener('click', (e) => { if (e.target === viewer) closeViewer(); });

document.addEventListener('keydown', (e) => {
  if (!viewer.classList.contains('hidden')) {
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
    el.innerHTML = '<div class="empty"><b>Chưa có buổi upload nào</b></div>';
    return;
  }
  el.innerHTML = settings.history.map((h) => {
    const live = !h.endedAt;
    const dot = live ? 'live' : h.completedAt ? 'ok' : '';
    const state = live ? 'đang chạy' : h.completedAt ? 'hoàn tất' : 'đã dừng';
    return `
      <div class="h-item" data-id="${escapeHtml(h.id)}">
        <span class="h-dot ${dot}"></span>
        <div class="h-main">
          <div class="h-name" title="${escapeHtml(h.folderPath)}"><span class="h-tag">${h.target === 'photos' ? 'PHOTOS' : 'DRIVE'}</span>${escapeHtml(h.driveName || h.folderName)}</div>
          <div class="h-meta">${formatDate(h.startedAt)} · ${h.onDrive || 0}/${h.total || 0} ảnh · ${state}${h.publicLink ? ' · đã chia sẻ' : ''}</div>
        </div>
        <div class="h-actions">
          ${h.target === 'photos' ? '' : '<button class="link-btn" data-act="copy">Copy link khách</button>'}
          <button class="link-btn" data-act="open">${h.target === 'photos' ? 'Mở Photos' : 'Mở Drive'}</button>
          ${live ? '' : '<button class="link-btn" data-act="reuse" title="Chạy lại với đúng folder và thư mục Drive này">Upload tiếp</button>'}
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
  if (act === 'remove') renderHistory(await window.api.removeHistory(h.id));
  if (act === 'reuse' && !isRunning) {
    if (!(await setFolder(h.folderPath, { quiet: true }))) { toast('Không tìm thấy folder (ổ cứng chưa cắm?)'); return; }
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
});

function switchTab() { /* Nhật ký và Lịch sử giờ là trang riêng */ }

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

const br = { path: '', back: [], fwd: [], data: null, places: null };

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
  $('#br-dock-meta').textContent = d.imageCount ? `${d.imageCount} ảnh · ${formatSize(d.totalSize)}` : 'Chưa có ảnh — vẫn có thể chọn để chờ Lightroom export';
  const firstImg = d.images.find((f) => BROWSER_IMG.test(f.name)) || d.images[0];
  const mkImg = (f, size) => {
    const img = Object.assign(document.createElement('img'), { alt: '', src: fileUrl(d.path, f, size) });
    img.addEventListener('error', () => img.remove());
    return img;
  };
  $('#br-dock-thumb').innerHTML = ICON_FOLDER;
  if (firstImg) { const img = mkImg(firstImg, 256); img.addEventListener('load', () => $('#br-dock-thumb').replaceChildren(img)); }
  $('#br-stack').replaceChildren(...d.images.filter((f) => f !== firstImg).slice(0, 4).map((f) => mkImg(f, 128)));
  $('#br-use').disabled = isRunning || d.path === '/';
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
    const r = await window.api.drivePublicLink(dmSpec(), it);
    if (r.success) toast('Đã bật chia sẻ công khai và copy link');
    else if (!r.cancelled) toast(r.message || 'Không tạo được link', 4500);
  }
  if (act === 'trash') {
    const r = await window.api.driveTrash(dmSpec(), it);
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
  $('#dl-dest-name').textContent = settings.dlDest ? basename(settings.dlDest) : 'Chọn thư mục…';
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
const DL_STATE = { starting: 'Đang chuẩn bị…', running: 'Đang tải', done: 'Hoàn tất', error: 'Lỗi', cancelled: 'Đã huỷ' };

function renderDownloads(list) {
  if (list) dlList = list;
  const running = dlList.filter((j) => j.status === 'running' || j.status === 'starting').length;
  const badge = $('#nav-download-badge');
  badge.textContent = running ? String(running) : '';
  badge.classList.toggle('hidden', !running);
  const box = $('#dl-list');
  if (!dlList.length) { box.innerHTML = '<div class="card empty"><b>Chưa có lượt tải nào</b>Dán link Google Drive ở trên, hoặc chọn “Tải về” trong Quản lí Google Drive.</div>'; return; }
  box.innerHTML = dlList.map((j) => {
    const pct = j.totalBytes ? Math.min(100, (j.bytes / j.totalBytes) * 100) : j.status === 'done' ? 100 : 0;
    const live = j.status === 'running' || j.status === 'starting';
    const elapsed = j.endedAt ? (new Date(j.endedAt) - new Date(j.startedAt)) / 1000 : 0;
    const sub = [
      j.totalBytes ? `${formatSize(j.bytes)} / ${formatSize(j.totalBytes)}` : j.bytes ? formatSize(j.bytes) : '',
      j.kind === 'folder' && (j.files || j.totalFiles) ? `${j.files}/${j.totalFiles || '?'} file` : '',
      live ? `<span class="speed">${escapeHtml(formatSpeed(j.speed))}</span>` : '',
      live ? escapeHtml(formatEtaShort(j.eta)) : '',
      j.status === 'done' && elapsed > 0 ? `xong trong ${escapeHtml(formatEtaShort(elapsed).replace('còn ', ''))} · trung bình ${escapeHtml(formatSpeed(j.bytes / elapsed))}` : '',
    ].filter(Boolean).join('</span><span>');
    return `<div class="card dl-item ${j.status}" data-id="${escapeHtml(j.id)}">
      <div class="dl-top">
        <span class="dl-name" title="${escapeHtml(j.destPath)}">${escapeHtml(j.name)}</span>
        <span class="dl-state ${j.status}">${DL_STATE[j.status] || ''}${live && j.totalBytes ? ` · ${pct.toFixed(0)}%` : ''}</span>
        <button class="link-btn" data-act="open">Mở thư mục</button>
        ${live ? '<button class="link-btn danger" data-act="cancel">Huỷ</button>' : ''}
      </div>
      <div class="bar"><div class="bar-fill" style="width:${pct}%"></div></div>
      <div class="dl-sub"><span>${sub}</span></div>
      ${j.error ? `<div class="dl-err">${escapeHtml(j.error)}</div>` : ''}
    </div>`;
  }).join('');
}
$('#dl-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const j = dlList.find((x) => x.id === btn.closest('.dl-item').dataset.id);
  if (!j) return;
  if (btn.dataset.act === 'cancel') window.api.downloadCancel(j.id);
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
  setViewMode(settings.viewMode, { persist: false });
  if (settings.browseZoom) { $('#br-zoom').value = settings.browseZoom; $('#br-grid').style.setProperty('--tile', `${settings.browseZoom}px`); }
  renderMonths();
  renderHistory(settings.history);
  renderDlDest();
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
  go(state.running ? 'upload' : 'browse');
  runSetupChecks({ openOnFail: true });
})();
