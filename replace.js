// ═══════════════════════════════════════════
// Snappy Drive — thay ảnh của một buổi đã upload bằng bản xuất mới (VD khách không ưng màu, sửa lại trong Lightroom)
// Giữ nguyên thư mục Drive (link cũ), ảnh trùng tên được thay ngay trong file cũ (giữ ID → album giữ tim của khách).
// Ảnh cũ không còn trong bản mới: chuyển vào thư mục con "_Bản cũ", không bao giờ xoá.
// Không phụ thuộc Electron.
// ═══════════════════════════════════════════

const { listLocalFiles } = require('./uploader');
const { FOLDER_MIME } = require('./drive-api');

const OLD_DIR = '_Bản cũ';
const FINAL_DIR = 'Final';
const MEDIA_RE = /\.(jpe?g|png|heic|heif|webp|tiff?|avif|gif|dng|nef|arw|cr2|cr3|raf|orf|rw2|mp4|mov|m4v)$/i;
const nfc = (s) => String(s || '').normalize('NFC');
const norm = (s) => nfc(s).replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * So bản xuất mới (thư mục trên máy) với thư mục Drive của buổi cũ.
 * @returns {{ replace: string[], added: string[], orphans: {id,name}[], same: number, localCount, remoteCount }}
 */
async function previewReplace(api, driveFolderId, newFolder) {
  const local = listLocalFiles(newFolder, '', true);
  if (!local.length) throw new Error('Thư mục mới chưa có ảnh nào');
  const items = await api.children(driveFolderId);
  const remote = items.filter((f) => f.mimeType !== FOLDER_MIME && MEDIA_RE.test(f.name || ''));
  const byName = new Map(remote.map((f) => [nfc(f.name), f]));
  const localNames = new Set(local.map((f) => nfc(f.name)));
  const replace = [];
  const added = [];
  let same = 0;
  for (const f of local) {
    const r = byName.get(nfc(f.name));
    if (!r) added.push(f.name);
    else { replace.push(f.name); if (Number(r.size) === f.size) same++; }
  }
  const orphans = remote.filter((f) => !localNames.has(nfc(f.name))).map((f) => ({ id: f.id, name: f.name }));
  const cmp = (a, b) => a.localeCompare(b, undefined, { numeric: true });
  return {
    replace: replace.sort(cmp), added: added.sort(cmp), orphans: orphans.sort((a, b) => cmp(a.name, b.name)),
    same, localCount: local.length, remoteCount: remote.length, hasOldDir: items.some((f) => f.mimeType === FOLDER_MIME && f.name === OLD_DIR),
  };
}

/** Chuyển các ảnh không còn dùng vào "_Bản cũ" (tạo nếu chưa có). Trả về số ảnh đã chuyển. */
async function moveOrphans(api, driveFolderId, orphans) {
  if (!orphans.length) return { moved: 0, folderId: null };
  const items = await api.children(driveFolderId, { foldersOnly: true });
  let dir = items.find((f) => f.name === OLD_DIR);
  if (!dir) dir = await api.mkdir(driveFolderId, OLD_DIR);
  let moved = 0;
  for (const f of orphans) {
    await api.move(f.id, driveFolderId, dir.id);
    moved++;
  }
  return { moved, folderId: dir.id };
}

/** Tìm thư mục con "Final" trong thư mục buổi chính (ưu tiên ID đã lưu nếu vẫn nằm đúng cha và chưa bị xoá). */
async function findFinalFolder(api, parentFolderId, cachedId = null) {
  if (cachedId) {
    try {
      const info = await api.info(cachedId);
      if (info && !info.trashed && info.mimeType === FOLDER_MIME && (!info.parents || info.parents.includes(parentFolderId))) {
        return { id: info.id, name: info.name };
      }
    } catch { /* đã bị xoá hoặc không truy cập được -> tìm lại theo tên */ }
  }
  const dirs = await api.children(parentFolderId, { foldersOnly: true });
  const hit = dirs.find((f) => norm(f.name) === 'final');
  return hit ? { id: hit.id, name: hit.name } : null;
}

/** Tìm hoặc tạo thư mục con "Final" bên trong thư mục buổi chính. */
async function ensureFinalFolder(api, parentFolderId, cachedId = null) {
  const hit = await findFinalFolder(api, parentFolderId, cachedId);
  if (hit) return { ...hit, created: false };
  const made = await api.mkdir(parentFolderId, FINAL_DIR);
  return { id: made.id, name: made.name, created: true };
}

/** Xem trước danh sách ảnh khi upload / tải lại Final vào thư mục con "Final". */
async function previewFinal(api, parentFolderId, cachedId, newFolder) {
  const local = listLocalFiles(newFolder, '', true);
  if (!local.length) throw new Error('Thư mục Final chưa có ảnh nào');
  const existing = await findFinalFolder(api, parentFolderId, cachedId);
  const cmp = (a, b) => a.localeCompare(b, undefined, { numeric: true });
  if (!existing) {
    return {
      exists: false,
      finalFolderId: null,
      replace: [],
      added: local.map((f) => f.name).sort(cmp),
      orphans: [],
      same: 0,
      localCount: local.length,
      remoteCount: 0,
      hasOldDir: false,
    };
  }
  return { exists: true, finalFolderId: existing.id, ...(await previewReplace(api, existing.id, newFolder)) };
}

module.exports = { previewReplace, moveOrphans, findFinalFolder, ensureFinalFolder, previewFinal, OLD_DIR, FINAL_DIR };
