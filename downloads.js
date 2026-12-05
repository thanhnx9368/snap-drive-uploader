// ═══════════════════════════════════════════
// Snappy Drive — Tải về từ Google Drive
// File: `backend copyid` (tải theo ID, chia nhiều luồng song song trên cùng một file lớn)
// Thư mục: `sync/copy` (nhiều file cùng lúc, file lớn vẫn được chia luồng)
// Tiến độ lấy từ core/stats theo nhóm riêng của từng lượt tải.
// Không phụ thuộc Electron.
// ═══════════════════════════════════════════

const path = require('path');
const fs = require('fs');

let rc = null;
let notify = () => {};
let seq = 0;
let pollTimer = null;
const jobs = new Map(); // id -> job

const ID_RE = /^[A-Za-z0-9_-]{10,}$/;

function init(rcInstance, onUpdate) {
  rc = rcInstance;
  notify = onUpdate || (() => {});
}

/** Phân tích link Drive → { id, kind: 'folder' | 'file' | 'unknown' } */
function parseDriveLink(text) {
  const s = String(text || '').trim();
  let m = s.match(/\/folders\/([A-Za-z0-9_-]+)/);
  if (m && ID_RE.test(m[1])) return { id: m[1], kind: 'folder' };
  m = s.match(/\/(?:file\/)?d\/([A-Za-z0-9_-]+)/);
  if (m && ID_RE.test(m[1])) return { id: m[1], kind: 'file' };
  m = s.match(/[?&]id=([A-Za-z0-9_-]+)/);
  if (m && ID_RE.test(m[1])) return { id: m[1], kind: 'unknown' };
  if (ID_RE.test(s)) return { id: s, kind: 'unknown' };
  return null;
}

const safeName = (name) => String(name || '').replace(/[/\\:\u0000-\u001f]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 150);

function publicView(j) {
  return {
    id: j.id, name: j.name, kind: j.kind, destDir: j.destDir, destPath: j.destPath, status: j.status,
    bytes: j.bytes, totalBytes: j.totalBytes, speed: j.speed, eta: j.eta,
    files: j.files, totalFiles: j.totalFiles, error: j.error, startedAt: j.startedAt, endedAt: j.endedAt,
  };
}
const list = () => [...jobs.values()].map(publicView).reverse();
const activeCount = () => [...jobs.values()].filter((j) => j.status === 'running' || j.status === 'starting').length;
function emit() { notify(list()); }

function ensurePolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    const running = [...jobs.values()].filter((j) => j.status === 'running');
    if (!running.length && !activeCount()) { clearInterval(pollTimer); pollTimer = null; return; }
    await Promise.all(running.map(async (j) => {
      const st = await rc.stats(j.group);
      if (!st) return;
      j.bytes = st.bytes || 0;
      j.totalBytes = Math.max(st.totalBytes || 0, j.totalBytes || 0);
      j.speed = st.speed || 0;
      j.eta = st.eta ?? null;
      j.files = st.transfers || 0;
      j.totalFiles = st.totalTransfers || j.totalFiles || 0;
      // Tải theo ID: tên file thật chỉ biết khi rclone bắt đầu truyền
      const t = st.transferring && st.transferring[0];
      if (j.kind === 'file' && t && t.name && j.name === 'Đang lấy tên file…') { j.name = t.name; j.totalBytes = Math.max(j.totalBytes, t.size || 0); }
    }));
    emit();
  }, 1000);
}

/**
 * @param {object} req
 *  { link, destDir, name }                       — dán link Drive
 *  { id, isDir, name, destDir, parentFs }        — chọn từ Quản lí Google Drive
 *  speed: { transfers, streams }
 */
async function start(req) {
  if (!rc) throw new Error('Chưa khởi tạo');
  const destDir = String(req.destDir || '');
  if (!path.isAbsolute(destDir) || !fs.existsSync(destDir)) throw new Error('Chọn thư mục lưu trên máy trước');

  let id = req.id;
  let kind = req.isDir === true ? 'folder' : req.isDir === false ? 'file' : null;
  if (!id) {
    const parsed = parseDriveLink(req.link);
    if (!parsed) throw new Error('Link Google Drive không hợp lệ');
    id = parsed.id;
    kind = parsed.kind === 'unknown' ? null : parsed.kind;
  }
  if (!ID_RE.test(id)) throw new Error('ID không hợp lệ');

  // Link dạng ?id= không biết là file hay thư mục → thử liệt kê như thư mục
  if (!kind) {
    try {
      await rc.call('operations/list', { fs: `drive,root_folder_id=${id}:`, remote: '', opt: { noModTime: true, noMimeType: true } }, 30000);
      kind = 'folder';
    } catch { kind = 'file'; }
  }

  const jid = `dl${Date.now().toString(36)}${++seq}`;
  const name = safeName(req.name) || (kind === 'folder' ? `Drive ${new Date().toISOString().slice(0, 10)} ${id.slice(0, 6)}` : '');
  const transfers = Math.min(32, Math.max(1, parseInt(req.speed && req.speed.transfers, 10) || 8));
  const streams = Math.min(32, Math.max(1, parseInt(req.speed && req.speed.streams, 10) || 8));
  const job = {
    id: jid, group: `download-${jid}`, kind, name: name || 'Đang lấy tên file…', destDir,
    destPath: kind === 'folder' ? path.join(destDir, name) : destDir,
    status: 'starting', bytes: 0, totalBytes: req.size || 0, speed: 0, eta: null, files: 0, totalFiles: 0,
    error: null, jobid: null, startedAt: new Date().toISOString(), endedAt: null,
  };
  jobs.set(jid, job);
  emit();

  const common = {
    _group: job.group,
    _config: { Transfers: transfers, MultiThreadStreams: streams, MultiThreadCutoff: 64 * 1024 * 1024 },
  };
  let method;
  let params;
  if (kind === 'folder') {
    fs.mkdirSync(job.destPath, { recursive: true });
    method = 'sync/copy';
    params = { srcFs: `drive,root_folder_id=${id},acknowledge_abuse=true:`, dstFs: job.destPath, ...common };
  } else {
    method = 'backend/command';
    // Dấu "/" ở cuối: giữ nguyên tên file gốc trên Drive
    params = { command: 'copyid', fs: 'drive,acknowledge_abuse=true:', arg: [id, destDir.replace(/\/*$/, '/')], ...common };
  }

  job.status = 'running';
  ensurePolling();
  emit();
  rc.runJob(method, params, {
    pollMs: 1000,
    onJob: (jobid) => { job.jobid = jobid; if (job.status === 'cancelled') rc.stopJob(jobid); },
  }).then(async () => {
    if (job.status === 'cancelled') return;
    const st = await rc.stats(job.group);
    if (st) { job.bytes = st.bytes || job.bytes; job.files = st.transfers || job.files; job.totalBytes = Math.max(job.totalBytes, job.bytes); }
    job.status = 'done';
  }).catch((e) => {
    if (job.status === 'cancelled') return;
    job.status = 'error';
    job.error = String(e.message || e).split('\n').pop();
  }).finally(() => {
    job.endedAt = new Date().toISOString();
    job.speed = 0;
    if (job.kind === 'file' && job.name === 'Đang lấy tên file…') job.name = 'File từ Google Drive';
    rc.call('core/stats-delete', { group: job.group }).catch(() => {});
    emit();
  });

  return publicView(job);
}

function cancel(id) {
  const j = jobs.get(id);
  if (!j || (j.status !== 'running' && j.status !== 'starting')) return;
  j.status = 'cancelled';
  j.endedAt = new Date().toISOString();
  rc.stopJob(j.jobid);
  emit();
}

function cancelAll() { for (const j of jobs.values()) cancel(j.id); }

function clearFinished() {
  for (const [id, j] of jobs) if (j.status !== 'running' && j.status !== 'starting') jobs.delete(id);
  emit();
}

module.exports = { init, start, cancel, cancelAll, clearFinished, list, activeCount, parseDriveLink };
