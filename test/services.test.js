// Test đăng nhập, Drive API và tiến trình rclone nền bằng đối tượng giả (không gọi mạng)
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DriveApi } = require('../drive-api');
const { RcloneAuth, parseIni, setIni } = require('../rclone-auth');
const { RcloneRC, friendly, isRateLimit, isQuota, isAuth } = require('../rclone-rc');
const { spawn } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'snappy-test-'));
const ID = 'abcdefghijklmnop';
const RATE = "googleapi: Error 403: Quota exceeded for quota metric 'Queries'\n, rateLimitExceeded";

const fakeRc = (expiry = '2099-01-01T00:00:00Z') => ({ calls: [], async call(m) { this.calls.push(m); return m === 'config/dump' ? { drive: { token: JSON.stringify({ access_token: 'tok' + this.calls.filter((x) => x === 'operations/about').length, expiry }) } } : {}; } });
const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
test('Drive API: xoá đúng theo ID, chỉ chuyển vào thùng rác', async () => {
  const seen = [];
  await new DriveApi(fakeRc(), { fetchImpl: async (u, o) => { seen.push([o.method, u, o.body]); return reply(200, { id: ID }); } }).trash(ID);
  assert.equal(seen.length, 1); assert.equal(seen[0][0], 'PATCH');
  assert.ok(seen[0][1].startsWith(`https://www.googleapis.com/drive/v3/files/${ID}?`));
  assert.deepEqual(JSON.parse(seen[0][2]), { trashed: true });
  await assert.rejects(new DriveApi(fakeRc(), { fetchImpl: async () => assert.fail('không được gọi') }).trash(''), /Thiếu ID/);
});
test('Drive API: link công khai, thử lại khi 403 tốc độ, làm mới token khi 401', async () => {
  let n = 0; const rc = fakeRc();
  const api = new DriveApi(rc, { baseMs: 5, fetchImpl: async (u, o) => {
    n++;
    if (n === 1) return reply(401, {});
    if (n === 2) return reply(403, { error: { message: 'x', errors: [{ reason: 'userRateLimitExceeded' }] } });
    if (o.method === 'POST') { assert.deepEqual(JSON.parse(o.body), { role: 'reader', type: 'anyone' }); return reply(200, {}); }
    return reply(200, { webViewLink: 'https://drive.google.com/x' });
  } });
  assert.equal(await api.publicLink(ID), 'https://drive.google.com/x');
  assert.ok(rc.calls.includes('operations/about'));
  await assert.rejects(new DriveApi(fakeRc(), { fetchImpl: async () => reply(403, { error: { message: 'Không có quyền', errors: [{ reason: 'insufficientFilePermissions' }] } }) }).trash(ID), /Không có quyền/);
});

test('sửa rclone.conf: chỉ đụng đúng mục cần sửa', () => {
  const src = '# ghi chú\n[drive]\ntype = drive\ntoken = {"a":"b=c"}\n\n[khac]\ntoken = giữ\n';
  const out = setIni(src, 'drive', { token: null, client_id: 'X' });
  assert.equal(out, '# ghi chú\n[drive]\ntype = drive\nclient_id = X\n\n[khac]\ntoken = giữ\n');
  assert.equal(parseIni(src).drive.token, '{"a":"b=c"}');
  assert.deepEqual(parseIni(setIni(out, 'moi', { type: 'x' })).moi, { type: 'x' });
});

function authEnv(mode) {
  const d = tmp(); const conf = path.join(d, 'rclone.conf'); const bin = path.join(d, 'rclone');
  fs.writeFileSync(conf, '[drive]\ntype = drive\nteam_drive = T\ntoken = {"refresh_token":"CU"}\n[khac]\ntype = x\n', { mode: 0o600 });
  fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = config ]; then echo "Configuration file is stored at:"; echo "${conf}"; exit 0; fi\n` +
    (mode === 'ok' ? 'printf \'\\n[drive]\\ntoken = {"refresh_token":"MOI"}\\n\' >> "$2"\n' : mode === 'wait' ? 'exec sleep 30\n' : 'echo "access denied" >&2\nexit 1\n'), { mode: 0o755 });
  return { conf, a: new RcloneAuth({ bin, timeoutMs: 5000 }) };
}
test('đăng nhập thành công: thay token, giữ mục khác, file vẫn 0600', async () => {
  const { conf, a } = authEnv('ok');
  // stub ghi thêm một mục [drive] thứ hai → parseIni gộp lại
  assert.deepEqual(await a.login('drive', { client_id: 'C', team_drive: null }), { success: true });
  const c = parseIni(fs.readFileSync(conf, 'utf8'));
  assert.equal(c.drive.token, '{"refresh_token":"MOI"}'); assert.equal(c.drive.client_id, 'C');
  assert.equal(c.drive.team_drive, undefined); assert.equal(c.khac.type, 'x');
  assert.equal(fs.statSync(conf).mode & 0o777, 0o600);
});
test('đăng nhập thất bại hoặc bị huỷ: kết nối cũ giữ nguyên', async () => {
  for (const mode of ['fail', 'wait']) {
    const { conf, a } = authEnv(mode); const before = fs.readFileSync(conf, 'utf8');
    const p = a.login('drive', { client_id: 'C' });
    if (mode === 'wait') { await sleep(400); a.cancel(); }
    assert.equal((await p).success, false);
    assert.equal(fs.readFileSync(conf, 'utf8'), before); assert.equal(a.busy, false);
  }
});
test('phân loại lỗi Google', () => {
  assert.ok(isAuth(new Error('oauth2: "disabled_client" "The OAuth client was disabled."'))); assert.match(friendly(new Error('deleted_client')), /Client ID riêng/);
  assert.match(friendly(new Error('Error 403: Google Drive API has not been used in project 1 before or it is disabled., accessNotConfigured')), /bước 2/);
  assert.ok(isRateLimit(new Error(RATE))); assert.ok(!isQuota(new Error(RATE)));
  assert.ok(isQuota(new Error('403: uploadLimitExceeded'))); assert.ok(!friendly(new Error(RATE)).startsWith(','));
});

test('lần trước app bị tắt đột ngột: tắt rclone còn sót, không đụng tiến trình khác', async () => {
  const d = tmp(); const pidFile = path.join(d, 'rclone.pid');
  const bin = path.join(d, 'rclone'); fs.writeFileSync(bin, '#!/bin/sh\nwhile :; do sleep 1; done\n', { mode: 0o755 });
  const gone = (p) => new Promise((ok) => { const t = setTimeout(() => ok(false), 1500); p.once('exit', () => { clearTimeout(t); ok(true); }); });
  const left = spawn(bin, ['rcd', '--rc-addr=127.0.0.1:1']); const other = spawn('sleep', ['20']);
  await sleep(200);
  fs.writeFileSync(pidFile, String(left.pid)); new RcloneRC({ pidFile })._killStale();
  assert.equal(await gone(left), true); assert.ok(!fs.existsSync(pidFile));
  fs.writeFileSync(pidFile, String(other.pid)); new RcloneRC({ pidFile })._killStale();
  assert.equal(await gone(other), false); other.kill();
});
