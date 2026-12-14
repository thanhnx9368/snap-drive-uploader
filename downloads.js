// ═══════════════════════════════════════════
// Snappy Drive — quản lý các lượt tải về
// Việc tải thật nằm ở drive-download.js; ở đây lo: đọc link, chọn chỗ lưu, tự thử lại, tiến độ, huỷ.
// Không phụ thuộc Electron.
// ═══════════════════════════════════════════

const path = require('path');
const fs = require('fs');
const { isRateLimit, isQuota, isAuth, isDiskFull, isNotFound, friendly } = require('./rclone-rc');
const { DriveDownload, safeName, freePath, PART } = require('./drive-download');
const { ID_RE, FOLDER_MIME } = require('./drive-api');

const MB = 1024 * 1024;
const MAX_ATTEMPTS = 6;
const MARKER = '.snappy-drive'; // file ẩn ghi ID thư mục Drive, để lần sau biết là tải tiếp chứ không phải thư mục khác trùng tên
let retryBaseMs = 5000;
let makeEngine = (api, opts) => new DriveDownload(api, opts);

let api = null;
let notify = () => {};
let seq = 0;
let pollTimer = null;
let storeFile = null;   // userData/downloads.json — giữ lịch sử khi tắt app / cập nhật
let saveTimer = null;
const KEEP = 100;       // giữ tối đa 100 lượt gần nhất
const jobs = new Map(); // id -> job
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function init(driveApi, onUpdate, opts = {}) {
  api = driveApi;
  notify = onUpdate || (() => {});
  if (opts.retryBaseMs) retryBaseMs = opts.retryBaseMs;
  if (opts.makeEngine) makeEngine = opts.makeEngine;
  if (opts.file !== undefined) { storeFile = opts.file; jobs.clear(); load(); }
}

// ─── Lưu / đọc lịch sử ───────────────────────────────────
const KEYS = ['id', 'kind', 'name', 'destDir', 'destPath', 'driveId', 'status', 'bytes', 'totalBytes', 'files', 'totalFiles', 'error', 'note', 'startedAt', 'endedAt', 'resourceKey', 'autoResume', 'connections'];
function toDisk(j) {
  const o = {};
  for (const k of KEYS) o[k] = j[k];
  const f = j.info || {};
  o.info = { id: f.id, name: f.name, size: f.size, md5Checksum: f.md5Checksum, modifiedTime: f.modifiedTime, isDir: f.isDir };
  o.req = { id: j.req.id, name: j.req.name };
  return o;
}
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!storeFile) return;
  try {
    const all = [...jobs.values()];
    const keep = all.slice(Math.max(0, all.length - KEEP));
    const tmpFile = `${storeFile}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(keep.map(toDisk)));
    fs.renameSync(tmpFile, storeFile);
  } catch { /* ổ đầy… lần sau ghi lại */ }
}
const saveSoon = () => { if (storeFile && !saveTimer) saveTimer = setTimeout(saveNow, 2000); };

function load() {
  let arr = [];
  try { arr = JSON.parse(fs.readFileSync(storeFile, 'utf-8')); } catch { return; }
  if (!Array.isArray(arr)) return;
  for (const o of arr) {
    if (!o || typeof o.id !== 'string' || !ID_RE.test(String(o.driveId || ''))) continue;
    const j = { ...o, info: o.info || {}, req: o.req || {}, speed: 0, eta: null, listing: false, samples: [], engine: null, runId: 0 };
    if (j.status === 'running' || j.status === 'starting') { // app bị tắt khi đang tải
      j.status = 'paused';
      j.autoResume = true;
    }
    if (j.status === 'paused') j.note = j.autoResume ? 'Đang tải dở lúc tắt app — sẽ tự tải tiếp' : '';
    jobs.set(j.id, j);
  }
}

/** Phân tích link Drive → { id, kind: 'folder' | 'file' | 'unknown', resourceKey } */
function parseDriveLink(text) {
  const s = String(text || '').trim();
  const rk = (s.match(/[?&]resourcekey=([A-Za-z0-9_-]+)/i) || [])[1] || '';
  const hit = (m, kind) => (m && ID_RE.test(m[1]) ? { id: m[1], kind, resourceKey: rk } : null);
  return hit(s.match(/\/folders\/([A-Za-z0-9_-]+)/), 'folder')
    || hit(s.match(/\/(?:file\/)?d\/([A-Za-z0-9_-]+)/), 'file')
    || hit(s.match(/[?&]id=([A-Za-z0-9_-]+)/), 'unknown')
    || (/^[A-Za-z0-9_-]+$/.test(s) && ID_RE.test(s) ? { id: s, kind: 'unknown', resourceKey: '' } : null);
}

function publicView(j) {
  return {
    id: j.id, name: j.name, kind: j.kind, destDir: j.destDir, destPath: j.destPath, status: j.status, listing: j.listing,
    bytes: j.bytes, totalBytes: j.totalBytes, speed: j.speed, eta: j.eta,
    files: j.files, totalFiles: j.totalFiles, error: j.error, note: j.note, startedAt: j.startedAt, endedAt: j.endedAt, pausedAt: j.pausedAt || null,
  };
}
const isLive = (j) => j.status === 'running' || j.status === 'starting';
const list = () => [...jobs.values()].map(publicView).reverse();
const activeCount = () => [...jobs.values()].filter(isLive).length;
function emit() { notify(list()); saveSoon(); }

// ─── Tiến độ ─────────────────────────────────────────────
function readProgress(j) {
  const e = j.engine;
  if (!e) return;
  j.listing = e.listing;
  j.files = e.files;
  j.totalFiles = e.totalFiles;
  j.bytes = e.bytes;
  if (e.totalBytes) j.totalBytes = e.totalBytes;
}

function ensurePolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    const live = [...jobs.values()].filter(isLive);
    if (!live.length) { clearInterval(pollTimer); pollTimer = null; return; }
    const now = Date.now();
    for (const j of live) {
      readProgress(j);
      // Tốc độ trung bình 8 giây gần nhất, đỡ nhảy số
      j.samples.push([now, j.bytes]);
      while (j.samples.length > 2 && now - j.samples[0][0] > 8000) j.samples.shift();
      const [t0, b0] = j.samples[0];
      j.speed = now > t0 ? Math.max(0, ((j.bytes - b0) * 1000) / (now - t0)) : 0;
      j.eta = j.speed > 0 && j.totalBytes ? Math.max(0, (j.totalBytes - j.bytes) / j.speed) : null;
    }
    emit();
  }, 1000);
}

// ─── Chỗ lưu: không bao giờ ghi đè đồ có sẵn ─────────────
const readMarker = (dir) => { try { return fs.readFileSync(path.join(dir, MARKER), 'utf-8').trim(); } catch { return ''; } };
const isEmptyDir = (dir) => { try { return fs.readdirSync(dir).filter((n) => n !== '.DS_Store').length === 0; } catch { return false; } };

function folderFor(destDir, name, driveId) {
  for (let i = 1; ; i++) {
    const p = path.join(destDir, i === 1 ? name : `${name} (${i})`);
    if (!fs.existsSync(p) || readMarker(p) === driveId || isEmptyDir(p)) return p;
  }
}

function freeSpace(dir) { try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return null; } }
const gb = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(n / MB))} MB`);

function checkSpace(dir, need) {
  const free = freeSpace(dir);
  if (need > 0 && free != null && need + 500 * MB > free) {
    throw Object.assign(new Error(`Không đủ chỗ: cần ${gb(need)}, ổ đĩa còn ${gb(free)}`), { fatal: true });
  }
}

// ─── Bắt đầu một lượt tải ────────────────────────────────
/**
 * @param {object} req
 *  { link, destDir, name }              — dán link Drive
 *  { id, isDir, name, size, destDir }   — chọn từ "Thư mục trên Drive"
 *  speed: { transfers }
 */
async function start(req) {
  if (!api) throw new Error('Chưa khởi tạo');
  const destDir = String(req.destDir || '');
  if (!path.isAbsolute(destDir) || !fs.existsSync(destDir)) throw new Error('Chọn thư mục lưu trên máy trước');

  let id = req.id;
  if (!id) {
    const parsed = parseDriveLink(req.link);
    if (!parsed) throw new Error('Link Google Drive không hợp lệ');
    id = parsed.id;
    if (parsed.resourceKey) api.resourceKeys.set(id, parsed.resourceKey);
  }
  if (!ID_RE.test(id)) throw new Error('ID không hợp lệ');

  const same = [...jobs.values()].find((j) => (isLive(j) || j.status === 'paused') && j.driveId === id && j.destDir === destDir);
  if (same) { // bấm hai lần, hoặc dán lại link đang tạm dừng → tải tiếp lượt cũ
    if (same.status === 'paused') return resume(same.id);
    return publicView(same);
  }

  const info = await api.info(id);
  if (/^application\/vnd\.google-apps\./.test(info.mimeType) && info.mimeType !== FOLDER_MIME && !/shortcut/.test(info.mimeType)) {
    throw new Error('Đây là tài liệu Google (Docs, Sheets…), không tải về dạng file được');
  }
  let target = info;
  if (info.shortcutDetails && info.shortcutDetails.targetId) target = await api.info(info.shortcutDetails.targetId);

  const kind = target.isDir ? 'folder' : 'file';
  const name = (kind === 'folder' && req.name ? safeName(req.name) : '') || safeName(target.name);
  const job = {
    id: `dl${Date.now().toString(36)}${++seq}`, kind, name, destDir, driveId: target.id, info: target,
    destPath: kind === 'folder' ? folderFor(destDir, name, target.id) : path.join(destDir, name),
    status: 'starting', listing: false, bytes: 0, totalBytes: target.size || 0, speed: 0, eta: null, files: 0, totalFiles: 0, samples: [],
    error: null, note: '', engine: null, req: { id: target.id, name: req.name || '' }, startedAt: new Date().toISOString(), endedAt: null,
    resourceKey: api.resourceKeys.get(target.id) || api.resourceKeys.get(id) || '', runId: 0,
    connections: Math.min(32, Math.max(1, parseInt(req.speed && req.speed.transfers, 10) || 8)),
  };
  if (kind === 'folder') job.name = path.basename(job.destPath);
  jobs.set(job.id, job);
  emit();
  run(job);
  return publicView(job);
}

// Huỷ hoặc tạm dừng: lượt đang chạy phải dừng lại
const isCancelled = (job) => job.status === 'cancelled' || job.status === 'paused';

async function attemptOnce(job, connections) {
  const single = job.kind === 'file';
  const e = makeEngine(api, { connections });
  job.engine = e;
  job.samples = [];
  if (isCancelled(job)) return;
  let files;
  if (single) {
    const f = job.info;
    checkSpace(job.destDir, f.size);
    files = [{ id: f.id, name: job.name, size: f.size, md5: f.md5Checksum || '', mtime: f.modifiedTime, dest: job.destPath }];
  } else {
    fs.mkdirSync(job.destPath, { recursive: true });
    fs.writeFileSync(path.join(job.destPath, MARKER), job.driveId);
    files = await e.walk(job.driveId, job.destPath);
  }
  await e.run(files, (need) => checkSpace(job.destDir, need));
  readProgress(job);
  if (single && files[0]) job.destPath = files[0].dest;
  if (e.failed.length) {
    const msg = single ? e.failed[0].error : `Còn ${e.failed.length} file chưa tải được: ${friendly(e.failed[0].error)}`;
    throw Object.assign(new Error(msg), { fatal: e.failed.every((f) => f.fatal) }); // không có quyền thì thử lại cũng vô ích
  }
}

async function run(job) {
  const connections = job.connections || 8;
  const my = ++job.runId; // tạm dừng rồi tiếp tục ngay: lượt cũ không được đụng vào lượt mới
  job.status = 'running';
  ensurePolling();
  emit();
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        await attemptOnce(job, connections);
        break;
      } catch (e) {
        if (isCancelled(job)) return;
        if (job.engine) job.engine.cancel(); // dừng hẳn các kết nối còn lại của lần này
        const fatal = e.fatal || isAuth(e) || isDiskFull(e) || isQuota(e) || isNotFound(e) || /EACCES|EPERM|EROFS/.test(e.code || '') || (e.status === 403 && !isRateLimit(e));
        if (fatal || attempt >= MAX_ATTEMPTS) throw e;
        const delay = Math.min(60000, retryBaseMs * 2 ** (attempt - 1));
        job.speed = 0;
        job.eta = null;
        job.note = `${friendly(e)} — thử lại sau ${Math.round(delay / 1000)} giây (lần ${attempt}/${MAX_ATTEMPTS - 1})`;
        emit();
        for (let waited = 0; waited < delay && !isCancelled(job); waited += 250) await sleep(250);
        if (isCancelled(job)) return;
        job.note = '';
      }
    }
    if (isCancelled(job)) return;
    job.status = 'done';
    const skipped = job.engine.skippedDocs;
    job.note = skipped ? `Bỏ qua ${skipped} tài liệu Google (Docs, Sheets…) vì không tải được dạng file` : '';
    job.bytes = job.totalBytes;
  } catch (e) {
    job.status = 'error';
    job.note = '';
    job.error = friendly(e);
  } finally {
    if (job.runId === my) {
      if (job.status !== 'paused') job.endedAt = new Date().toISOString();
      job.speed = 0;
      job.eta = null;
      job.listing = false;
      job.engine = null;
      emit();
    }
  }
}

// ─── Tạm dừng / tiếp tục ─────────────────────────────────
function pause(id) {
  const j = jobs.get(id);
  if (!j || !isLive(j)) return null;
  j.status = 'paused';
  j.autoResume = false;
  j.pausedAt = new Date().toISOString();
  j.note = '';
  if (j.engine) j.engine.cancel(); // file đang tải dở bị bỏ, ảnh đã xong thì giữ — tiếp tục chỉ tải phần còn thiếu
  emit();
  saveNow();
  return publicView(j);
}

// Tiếp tục lượt đang tạm dừng, hoặc tải tiếp lượt bị lỗi / đã huỷ. Chỉ tải phần còn thiếu, vẫn đúng thư mục cũ.
async function resume(id) {
  const j = jobs.get(id);
  if (!j || isLive(j)) return j ? publicView(j) : null;
  if (j.status === 'done') return publicView(j);
  if (!fs.existsSync(j.destDir)) {
    j.status = 'error';
    j.error = `Không thấy thư mục lưu “${j.destDir}” (ổ cứng ngoài chưa cắm?)`;
    j.autoResume = false;
    emit();
    return publicView(j);
  }
  const other = [...jobs.values()].find((x) => x !== j && isLive(x) && x.driveId === j.driveId && x.destDir === j.destDir);
  if (other) { j.status = 'cancelled'; j.note = 'Đã có lượt khác đang tải cùng thư mục này'; emit(); return publicView(other); }
  if (j.resourceKey) api.resourceKeys.set(j.driveId, j.resourceKey);
  if (j.kind === 'file' && !(j.info && j.info.id)) j.info = await api.info(j.driveId);
  Object.assign(j, { status: 'starting', error: null, note: '', autoResume: false, endedAt: null, pausedAt: null, speed: 0, eta: null });
  emit();
  run(j);
  return publicView(j);
}
const retry = resume;

/** Mở app lên: tải tiếp các lượt đang dở lúc tắt app */
function resumeInterrupted() {
  for (const j of jobs.values()) if (j.status === 'paused' && j.autoResume) resume(j.id).catch(() => {});
}

function cancel(id) {
  const j = jobs.get(id);
  if (!j || !(isLive(j) || j.status === 'paused')) return;
  j.status = 'cancelled';
  j.autoResume = false;
  j.note = '';
  j.endedAt = new Date().toISOString();
  if (j.engine) j.engine.cancel();
  emit();
  saveNow();
}

function cancelAll() { for (const j of jobs.values()) cancel(j.id); }

/** Thoát app: dừng các lượt đang tải nhưng nhớ lại để lần sau tự tải tiếp */
function shutdown() {
  for (const j of jobs.values()) {
    if (!isLive(j)) continue;
    j.status = 'paused';
    j.autoResume = true;
    j.note = 'Đang tải dở lúc tắt app — sẽ tự tải tiếp';
    if (j.engine) j.engine.cancel();
  }
  saveNow();
}

function remove(id) {
  const j = jobs.get(id);
  if (!j || isLive(j)) return;
  jobs.delete(id);
  emit();
  saveNow();
}

function clearFinished() {
  for (const [id, j] of jobs) if (['done', 'error', 'cancelled'].includes(j.status)) jobs.delete(id);
  emit();
  saveNow();
}

module.exports = { init, start, pause, resume, retry, resumeInterrupted, cancel, cancelAll, shutdown, remove, clearFinished, list, activeCount, parseDriveLink, freePath, MARKER, PART };
