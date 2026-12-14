// ═══════════════════════════════════════════
// Snappy Drive — lọc ảnh khách chọn
// Dán nguyên tin nhắn của khách (mỗi mã một dòng, cách nhau dấu phẩy, lẫn chữ…) → tìm ảnh có đúng mã đó
// → chép vào thư mục "Lọc" bên trong thư mục ảnh, kèm file log.
// Không phụ thuộc Electron.
// ═══════════════════════════════════════════

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');

const PHOTO_RE = /\.(jpe?g|png|heic|heif|webp|tiff?|avif)$/i;
const RAW_RE = /\.(dng|nef|nrw|arw|srf|sr2|cr2|cr3|crw|raf|orf|rw2|pef|srw|x3f|3fr|iiq|rwl|xmp)$/i; // .xmp đi kèm RAW (chứa chỉnh sửa Lightroom)
const VIDEO_RE = /\.(mp4|mov|m4v|mts|m2ts|avi)$/i;
const SKIP_DIRS = new Set(['upload-logs']);
const MAX_DEPTH = 3;
const MAX_FILES = 50000;

const nfc = (s) => String(s || '').normalize('NFC');
const key = (code) => code.replace(/^0+(?=\d)/, ''); // "09191" và "9191" là cùng một ảnh

// ─── Đọc mã từ tin nhắn ──────────────────────────────────
function cleanLine(line) {
  return nfc(line)
    .replace(/\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}/g, ' ') // ngày 02/12/2026
    .replace(/\d{1,2}[:h]\d{2}(:\d{2})?/gi, ' ')        // giờ 09:41, 9h30
    .replace(/\d{7,}/g, ' ')                           // số điện thoại, số dài
    .replace(/(?<!\d)\d{2,3}\s*[x×]\s*\d{2,3}(?!\d)/gi, ' '); // khổ in 20x30
}

/**
 * @returns {{ groups: {name:string, codes:string[]}[], codes: string[], dupes: string[] }}
 *  - Dòng chữ kết thúc bằng ":" (VD "Ảnh in:") hoặc "Album: 09191, 09220" → mở một nhóm mới, thành thư mục con
 *  - Không có tên nhóm mà nhiều dòng, mỗi dòng nhiều mã (kiểu app lọc cũ) → mỗi dòng một nhóm
 *  - Còn lại (mỗi mã một dòng, một dòng nhiều mã…) → một nhóm
 */
function parseCodes(text) {
  const lines = nfc(text).split(/\r?\n/);
  const rows = [];
  let hasHeader = false;
  for (const raw of lines) {
    const line = cleanLine(raw);
    const codes = line.match(/\d{3,6}/g) || [];
    // Phần chữ còn lại sau khi bỏ mã và tên file (NXT09191.jpg, IMG_9191…)
    const words = line.replace(/[A-Za-z_]*\d{3,6}[^\s,;]*/g, ' ').replace(/[\d\s,;.()\-–—+&*#/|]+/g, ' ').trim();
    const label = /:\s*$/.test(words) || (codes.length && /^[^:]{1,40}:/.test(line.trim()) && /\p{L}/u.test(line.split(':')[0]))
      ? (codes.length ? nfc(raw).split(':')[0] : nfc(raw)).replace(/:\s*$/, '').trim()
      : '';
    if (label && /\p{L}/u.test(label)) { hasHeader = true; rows.push({ header: label.slice(0, 60), codes }); } else if (codes.length) rows.push({ codes });
  }

  let groups = [];
  if (hasHeader) {
    let cur = null;
    for (const r of rows) {
      if (r.header) { cur = { name: r.header, codes: [] }; groups.push(cur); }
      if (!cur) { cur = { name: '', codes: [] }; groups.push(cur); } // mã nằm trước tên nhóm đầu tiên
      cur.codes.push(...r.codes);
    }
    groups = groups.filter((g) => g.codes.length);
  } else if (rows.filter((r) => r.codes.length >= 2).length >= 2) {
    groups = rows.map((r, i) => ({ name: `Nhóm ${i + 1}`, codes: r.codes }));
  } else {
    groups = [{ name: '', codes: rows.flatMap((r) => r.codes) }];
  }

  const dupes = new Set();
  for (const g of groups) {
    const seen = new Set();
    g.codes = g.codes.filter((c) => { if (seen.has(key(c))) { dupes.add(c); return false; } seen.add(key(c)); return true; });
  }
  groups = groups.filter((g) => g.codes.length);
  // Hai nhóm trùng tên → thêm số để không chép chung thư mục
  const names = new Map();
  for (const g of groups) if (g.name) { const n = (names.get(g.name) || 0) + 1; names.set(g.name, n); if (n > 1) g.name = `${g.name} ${n}`; }
  const codes = [...new Map(groups.flatMap((g) => g.codes).map((c) => [key(c), c])).values()];
  return { groups, codes, dupes: [...dupes] };
}

// ─── Tìm ảnh ─────────────────────────────────────────────
const isOutputDir = (name) => /^lọc\b/i.test(nfc(name)) || /^loc\b/i.test(name);

/** Mọi file ảnh trong thư mục (cả thư mục con, bỏ qua thư mục Lọc của các lần trước) */
/** @param kind 'jpg' (mặc định) | 'raw' | 'all' · @param subfolders tìm cả trong thư mục con */
const kindTest = (kind) => (n) => (kind === 'jpg' ? PHOTO_RE.test(n) : kind === 'raw' ? RAW_RE.test(n) : PHOTO_RE.test(n) || RAW_RE.test(n) || VIDEO_RE.test(n));
/** Các mã số trong tên file: "NXT_09191 (2).jpg" → {9191} */
function fileKeys(name) {
  const stem = name.slice(0, name.length - path.extname(name).length);
  return new Set((cleanLine(stem).match(/\d{3,6}/g) || []).map(key));
}

function scanFolder(root, kind = 'jpg', subfolders = false, { any = false } = {}) {
  const want = kindTest(kind);
  const out = [];
  const walk = (dir, depth) => {
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (it.name.startsWith('.') || out.length >= MAX_FILES) continue;
      const abs = path.join(dir, it.name);
      if (it.isDirectory()) {
        if (subfolders && depth < MAX_DEPTH && !SKIP_DIRS.has(it.name) && !isOutputDir(it.name)) walk(abs, depth + 1);
      } else if (it.isFile() && want(it.name)) {
        const keys = fileKeys(it.name);
        if (keys.size || any) out.push({ name: it.name, abs, rel: path.relative(root, abs), keys });
      }
    }
  };
  walk(root, 0);
  out.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));
  return out;
}

/** Ghép mã với ảnh. Không chép gì. */
function preview(folder, text, { kind = 'jpg', subfolders = false } = {}) {
  return { folder, ...matchFiles(scanFolder(folder, kind, subfolders), text) };
}

/** Ghép mã khách gửi với một danh sách file bất kỳ (trên máy hoặc trên Drive). files: [{ name, keys, ...giữ nguyên }] */
function matchFiles(files, text) {
  const parsed = parseCodes(text);
  const index = new Map();
  for (const f of files) for (const k of f.keys) { if (!index.has(k)) index.set(k, []); index.get(k).push(f); }
  const strip = ({ keys, ...rest }) => rest;
  const groups = parsed.groups.map((g) => ({
    name: g.name,
    codes: g.codes.map((code) => ({ code, files: (index.get(key(code)) || []).map(strip) })),
  }));
  const all = groups.flatMap((g) => g.codes);
  const missing = [...new Set(all.filter((c) => !c.files.length).map((c) => c.code))];
  return {
    groups, dupes: parsed.dupes, scanned: files.length,
    total: parsed.codes.length, found: parsed.codes.length - missing.length, missing,
    fileCount: new Set(all.flatMap((c) => c.files.map((f) => f.abs || f.id))).size,
  };
}

// ─── Chép ra thư mục Lọc ─────────────────────────────────
const safeName = (s) => nfc(s).replace(/[/\\:\u0000-\u001f]/g, '-').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 80);

function freeDir(parent, name) {
  for (let i = 1; ; i++) {
    const p = path.join(parent, i === 1 ? name : `${name} ${i}`);
    if (!fs.existsSync(p)) return p;
  }
}
function freeFile(p) {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p);
  for (let i = 2; ; i++) { const q = `${p.slice(0, p.length - ext.length)} (${i})${ext}`; if (!fs.existsSync(q)) return q; }
}
const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

// ─── Chép (và thu nhỏ cho Facebook nếu cần) ───────────────
const FB_EDGE = 2048; // Facebook giữ nét nhất khi cạnh dài 2048px
const RESIZABLE = /\.(jpe?g|png|heic|heif|tiff?|webp)$/i;
const sh = (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, { timeout: 120000 }, (e, out) => (e ? reject(e) : resolve(out))));

async function copyOne(src, dest, resize) {
  if (resize && RESIZABLE.test(src)) {
    const info = await sh('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', src]);
    const edge = Math.max(Number((/pixelWidth: (\d+)/.exec(info) || [])[1]) || 0, Number((/pixelHeight: (\d+)/.exec(info) || [])[1]) || 0);
    if (edge > FB_EDGE || !/\.jpe?g$/i.test(src)) {
      await sh('sips', [...(edge > FB_EDGE ? ['-Z', String(FB_EDGE)] : []), '-s', 'format', 'jpeg', '-s', 'formatOptions', '90', src, '--out', dest]);
      return;
    }
  }
  await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
}

/** jobs: [{ src, dir, line }] → chép 4 file cùng lúc. Tên đích chọn trước để không đè nhau. */
async function copyAll(jobs, resize) {
  const taken = new Set();
  for (const j of jobs) {
    let name = path.basename(j.src);
    if (resize && RESIZABLE.test(name)) name = name.replace(/\.[^.]+$/, '.jpg');
    let dest = path.join(j.dir, name);
    const ext = path.extname(dest);
    for (let i = 2; fs.existsSync(dest) || taken.has(dest.toLowerCase()); i++) dest = path.join(j.dir, `${name.slice(0, name.length - ext.length)} (${i})${ext}`);
    taken.add(dest.toLowerCase());
    j.dest = dest;
  }
  let next = 0;
  let copied = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const j = jobs[next++];
      fs.mkdirSync(j.dir, { recursive: true });
      await copyOne(j.src, j.dest, resize);
      try { const st = fs.statSync(j.src); fs.utimesSync(j.dest, st.atime, st.mtime); } catch { /* giữ giờ mặc định */ }
      copied++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, worker));
  return copied;
}

function header(folder, outDir, resize) {
  return [`📁 Thư mục ảnh: ${folder}`, `📂 Thư mục kết quả: ${outDir}`, `🕒 ${new Date().toLocaleString('vi-VN')}`,
    ...(resize ? [`📐 Thu nhỏ để đăng Facebook: cạnh dài ${FB_EDGE}px`] : []), '--------------------------'];
}
function writeLog(outDir, log) {
  const logPath = path.join(outDir, `log_loc_anh_${stamp()}.txt`);
  fs.writeFileSync(logPath, `${log.join('\n')}\n`, 'utf-8');
  return logPath;
}

/**
 * Chép ảnh khớp mã vào <thư mục ảnh>/Lọc (đã có thì "Lọc 2"…). Ổ APFS thì chép tức thì, không tốn thêm dung lượng.
 * @returns kết quả xem trước + { outDir, logPath, copied }
 */
async function run(folder, text, { kind = 'jpg', subfolders = false, outName = 'Lọc', resize = false } = {}) {
  const p = preview(folder, text, { kind, subfolders });
  if (!p.total) throw new Error('Không thấy mã ảnh nào trong danh sách');
  const outDir = freeDir(folder, safeName(outName) || 'Lọc');
  fs.mkdirSync(outDir, { recursive: true });
  const log = header(folder, outDir, resize);
  log.splice(-1, 0, `📦 ${p.total} mã cần tìm${p.dupes.length ? ` (bỏ mã ghi trùng: ${p.dupes.join(' ')})` : ''}`);
  const jobs = [];
  for (const g of p.groups) {
    const dir = g.name ? path.join(outDir, safeName(g.name) || 'Nhóm') : outDir;
    if (g.name) log.push(`📦 ${g.name}: ${g.codes.map((c) => c.code).join(' ')}`);
    const done = new Set();
    for (const c of g.codes) {
      if (!c.files.length) { log.push(`❌ Không tìm thấy: ${c.code}`); continue; }
      for (const f of c.files) {
        if (done.has(f.abs)) continue;
        done.add(f.abs);
        jobs.push({ src: f.abs, dir });
        log.push(`✅ ${c.code}: ${f.rel}`);
      }
    }
    log.push('--------------------------');
  }
  const copied = await copyAll(jobs, resize);
  log.push(p.missing.length ? `⚠️ Thiếu ${p.missing.length}/${p.total} mã: ${p.missing.join(' ')}` : `🎉 Đủ ${p.total}/${p.total} mã`, `📄 Đã chép ${copied} file`);
  return { ...p, outDir, logPath: writeLog(outDir, log), copied };
}

/** Mọi ảnh trong thư mục để tự chọn trên lưới (cả ảnh không có mã số) */
function listPhotos(folder, { kind = 'jpg', subfolders = false } = {}) {
  return scanFolder(folder, kind, subfolders, { any: true })
    .filter((f) => !/\.xmp$/i.test(f.name))
    .map(({ name, abs, rel }) => ({ name, abs, rel }));
}

/** Chép đúng những ảnh đã chọn trên lưới. RAW thì chép kèm file .xmp cùng tên (chứa chỉnh sửa Lightroom). */
async function runFiles(folder, files, { outName = 'Lọc', resize = false } = {}) {
  const root = path.resolve(folder);
  const list = [...new Set((files || []).map((f) => path.resolve(String(f))))].filter((f) => {
    const rel = path.relative(root, f);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(f) && fs.statSync(f).isFile();
  });
  if (!list.length) throw new Error('Chưa chọn ảnh nào');
  const outDir = freeDir(root, safeName(outName) || 'Lọc');
  fs.mkdirSync(outDir, { recursive: true });
  const log = header(root, outDir, resize);
  log.splice(-1, 0, `🖐 Tự chọn ${list.length} ảnh`);
  const jobs = [];
  for (const f of list) {
    jobs.push({ src: f, dir: outDir });
    log.push(`✅ ${path.relative(root, f)}`);
    if (RAW_RE.test(f)) {
      const xmp = f.replace(/\.[^.]+$/, '.xmp');
      if (fs.existsSync(xmp) && !list.includes(xmp)) jobs.push({ src: xmp, dir: outDir });
    }
  }
  log.push('--------------------------');
  const copied = await copyAll(jobs, resize);
  log.push(`📄 Đã chép ${copied} file`);
  return { outDir, logPath: writeLog(outDir, log), copied, total: list.length, found: list.length, missing: [], groups: [] };
}

module.exports = { parseCodes, scanFolder, preview, matchFiles, fileKeys, kindTest, run, listPhotos, runFiles, copyAll, header, writeLog, freeDir, safeName, isOutputDir, SKIP_DIRS, MAX_DEPTH, FB_EDGE, RAW_RE };
