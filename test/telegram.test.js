const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Telegram } = require('../telegram');
const { Notifier, fold } = require('../telegram-notify');

const TOKEN = '123456789:AAHfakefakefakefakefakefakefakefake12';

// Telegram giả: ghi lại mọi lệnh gọi, trả lời theo hàm handler
function fakeFetch(handler = () => null) {
  const calls = [];
  let msgId = 100;
  const f = async (url, init) => {
    const method = url.split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ method, body, url });
    const r = await handler(method, body);
    if (r === 'network') throw new TypeError('fetch failed');
    const res = r || { ok: true, result: method === 'sendMessage' ? { message_id: ++msgId } : true };
    return { status: res.ok ? 200 : res.error_code, json: async () => res };
  };
  f.calls = calls;
  return f;
}

const tick = () => new Promise((r) => setImmediate(r));
async function settle(n = 6) { for (let i = 0; i < n; i++) await tick(); }

function makeTg(fetch, extra = {}) {
  const tg = new Telegram({ fetch, apiBase: 'http://fake', ...extra });
  tg.setToken(TOKEN);
  tg.setChat('42');
  return tg;
}

test('mã bot: nhận đúng dạng, từ chối dạng sai', () => {
  assert.ok(Telegram.validToken(TOKEN));
  assert.ok(!Telegram.validToken('abc'));
  assert.ok(!Telegram.validToken('123:short'));
});

test('gửi tin rồi sửa tại chỗ cùng một tin', async () => {
  const f = fakeFetch();
  const tg = makeTg(f);
  tg.send('a', { key: 'p1', silent: true });
  await settle();
  tg.edit('p1', 'b');
  await settle();
  assert.deepStrictEqual(f.calls.map((c) => c.method), ['sendMessage', 'editMessageText']);
  assert.strictEqual(f.calls[0].body.disable_notification, true);
  assert.strictEqual(f.calls[1].body.message_id, 101);
  assert.strictEqual(f.calls[1].body.text, 'b');
});

test('mất mạng: giữ tin, lưu ra file, có mạng lại thì gửi bù kèm giờ xảy ra', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'));
  const queueFile = path.join(dir, 'q.json');
  let online = false;
  let now = new Date(2026, 11, 14, 21, 3).getTime();
  const f = fakeFetch(() => (online ? null : 'network'));
  const tg = makeTg(f, { queueFile, now: () => now });
  tg.send('✅ Xong');
  await settle();
  assert.strictEqual(tg.queue.length, 1);
  assert.match(tg.lastError, /gửi bù/);
  assert.strictEqual(JSON.parse(fs.readFileSync(queueFile, 'utf-8')).length, 1);
  tg.stop();

  // Mở lại app: tin vẫn còn trong hàng đợi
  online = true;
  now += 10 * 60 * 1000;
  const tg2 = makeTg(f, { queueFile, now: () => now });
  assert.strictEqual(tg2.queue.length, 1);
  tg2._kick();
  await settle();
  const sent = f.calls.filter((c) => c.method === 'sendMessage').pop();
  assert.match(sent.body.text, /gửi trễ — sự việc lúc 21:03/);
  assert.strictEqual(tg2.queue.length, 0);
  assert.strictEqual(tg2.lastError, '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Telegram bảo chậm lại (429): chờ đúng số giây Telegram yêu cầu', async () => {
  const f = fakeFetch(() => ({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 7 } }));
  const tg = makeTg(f);
  tg.send('x');
  await settle();
  assert.strictEqual(tg.backoff, 7000);
  assert.strictEqual(tg.queue.length, 1);
  tg.stop();
});

test('lỗi không bao giờ chứa mã bot', async () => {
  const f = fakeFetch(() => ({ ok: false, error_code: 401, description: 'Unauthorized' }));
  const tg = makeTg(f);
  let unauth = false;
  tg.on('unauthorized', () => { unauth = true; });
  await assert.rejects(tg.getMe(), (e) => !String(e.message).includes(TOKEN) && e.code === 401);
  tg.send('x');
  await settle();
  assert.ok(unauth);
  assert.ok(!tg.lastError.includes(TOKEN));
});

test('ghép đôi bằng /start mã, và chỉ nghe lệnh từ đúng chat', async () => {
  const tg = makeTg(fakeFetch());
  tg.setChat(null);
  tg.startPolling = () => {};
  const p = tg.waitForPair('abc123');
  tg._dispatch({ update_id: 1, message: { text: '/start sai', chat: { id: 9, type: 'private' } } });
  tg._dispatch({ update_id: 2, message: { text: '/start@SnappyBot abc123', chat: { id: -55, type: 'group', title: 'Snappy team' } } });
  const chat = await p;
  assert.deepStrictEqual(chat, { id: '-55', type: 'group', title: 'Snappy team' });

  tg.setChat(chat.id);
  const got = [];
  tg.on('command', (c) => got.push(c));
  tg._dispatch({ update_id: 3, message: { text: '/tamdung', chat: { id: 999, type: 'private' } } }); // người lạ
  tg._dispatch({ update_id: 4, message: { text: '/link@SnappyBot Nhung Hoàng', chat: { id: -55, type: 'group' } } });
  tg._dispatch({ update_id: 5, message: { text: '/start abc123', chat: { id: -55, type: 'group' } } }); // mã ghép đôi cũ
  tg._dispatch({ update_id: 6, message: { text: '/tamdung', date: Math.floor(Date.now() / 1000) - 3600, chat: { id: -55, type: 'group' } } }); // lệnh cũ 1 giờ
  assert.strictEqual(got.length, 1);
  assert.deepStrictEqual([got[0].cmd, got[0].bot, got[0].args], ['link', 'SnappyBot', 'Nhung Hoàng']);
});

// ── Notifier ──
function makeNotifier({ prefs = {}, history = [], now = () => Date.now(), deps = {} } = {}) {
  const f = fakeFetch();
  const tg = makeTg(f, { now });
  const state = {};
  const n = new Notifier({
    tg, now,
    prefs: () => prefs,
    deps: { state: () => state, saveState: (p) => Object.assign(state, p), history: () => history, ...deps },
  });
  return { n, tg, f, state };
}
const job = (o = {}) => ({ id: 'job_1', target: 'drive', folderName: 'xxport', linkName: '02/12 Nhung Hoang', linkParentId: 'PARENT1234567', link: 'https://drive.google.com/drive/folders/ABC', startedAt: new Date(Date.now() - 6 * 60000).toISOString(), ...o });
const stats = (o = {}) => ({ phase: 'uploading', total: 312, target: 312, cumulativeUploaded: 100, remaining: 212, failed: 0, etaSec: 240, ...o });

test('upload xong: báo tên khách, số ảnh, nút lấy link và mở Drive', async () => {
  const { n, f } = makeNotifier();
  n.onStart(job());
  n.onStats(stats());
  n.onDone({ total: 312, onDrive: 312, failed: 0, conflicts: 0 });
  await settle(10);
  const sends = f.calls.filter((c) => c.method === 'sendMessage');
  assert.match(sends[0].body.text, /02\/12 Nhung Hoang/); // tin tiến độ
  assert.strictEqual(sends[0].body.disable_notification, true);
  const done = sends[sends.length - 1].body;
  assert.match(done.text, /Xong: 02\/12 Nhung Hoang/);
  assert.match(done.text, /312 ảnh đã lên Drive · 6 phút/);
  const btns = done.reply_markup.inline_keyboard[0];
  assert.deepStrictEqual(btns.map((b) => b.callback_data || b.url), ['link:job_1', 'https://drive.google.com/drive/folders/ABC']);
  // tin tiến độ được sửa thành "đã lên"
  assert.ok(f.calls.some((c) => c.method === 'editMessageText' && /✅ 312\/312/.test(c.body.text)));
});

test('ẩn tên khách: chỉ ghi ngày', () => {
  const { n } = makeNotifier({ prefs: { hideNames: true } });
  assert.strictEqual(n.label(job()), 'Khách 02/12');
});

test('tắt từng loại tin thì không gửi', async () => {
  const { n, f } = makeNotifier({ prefs: { events: { done: false, progress: false } } });
  n.onStart(job());
  n.onStats(stats());
  n.onDone({ total: 312, onDrive: 312, failed: 0 });
  await settle();
  assert.strictEqual(f.calls.length, 0);
});

test('đứng yên 10 phút thì báo một lần, chạy lại thì báo đã chạy lại', async () => {
  let now = Date.now();
  const { n, f } = makeNotifier({ prefs: { events: { progress: false, daily: false } }, now: () => now });
  n.onStart(job());
  n.onStats(stats());
  now += 11 * 60000;
  n.tick();
  n.tick();
  await settle();
  let texts = f.calls.map((c) => c.body.text);
  assert.strictEqual(texts.filter((t) => /đứng yên/.test(t)).length, 1);
  n.onStats(stats({ cumulativeUploaded: 120, remaining: 192 }));
  await settle();
  texts = f.calls.map((c) => c.body.text);
  assert.ok(texts.some((t) => /đã chạy lại/.test(t)));
});

test('tóm tắt cuối ngày: gửi một lần sau giờ hẹn, bỏ qua hôm không có upload', async () => {
  let now = new Date(2026, 11, 14, 21, 59).getTime();
  const history = [job({ startedAt: new Date(2026, 11, 14, 15).toISOString(), total: 312, onDrive: 312, endedAt: 'x' })];
  const { n, f } = makeNotifier({ history, now: () => now });
  n.tick();
  await settle();
  assert.strictEqual(f.calls.length, 0);
  now += 2 * 60000;
  n.tick();
  n.tick();
  await settle();
  assert.strictEqual(f.calls.length, 1);
  assert.match(f.calls[0].body.text, /Hôm nay 14\/12[\s\S]*02\/12 Nhung Hoang — 312\/312/);
  // hôm sau không có buổi nào → không gửi
  now += 24 * 3600000;
  n.tick();
  await settle();
  assert.strictEqual(f.calls.length, 1);
});

test('nhắc đăng nhập lại trước hạn 7 ngày (chỉ khi dùng Client ID riêng), một lần', async () => {
  let now = Date.now();
  const at = now - 6.2 * 24 * 3600000;
  const { n, f } = makeNotifier({ now: () => now, prefs: { events: { daily: false } }, deps: { loginInfo: () => ({ at, own: true }) } });
  n.tick();
  n.tick();
  await settle();
  assert.strictEqual(f.calls.length, 1);
  assert.match(f.calls[0].body.text, /Sắp phải đăng nhập Google lại/);
  const { n: n2, f: f2 } = makeNotifier({ now: () => now, prefs: { events: { daily: false } }, deps: { loginInfo: () => ({ at, own: false }) } });
  n2.tick();
  await settle();
  assert.strictEqual(f2.calls.length, 0);
});

test('Drive sắp đầy: báo một lần, dọn xong thì lần sau lại báo được', async () => {
  const { n, f, state } = makeNotifier();
  const T = 2 * 1024 ** 4;
  n.quota({ used: T * 0.95, total: T });
  n.quota({ used: T * 0.96, total: T });
  await settle();
  assert.strictEqual(f.calls.length, 1);
  assert.match(f.calls[0].body.text, /Drive sắp đầy/);
  n.quota({ used: T * 0.5, total: T });
  assert.strictEqual(state.quotaWarned, false);
});

test('Google đăng xuất: báo, không lặp lại trong 12 giờ', async () => {
  const { n, f } = makeNotifier();
  n.authFailed('Phiên đăng nhập Google đã hết hạn');
  n.authFailed('Phiên đăng nhập Google đã hết hạn');
  await settle();
  assert.strictEqual(f.calls.length, 1);
});

test('/link tìm không dấu, một kết quả thì gửi link luôn', async () => {
  const history = [job(), job({ id: 'job_2', linkName: '05/12 Minh Anh' })];
  const asked = [];
  const { n, f } = makeNotifier({ history, deps: { publicLink: async (id) => { asked.push(id); return { success: true, url: 'https://drive.google.com/drive/folders/PUB?usp=sharing' }; } } });
  await n.onCommand({ cmd: 'link', args: 'nhung hoàng', chatId: '42' });
  assert.deepStrictEqual(asked, ['job_1']);
  assert.match(f.calls.pop().body.text, /PUB\?usp=sharing/);
  await n.onCommand({ cmd: 'link', args: '', chatId: '42' });
  const kb = f.calls.pop().body.reply_markup.inline_keyboard;
  assert.strictEqual(kb.length, 2);
  assert.strictEqual(fold('Đặng Hoàng'), 'dang hoang');
});

test('/tamdung, /tieptuc, nút Chạy tiếp, và khi tắt điều khiển thì từ chối', async () => {
  const calls = [];
  const deps = { pause: () => { calls.push('pause'); return { ok: true }; }, resume: () => { calls.push('resume'); return { ok: true }; } };
  const { n, f } = makeNotifier({ deps });
  await n.onCommand({ cmd: 'tamdung', args: '', chatId: '42' });
  await n.onCommand({ cmd: 'tieptuc', args: '', chatId: '42' });
  await n.onCallback({ id: 'q1', data: 'resume', chatId: '42' });
  assert.deepStrictEqual(calls, ['pause', 'resume', 'resume']);
  assert.ok(f.calls.some((c) => c.method === 'answerCallbackQuery'));

  const off = makeNotifier({ prefs: { commands: false }, deps });
  await off.n.onCommand({ cmd: 'tamdung', args: '', chatId: '42' });
  assert.match(off.f.calls.pop().body.text, /đang tắt/);
  assert.strictEqual(calls.length, 3);
});

test('/trangthai khi rảnh và khi đang chạy', async () => {
  let cur = null;
  const { n, f } = makeNotifier({ deps: { getJob: () => cur, getStats: () => (cur ? stats() : null) } });
  await n.onCommand({ cmd: 'trangthai', args: '', chatId: '42' });
  assert.match(f.calls.pop().body.text, /đang nghỉ/);
  cur = job();
  await n.onCommand({ cmd: 'trangthai', args: '', chatId: '42' });
  assert.match(f.calls.pop().body.text, /Nhung Hoang[\s\S]*100\/312 ảnh \(32%\) · còn khoảng 4 phút/);
});

test('upload bị chặn vì đăng nhập: báo kèm nút Chạy tiếp', async () => {
  const { n, f } = makeNotifier();
  n.onStart(job());
  n.stats = stats();
  n.onBlocked({ reason: 'auth', message: 'Phiên đăng nhập hết hạn' });
  await settle();
  const b = f.calls.pop().body;
  assert.match(b.text, /tạm dừng[\s\S]*Còn 212 ảnh[\s\S]*Kết nối lại/);
  assert.strictEqual(b.reply_markup.inline_keyboard[0][0].callback_data, 'resume');
});
