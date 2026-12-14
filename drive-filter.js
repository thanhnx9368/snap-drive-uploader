// ═══════════════════════════════════════════
// Snappy Drive — lọc ảnh khách chọn ngay trên link Google Drive
// Thợ chụp gửi link thư mục, khách gửi mã → đọc danh sách file trên Drive, khớp mã, chỉ tải đúng những ảnh đó về máy.
// Không phải tải cả thư mục. Dùng chung cách đọc mã với photo-filter.js, chung bộ máy tải với drive-download.js.
// Không phụ thuộc Electron.
// ═══════════════════════════════════════════

const fs = require('fs');
const path = require('path');
const pf = require('./photo-filter');
const { DriveDownload, safeName: safeFile } = require('./drive-download');
const { FOLDER_MIME, ID_RE } = require('./drive-api');
const { parseDriveLink } = require('./downloads');

const CACHE_MS = 10 * 60 * 1000; // đọc lại danh sách Drive sau 10 phút (hoặc khi bấm làm mới)
const MAX_FILES = 50000;

const friendlyDrive = (e) => {
  const m = `${e && e.code ? e.code : ''} ${e && e.message ? e.message : e}`;
  if (/invalid_grant|empty token|couldn't fetch token|not logged/i.test(m)) return 'Cần đăng nhập Google Drive trong app trước (Cài đặt → Google Drive)';
  if (e && (e.status === 404 || /notFound|File not found/i.test(m))) return 'Không mở được link: thư mục chưa chia sẻ “Ai có link cũng xem được”, hoặc link sai';
  if (e && e.status === 403 && !/rate|quota/i.test(m)) return 'Tài khoản Google của bạn không có quyền xem thư mục này';
  return String((e && e.message) || e);
};

class DriveFilter {
  constructor(api, { makeEngine } = {}) {
    this.api = api;
    this.makeEngine = makeEngine || ((a, o) => new DriveDownload(a, o));
    this.cache = new Map(); // `${id}|${sub}` → { at, root, files }
    this.thumbs = new Map(); // fileId → thumbnailLink (chỉ những file vừa liệt kê, để hiện ảnh nhỏ)
    this.engine = null;
    this.cancelled = false;
  }

  /** Đọc link → thông tin thư mục gốc */
  async root(link) {
    const p = parseDriveLink(link);
    if (!p) throw new Error('Link Google Drive không hợp lệ');
    if (p.resourceKey) this.api.resourceKeys.set(p.id, p.resourceKey);
    let info;
    try { info = await this.api.info(p.id); } catch (e) { throw new Error(friendlyDrive(e)); }
    if (info.shortcutDetails && info.shortcutDetails.targetId) info = await this.api.info(info.shortcutDetails.targetId);
    if (!info.isDir) throw new Error('Đây là link một file, hãy dán link thư mục ảnh');
    return { id: info.id, name: info.name };
  }

  /** Mọi file trong thư mục Drive (cả thư mục con nếu bật), có lưu tạm để gõ mã không phải đọc lại */
  async list(link, { subfolders = false, refresh = false } = {}) {
    const root = await this.root(link);
    const ck = `${root.id}|${subfolders ? 1 : 0}`;
    const hit = this.cache.get(ck);
    if (hit && !refresh && Date.now() - hit.at < CACHE_MS) return hit;
    const files = [];
    const seen = new Set([root.id]);
    const visit = async (id, rel, depth) => {
      let items;
      try { items = await this.api.children(id, { extraFields: 'thumbnailLink' }); } catch (e) { throw new Error(friendlyDrive(e)); }
      const sub = [];
      for (const f of items) {
        if (files.length >= MAX_FILES) break;
        if (f.mimeType === FOLDER_MIME) {
          if (subfolders && depth < pf.MAX_DEPTH && !seen.has(f.id) && !pf.SKIP_DIRS.has(f.name) && !pf.isOutputDir(f.name)) {
            seen.add(f.id);
            sub.push(visit(f.id, rel ? `${rel}/${f.name}` : f.name, depth + 1));
          }
          continue;
        }
        if (/^application\/vnd\.google-apps\./.test(f.mimeType || '')) continue; // Docs, lối tắt…
        files.push({ id: f.id, name: f.name, rel: rel ? `${rel}/${f.name}` : f.name, size: Number(f.size) || 0, md5: f.md5Checksum || '', mtime: f.modifiedTime, thumb: f.thumbnailLink || '' });
      }
      await Promise.all(sub);
    };
    await visit(root.id, '', 0);
    files.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));
    for (const f of files) if (f.thumb) this.thumbs.set(f.id, f.thumb);
    const out = { at: Date.now(), root, files };
    this.cache.set(ck, out);
    return out;
  }

  /** Ghép mã với ảnh trên Drive. Không tải gì. */
  async preview(link, text, { kind = 'jpg', subfolders = false, refresh = false } = {}) {
    const { root, files } = await this.list(link, { subfolders, refresh });
    const want = pf.kindTest(kind);
    const cands = files.filter((f) => want(f.name)).map((f) => ({ ...f, keys: pf.fileKeys(f.name) })).filter((f) => f.keys.size);
    return { folder: root.name, driveId: root.id, ...pf.matchFiles(cands, text) };
  }

  cancel() { this.cancelled = true; if (this.engine) this.engine.cancel(); }

  /**
   * Tải đúng những ảnh khớp mã về <destDir>/<tên thư mục Drive> - Lọc, kèm file log.
   * @param onProgress ({ phase, files, totalFiles, bytes, totalBytes })
   */
  async run(link, text, { kind = 'jpg', subfolders = false, destDir, outName = '', resize = false, connections = 8 } = {}, onProgress = () => {}) {
    if (!destDir || !path.isAbsolute(destDir) || !fs.existsSync(destDir)) throw new Error('Chọn nơi lưu trên máy trước');
    this.cancelled = false;
    onProgress({ phase: 'listing' });
    const p = await this.preview(link, text, { kind, subfolders });
    if (!p.total) throw new Error('Không thấy mã ảnh nào trong danh sách');
    if (!p.found) throw new Error('Không có mã nào khớp với ảnh trong thư mục Drive');
    const name = outName && !/^lọc$/i.test(outName.trim()) ? outName : `${p.folder} - Lọc`;
    const outDir = pf.freeDir(destDir, pf.safeName(name) || 'Lọc');
    fs.mkdirSync(outDir, { recursive: true });
    // Thu nhỏ cho Facebook: tải vào thư mục tạm rồi thu nhỏ sang thư mục kết quả
    const tmp = resize ? path.join(outDir, '.snappy-tai-tam') : null;

    const log = pf.header(`Google Drive: ${p.folder} (${link})`, outDir, resize);
    log.splice(-1, 0, `📦 ${p.total} mã cần tìm${p.dupes.length ? ` (bỏ mã ghi trùng: ${p.dupes.join(' ')})` : ''}`);
    const jobs = [];
    const taken = new Set();
    for (const g of p.groups) {
      const dir = g.name ? path.join(outDir, pf.safeName(g.name) || 'Nhóm') : outDir;
      if (g.name) log.push(`📦 ${g.name}: ${g.codes.map((c) => c.code).join(' ')}`);
      const done = new Set();
      for (const c of g.codes) {
        if (!c.files.length) { log.push(`❌ Không tìm thấy: ${c.code}`); continue; }
        for (const f of c.files) {
          if (done.has(f.id)) continue;
          done.add(f.id);
          // Hai ảnh trùng tên (ở hai thư mục con) → "ten (2).jpg"
          const base = safeFile(f.name);
          const ext = path.extname(base);
          const into = tmp ? path.join(tmp, path.relative(outDir, dir)) : dir;
          let dest = path.join(into, base);
          for (let i = 2; taken.has(dest.toLowerCase()); i++) dest = path.join(into, `${base.slice(0, base.length - ext.length)} (${i})${ext}`);
          taken.add(dest.toLowerCase());
          jobs.push({ id: f.id, name: f.name, size: f.size, md5: f.md5, mtime: f.mtime, dest, dir, code: c.code, rel: f.rel });
          log.push(`✅ ${c.code}: ${f.rel}`);
        }
      }
      log.push('--------------------------');
    }

    const e = this.makeEngine(this.api, { connections });
    this.engine = e;
    const tick = setInterval(() => onProgress({ phase: 'downloading', files: e.files, totalFiles: jobs.length, bytes: e.bytes, totalBytes: e.totalBytes }), 400);
    try {
      if (this.cancelled) throw new Error('đã huỷ');
      await e.run(jobs);
    } catch (err) {
      if (this.cancelled) throw new Error('Đã huỷ');
      throw new Error(friendlyDrive(err));
    } finally {
      clearInterval(tick);
      this.engine = null;
    }
    if (this.cancelled) throw new Error('Đã huỷ');
    const failed = new Set(e.failed.map((x) => x.name));
    for (const x of e.failed) log.push(`⚠️ Tải lỗi: ${x.name} — ${x.error}`);

    let copied = jobs.length - e.failed.length;
    if (tmp) {
      onProgress({ phase: 'resizing', files: 0, totalFiles: copied });
      const ok = jobs.filter((j) => !failed.has(j.name) && fs.existsSync(j.dest)).map((j) => ({ src: j.dest, dir: j.dir }));
      copied = await pf.copyAll(ok, true);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    log.push(p.missing.length ? `⚠️ Thiếu ${p.missing.length}/${p.total} mã: ${p.missing.join(' ')}` : `🎉 Đủ ${p.total}/${p.total} mã`, `📄 Đã tải ${copied} file`);
    return { ...p, outDir, logPath: pf.writeLog(outDir, log), copied, failed: e.failed.length };
  }
}

module.exports = { DriveFilter, friendlyDrive, ID_RE };
