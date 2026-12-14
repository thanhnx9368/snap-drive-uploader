// Test engine upload bằng rclone thật, "nơi lưu" là thư mục tạm trên máy (không đụng Google Drive)
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Uploader, UploadLog, LOG_JSON } = require('../uploader');
const { RcloneRC } = require('../rclone-rc');

let root;
let rc;
const live = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => {
  const t = Date.now();
  while (Date.now() - t < ms) { if (fn()) return true; await sleep(50); }
  return false;
};
const dir = (n) => { const p = path.join(root, /^[A-Z]/.test(n) ? 'dst' : 'src', n); fs.mkdirSync(p, { recursive: true }); return p; };
const put = (d, n, c) => { const p = path.join(d, n); fs.writeFileSync(p, c); const t = Date.now() / 1000 - 120; fs.utimesSync(p, t, t); };
const read = (d, n) => { try { return fs.readFileSync(path.join(d, n), 'utf8'); } catch { return null; } };
function make(src, dst, o = {}) {
  const u = new Uploader({ folderPath: src, dstFs: dst, rc, target: 'drive', folderId: 'ID_' + path.basename(dst), scanIntervalMs: 150, stableMs: 400, doneIdleMs: 700, ...o });
  u.logs = []; u.dones = [];
  u.on('log', (m) => u.logs.push(m));
  u.on('done', (s) => u.dones.push(s));
  live.push(u);
  return u;
}
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'snappy-test-'));
  rc = new RcloneRC({ env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH}`, RCLONE_CONFIG: path.join(root, 'none.conf') }, flags: ['--retries=1'] });
});
after(() => { live.forEach((u) => u.cancel()); rc.stop(); fs.rmSync(root, { recursive: true, force: true }); });

test('upload đủ, bỏ qua file rác; bù file thiếu; thay ảnh export lại; tạm dừng', async () => {
  const s = dir('a'); const d = dir('A');
  for (let i = 0; i < 20; i++) put(s, `I${i}.jpg`, `x${i}`);
  put(s, 'a [1]{x}.jpg', 'lạ'); put(s, 'I1.xmp', 'rác'); put(s, 'x.tmp', 'rác');
  const u = make(s, d); u.start();
  assert.ok(await until(() => u.dones.length));
  assert.equal(fs.readdirSync(d).length, 21);
  fs.unlinkSync(path.join(d, 'I3.jpg')); u.forceCheck();
  assert.ok(await until(() => read(d, 'I3.jpg')));
  fs.writeFileSync(path.join(s, 'I4.jpg'), 'đã sửa');
  assert.ok(await until(() => read(d, 'I4.jpg') === 'đã sửa'));
  u.pause(); put(s, 'P.jpg', 'p'); await sleep(900);
  assert.equal(read(d, 'P.jpg'), null);
  u.resume();
  assert.ok(await until(() => read(d, 'P.jpg')));
});

test('đổi nơi lưu: không báo nhầm "đã lên" ở nơi mới', async () => {
  const s = dir('b'); const d1 = dir('B1'); const d2 = dir('B2');
  put(s, '1.jpg', '1'); put(s, '2.jpg', '2');
  let u = make(s, d1); u.start(); assert.ok(await until(() => u.dones.length)); u.cancel();
  assert.deepEqual(UploadLog.listWithStatus(s, '', 'drive:ID_B1').map((f) => f.status), ['done', 'done']);
  assert.deepEqual(UploadLog.listWithStatus(s, '', 'drive:ID_B2').map((f) => f.status), ['pending', 'pending']);
  assert.deepEqual(UploadLog.listWithStatus(s, '', null).map((f) => f.status), ['pending', 'pending']);
  u = make(s, d2); u.start();
  assert.ok(await until(() => fs.readdirSync(d2).length === 2, 3000));
  u.cancel();
  assert.deepEqual(UploadLog.listWithStatus(s, '', 'drive:ID_B1').map((f) => f.status), ['done', 'done']);
});

test('log định dạng cũ: giữ lại danh sách đã upload, không up lại', async () => {
  const s = dir('c'); const d = dir('C'); put(s, '1.jpg', '1');
  fs.writeFileSync(path.join(s, LOG_JSON), JSON.stringify({ version: 2, uploadedFiles: { '1.jpg': { size: 1 } }, sessions: [
    { id: 'x', startTime: 't', driveFolderId: 'ID_C', filesUploaded: 1 }, { id: 'y', startTime: 't', target: 'photos', driveFolderId: null, filesUploaded: 0 }] }));
  assert.equal(UploadLog.listWithStatus(s, '', 'drive:ID_C')[0].status, 'done');
  assert.equal(UploadLog.listWithStatus(s, '', 'drive:KHAC')[0].status, 'pending');
  put(d, '1.jpg', '1');
  const u = make(s, d); u.start(); assert.ok(await until(() => u.dones.length));
  assert.equal(u.sessionUploaded, 0);
});

test('nhớ thư mục khách theo thư mục tháng + tên', () => {
  const s = dir('meta'); const l = new UploadLog(s, 'drive:XYZ', { parentId: 'P', name: '13/11 An' }); l.flush();
  assert.equal(UploadLog.findDest(s, 'P', '13/11 An'), 'drive:XYZ');
  assert.equal(UploadLog.findDest(s, 'P', 'khác'), null);
});

test('trùng tên khác nội dung: không đè, hiện "conflict", không tính là đã lên', async () => {
  const s = dir('e'); const d = dir('E'); put(s, 'c.jpg', 'mine'); put(d, 'c.jpg', 'someone else');
  const u = make(s, d); u.start(); assert.ok(await until(() => u.dones.length));
  assert.equal(read(d, 'c.jpg'), 'someone else');
  assert.equal(u.getFileList()[0].status, 'conflict');
  assert.equal(u.getStats().cumulativeUploaded, 0);
  fs.unlinkSync(path.join(d, 'c.jpg')); u.forceCheck(); // khách tự xoá bản cũ rồi bấm Kiểm tra
  assert.ok(await until(() => read(d, 'c.jpg') === 'mine'));
});

test('folder trống / chưa đủ số dự kiến thì chưa báo xong; đủ thì báo', async () => {
  const s = dir('f'); const d = dir('F');
  const u = make(s, d, { expectedTotal: 2 }); u.start(); await sleep(1500);
  assert.equal(u.dones.length, 0);
  put(s, '1.jpg', '1'); await sleep(2500);
  assert.equal(u.dones.length, 0);
  assert.equal(u.getStats().cumulativeUploaded, 1);
  put(s, '2.jpg', '2');
  assert.ok(await until(() => u.dones.length, 6000));
});

test('thiếu số dự kiến quá lâu thì vẫn báo xong', async () => {
  const s = dir('f2'); put(s, '1.jpg', '1');
  const u = make(s, dir('F2'), { expectedTotal: 9, shortIdleMs: 2000 }); u.start();
  assert.ok(await until(() => u.dones.length, 8000));
});

test('ảnh đang chờ thử lại bị xoá ở máy: vẫn báo xong', async () => {
  const s = dir('g'); const d = dir('G'); put(s, 'x.jpg', 'x'); put(s, 'y.jpg', 'y');
  const u = make(s, d); u.rc = { call: async () => { throw new Error('lỗi mạng'); }, stopJob() {} };
  u.start(); assert.ok(await until(() => u.retryAt.size === 2));
  fs.unlinkSync(path.join(s, 'x.jpg')); u.rc = rc; u.retryAt.set('y.jpg', 0);
  assert.ok(await until(() => u.dones.length, 8000));
});

test('Google giới hạn tốc độ: giảm luồng, không tính là lỗi, rồi tự xong', async () => {
  const s = dir('h'); put(s, '1.jpg', '1'); let n = 0;
  const fake = { stopJob() {}, call: async () => ({ list: n >= 2 ? [{ Name: '1.jpg', Size: 1 }] : [] }),
    runJob: async () => { if (++n < 2) throw new Error("googleapi: Error 403: Quota exceeded for quota metric 'Queries'\n, rateLimitExceeded"); } };
  const u = make(s, dir('H'), { rc: fake, concurrency: 8 }); u.start();
  assert.ok(await until(() => u.rateHits.size));
  assert.equal(u.limit, 4); assert.equal(u.paused, false); assert.equal(u.attempts.size, 0);
  u.retryAt.set('1.jpg', 0); u.cooldownUntil = 0;
  assert.ok(await until(() => u.dones.length, 6000));
});

test('hết hạn mức thật hoặc chưa đăng nhập: tạm dừng, không thử lại hàng trăm lần', async () => {
  for (const [i, msg, reason] of [[1, 'googleapi: 403 uploadLimitExceeded', 'quota'], [2, 'failed to configure google photos: empty token found', 'auth']]) {
    const s = dir('q' + i); for (let k = 0; k < 10; k++) put(s, `${k}.jpg`, 'x'); let why = [];
    const u = make(s, dir('Q' + i), { rc: { stopJob() {}, call: async () => { throw new Error(msg); } } });
    u.on('blocked', (b) => why.push(b.reason)); u.start();
    assert.ok(await until(() => u.paused)); await sleep(500);
    assert.deepEqual(why, [reason]);
  }
});

test('nơi lưu không bao giờ hiện file: báo lỗi sau vài vòng, không lặp vô hạn', async () => {
  const s = dir('v'); put(s, '1.jpg', '1'); let copies = 0;
  const u = make(s, dir('V'), { rc: { stopJob() {}, call: async () => ({ list: [] }), runJob: async () => { copies++; } } });
  u.start(); assert.ok(await until(() => u.dones.length, 15000));
  assert.equal(u.dones[0].failed, 1); assert.equal(copies, 4);
});

test('hỏi tiến độ bị chậm: KHÔNG gửi lại ảnh (không tạo file trùng)', async () => {
  const s = dir('k'); put(s, 't.jpg', 't'); let copies = 0; let polls = 0;
  const slow = new RcloneRC(); slow.child = { kill() {} }; slow.ready = Promise.resolve();
  slow._post = async (m) => {
    if (m === 'operations/copyfile') { copies++; return { jobid: 1 }; }
    if (m === 'job/status') { if (++polls <= 2) throw new Error('The operation was aborted due to timeout'); return { finished: true, success: true }; }
    return { list: copies ? [{ Name: 't.jpg', Size: 1 }] : [] };
  };
  const u = make(s, dir('K'), { rc: slow }); u.start();
  assert.ok(await until(() => u.dones.length, 10000));
  assert.equal(copies, 1);
});

test('rclone bị tắt đột ngột: tự phục hồi', async () => {
  const s = dir('m'); const d = dir('M'); put(s, 'r.jpg', 'r');
  await rc.start(); process.kill(rc.child.pid, 'SIGKILL'); await sleep(300);
  const u = make(s, d); u.start();
  assert.ok(await until(() => read(d, 'r.jpg'), 12000));
});

test('Google Photos: chỉ gửi ảnh/video; ảnh sửa lại báo trùng chứ không im lặng bỏ qua', async () => {
  const s = dir('p'); put(s, '1.jpg', '1'); put(s, 'note.txt', 'x'); const up = new Set();
  const fake = { stopJob() {}, call: async () => ({ list: [...up].map((Name) => ({ Name, Size: -1 })) }), runJob: async (_, p) => { up.add(p.srcRemote); } };
  const u = make(s, dir('P'), { rc: fake, target: 'photos', albumName: 'An', canReplace: false }); u.start();
  assert.ok(await until(() => u.dones.length)); assert.deepEqual([...up], ['1.jpg']);
  fs.writeFileSync(path.join(s, '1.jpg'), 'bản sửa');
  assert.ok(await until(() => u.getFileList()[0].status === 'conflict', 5000));
});
