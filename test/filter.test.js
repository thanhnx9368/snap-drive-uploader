// Test lọc ảnh khách chọn (thư mục tạm trên máy)
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseCodes, preview, run } = require('../photo-filter');

const codes = (t) => parseCodes(t).groups.map((g) => [g.name, g.codes]);
function folder(names) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'snappy-loc-'));
  for (const n of names) { fs.mkdirSync(path.dirname(path.join(d, n)), { recursive: true }); fs.writeFileSync(path.join(d, n), n); }
  return d;
}

test('đọc mã: mỗi dòng một mã, cách nhau dấu phẩy, lẫn chữ của khách', () => {
  assert.deepEqual(codes('09191\n09220\n09261'), [['', ['09191', '09220', '09261']]]);
  assert.deepEqual(codes('08863, 08893,08917 ; 08953'), [['', ['08863', '08893', '08917', '08953']]]);
  assert.deepEqual(codes('Em chọn ảnh ngày 02/12/2026 lúc 9h30 ạ, sđt 0912345678\n1. NXT09191.jpg\n2) IMG_9220\n9261 in 20x30 x2\n09191'),
    [['', ['09191', '9220', '9261']]]);
  assert.deepEqual(parseCodes('09191\n9191').dupes, ['9191']);
  assert.equal(parseCodes('chưa có gì').codes.length, 0);
});

test('đọc mã: tên nhóm có dấu hai chấm → thư mục con; kiểu cũ nhiều dòng nhiều mã → Nhóm 1, 2', () => {
  assert.deepEqual(codes('Album:\n09191\n09220\n\nẢnh in 13x18:\n09261, 09280'), [['Album', ['09191', '09220']], ['Ảnh in 13x18', ['09261', '09280']]]);
  assert.deepEqual(codes('Album: 09191, 09220\nIn: 09261'), [['Album', ['09191', '09220']], ['In', ['09261']]]);
  assert.deepEqual(codes('08863, 08893\n09036, 09064'), [['Nhóm 1', ['08863', '08893']], ['Nhóm 2', ['09036', '09064']]]);
});

test('mặc định chỉ lấy JPG ở ngay thư mục đã chọn, không vào thư mục con', () => {
  const d = folder(['NXT08863.jpg', 'NXT08863.NEF', 'con/NXT08863.jpg']);
  assert.deepEqual(preview(d, '08863').groups[0].codes[0].files.map((f) => f.rel), ['NXT08863.jpg']);
  assert.deepEqual(preview(d, '08863', { subfolders: true }).groups[0].codes[0].files.map((f) => f.rel).sort(), ['NXT08863.jpg', 'con/NXT08863.jpg']);
});

test('tìm ảnh: đúng mã (không lấy nhầm 08860 khi tìm 0886), bỏ số 0 đầu, lấy cả RAW + xmp, bỏ thư mục Lọc cũ', () => {
  const d = folder(['NXT08860.jpg', 'NXT08863.jpg', 'NXT08863-Edit.jpg', 'raw/NXT08863.NEF', 'raw/NXT08863.xmp', 'Lọc/NXT08893.jpg', 'NXT08893.jpg', 'ghi chú 08863.txt', '.NXT08863.jpg']);
  const p = preview(d, '0886\n8863\n08893\n09999', { kind: 'all', subfolders: true });
  const files = Object.fromEntries(p.groups[0].codes.map((c) => [c.code, c.files.map((f) => f.rel).sort()]));
  assert.deepEqual(files['0886'], []);
  assert.deepEqual(files['8863'], ['NXT08863-Edit.jpg', 'NXT08863.jpg', 'raw/NXT08863.NEF', 'raw/NXT08863.xmp']);
  assert.deepEqual(files['08893'], ['NXT08893.jpg']);
  assert.deepEqual(p.missing, ['0886', '09999']);
  assert.deepEqual(preview(d, '8863', { kind: 'jpg', subfolders: true }).groups[0].codes[0].files.map((f) => f.name).sort(), ['NXT08863-Edit.jpg', 'NXT08863.jpg']);
  assert.deepEqual(preview(d, '8863', { kind: 'raw', subfolders: true }).groups[0].codes[0].files.map((f) => f.name).sort(), ['NXT08863.NEF', 'NXT08863.xmp']);
});

test('chép: vào thư mục Lọc, có log, ảnh gốc giữ nguyên; lần sau ra "Lọc 2"; nhóm thành thư mục con', async () => {
  const d = folder(['NXT09191.jpg', 'NXT09220.jpg', 'NXT09261.jpg', 'Lọc/cũ.jpg']);
  const r = await run(d, '09191\n09220\n09437');
  assert.equal(r.outDir, path.join(d, 'Lọc 2')); assert.equal(r.copied, 2);
  assert.deepEqual(fs.readdirSync(r.outDir).filter((n) => n.endsWith('.jpg')).sort(), ['NXT09191.jpg', 'NXT09220.jpg']);
  assert.equal(fs.readFileSync(path.join(r.outDir, 'NXT09191.jpg'), 'utf8'), 'NXT09191.jpg');
  assert.ok(fs.existsSync(path.join(d, 'NXT09191.jpg')));
  const log = fs.readFileSync(r.logPath, 'utf8');
  assert.match(log, /✅ 09191: NXT09191.jpg/); assert.match(log, /Thiếu 1\/3 mã: 09437/);

  const g = await run(d, 'Album:\n09191\nẢnh in:\n09191, 09261', { outName: 'Khách chọn' });
  assert.equal(g.outDir, path.join(d, 'Khách chọn'));
  assert.deepEqual(fs.readdirSync(path.join(g.outDir, 'Ảnh in')).sort(), ['NXT09191.jpg', 'NXT09261.jpg']);
  assert.deepEqual(fs.readdirSync(path.join(g.outDir, 'Album')), ['NXT09191.jpg']);
  await assert.rejects(run(d, 'không có mã'), /Không thấy mã/);
});

test('tự chọn ảnh: chép đúng ảnh đã chọn, RAW kèm .xmp, không nhận file ngoài thư mục', async () => {
  const { listPhotos, runFiles } = require('../photo-filter');
  const d = folder(['A.jpg', 'B.jpg', 'NXT1.NEF', 'NXT1.xmp', 'con/C.jpg', 'Lọc/D.jpg']);
  assert.deepEqual(listPhotos(d).map((f) => f.rel), ['A.jpg', 'B.jpg']); // ảnh không có số cũng hiện để chọn
  assert.deepEqual(listPhotos(d, { kind: 'raw' }).map((f) => f.rel), ['NXT1.NEF']); // .xmp không hiện ra lưới
  const r = await runFiles(d, [path.join(d, 'B.jpg'), path.join(d, 'NXT1.NEF'), '/etc/hosts', path.join(d, '../x.jpg')], { outName: 'Đăng Facebook' });
  assert.equal(r.outDir, path.join(d, 'Đăng Facebook')); assert.equal(r.total, 2);
  assert.deepEqual(fs.readdirSync(r.outDir).filter((n) => !n.startsWith('log_')).sort(), ['B.jpg', 'NXT1.NEF', 'NXT1.xmp']);
  await assert.rejects(runFiles(d, ['/etc/hosts']), /Chưa chọn/);
});

test('thu nhỏ để đăng Facebook: cạnh dài còn 2048px, ảnh gốc giữ nguyên', { skip: process.platform !== 'darwin' }, async () => {
  const { runFiles } = require('../photo-filter');
  const { execFileSync } = require('child_process');
  const d = folder([]);
  // Ảnh BMP 3000x40 → JPG bằng công cụ sẵn của macOS
  const w = 3000; const h = 40; const row = Math.ceil((w * 3) / 4) * 4; const b = Buffer.alloc(54 + row * h); b.fill(0x80, 54);
  b.write('BM'); b.writeUInt32LE(b.length, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14); b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28); b.writeUInt32LE(row * h, 34);
  fs.writeFileSync(path.join(d, 'x.bmp'), b);
  execFileSync('sips', ['-s', 'format', 'jpeg', path.join(d, 'x.bmp'), '--out', path.join(d, 'NXT09191.jpg')], { stdio: 'ignore' });
  const r = await runFiles(d, [path.join(d, 'NXT09191.jpg')], { resize: true });
  const dims = (p) => execFileSync('sips', ['-g', 'pixelWidth', p], { encoding: 'utf8' }).match(/pixelWidth: (\d+)/)[1];
  assert.equal(dims(path.join(r.outDir, 'NXT09191.jpg')), '2048');
  assert.equal(dims(path.join(d, 'NXT09191.jpg')), '3000');
});
