// Thay ảnh buổi cũ bằng bản xuất mới
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { previewReplace, moveOrphans, findFinalFolder, ensureFinalFolder, previewFinal, OLD_DIR, FINAL_DIR } = require('../replace');

const FOLDER = 'application/vnd.google-apps.folder';
function fakeApi(files) {
  const calls = { mkdir: 0, move: [] };
  return {
    calls,
    files,
    async info(id) {
      const f = files.find((x) => x.id === id);
      if (!f) throw new Error('404');
      return { ...f, isDir: f.mimeType === FOLDER, parents: f.parent ? [f.parent] : [] };
    },
    async children(id, { foldersOnly } = {}) { return files.filter((f) => f.parent === id && (!foldersOnly || f.mimeType === FOLDER)); },
    async mkdir(parent, name) { calls.mkdir++; const f = { id: `dir${calls.mkdir}`.padEnd(20, '_'), name, parent, mimeType: FOLDER }; files.push(f); return f; },
    async move(id, from, to) { const f = files.find((x) => x.id === id); assert.equal(f.parent, from); f.parent = to; calls.move.push(id); },
  };
}
const ROOT = 'root_folder_id_123456';
const img = (name, size, parent = ROOT) => ({ id: `id_${name}`.padEnd(20, '_'), name, size: String(size), mimeType: 'image/jpeg', parent });

test('thay ảnh: biết ảnh nào thay, ảnh nào mới, ảnh cũ nào không còn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snappy-rep-'));
  fs.writeFileSync(path.join(dir, 'IMG_8139.jpg'), 'aaaa');
  fs.writeFileSync(path.join(dir, 'IMG_8140.jpg'), 'bbbbbb');
  fs.writeFileSync(path.join(dir, 'IMG_9000.jpg'), 'cc');
  fs.writeFileSync(path.join(dir, 'ghi-chu.txt'), 'x');
  const api = fakeApi([img('IMG_8139.jpg', 4), img('IMG_8140.jpg', 99), img('IMG_8141.jpg', 5), { id: 'log_file_id_123456789', name: 'log.txt', mimeType: 'text/plain', parent: ROOT }]);
  const p = await previewReplace(api, ROOT, dir);
  assert.deepEqual(p.replace, ['IMG_8139.jpg', 'IMG_8140.jpg']);
  assert.deepEqual(p.added, ['IMG_9000.jpg']);
  assert.deepEqual(p.orphans.map((f) => f.name), ['IMG_8141.jpg'], 'file không phải ảnh (log.txt) không bị đụng');
  assert.equal(p.localCount, 3);

  const r = await moveOrphans(api, ROOT, p.orphans);
  assert.equal(r.moved, 1);
  const old = api.files.find((f) => f.name === OLD_DIR);
  assert.ok(old && old.parent === ROOT);
  assert.equal(api.files.find((f) => f.name === 'IMG_8141.jpg').parent, old.id, 'chuyển, giữ nguyên ID');
  // Lần thay sau dùng lại thư mục "_Bản cũ" có sẵn
  api.files.push(img('IMG_8142.jpg', 1));
  await moveOrphans(api, ROOT, [{ id: img('IMG_8142.jpg').id, name: 'IMG_8142.jpg' }]);
  assert.equal(api.calls.mkdir, 1);
  assert.equal((await moveOrphans(api, ROOT, [])).moved, 0);
});

test('thư mục mới trống thì báo lỗi', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snappy-rep-'));
  await assert.rejects(previewReplace(fakeApi([]), ROOT, dir), /chưa có ảnh/);
});

test('Final: tạo thư mục con Final trong buổi chính, xem trước và dùng lại khi tải lại', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snappy-final-'));
  fs.writeFileSync(path.join(dir, 'DSC_0001.jpg'), 'aaaa');
  fs.writeFileSync(path.join(dir, 'DSC_0002.jpg'), 'bbbb');
  const api = fakeApi([]);

  // Lần đầu: chưa có Final -> preview chưa tạo folder, liệt kê toàn bộ là ảnh thêm mới
  const p1 = await previewFinal(api, ROOT, null, dir);
  assert.equal(p1.exists, false);
  assert.equal(p1.finalFolderId, null);
  assert.deepEqual(p1.added, ['DSC_0001.jpg', 'DSC_0002.jpg']);
  assert.equal(api.calls.mkdir, 0);

  // Chuẩn bị -> tạo thư mục con Final bên trong ROOT
  const created = await ensureFinalFolder(api, ROOT, null);
  assert.equal(created.created, true);
  assert.equal(created.name, FINAL_DIR);
  assert.equal(api.calls.mkdir, 1);

  // Giả lập lần đầu đã up 2 ảnh lên Final, giờ khách chưa ưng DSC_0002, xuất lại DSC_0001 và thêm DSC_0003
  api.files.push(img('DSC_0001.jpg', 4, created.id), img('DSC_0002.jpg', 4, created.id));
  fs.rmSync(path.join(dir, 'DSC_0002.jpg'));
  fs.writeFileSync(path.join(dir, 'DSC_0001.jpg'), 'aaaa_v2');
  fs.writeFileSync(path.join(dir, 'DSC_0003.jpg'), 'cccc');

  const p2 = await previewFinal(api, ROOT, created.id, dir);
  assert.equal(p2.exists, true);
  assert.equal(p2.finalFolderId, created.id);
  assert.deepEqual(p2.replace, ['DSC_0001.jpg']);
  assert.deepEqual(p2.added, ['DSC_0003.jpg']);
  assert.deepEqual(p2.orphans.map((f) => f.name), ['DSC_0002.jpg']);

  // Gọi ensureFinalFolder lần nữa -> dùng lại đúng folder cũ, không tạo thêm
  const reused = await ensureFinalFolder(api, ROOT, null);
  assert.equal(reused.created, false);
  assert.equal(reused.id, created.id);
  assert.equal(api.calls.mkdir, 1);
  assert.ok(await findFinalFolder(api, ROOT, created.id));
});
