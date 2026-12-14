// Test tải về bằng một "Google Drive" giả trong bộ nhớ (không gọi mạng)
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const downloads = require('../downloads');
const { DriveApi, monthNames } = require('../drive-api');
const { DriveDownload, PART } = require('../drive-download');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'snappy-dl-'));
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
const FOLDER = 'application/vnd.google-apps.folder';
const id = (n) => `id_${n}`.padEnd(16, '_');
const json = (status, body) => new Response(JSON.stringify(body), { status });
const tooFast = () => json(403, { error: { message: "Quota exceeded for quota metric 'Queries'", errors: [{ reason: 'rateLimitExceeded' }] } });
const noRight = () => json(403, { error: { message: 'The user does not have sufficient permissions', errors: [{ reason: 'insufficientFilePermissions' }] } });
const rc = { call: async (m) => (m === 'config/dump' ? { drive: { token: JSON.stringify({ access_token: 't', expiry: '2099-01-01T00:00:00Z' }) } } : {}) };

/** files: { id: { name, parent, data } | { name, parent, dir: true } | { name, parent, doc: true } } */
function drive(files, hook = () => null) {
  const calls = { media: 0, list: 0, info: 0, ranges: [] };
  const meta = (k) => {
    const f = files[k];
    return { id: k, name: f.name, parents: f.parent ? [f.parent] : [], modifiedTime: '2026-11-03T02:00:00Z', mimeType: f.dir ? FOLDER : f.doc ? 'application/vnd.google-apps.document' : 'image/jpeg', ...(f.data ? { size: String(f.size || f.data.length), md5Checksum: f.md5 || md5(f.data) } : {}) };
  };
  const fetchImpl = async (url, o) => {
    const u = new URL(url);
    const key = u.pathname.split('/files/')[1];
    const kind = !key ? (o.method === 'POST' ? 'mkdir' : 'list') : u.searchParams.get('alt') === 'media' ? 'media' : 'info';
    if (kind !== 'mkdir') calls[kind]++;
    const early = await hook({ kind, key, n: calls[kind], range: o.headers && o.headers.Range, signal: o.signal, data: files[key] && files[key].data });
    if (early) return early;
    if (kind === 'mkdir') { const b = JSON.parse(o.body); const k = id('moi' + Object.keys(files).length); files[k] = { name: b.name, parent: b.parents[0], dir: true }; return json(200, { id: k, name: b.name }); }
    if (kind === 'list') { const p = /'([^']+)' in parents/.exec(u.searchParams.get('q'))[1]; return json(200, { files: Object.keys(files).filter((k) => files[k].parent === p).map(meta) }); }
    if (!files[key]) return json(404, { error: { message: 'File not found', errors: [{ reason: 'notFound' }] } });
    if (kind === 'info') return json(200, meta(key));
    const m = /bytes=(\d+)-(\d*)/.exec((o.headers && o.headers.Range) || '');
    if (!m) return new Response(files[key].data);
    calls.ranges.push(m[0]);
    return new Response(files[key].data.subarray(+m[1], m[2] ? +m[2] + 1 : undefined), { status: 206 });
  };
  return { calls, files, api: new DriveApi(rc, { fetchImpl, baseMs: 2, maxMs: 4, maxTries: 4 }) };
}
function use(d, engine = {}) {
  downloads.init(d.api, () => {}, { retryBaseMs: 10, makeEngine: (a, o) => new DriveDownload(a, { ...o, retryMs: 2, stallMs: 400, maxTries: 4, ...engine }) });
}
const end = async (j) => { for (let i = 0; i < 300; i++) { const x = downloads.list().find((y) => y.id === j.id); if (['done', 'error', 'cancelled'].includes(x.status)) return x; await sleep(20); } throw new Error('treo'); };
const tree = (d, base = d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(path.join(d, e.name), base) : [path.relative(base, path.join(d, e.name))])).sort();
const seen = (d) => tree(d).filter((n) => path.basename(n) !== downloads.MARKER);
const A = Buffer.from('ảnh A '.repeat(500)); const B = Buffer.from('ảnh B '.repeat(700));
const ROOT = id('goc');
const basic = () => ({ [ROOT]: { name: '03/11 An', dir: true }, [id('a')]: { name: '1.jpg', parent: ROOT, data: A }, [id('b')]: { name: '2.jpg', parent: ROOT, data: B } });
const link = (k = ROOT) => `https://drive.google.com/drive/folders/${k}?usp=sharing`;

test('tải thư mục: đủ ảnh, cả thư mục con, trùng tên, tên có dấu "/", bỏ qua Google Docs', async () => {
  const d = tmp();
  const g = drive({ ...basic(), [id('b2')]: { name: '2.jpg', parent: ROOT, data: A }, [id('doc')]: { name: 'Ghi chú', parent: ROOT, doc: true },
    [id('con')]: { name: 'In/ấn', parent: ROOT, dir: true }, [id('c')]: { name: '9.jpg', parent: id('con'), data: B }, [id('rong')]: { name: 'trống', parent: ROOT, dir: true } });
  use(g);
  const j = await end(await downloads.start({ link: link(), destDir: d }));
  assert.equal(j.status, 'done', j.error); assert.match(j.note, /1 tài liệu Google/);
  assert.deepEqual(seen(d), ['03-11 An/1.jpg', '03-11 An/2 (2).jpg', '03-11 An/2.jpg', '03-11 An/In-ấn/9.jpg']);
  assert.ok(fs.existsSync(path.join(d, '03-11 An/trống')));
  assert.ok(fs.readFileSync(path.join(d, '03-11 An/In-ấn/9.jpg')).equals(B));
  assert.equal(fs.statSync(path.join(d, '03-11 An/1.jpg')).mtime.toISOString(), '2026-11-03T02:00:00.000Z');
  assert.equal(j.files, 4); assert.equal(j.totalFiles, 4);
});

test('bị Google từ chối vì gọi quá dày: tự thử lại rồi vẫn đủ', async () => {
  const d = tmp(); const g = drive(basic(), ({ kind, n }) => (kind === 'media' && n <= 5 ? tooFast() : null)); use(g);
  assert.equal((await end(await downloads.start({ link: link(), destDir: d }))).status, 'done');
  assert.deepEqual(seen(d).length, 2);
});

test('đứt mạng giữa chừng: nối tiếp từ chỗ đã có, không tải lại từ đầu', async () => {
  const d = tmp();
  const g = drive({ [id('a')]: { name: '1.jpg', data: A } }, ({ kind, n, data }) => {
    if (kind !== 'media' || n !== 1) return null;
    let sent = false;
    return new Response(new ReadableStream({ pull(c) { if (!sent) { sent = true; c.enqueue(new Uint8Array(data.subarray(0, 1000))); } else c.error(new Error('ECONNRESET')); } }));
  });
  use(g);
  const j = await end(await downloads.start({ link: `https://drive.google.com/file/d/${id('a')}/view`, destDir: d }));
  assert.equal(j.status, 'done', j.error); assert.equal(g.calls.ranges[0], `bytes=1000-${A.length - 1}`);
  assert.ok(fs.readFileSync(path.join(d, '1.jpg')).equals(A));
});

test('mạng đứng im không báo lỗi: tự phát hiện và nối lại', async () => {
  const d = tmp();
  const g = drive({ [id('a')]: { name: '1.jpg', data: A } }, ({ kind, n, data }) => {
    if (kind !== 'media' || n !== 1) return null;
    let sent = false;
    return new Response(new ReadableStream({ pull(c) { if (!sent) { sent = true; c.enqueue(new Uint8Array(data.subarray(0, 500))); } else return new Promise(() => {}); } }));
  });
  use(g);
  assert.equal((await end(await downloads.start({ id: id('a'), destDir: d }))).status, 'done');
  assert.ok(fs.readFileSync(path.join(d, '1.jpg')).equals(A));
});

test('dữ liệu hỏng: tải lại; hỏng mãi thì báo lỗi và không để lại file sai', async () => {
  const bad = (k) => ({ kind, n, data }) => (kind === 'media' && n <= k ? new Response(Buffer.from(data).fill(7)) : null);
  let d = tmp(); let g = drive({ [id('a')]: { name: '1.jpg', data: A } }, bad(1)); use(g);
  assert.equal((await end(await downloads.start({ id: id('a'), destDir: d }))).status, 'done');
  assert.ok(fs.readFileSync(path.join(d, '1.jpg')).equals(A));
  d = tmp(); g = drive({ [id('a')]: { name: '1.jpg', data: A } }, bad(999)); use(g);
  const j = await downloads.start({ id: id('a'), destDir: d });
  for (let i = 0; i < 100 && g.calls.media < 3; i++) await sleep(20);
  downloads.cancel(j.id); await sleep(300);
  assert.deepEqual(tree(d), []);
});

test('không bao giờ ghi đè file có sẵn; tải lại thì bỏ qua ảnh đã đủ', async () => {
  const d = tmp(); fs.writeFileSync(path.join(d, '1.jpg'), 'ảnh riêng của tôi');
  const g = drive(basic()); use(g);
  const one = await end(await downloads.start({ id: id('a'), destDir: d }));
  assert.equal(path.basename(one.destPath), '1 (2).jpg');
  assert.equal(fs.readFileSync(path.join(d, '1.jpg'), 'utf8'), 'ảnh riêng của tôi');

  await end(await downloads.start({ link: link(), destDir: d }));
  const before = g.calls.media;
  const again = await end(await downloads.start({ link: link(), destDir: d }));
  assert.equal(again.status, 'done'); assert.equal(g.calls.media, before); // không tải lại ảnh nào
  fs.unlinkSync(path.join(d, '03-11 An/2.jpg'));
  await end(await downloads.start({ link: link(), destDir: d }));
  assert.equal(g.calls.media, before + 1); // chỉ tải ảnh thiếu
});

test('thư mục trùng tên nhưng không phải của lượt tải này → tạo "(2)"', async () => {
  const d = tmp(); fs.mkdirSync(path.join(d, '03-11 An')); fs.writeFileSync(path.join(d, '03-11 An/của tôi.txt'), 'x');
  use(drive(basic()));
  const j = await end(await downloads.start({ link: link(), destDir: d }));
  assert.equal(path.basename(j.destPath), '03-11 An (2)');
  assert.deepEqual(fs.readdirSync(path.join(d, '03-11 An')), ['của tôi.txt']);
});

test('không có quyền: báo lỗi ngay, không thử đi thử lại', async () => {
  const d = tmp(); const g = drive(basic(), ({ kind }) => (kind === 'media' ? noRight() : null)); use(g);
  const j = await end(await downloads.start({ link: link(), destDir: d }));
  assert.equal(j.status, 'error'); assert.equal(g.calls.media, 2); assert.equal(j.note, '');
});

test('không đủ chỗ: báo lỗi, chưa tải gì', async () => {
  const d = tmp(); const g = drive({ [ROOT]: { name: 'to', dir: true }, [id('a')]: { name: '1.mp4', parent: ROOT, data: A, size: 1e17 } }); use(g);
  const j = await end(await downloads.start({ link: link(), destDir: d }));
  assert.equal(j.status, 'error'); assert.match(j.error, /Không đủ chỗ/); assert.equal(g.calls.media, 0);
});

test('huỷ giữa chừng: dừng hẳn, không để lại file tạm', async () => {
  const d = tmp();
  const g = drive(basic(), ({ kind, signal }) => (kind === 'media' ? new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason))) : null)); use(g);
  const j = await downloads.start({ link: link(), destDir: d });
  for (let i = 0; i < 50 && !g.calls.media; i++) await sleep(20);
  downloads.cancel(j.id);
  assert.equal((await end(j)).status, 'cancelled'); await sleep(200);
  assert.ok(!tree(d).some((n) => n.endsWith(PART))); assert.equal(downloads.activeCount(), 0);
});

test('hết hạn đăng nhập: dừng ngay và nói rõ; kết nối lại rồi bấm Tải tiếp thì xong', async () => {
  const d = tmp(); let broken = true;
  const g = drive(basic(), ({ kind }) => { if (broken && kind === 'media') throw new Error("couldn't fetch token: invalid_grant"); return null; }); use(g);
  const j = await end(await downloads.start({ link: link(), destDir: d }));
  assert.equal(j.status, 'error'); assert.match(j.error, /kết nối lại/i);
  broken = false;
  const k = await end(await downloads.retry(j.id));
  assert.equal(k.status, 'done'); assert.equal(k.destPath, j.destPath); assert.equal(seen(d).length, 2);
});

test('video lớn: chia đoạn, ghép lại đúng từng byte', async () => {
  const d = tmp(); const big = crypto.randomBytes(300000);
  const g = drive({ [id('v')]: { name: 'phim.mp4', data: big } }, ({ kind, n }) => (kind === 'media' && n === 2 ? tooFast() : null)); use(g, { splitOver: 50000, partSize: 40000 });
  const j = await end(await downloads.start({ id: id('v'), destDir: d }));
  assert.equal(j.status, 'done', j.error); assert.equal(g.calls.ranges.length, 8);
  assert.ok(fs.readFileSync(path.join(d, 'phim.mp4')).equals(big));
});

test('file rỗng, tên "..", link sai, tài liệu Google', async () => {
  const d = tmp(); const g = drive({ [id('z')]: { name: '..', data: Buffer.alloc(0), size: 0 }, [id('doc')]: { name: 'Docs', doc: true } });
  g.files[id('z')].data = Buffer.alloc(0); use(g);
  const j = await end(await downloads.start({ id: id('z'), destDir: d }));
  assert.equal(j.status, 'done', j.error); assert.equal(path.dirname(j.destPath), d);
  await assert.rejects(downloads.start({ link: 'https://example.com', destDir: d }), /không hợp lệ/);
  await assert.rejects(downloads.start({ id: id('doc'), destDir: d }), /tài liệu Google/);
  await assert.rejects(downloads.start({ link: link(), destDir: 'abc' }), /Chọn thư mục/);
});

// ─── Thư mục tháng ───────────────────────────
test('đoán tên thư mục tháng theo đúng kiểu người dùng đang đặt', () => {
  const t = (n, y, m) => (monthNames(n, y, m) || [null])[0];
  assert.equal(t('T11', 2026, 12), 'T12'); assert.equal(t('T11', 2027, 1), 'T1'); assert.equal(t('T09', 2026, 10), 'T10'); assert.equal(t('T09', 2027, 1), 'T01');
  assert.equal(t('T11/2026', 2027, 1), 'T1/2027'); assert.equal(t('Tháng 11', 2026, 12), 'Tháng 12'); assert.equal(t('11', 2026, 12), '12');
  for (const n of ['11 An Nhiên', 'Ảnh khách', '2026', '03/11 Bé Na', '']) assert.equal(monthNames(n, 2026, 12), null, n);
});

test('thư mục tháng: tìm thấy, chưa có thì chỉ tạo khi được bảo, sang năm mới', async () => {
  const g = drive({ [id('nam')]: { name: '2026', parent: id('goc2'), dir: true }, [id('goc2')]: { name: 'Snappy Studio', dir: true }, [id('t11')]: { name: 'T11', parent: id('nam'), dir: true }, [id('t10')]: { name: 'T10', parent: id('nam'), dir: true } });
  assert.deepEqual(await g.api.monthFolder(id('t11'), 2026, 10), { found: true, id: id('t10'), name: 'T10', path: '2026 › T10' });
  assert.deepEqual(await g.api.monthFolder(id('t11'), 2026, 12), { found: false, name: 'T12', path: '2026 › T12' });
  const n = Object.keys(g.files).length;
  assert.deepEqual(await g.api.monthFolder(id('t11'), 2027, 1), { found: false, name: 'T1', path: '2027 › T1' });
  assert.equal(Object.keys(g.files).length, n); // chưa tạo gì cả
  const made = await g.api.monthFolder(id('t11'), 2027, 1, { create: true });
  assert.ok(made.found && made.created); assert.equal(made.path, '2027 › T1');
  assert.equal(g.files[g.files[made.id].parent].name, '2027'); assert.equal(g.files[g.files[made.id].parent].parent, id('goc2'));
  assert.equal((await g.api.monthFolder(id('t11'), 2027, 1)).id, made.id); // lần sau tìm thấy, không tạo trùng
});

test('tạm dừng rồi tiếp tục: vẫn đúng lượt, đúng thư mục, chỉ tải phần còn thiếu', async () => {
  const d = tmp(); let hold = true;
  const g = drive(basic(), ({ kind, key, signal }) => (kind === 'media' && key === id('b') && hold ? new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason))) : null)); use(g);
  const j = await downloads.start({ link: link(), destDir: d });
  for (let i = 0; i < 100 && downloads.list().find((x) => x.id === j.id).files < 1; i++) await sleep(20);
  const p = downloads.pause(j.id);
  assert.equal(p.status, 'paused'); assert.equal(downloads.activeCount(), 0);
  await sleep(150);
  assert.equal(downloads.list().find((x) => x.id === j.id).status, 'paused');
  assert.ok(!tree(d).some((n) => n.endsWith(PART)));
  const before = g.calls.media; hold = false;
  const k = await end(await downloads.resume(j.id));
  assert.equal(k.id, j.id); assert.equal(k.status, 'done'); assert.equal(k.destPath, j.destPath);
  assert.equal(g.calls.media - before, 1, 'ảnh 1 đã xong thì không tải lại');
  assert.deepEqual(seen(d), ['03-11 An/1.jpg', '03-11 An/2.jpg'].map((x) => x.split('/').join(path.sep)));
});

test('lịch sử tải về còn sau khi tắt app; lượt đang dở thì tự tải tiếp', async () => {
  const d = tmp(); const store = path.join(tmp(), 'downloads.json'); let hold = false;
  const g = drive(basic(), ({ kind, signal }) => (kind === 'media' && hold ? new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason))) : null));
  downloads.init(g.api, () => {}, { file: store, retryBaseMs: 10, makeEngine: (a, o) => new DriveDownload(a, { ...o, retryMs: 2, stallMs: 400, maxTries: 4 }) });
  const done = await end(await downloads.start({ link: `https://drive.google.com/file/d/${id('a')}/view`, destDir: d }));
  hold = true; const m0 = g.calls.media;
  const j = await downloads.start({ link: link(), destDir: d });
  for (let i = 0; i < 50 && g.calls.media === m0; i++) await sleep(20);
  downloads.shutdown(); // giống ⌘Q
  await sleep(100);
  // Mở lại app
  hold = false;
  downloads.init(g.api, () => {}, { file: store });
  const l = downloads.list();
  assert.equal(l.length, 2);
  assert.equal(l.find((x) => x.id === done.id).status, 'done');
  assert.equal(l.find((x) => x.id === j.id).status, 'paused');
  downloads.resumeInterrupted();
  const k = await end(j);
  assert.equal(k.status, 'done'); assert.equal(seen(d).length, 3);
  downloads.clearFinished();
  downloads.init(g.api, () => {}, { file: store });
  assert.equal(downloads.list().length, 0);
  downloads.init(g.api, () => {}, { file: null });
});

test('lọc ảnh ngay trên link Drive: chỉ tải đúng ảnh khách chọn, chia nhóm, báo mã thiếu', async () => {
  const { DriveFilter } = require('../drive-filter');
  const d = tmp();
  const SUB = id('con');
  const g = drive({
    [ROOT]: { name: 'Anh Khôi 13.12', dir: true },
    [id('p1')]: { name: 'NXT_09191.jpg', parent: ROOT, data: A },
    [id('p2')]: { name: 'NXT_09220.jpg', parent: ROOT, data: B },
    [id('p3')]: { name: 'NXT_09300.jpg', parent: ROOT, data: A },
    [id('r1')]: { name: 'NXT_09191.NEF', parent: ROOT, data: B },
    [SUB]: { name: 'Lễ', dir: true, parent: ROOT },
    [id('p4')]: { name: 'NXT_09500.jpg', parent: SUB, data: B },
  });
  const f = new DriveFilter(g.api, { makeEngine: (a, o) => new DriveDownload(a, { ...o, retryMs: 2, stallMs: 400, maxTries: 4 }) });
  const text = 'Album:\n09191, 09220\nẢnh in:\n9500 09999';
  const pv = await f.preview(link(), text, { kind: 'jpg' });
  assert.equal(pv.folder, 'Anh Khôi 13.12'); assert.equal(pv.total, 4); assert.equal(pv.found, 2); assert.deepEqual(pv.missing.sort(), ['09999', '9500']);
  const listBefore = g.calls.list;
  const pv2 = await f.preview(link(), text, { kind: 'jpg', subfolders: true });
  assert.equal(pv2.found, 3, 'bật thư mục con thì thấy 9500');
  await f.preview(link(), text + '\n09300', { kind: 'jpg', subfolders: true });
  assert.equal(g.calls.list, listBefore + 2, 'gõ thêm mã không phải đọc lại Drive');
  const progress = [];
  const r = await f.run(link(), text, { kind: 'jpg', subfolders: true, destDir: d }, (x) => progress.push(x.phase));
  assert.equal(r.copied, 3); assert.equal(g.calls.media, 3, 'không tải ảnh không ai chọn');
  assert.equal(path.basename(r.outDir), 'Anh Khôi 13.12 - Lọc');
  assert.deepEqual(tree(r.outDir).filter((n) => !n.startsWith('log_')), ['Album/NXT_09191.jpg', 'Album/NXT_09220.jpg', 'Ảnh in/NXT_09500.jpg'].map((x) => x.split('/').join(path.sep)));
  assert.deepEqual(fs.readFileSync(path.join(r.outDir, 'Album', 'NXT_09191.jpg')), A);
  assert.match(fs.readFileSync(r.logPath, 'utf-8'), /Không tìm thấy: 09999/);
  assert.ok(progress.includes('listing'));
  // Lọc lần nữa → thư mục mới, không đè
  const r2 = await f.run(link(), '09300', { kind: 'all', destDir: d });
  assert.equal(path.basename(r2.outDir), 'Anh Khôi 13.12 - Lọc 2');
  // RAW
  const r3 = await f.preview(link(), '09191', { kind: 'raw' });
  assert.deepEqual(r3.groups[0].codes[0].files.map((x) => x.name), ['NXT_09191.NEF']);
});

test('lọc trên Drive: link file, link sai, không có quyền', async () => {
  const { DriveFilter } = require('../drive-filter');
  const g = drive(basic());
  const f = new DriveFilter(g.api);
  await assert.rejects(f.preview(`https://drive.google.com/file/d/${id('a')}/view`, '1234'), /link một file/);
  await assert.rejects(f.preview('https://example.com/abc', '1234'), /không hợp lệ/);
  await assert.rejects(f.preview(link(id('khongco')), '1234'), /chia sẻ|link sai/);
  await assert.rejects(f.run(link(), '1234', { destDir: '/khong/co/dau' }), /nơi lưu/);
});
