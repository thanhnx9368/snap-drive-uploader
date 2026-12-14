// ═══════════════════════════════════════════
// Snappy Drive — Upload engine
// Theo dõi folder, upload từng file ngay khi export xong (file ổn định),
// tự thử lại, đối chiếu với Drive khi hết file mới và báo hoàn thành.
// Không phụ thuộc Electron để có thể test bằng Node thuần.
// ═══════════════════════════════════════════

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { isNotFound, isRateLimit, isQuota, isAuth, friendly } = require('./rclone-rc');

const LOG_JSON = 'appuploadanh-log.json';
const TEXT_LOG_DIR = 'upload-logs';
const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', LOG_JSON]);
const RETRY_DELAYS_MS = [5000, 15000, 45000];
const MAX_RATE_RETRIES = 15;   // số lần chờ khi Google giới hạn tốc độ (không tính là lỗi)
const MAX_VERIFY_ROUNDS = 3;   // đối chiếu vẫn thiếu sau ngần này lần thì báo lỗi, không lặp mãi
const INDEX_TTL_MS = 120000;
// File rác / file phụ không bao giờ upload
const JUNK_RE = /\.(xmp|tmp|temp|part|partial|crdownload|download|lock)$/i;
const MEDIA_RE = /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?|nef|arw|cr2|cr3|dng|orf|rw2|pef|raf|srw|mp4|mov|m4v|avi|mkv|mts|m2ts|3gp|wmv|mpg)$/i;
const MAX_SESSIONS_KEPT = 100;
const MAX_ERRORS_PER_SESSION = 50;

// ─── Local files ─────────────────────────────────────────
function isEligibleName(name, startFromName, mediaOnly) {
  if (mediaOnly && !MEDIA_RE.test(name)) return false;
  if (IGNORED_NAMES.has(name) || name.startsWith('.') || JUNK_RE.test(name)) return false;
  if (startFromName && name.toLowerCase() < startFromName.toLowerCase()) return false;
  return true;
}

// Chỉ lấy file ở cấp trên cùng (không đi vào thư mục con như upload-logs/)
function listLocalFiles(folderPath, startFromName = '', mediaOnly = false) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(folderPath); } catch { return out; }
  for (const name of names) {
    if (!isEligibleName(name, startFromName, mediaOnly)) continue;
    try {
      const st = fs.statSync(path.join(folderPath, name));
      if (st.isFile()) out.push({ name, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
    } catch { /* file vừa bị xoá/đổi tên */ }
  }
  return out;
}

// ─── Persistent upload log (appuploadanh-log.json trong folder) ──
// Danh sách "đã upload" tách riêng theo từng nơi lưu (dests[key]), vì cùng một folder
// có thể được đẩy lên nhiều thư mục Drive / album khác nhau.
class UploadLog {
  constructor(folderPath, destKey = '?', meta = {}) {
    this.folderPath = folderPath;
    this.filePath = path.join(folderPath, LOG_JSON);
    this.data = UploadLog.load(this.filePath);
    this.session = null;
    this.saveTimer = null;
    const d = this.data.dests;
    if (!d[destKey] && d['?'] && destKey.startsWith('drive:')) { d[destKey] = d['?']; delete d['?']; }
    if (!d[destKey]) d[destKey] = { files: {} };
    if (meta.parentId && meta.name) { d[destKey].parentId = meta.parentId; d[destKey].name = meta.name; }
    this.files = d[destKey].files;
  }

  static keyFor({ target, folderId, albumName } = {}) {
    if (target === 'photos') return albumName ? `photos:${albumName}` : null;
    return folderId ? `drive:${folderId}` : null;
  }

  static load(filePath) {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')); } catch { /* chưa có hoặc hỏng */ }
    if (!raw || typeof raw !== 'object') return { version: 3, dests: {}, sessions: [] };
    const sessions = Array.isArray(raw.sessions) ? raw.sessions : [];

    let dests = raw.dests && typeof raw.dests === 'object' ? raw.dests : null;
    if (dests) {
      for (const k of Object.keys(dests)) if (!dests[k] || typeof dests[k].files !== 'object' || !dests[k].files) delete dests[k];
    } else {
      // Định dạng cũ: một danh sách chung → gán cho thư mục Drive của phiên upload gần nhất
      const files = raw.uploadedFiles && typeof raw.uploadedFiles === 'object' ? raw.uploadedFiles : {};
      if (Object.keys(files).length === 0) {
        for (const s of sessions) for (const scan of s.scans || []) for (const f of scan.files || []) {
          if (f.status === 'uploaded' || f.status === 'replaced') files[f.name] = { size: f.size ?? null, uploadedAt: f.uploadedAt || s.startTime };
        }
      }
      dests = {};
      if (Object.keys(files).length) {
        const drive = sessions.filter((s) => s.driveFolderId && s.target !== 'photos');
        const last = [...drive].reverse().find((s) => s.filesUploaded > 0) || drive[drive.length - 1];
        dests[last ? `drive:${last.driveFolderId}` : '?'] = { files };
      }
    }

    const slim = sessions.map((s) => ({
      id: s.id,
      startTime: s.startTime,
      endTime: s.endTime ?? null,
      target: s.target || 'drive',
      driveFolderId: s.driveFolderId,
      filesUploaded: s.filesUploaded || 0,
      filesFailed: s.filesFailed || 0,
      totalBytesUploaded: s.totalBytesUploaded || 0,
      errors: (s.errors || []).slice(-MAX_ERRORS_PER_SESSION),
    }));
    return { version: 3, dests, sessions: slim.slice(-MAX_SESSIONS_KEPT) };
  }

  // Tìm nơi lưu theo "thư mục tháng + tên thư mục khách" đã dùng trước đó
  static findDest(folderPath, parentId, name) {
    const { dests } = UploadLog.load(path.join(folderPath, LOG_JSON));
    return Object.keys(dests).find((k) => dests[k].parentId === parentId && dests[k].name === name) || null;
  }

  static matchIn(files, file) {
    const r = files[file.name];
    if (!r) return false;
    if (r.size != null && r.size !== file.size) return false;
    if (r.mtimeMs != null && Math.abs(r.mtimeMs - file.mtimeMs) > 1000) return false;
    return true;
  }

  // File local đã được upload đúng phiên bản hiện tại chưa?
  matches(file) { return UploadLog.matchIn(this.files, file); }

  hasRecord(name) { return !!this.files[name]; }
  getRecord(name) { return this.files[name]; }

  markUploaded(file, { skippedExisting = false } = {}) {
    this.files[file.name] = {
      size: file.size,
      mtimeMs: file.mtimeMs,
      uploadedAt: new Date().toISOString(),
      ...(skippedExisting ? { skippedExisting: true } : {}),
    };
    if (this.session && !skippedExisting) {
      this.session.filesUploaded++;
      this.session.totalBytesUploaded += file.size || 0;
    }
    this.scheduleSave();
  }

  // Ép upload lại (ví dụ đối chiếu thấy Drive thiếu/khác)
  invalidate(name, { keepRecord = false } = {}) {
    if (keepRecord && this.files[name]) {
      this.files[name].size = -1; // giữ record → upload ở chế độ thay thế
    } else {
      delete this.files[name];
    }
    this.scheduleSave();
  }

  logError(name, message) {
    if (!this.session) return;
    this.session.filesFailed++;
    this.session.errors.push({ timestamp: new Date().toISOString(), file: name, message });
    if (this.session.errors.length > MAX_ERRORS_PER_SESSION) this.session.errors.shift();
    this.scheduleSave();
  }

  startSession(config) {
    this.session = {
      id: `session_${Date.now()}`,
      startTime: new Date().toISOString(),
      endTime: null,
      driveFolderId: config.folderId || null,
      target: config.target || 'drive',
      filesUploaded: 0,
      filesFailed: 0,
      totalBytesUploaded: 0,
      errors: [],
    };
    this.data.sessions.push(this.session);
    if (this.data.sessions.length > MAX_SESSIONS_KEPT) this.data.sessions.shift();
    this.scheduleSave();
  }

  endSession() {
    if (this.session) this.session.endTime = new Date().toISOString();
    this.session = null;
    this.flush();
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.flush(); }, 1500);
  }

  // Ghi atomic: ghi file tạm (tên bắt đầu bằng "." nên không bị upload) rồi rename
  flush() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    const tmp = path.join(this.folderPath, `.${LOG_JSON}.tmp`);
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf-8');
      fs.renameSync(tmp, this.filePath);
    } catch { /* folder có thể đã bị rút ổ */ }
  }

  // Danh sách file + trạng thái khi chưa chạy. destKey null = chưa biết nơi lưu → coi như chưa upload
  static listWithStatus(folderPath, startFromName = '', destKey = null, mediaOnly = false) {
    const { dests } = UploadLog.load(path.join(folderPath, LOG_JSON));
    const d = destKey && (dests[destKey] || (destKey.startsWith('drive:') && dests['?']));
    const files = d ? d.files : {};
    return listLocalFiles(folderPath, startFromName, mediaOnly).map((f) => {
      const done = UploadLog.matchIn(files, f);
      return { name: f.name, size: f.size, mtimeMs: f.mtimeMs, status: done ? 'done' : 'pending', at: done ? files[f.name].uploadedAt : null };
    });
  }

  static summarize(folderPath, startFromName = '', destKey = null) {
    const list = UploadLog.listWithStatus(folderPath, startFromName, destKey);
    const uploaded = list.filter((f) => f.status === 'done').length;
    return { localCount: list.length, cumulativeUploaded: uploaded, remaining: list.length - uploaded };
  }
}

// ─── Uploader ────────────────────────────────────────────
class Uploader extends EventEmitter {
  /**
   * @param {object} opts
   *  folderPath, overwrite, startFromName, expectedTotal
   *  rc         RcloneRC (một tiến trình rclone rcd dùng chung)
   *  dstFs      đích rclone, VD "drive,root_folder_id=XXX:" hoặc "gphotos:"
   *  dstPrefix  tiền tố đường dẫn trong đích, VD "" hoặc "album/14／11 Bảo An/"
   *  canReplace đích có thay được file cũ không (Google Photos thì không)
   *  link       link mở thư mục đích trên web
   *  statsGroup nhóm thống kê tốc độ trong rclone
   *  concurrency, scanIntervalMs, stableMs, doneIdleMs
   */
  constructor(opts) {
    super();
    this.opts = {
      dstPrefix: '',
      canReplace: true,
      link: '',
      statsGroup: 'upload',
      concurrency: 8,
      scanIntervalMs: 3000,
      stableMs: 3000,
      doneIdleMs: 60000,
      shortIdleMs: 600000, // chưa đủ số ảnh dự kiến: chờ 10 phút không có ảnh mới thì mới coi là xong
      overwrite: false,
      startFromName: '',
      expectedTotal: 0,
      ...opts,
    };
    this.rc = this.opts.rc;

    this.mediaOnly = this.opts.target === 'photos';
    this.log = new UploadLog(this.opts.folderPath, UploadLog.keyFor(this.opts) || '?', { parentId: this.opts.linkParentId, name: this.opts.linkName });
    this.seen = new Map();       // name -> {size, mtimeMs} lần quét trước (để biết file đã ổn định)
    this.queue = [];
    this.queued = new Set();
    this.active = new Map();     // name -> { jobid }
    this.attempts = new Map();
    this.retryAt = new Map();
    this.failed = new Set();     // đã thử hết số lần
    this.conflicts = new Set();  // trên Drive có file cùng tên khác nội dung, không đè
    this.localFiles = [];
    this.pendingUnstable = 0;
    this.unstable = new Set();   // file đang được export (chưa ổn định)
    this.paused = false;
    this.filesTimer = null;

    this.rateHits = new Map();
    this.verifyRounds = new Map();
    this.limit = this.opts.concurrency; // tự giảm khi bị Google giới hạn, tăng lại dần
    this.okStreak = 0;
    this.cooldownUntil = 0;
    this.lastRateLog = 0;
    this.idleChecked = false;
    this.blocked = null;        // { reason, message } khi Google chặn và app tự tạm dừng
    this.errors = new Map();    // name -> lý do lỗi gần nhất (hiện cạnh ảnh)
    this.folderMissing = false;
    this.index = null; // danh sách file đang có ở nơi lưu
    this.indexAt = 0;
    this.indexing = null;

    this.sessionUploaded = 0;
    this.uploadTimes = [];
    this.lastActivity = Date.now();
    this.doneNotified = false;
    this.verifying = false;
    this.scanning = false;
    this.stopping = false;
    this.finished = false;
    this.scanTimer = null;
  }

  get driveLink() { return this.opts.link; }

  // ── lifecycle ──
  start() {
    this.log.startSession(this.opts);
    this.scanning = true;
    this.scan();
    this.scanTimer = setInterval(() => this.scan(), this.opts.scanIntervalMs);
  }

  // Dừng quét: file đang upload vẫn chạy nốt và được ghi log
  stop() {
    if (this.finished) return;
    this.scanning = false;
    this.stopping = true;
    clearInterval(this.scanTimer);
    this.queue = [];
    this.queued.clear();
    this.retryAt.clear();
    if (this.active.size === 0) this._finish();
    else this.emitLog(`⏳ Chờ ${this.active.size} file đang upload chạy xong...`, 'info');
    this.emitStats();
  }

  // Huỷ ngay: dừng toàn bộ job upload đang chạy trong rclone
  cancel() {
    if (this.finished) return;
    this.scanning = false;
    this.stopping = true;
    this.cancelled = true;
    clearInterval(this.scanTimer);
    this.queue = [];
    this.queued.clear();
    for (const entry of this.active.values()) this.rc.stopJob(entry.jobid);
    this.active.clear();
    this._finish();
  }

  _finish() {
    if (this.finished) return;
    this.finished = true;
    this.log.endSession();
    this.emitStats();
    this.emit('stopped');
  }

  isBusy() { return this.active.size > 0 || this.queue.length > 0; }

  // Người dùng bấm "Kiểm tra & upload ngay": thử lại file lỗi ngay và đối chiếu sớm
  forceCheck() {
    if (!this.scanning) return;
    this.retryAt.clear();
    this.attempts.clear();
    this.failed.clear();
    this.conflicts.clear();
    this.rateHits.clear();
    this.verifyRounds.clear();
    this.cooldownUntil = 0;
    this.indexAt = 0;
    this.doneNotified = false;
    this.forceVerify = true;
    this.scan();
  }

  // Tạm dừng: không bắt đầu file mới, file đang lên vẫn chạy nốt
  pause() {
    if (!this.scanning || this.paused) return;
    this.paused = true;
    this.emitLog('⏸ Tạm dừng — các ảnh đang gửi sẽ chạy nốt', 'warn');
    this.emitStats();
  }

  resume() {
    if (!this.scanning || !this.paused) return;
    this.paused = false;
    this.blocked = null;
    this.emitLog('▶ Tiếp tục tải lên', 'info');
    this.scan();
  }

  // ── scan ──
  scan() {
    if (!this.scanning) return;
    if (!fs.existsSync(this.opts.folderPath)) {
      if (!this.folderMissing) {
        this.folderMissing = true;
        this.emitLog('❌ Không thấy thư mục ảnh nữa (ổ cứng bị rút?) — sẽ tự chạy tiếp khi thấy lại', 'error');
        this.emitStats();
      }
      return;
    }
    if (this.folderMissing) {
      this.folderMissing = false;
      for (const m of [this.failed, this.attempts, this.retryAt]) m.clear(); // lỗi do mất ổ cứng, không phải do ảnh
      this.emitLog('✓ Đã thấy lại thư mục ảnh — chạy tiếp', 'info');
    }
    const now = Date.now();
    const files = this.listLocal();
    const present = new Set();
    const unstable = new Set();

    for (const f of files) {
      present.add(f.name);
      const prev = this.seen.get(f.name);
      const changed = !prev || prev.size !== f.size || prev.mtimeMs !== f.mtimeMs;
      this.seen.set(f.name, { size: f.size, mtimeMs: f.mtimeMs });

      if (this.log.matches(f)) continue;
      if (changed) {
        this.lastActivity = now;
        this.doneNotified = false;
        this.idleChecked = false;
        // Ảnh vừa được export lại → cho thử lại từ đầu
        if (prev) for (const m of [this.failed, this.conflicts, this.attempts, this.rateHits, this.verifyRounds]) m.delete(f.name);
      }
      if (this.active.has(f.name) || this.queued.has(f.name)) continue;
      if (this.failed.has(f.name) || this.conflicts.has(f.name)) continue;
      if ((this.retryAt.get(f.name) || 0) > now) continue;

      // Ổn định = không đổi kể từ lần quét trước và đã "nguội" vài giây.
      // File cũ (sửa từ >30s trước) coi là ổn định ngay ở lần quét đầu.
      const age = now - f.mtimeMs;
      const stable = age >= this.opts.stableMs && (prev ? !changed : age > 30000);
      if (!stable) { unstable.add(f.name); continue; }

      this.retryAt.delete(f.name);
      this.queue.push(f.name);
      this.queued.add(f.name);
    }
    // Ảnh bị xoá / đổi tên ở máy: quên mọi trạng thái, nếu không app sẽ chờ nó mãi
    for (const m of [this.seen, this.retryAt, this.attempts, this.rateHits, this.verifyRounds, this.errors]) for (const name of [...m.keys()]) if (!present.has(name)) m.delete(name);
    for (const m of [this.failed, this.conflicts]) for (const name of [...m]) if (!present.has(name)) m.delete(name);

    this.localFiles = files;
    this.unstable = unstable;
    this.pendingUnstable = unstable.size;
    this.pump();
    this.emitStats();
    this.checkDone();
  }

  // ── upload ──
  pump() {
    if (Date.now() < this.cooldownUntil) return; // lần quét sau (3s) sẽ thử lại
    while (!this.stopping && !this.paused && this.active.size < this.limit && this.queue.length) {
      const name = this.queue.shift();
      this.queued.delete(name);
      this.uploadOne(name).catch((e) => this.emitLog(`❌ ${name}: ${e.message}`, 'error'));
    }
  }

  listLocal() { return listLocalFiles(this.opts.folderPath, this.opts.startFromName, this.mediaOnly); }

  // Danh sách file ở nơi lưu, dùng chung cho mọi ảnh thay vì hỏi Drive từng ảnh một
  remoteIndex() {
    if (this.index && Date.now() - this.indexAt < INDEX_TTL_MS) return Promise.resolve(this.index);
    if (!this.indexing) {
      this.indexing = this.listRemote()
        .then((m) => { this.index = m; this.indexAt = Date.now(); return m; })
        .finally(() => { this.indexing = null; });
    }
    return this.indexing;
  }

  async findRemote(name) {
    const idx = await this.remoteIndex();
    return idx.has(name) ? { Size: idx.get(name) } : null;
  }

  blockUpload(name, reason, message) {
    this.retryAt.set(name, Date.now() + RETRY_DELAYS_MS[0]);
    if (this.paused) return;
    this.paused = true;
    this.blocked = { reason, message };
    this.emitLog(`⛔ ${message} — đã tạm dừng, bấm "Tiếp tục" khi muốn thử lại.`, 'error');
    this.emit('blocked', { reason, message });
  }

  async uploadOne(name) {
    const localPath = path.join(this.opts.folderPath, name);
    let file;
    try {
      const st = fs.statSync(localPath);
      file = { name, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
    } catch { return; }

    const entry = { jobid: null };
    this.active.set(name, entry);
    this.emitStats();

    const rec = this.log.getRecord(name);
    const ours = !!rec && !rec.skippedExisting; // bản ở nơi lưu là do app upload
    const replace = this.opts.canReplace && (this.opts.overwrite || ours);
    const remote = this.opts.dstPrefix + name;
    let result = null;
    let error = null;
    try {
      const existing = await this.findRemote(name);
      if (existing && !replace) {
        const size = existing.Size;
        const same = size == null || size < 0 || size === file.size;
        result = same && !ours ? 'skipped' : 'conflict';
      } else if (!this.cancelled) {
        await this.rc.runJob('operations/copyfile', {
          srcFs: this.opts.folderPath, srcRemote: name,
          dstFs: this.opts.dstFs, dstRemote: remote,
          _group: this.opts.statsGroup,
        }, {
          onJob: (id) => { entry.jobid = id; if (this.cancelled) this.rc.stopJob(id); },
        });
        result = existing ? 'replaced' : 'copied';
      }
    } catch (e) {
      error = e;
    }

    if (this.active.get(name) === entry) this.active.delete(name);
    if (this.cancelled) return;

    if (result === 'conflict') {
      this.addConflict(name, ours);
      this.attempts.delete(name);
    } else if (result) {
      const copied = result !== 'skipped';
      this.log.markUploaded(file, { skippedExisting: !copied });
      this.attempts.delete(name);
      this.retryAt.delete(name);
      this.rateHits.delete(name);
      this.conflicts.delete(name);
      this.errors.delete(name);
      if (this.index) this.index.set(name, file.size);
      if (this.limit < this.opts.concurrency && ++this.okStreak >= 8) { this.limit++; this.okStreak = 0; }
      this.lastActivity = Date.now();
      if (copied) {
        this.sessionUploaded++;
        this.uploadTimes.push(Date.now());
        if (this.uploadTimes.length > 200) this.uploadTimes.shift();
        this.emitLog(`✅ ${name}${result === 'replaced' ? ' — đã thay bản cũ' : ''}`, 'success');
      } else {
        this.emitLog(`↷ ${name} — đã có ở nơi lưu, bỏ qua`, 'info');
      }
    } else if (error) {
      const errLine = friendly(error);
      this.errors.set(name, errLine);
      const hits = (this.rateHits.get(name) || 0) + 1;
      if (isRateLimit(error) && hits <= MAX_RATE_RETRIES) {
        // Google giới hạn tốc độ: giảm số luồng + chờ, không tính là lỗi của ảnh
        this.rateHits.set(name, hits);
        this.limit = Math.max(Math.min(2, this.opts.concurrency), Math.floor(this.limit / 2));
        this.okStreak = 0;
        const delay = Math.min(60000, 5000 * 2 ** (hits - 1));
        this.retryAt.set(name, Date.now() + delay);
        this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + Math.min(delay, 15000));
        if (Date.now() - this.lastRateLog > 10000) {
          this.lastRateLog = Date.now();
          this.emitLog(`🐢 ${errLine} — tự giảm còn ${this.limit} luồng và thử lại. Tạo Client ID riêng trong Cài đặt để hết bị.`, 'warn');
        }
      } else if (isQuota(error)) {
        this.blockUpload(name, 'quota', errLine);
      } else if (isAuth(error)) {
        this.blockUpload(name, 'auth', errLine);
      } else {
        const n = (this.attempts.get(name) || 0) + 1;
        this.attempts.set(name, n);
        if (n > RETRY_DELAYS_MS.length) {
          this.failed.add(name);
          this.retryAt.delete(name);
          this.log.logError(name, errLine);
          this.emitLog(`❌ ${name}: ${errLine} — đã thử ${n} lần, sẽ thử lại khi đối chiếu`, 'error');
        } else {
          const delay = RETRY_DELAYS_MS[n - 1];
          this.retryAt.set(name, Date.now() + delay);
          this.emitLog(`⚠️ ${name}: ${errLine} — thử lại sau ${delay / 1000}s (lần ${n}/${RETRY_DELAYS_MS.length})`, 'warn');
        }
      }
    }

    if (this.stopping && this.active.size === 0) { this._finish(); return; }
    this.pump();
    this.emitStats();
    this.checkDone();
  }

  addConflict(name, ours) {
    this.retryAt.delete(name);
    this.errors.set(name, ours ? 'Google Photos không cho thay ảnh cũ' : 'Trên Drive có ảnh khác cùng tên');
    if (this.conflicts.has(name)) return;
    this.conflicts.add(name);
    this.emitLog(ours
      ? `⚠️ ${name}: Google Photos không cho thay ảnh cũ — xoá bản cũ trong album rồi bấm “Kiểm tra”`
      : `⚠️ ${name}: nơi lưu đã có file cùng tên nhưng khác nội dung — bật “Đè file trùng tên” nếu muốn thay`, 'warn');
  }

  // ── done detection & verification ──
  hasPendingRetries() {
    for (const name of this.retryAt.keys()) if (!this.failed.has(name)) return true;
    return false;
  }

  checkDone() {
    if (!this.scanning || this.paused || this.verifying || this.doneNotified) return;
    if (this.queue.length || this.active.size || this.pendingUnstable || this.hasPendingRetries()) return;
    if (!this.localFiles.length) { this.forceVerify = false; return; } // chưa có ảnh nào thì chưa thể "xong"
    if (!this.forceVerify) {
      const idle = Date.now() - this.lastActivity;
      if (idle < this.opts.doneIdleMs) return;
      // Đã đối chiếu rồi nhưng chưa đủ số ảnh dự kiến → chờ thêm
      if (this.idleChecked && idle < this.opts.shortIdleMs) return;
    }
    this.forceVerify = false;
    this.verify().catch((e) => { this.verifying = false; this.emitLog(`❌ Lỗi đối chiếu: ${e.message}`, 'error'); });
  }

  async listRemote() {
    let r;
    try {
      r = await this.rc.call('operations/list', {
        fs: this.opts.dstFs,
        remote: this.opts.dstPrefix.replace(/\/+$/, ''),
        opt: { filesOnly: true, noModTime: true, noMimeType: true },
      }, 120000);
    } catch (e) {
      if (isNotFound(e)) return new Map(); // thư mục / album chưa có gì
      throw e;
    }
    const map = new Map();
    for (const item of r.list || []) map.set(item.Name, item.Size);
    return map;
  }

  async verify() {
    this.verifying = true;
    this.emitStats();
    this.emitLog('🔎 Không còn file mới — đang đối chiếu với nơi lưu...', 'info');
    let remote;
    try {
      remote = await this.listRemote();
    } catch (e) {
      this.verifying = false;
      this.lastActivity = Date.now(); // thử đối chiếu lại sau một chu kỳ chờ nữa
      this.emitLog(`⚠️ Chưa đối chiếu được: ${friendly(e)} — sẽ thử lại`, 'warn');
      this.emitStats();
      return;
    }
    if (!this.scanning) { this.verifying = false; return; }
    this.index = remote;
    this.indexAt = Date.now();

    const files = this.listLocal();
    if (!files.length) { this.verifying = false; this.emitStats(); return; } // thư mục vừa bị rút / xoá
    const toRetry = [];
    for (const f of files) {
      if (this.active.has(f.name) || this.queued.has(f.name)) continue;
      const remoteSize = remote.get(f.name);
      if (remoteSize === undefined) {
        this.conflicts.delete(f.name);
        this.log.invalidate(f.name);
        toRetry.push(f.name);
      } else if (remoteSize >= 0 && remoteSize !== f.size) {
        const rec = this.log.getRecord(f.name);
        const ours = rec && !rec.skippedExisting;
        if (ours || this.opts.overwrite) {
          this.log.invalidate(f.name, { keepRecord: true });
          toRetry.push(f.name);
        } else {
          this.log.invalidate(f.name);
          this.addConflict(f.name, false);
        }
      } else if (!this.log.matches(f) && !this.conflicts.has(f.name)) {
        // Có trên Drive đúng dung lượng nhưng log chưa ghi (ví dụ upload bằng tay trước đó)
        this.log.markUploaded(f, { skippedExisting: true });
      }
    }
    for (let i = toRetry.length - 1; i >= 0; i--) {
      const name = toRetry[i];
      const round = (this.verifyRounds.get(name) || 0) + 1;
      this.verifyRounds.set(name, round);
      if (round > MAX_VERIFY_ROUNDS) {
        toRetry.splice(i, 1);
        if (!this.failed.has(name)) this.emitLog(`❌ ${name}: đã upload lại ${MAX_VERIFY_ROUNDS} lần vẫn không thấy ở nơi lưu`, 'error');
        this.failed.add(name);
        this.errors.set(name, 'Đã gửi nhiều lần nhưng không thấy ở nơi lưu');
      } else { this.failed.delete(name); this.attempts.delete(name); this.rateHits.delete(name); }
      this.retryAt.delete(name);
    }

    this.verifying = false;
    if (toRetry.length) {
      const preview = toRetry.slice(0, 5).join(', ') + (toRetry.length > 5 ? ', ...' : '');
      this.emitLog(`🔁 Nơi lưu thiếu/khác ${toRetry.length} file (${preview}) — đang upload lại`, 'warn');
      this.lastActivity = Date.now();
      this.scan();
      return;
    }

    const total = files.length;
    const expected = this.opts.expectedTotal;
    if (total < expected && Date.now() - this.lastActivity < this.opts.shortIdleMs) {
      if (!this.idleChecked) this.emitLog(`⏳ Đã kiểm tra ${total} ảnh hiện có — chờ đủ ${expected} ảnh dự kiến`, 'info');
      this.idleChecked = true;
      this.emitStats();
      return;
    }
    this.doneNotified = true;
    const summary = {
      total,
      onDrive: Math.max(0, total - new Set([...this.conflicts, ...this.failed]).size),
      failed: this.failed.size,
      sessionUploaded: this.sessionUploaded,
      conflicts: this.conflicts.size,
      link: this.driveLink,
    };
    const extra = this.conflicts.size ? ` (${this.conflicts.size} file trùng tên không đè)` : '';
    this.emitLog(summary.failed ? `⚠️ Xong ${summary.onDrive}/${total} file, còn ${summary.failed} file lỗi${extra}` : `🎉 Đã đủ ${summary.onDrive}/${total} file ở nơi lưu${extra}`, summary.failed ? 'warn' : 'success');
    this.emitStats();
    this.emit('done', summary);
  }

  // ── stats ──
  phase() {
    if (this.finished) return 'stopped';
    if (this.stopping) return 'stopping';
    if (this.paused) return 'paused';
    if (this.verifying) return 'verifying';
    if (this.active.size || this.queue.length) return 'uploading';
    if (this.doneNotified) return 'done';
    return 'waiting';
  }

  getStats() {
    const total = this.localFiles.length;
    const uploaded = this.localFiles.filter((f) => this.log.matches(f) && !this.conflicts.has(f.name)).length;
    const expected = this.opts.expectedTotal > 0 ? this.opts.expectedTotal : 0;
    const target = Math.max(expected, total);

    // Tốc độ dựa trên các file upload xong trong 3 phút gần nhất
    const now = Date.now();
    const recent = this.uploadTimes.filter((t) => now - t < 180000);
    let etaSec = null;
    if (recent.length >= 3) {
      const span = Math.max(1, (now - recent[0]) / 1000);
      const perSec = recent.length / span;
      etaSec = Math.round((target - uploaded) / perSec);
    }

    return {
      phase: this.phase(),
      total,
      cumulativeUploaded: uploaded,
      sessionUploaded: this.sessionUploaded,
      remaining: Math.max(0, total - uploaded),
      expected,
      target,
      active: [...this.active.keys()],
      queued: this.queue.length,
      waitingExport: this.pendingUnstable,
      retrying: [...this.retryAt.keys()].filter((n) => !this.failed.has(n)).length,
      failed: this.failed.size,
      conflicts: this.conflicts.size,
      blocked: this.paused ? this.blocked : null,
      throttled: this.lastRateLog > 0 && now - this.lastRateLog < 90000,
      limit: this.limit,
      folderMissing: this.folderMissing,
      etaSec: target > uploaded ? etaSec : null,
      link: this.driveLink,
    };
  }

  getFileList() {
    return this.localFiles.map((f) => {
      let status;
      if (this.active.has(f.name)) status = 'uploading';
      else if (this.conflicts.has(f.name)) status = 'conflict';
      else if (this.log.matches(f)) status = 'done';
      else if (this.failed.has(f.name)) status = 'failed';
      else if (this.retryAt.has(f.name)) status = 'retry';
      else if (this.unstable.has(f.name)) status = 'exporting';
      else status = 'queued';
      const rec = status === 'done' ? this.log.getRecord(f.name) : null;
      const error = status === 'failed' || status === 'retry' || status === 'conflict' ? this.errors.get(f.name) || null : null;
      return { name: f.name, size: f.size, mtimeMs: f.mtimeMs, status, error, at: rec ? rec.uploadedAt : null };
    });
  }

  emitStats() {
    this.emit('stats', this.getStats());
    if (!this.filesTimer) {
      this.filesTimer = setTimeout(() => { this.filesTimer = null; this.emit('files', this.getFileList()); }, 500);
    }
  }
  emitLog(message, type = 'info') { this.emit('log', message, type); }
}

module.exports = { Uploader, UploadLog, listLocalFiles, LOG_JSON, TEXT_LOG_DIR };
