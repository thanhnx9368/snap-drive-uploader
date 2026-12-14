// ═══════════════════════════════════════════
// Snappy Drive — bộ máy tải về từ Google Drive
// Gọi thẳng Google thay vì qua rclone: mỗi ảnh chỉ 1 lượt gọi, biết chính xác ảnh nào lỗi vì sao, đứt thì nối tiếp.
// Tốc độ đo được ngang rclone (nghẽn ở hạn mức của Client ID, không phải ở cách tải).
// Mỗi ảnh tải xong đều so mã MD5 với Drive. Không bao giờ ghi đè file có sẵn của người dùng.
// Không phụ thuộc Electron.
// ═══════════════════════════════════════════

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { abortable, FOLDER_MIME, SHORTCUT_MIME } = require('./drive-api');

const MB = 1024 * 1024;
const PART = '.snappy-dang-tai';

const safeName = (name) => String(name || '').replace(/[/\\:\u0000-\u001f]/g, '-').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 200) || 'khong-ten';

/** Tên chưa ai dùng: "anh.jpg" → "anh (2).jpg" */
function freePath(p) {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p);
  const base = p.slice(0, p.length - ext.length);
  for (let i = 2; ; i++) { const q = `${base} (${i})${ext}`; if (!fs.existsSync(q)) return q; }
}

async function md5File(p) {
  const h = crypto.createHash('md5');
  for await (const c of fs.createReadStream(p, { highWaterMark: MB })) h.update(c);
  return h.digest('hex');
}

async function* readBody(body, stallMs) {
  const reader = body.getReader();
  try {
    for (;;) {
      let t;
      const stall = new Promise((_, reject) => { t = setTimeout(() => reject(new Error('timeout: mạng đứng, không nhận được dữ liệu')), stallMs); });
      const r = await Promise.race([reader.read(), stall]).finally(() => clearTimeout(t));
      if (r.done) return;
      yield r.value;
    }
  } finally { reader.cancel().catch(() => {}); }
}

const isFatal = (e) => [400, 404].includes(e.status) || (e.status === 403 && !/rateLimit|RATE_LIMIT|quota metric/i.test(e.message))
  || /ENOSPC|EACCES|EPERM|EROFS|ENOENT|invalid_grant|empty token/i.test(`${e.code || ''} ${e.message}`);

class DriveDownload {
  /**
   * @param {DriveApi} api
   * @param {object} opts connections: số kết nối cùng lúc · splitOver: file lớn hơn mức này thì chia đoạn
   */
  constructor(api, { connections = 8, splitOver = 64 * MB, partSize = 16 * MB, stallMs = 30000, retryMs = 1500, maxTries = 8 } = {}) {
    Object.assign(this, { api, connections, splitOver, partSize, stallMs, retryMs, maxTries });
    this.ctl = new AbortController();
    this.bytes = 0;
    this.totalBytes = 0;
    this.files = 0;
    this.totalFiles = 0;
    this.skippedDocs = 0;   // Google Docs/Sheets không tải được dạng file
    this.failed = [];       // [{ name, error }]
    this.listing = false;
    this.active = 0;
    this.waiting = [];
  }

  get signal() { return this.ctl.signal; }

  cancel() { this.ctl.abort(new Error('đã huỷ')); }

  // Giới hạn tổng số kết nối
  async _slot(fn) {
    if (this.active >= this.connections) await new Promise((r) => this.waiting.push(r));
    this.active++;
    try { return await fn(); } finally { this.active--; const next = this.waiting.shift(); if (next) next(); }
  }

  // ─── Liệt kê thư mục (kể cả thư mục con) ───
  async walk(rootId, rootDir) {
    this.listing = true;
    const out = [];
    const seen = new Set([rootId]);
    const dirs = new Set([rootDir]);
    const visit = async (id, dir) => {
      const items = await this._slot(() => this.api.children(id, { signal: this.signal }));
      const used = new Set();
      const sub = [];
      for (const f of items) {
        let { id: fid, mimeType: mime, name } = f;
        let target = f;
        if (mime === SHORTCUT_MIME) {
          const d = f.shortcutDetails || {};
          if (!d.targetId) { this.skippedDocs++; continue; }
          fid = d.targetId;
          mime = d.targetMimeType;
          if (mime !== FOLDER_MIME) { try { target = await this.api.info(fid, this.signal); } catch { this.failed.push({ name, error: 'lối tắt hỏng' }); continue; } }
        }
        // Drive cho phép trùng tên trong cùng thư mục, máy tính thì không
        const ext = path.extname(safeName(name));
        const stem = safeName(name).slice(0, safeName(name).length - ext.length);
        let local = safeName(name);
        for (let i = 2; used.has(local.toLowerCase()); i++) local = `${stem} (${i})${ext}`;
        used.add(local.toLowerCase());
        if (mime === FOLDER_MIME) {
          if (seen.has(fid)) continue;
          seen.add(fid);
          dirs.add(path.join(dir, local));
          sub.push(visit(fid, path.join(dir, local)));
        } else if (/^application\/vnd\.google-apps\./.test(mime || '')) {
          this.skippedDocs++;
        } else {
          out.push({ id: fid, name, size: Number(target.size) || 0, md5: target.md5Checksum || '', mtime: target.modifiedTime || f.modifiedTime, dest: path.join(dir, local) });
        }
      }
      await Promise.all(sub);
    };
    await visit(rootId, rootDir);
    for (const d of dirs) fs.mkdirSync(d, { recursive: true });
    this.listing = false;
    return out;
  }

  // ─── Tải một danh sách file ────────────────
  /** @param {(need:number)=>void} checkSpace ném lỗi nếu ổ đĩa không đủ chỗ */
  async run(list, checkSpace = () => {}) {
    this.totalFiles = list.length;
    this.totalBytes = list.reduce((a, f) => a + f.size, 0);

    // Đã tải đủ ở lần trước thì bỏ qua
    const todo = [];
    for (const f of list) {
      if (this.signal.aborted) throw this.signal.reason;
      let same = false;
      try {
        const st = fs.statSync(f.dest);
        same = st.isFile() && st.size === f.size && (!f.md5 || (await md5File(f.dest)) === f.md5);
      } catch { /* chưa có */ }
      if (same) { this.files++; this.bytes += f.size; } else todo.push(f);
    }
    checkSpace(todo.reduce((a, f) => a + f.size, 0));

    let next = 0;
    let fatal = null;
    const worker = async () => {
      while (next < todo.length && !fatal) {
        const f = todo[next++];
        try { await this.one(f); } catch (e) {
          if (this.signal.aborted) throw e;
          if (/ENOSPC|EACCES|EPERM|EROFS|invalid_grant|empty token/i.test(`${e.code || ''} ${e.message}`)) { fatal = e; throw e; }
          this.failed.push({ name: f.name, error: e.message, fatal: isFatal(e) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.connections, todo.length) }, worker));
  }

  async one(f) {
    for (let round = 1; ; round++) {
      const before = this.bytes;
      try {
        await this._fetchFile(f);
        this.files++;
        return;
      } catch (e) {
        this.bytes = Math.max(0, this.bytes - (f.got || 0));
        f.got = 0;
        // Sai mã MD5 (dữ liệu hỏng trên đường truyền): tải lại từ đầu một lần
        if (round < 3 && e.badData && !this.signal.aborted) continue;
        throw e;
      }
    }
  }

  async _fetchFile(f) {
    f.got = 0;
    const part = `${f.dest}${PART}`;
    fs.mkdirSync(path.dirname(f.dest), { recursive: true });
    const fd = await fsp.open(part, 'w');
    let ok = false;
    try {
      if (f.size > 0) {
        if (f.size <= this.splitOver) {
          await this._slot(() => this._segment(f, fd, 0, f.size - 1, true));
        } else {
          const jobs = [];
          const ctl = { failed: null };
          for (let s = 0; s < f.size; s += this.partSize) {
            const e = Math.min(f.size, s + this.partSize) - 1;
            jobs.push(this._slot(() => (ctl.failed ? null : this._segment(f, fd, s, e, false))).catch((err) => { ctl.failed = ctl.failed || err; }));
          }
          await Promise.all(jobs);
          if (ctl.failed) throw ctl.failed;
        }
      }
      ok = true;
    } finally {
      await fd.close().catch(() => {});
      if (!ok) await fsp.unlink(part).catch(() => {});
    }
    const st = await fsp.stat(part);
    if (st.size !== f.size || (f.md5 && (await md5File(part)) !== f.md5)) {
      await fsp.unlink(part).catch(() => {});
      throw Object.assign(new Error('Dữ liệu tải về không khớp với Drive'), { badData: true });
    }
    if (f.mtime) { const t = new Date(f.mtime); await fsp.utimes(part, t, t).catch(() => {}); }
    // Trùng tên với file khác của người dùng → đặt tên mới, không ghi đè
    f.dest = freePath(f.dest);
    await fsp.rename(part, f.dest);
  }

  // Tải một đoạn, đứt giữa chừng thì nối tiếp từ chỗ đã có
  async _segment(f, fd, start, end, whole) {
    let at = start;
    for (let tries = 0; ;) {
      try {
        const res = await this.api.media(f.id, whole && at === 0 ? { signal: this.signal } : { start: at, end, signal: this.signal });
        if (!(whole && at === 0) && res.status === 200 && at > 0) at = await this._rewind(f, at, start); // máy chủ trả cả file
        for await (const chunk of readBody(res.body, this.stallMs)) {
          const room = end - at + 1;
          const buf = chunk.length > room ? chunk.subarray(0, room) : chunk;
          if (buf.length) await fd.write(buf, 0, buf.length, at);
          at += buf.length;
          f.got += buf.length;
          this.bytes += buf.length;
          tries = 0;
          if (at > end) break;
        }
        if (at > end) return;
        throw new Error('kết nối bị ngắt giữa chừng');
      } catch (e) {
        if (this.signal.aborted || isFatal(e) || ++tries >= this.maxTries) throw e;
        await abortable(this.retryMs * tries, this.signal);
      }
    }
  }

  async _rewind(f, at, start) {
    if (start > 0) throw new Error('Google không cho tải theo đoạn');
    f.got -= at;
    this.bytes -= at;
    return 0;
  }
}

module.exports = { DriveDownload, safeName, freePath, PART };
