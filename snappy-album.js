// ─── Snappy Album: tạo / cập nhật album cho khách ngay sau khi upload ─────────
// Gọi API https://album.snappystudio.vn/api/app/* bằng token (Bearer), token cất trong Keychain (safeStorage).
// Mỗi buổi upload (history) lưu h.album = { id, slug, url, title } khi đã có album.
'use strict';

const DEFAULT_BASE = 'https://album.snappystudio.vn';
const FOLDER_ID_RE = /^[A-Za-z0-9_-]{10,}$/;

/**
 * @param {object} deps
 * @param {Electron.IpcMain} deps.ipcMain
 * @param {Electron.SafeStorage} deps.safeStorage
 * @param {() => any} deps.loadSettings
 * @param {() => void} deps.saveSettings
 * @param {(ch: string, data: any) => void} deps.send
 * @param {(historyId: string) => Promise<{success: boolean, url?: string, cancelled?: boolean, message?: string}>} deps.publicLinkFor
 * @param {(msg: string, level?: string) => void} deps.sendLog
 * @param {(text: string) => void} deps.copyText
 * @param {Electron.NativeImage} [deps.nativeImage] để quét khuôn mặt
 * @param {string} [deps.userData] thư mục dữ liệu app (lưu mô hình nhận diện)
 */
function register(deps) {
  const { ipcMain, safeStorage, loadSettings, saveSettings, send, publicLinkFor, sendLog, copyText, nativeImage, userData } = deps;

  const conf = () => {
    const s = loadSettings();
    if (!s.snappyAlbum || typeof s.snappyAlbum !== 'object') s.snappyAlbum = {};
    return s.snappyAlbum;
  };
  const baseUrl = () => (conf().baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const token = () => {
    const c = conf();
    if (!c.tokenEnc) return '';
    try { return safeStorage.decryptString(Buffer.from(c.tokenEnc, 'base64')); } catch { return ''; }
  };

  async function call(method, path, body, tok = token()) {
    if (!tok) throw new Error('Chưa kết nối Snappy Album');
    const res = await fetch(`${baseUrl()}/api/app${path}`, {
      method,
      headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Lỗi ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  const findHistory = (id) => loadSettings().history.find((h) => h.id === id);
  const persistHistory = () => { saveSettings(); send('history-update', loadSettings().history); };
  const fail = (e) => ({ success: false, message: e.message || String(e) });

  ipcMain.handle('album-status', () => ({ connected: !!token(), baseUrl: baseUrl() }));

  ipcMain.handle('album-connect', async (_, tok, url) => {
    tok = String(tok || '').trim();
    if (!tok) return { success: false, message: 'Dán token kết nối' };
    if (!safeStorage.isEncryptionAvailable()) return { success: false, message: 'Máy chưa cho app dùng Keychain để cất token' };
    const c = conf();
    if (url) c.baseUrl = String(url).trim();
    try {
      await call('GET', '/catalog', null, tok);
    } catch (e) {
      return fail(e.status === 401 ? new Error('Token không đúng') : e);
    }
    c.tokenEnc = safeStorage.encryptString(tok).toString('base64');
    saveSettings();
    return { success: true };
  });

  ipcMain.handle('album-disconnect', () => {
    delete conf().tokenEnc;
    saveSettings();
    return { success: true };
  });

  ipcMain.handle('album-catalog', async () => {
    try { return { success: true, ...(await call('GET', '/catalog')) }; } catch (e) { return fail(e); }
  });

  /** Thông tin để mở hộp thoại: album đã có (nếu có) hoặc gợi ý tên/ngày từ thư mục Drive. */
  ipcMain.handle('album-prepare', async (_, historyId) => {
    const h = findHistory(historyId);
    if (!h) return { success: false, message: 'Không tìm thấy buổi upload' };
    if (h.target === 'photos') return { success: false, message: 'Album khách chỉ tạo từ thư mục Google Drive' };
    if (!FOLDER_ID_RE.test(h.driveFolderId || '')) return { success: false, message: 'Thiếu ID thư mục Drive' };
    try {
      const existing = await call('GET', `/albums/by-folder/${encodeURIComponent(h.driveFolderId)}`).catch((e) => {
        if (e.status === 404) return null;
        throw e;
      });
      if (existing) {
        h.album = { id: existing.id, slug: existing.slug, url: existing.url, title: existing.title, hasEdited: existing.hasEdited, editedFolderId: existing.editedFolderId };
        persistHistory();
        return { success: true, album: existing, finalFolderId: h.finalFolderId || null };
      }
      const info = await call('POST', '/drive/inspect', { folderId: h.driveFolderId }).catch(() => null);
      return {
        success: true,
        album: null,
        finalFolderId: h.finalFolderId || null,
        suggest: {
          title: info?.suggestedTitle || h.driveName || h.folderName,
          shootDate: info?.suggestedShootDate || null,
          photoCount: info?.photoCount ?? h.onDrive ?? 0,
          folderName: info?.folderName || h.driveName || h.folderName,
        },
      };
    } catch (e) {
      return fail(e);
    }
  });

  /** Bật "ai có link cũng xem" cho thư mục rồi tạo album; copy link album cho khách. */
  ipcMain.handle('album-create', async (_, historyId, form) => {
    const h = findHistory(historyId);
    if (!h) return { success: false, message: 'Không tìm thấy buổi upload' };
    const share = await publicLinkFor(historyId);
    if (!share.success) return share.cancelled ? { success: false, cancelled: true } : { success: false, message: share.message };
    try {
      let a = await call('POST', '/albums', { ...form, folderId: h.driveFolderId });
      h.album = { id: a.id, slug: a.slug, url: a.url, title: a.title };
      if (FOLDER_ID_RE.test(h.finalFolderId || '')) {
        try {
          const ed = await call('PUT', `/albums/${a.id}/edited`, { link: h.finalFolderId });
          if (ed.album) a = ed.album;
          h.album = { id: a.id, slug: a.slug, url: a.url, title: a.title, hasEdited: true, editedFolderId: h.finalFolderId };
          sendLog(`✨ Đã gắn ${ed.total} ảnh Final vào album “${a.title}” (${ed.matched} ảnh so sánh Trước/Sau)`, 'success');
        } catch (e) {
          sendLog(`⚠️ Đã tạo album nhưng chưa đồng bộ được Final: ${e.message}`, 'warn');
        }
      }
      persistHistory();
      copyText(a.customerMessage || a.url);
      sendLog(`📸 Đã tạo album “${a.title}” (${a.photoCount} ảnh): ${a.url}`, 'success');
      return { success: true, album: a, finalFolderId: h.finalFolderId || null };
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('album-sync', async (_, historyId) => {
    const h = findHistory(historyId);
    if (!h?.album) return { success: false, message: 'Buổi này chưa có album' };
    try {
      const a = await call('POST', `/albums/${h.album.id}/sync`);
      return { success: true, album: a };
    } catch (e) {
      return fail(e);
    }
  });

  async function ensureAlbumId(h) {
    let id = h.album?.id;
    if (!id) {
      const found = await call('GET', `/albums/by-folder/${encodeURIComponent(h.driveFolderId)}`).catch(() => null);
      if (!found) return null;
      h.album = { id: found.id, slug: found.slug, url: found.url, title: found.title, hasEdited: found.hasEdited, editedFolderId: found.editedFolderId };
      persistHistory();
      id = found.id;
    }
    return id;
  }

  async function syncEditedFor(historyId) {
    const h = findHistory(historyId);
    if (!h) throw new Error('Không tìm thấy buổi upload');
    if (!FOLDER_ID_RE.test(h.finalFolderId || '')) throw new Error('Buổi này chưa có thư mục Final trên Drive');
    const id = await ensureAlbumId(h);
    if (!id) throw new Error('Buổi này chưa có album trên Snappy Album');
    const r = await call('PUT', `/albums/${id}/edited`, { link: h.finalFolderId });
    const a = r.album || h.album;
    h.album = { id: a.id, slug: a.slug, url: a.url, title: a.title, hasEdited: true, editedFolderId: h.finalFolderId };
    persistHistory();
    return { total: r.total, matched: r.matched, album: a };
  }

  ipcMain.handle('album-sync-edited', async (_, historyId) => {
    try {
      const r = await syncEditedFor(historyId);
      if (r.album?.editedCustomerMessage || r.album?.editedUrl) {
        copyText(r.album.editedCustomerMessage || r.album.editedUrl);
      }
      return { success: true, ...r };
    } catch (e) { return fail(e); }
  });

  /** Gọi khi upload xong: thư mục đã có album → tự đồng bộ để khách thấy ảnh mới. */
  async function onUploadDone(historyId) {
    const h = historyId && findHistory(historyId);
    if (!h || !token() || h.target === 'photos' || !FOLDER_ID_RE.test(h.driveFolderId || '')) return;
    try {
      const id = await ensureAlbumId(h);
      if (!id) return;
      const a = await call('POST', `/albums/${id}/sync`);
      sendLog(`🔄 Album “${a.title}” đã cập nhật: ${a.photoCount} ảnh`, 'info');
    } catch (e) {
      sendLog(`⚠️ Chưa cập nhật được album: ${e.message}`, 'warn');
    }
  }

  /** Gọi khi upload Final xong: nếu đã có album trên Snappy Album → cập nhật link thư mục Final vào album. */
  async function onFinalUploadDone(historyId) {
    const h = historyId && findHistory(historyId);
    if (!h || !token() || h.target === 'photos' || !FOLDER_ID_RE.test(h.finalFolderId || '')) return;
    try {
      const id = await ensureAlbumId(h);
      if (!id) return;
      const r = await syncEditedFor(historyId);
      sendLog(`✨ Album “${r.album.title}” đã cập nhật ${r.total} ảnh Final (${r.matched} ảnh so sánh Trước/Sau)`, 'success');
    } catch (e) {
      sendLog(`⚠️ Chưa cập nhật được ảnh Final vào album: ${e.message}`, 'warn');
    }
  }

  // ── Tìm ảnh theo khuôn mặt (#26): quét trên máy này, chỉ gửi ảnh mặt nhỏ + danh sách ảnh ──
  let faceJob = null; // { historyId, cancelled }

  /** Bật / tắt tìm khuôn mặt (= khách đồng ý). Tắt thì máy chủ xoá dữ liệu khuôn mặt. */
  ipcMain.handle('album-face-consent', async (_, historyId, enabled) => {
    const h = findHistory(historyId);
    if (!h?.album) return { success: false, message: 'Buổi này chưa có album' };
    try {
      return { success: true, album: await call('POST', `/albums/${h.album.id}/face-search`, { enabled: !!enabled }) };
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('album-faces-cancel', () => {
    if (faceJob) faceJob.cancelled = true;
    return { success: true };
  });

  /** Quét thư mục ảnh của buổi upload → gom người → gửi lên album (thay kết quả cũ). */
  ipcMain.handle('album-faces-scan', async (_, historyId) => {
    const h = findHistory(historyId);
    if (!h?.album) return { success: false, message: 'Buổi này chưa có album' };
    if (faceJob) return { success: false, message: 'Đang quét một album khác, đợi xong đã' };
    if (!nativeImage || !userData) return { success: false, message: 'Bản app này chưa hỗ trợ quét khuôn mặt' };
    const fs = require('fs');
    if (!h.folderPath || !fs.existsSync(h.folderPath)) return { success: false, message: `Không thấy thư mục ảnh trên máy: ${h.folderPath || '?'}` };
    const job = (faceJob = { historyId, cancelled: false });
    const progress = (data) => send('album-faces-progress', { historyId, ...data });
    try {
      const album = await call('GET', `/albums/by-folder/${encodeURIComponent(h.driveFolderId)}`);
      if (!album.faceSearch) throw new Error('Album chưa bật tìm khuôn mặt (cần khách đồng ý)');
      const fsc = require('./face-scan');
      let modelDir = fsc.findModelDir(userData);
      if (!modelDir) {
        sendLog('🧠 Tải mô hình nhận diện khuôn mặt (~280MB, chỉ 1 lần)…', 'info');
        modelDir = await fsc.downloadModels(userData, (r) => progress({ phase: 'model', ratio: r }));
      }
      const files = fsc.listImages(h.folderPath);
      if (!files.length) throw new Error('Thư mục không có ảnh JPG');
      const ort = require('onnxruntime-node');
      const { payload, stats } = await fsc.scanFolder({
        ort, nativeImage, modelDir, files,
        isCancelled: () => job.cancelled,
        onProgress: (done, total, faces) => progress({ phase: 'scan', done, total, faces }),
      });
      progress({ phase: 'upload' });
      const r = await call('PUT', `/albums/${album.id}/faces`, payload);
      sendLog(`🙂 Album “${album.title}”: ${stats.faces} khuôn mặt → ${r.people} người (${stats.seconds}s)`, 'success');
      return { success: true, stats, result: { people: r.people, links: r.links, unmatchedCount: r.unmatchedCount }, album: r.album };
    } catch (e) {
      return fail(e);
    } finally {
      faceJob = null;
      progress({ phase: 'end' });
    }
  });

  return { onUploadDone, onFinalUploadDone };
}

module.exports = { register };
