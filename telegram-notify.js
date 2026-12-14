// Quyết định gửi tin gì, lúc nào; và trả lời lệnh từ điện thoại.
// Mọi thứ của app (upload, lịch sử, Drive) được truyền vào qua deps để test được.
const { esc, hhmm } = require('./telegram');

const MIN = 60 * 1000;
const STALL_MS = 10 * MIN;
const PROGRESS_EVERY_MS = 60 * 1000;
const DONE_MERGE_MS = 10 * MIN;
const AUTH_REPEAT_MS = 12 * 60 * MIN;
const LOGIN_WARN_MS = 6 * 24 * 60 * MIN; // Client ID ở chế độ Testing: Google bắt đăng nhập lại sau 7 ngày

const DEFAULT_PREFS = {
  events: { done: true, error: true, auth: true, progress: true, quota: true, daily: true, filter: false },
  dailyAt: '22:00',
  hideNames: false,
  commands: true,
};

const pad = (n) => String(n).padStart(2, '0');
const num = (n) => Number(n || 0).toLocaleString('vi-VN');
const ddmm = (d) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();

function fmtBytes(b) {
  if (!(b > 0)) return '0 GB';
  const gb = b / 1024 ** 3;
  return gb >= 1000 ? `${(gb / 1024).toFixed(2).replace('.', ',')} TB` : `${gb.toFixed(gb >= 100 ? 0 : 1).replace('.', ',')} GB`;
}

function fmtDur(ms) {
  const m = Math.max(1, Math.round(ms / MIN));
  if (m < 60) return `${m} phút`;
  const h = Math.floor(m / 60);
  return `${h} giờ${m % 60 ? ` ${m % 60} phút` : ''}`;
}

function mergePrefs(p = {}) {
  return { ...DEFAULT_PREFS, ...p, events: { ...DEFAULT_PREFS.events, ...(p.events || {}) } };
}

function realName(job) {
  if (!job) return 'Buổi upload';
  return job.target === 'photos' ? job.albumName || job.folderName : job.linkName || job.driveName || job.folderName || 'Buổi upload';
}

class Notifier {
  constructor({ tg, prefs = () => ({}), deps = {}, now = () => Date.now() }) {
    this.tg = tg;
    this.getPrefs = prefs;
    this.deps = deps;
    this.now = now;
    this.job = null;
    this.s = {};
    tg.on('command', (c) => this.onCommand(c).catch(() => {}));
    tg.on('callback', (c) => this.onCallback(c).catch(() => {}));
  }

  get prefs() { return mergePrefs(this.getPrefs() || {}); }
  on(ev) { return this.tg.ready && this.prefs.events[ev] !== false; }
  state() { return (this.deps.state && this.deps.state()) || {}; }
  saveState(patch) { if (this.deps.saveState) this.deps.saveState(patch); }

  label(job) {
    const name = realName(job);
    if (!this.prefs.hideNames) return name;
    const m = String(name).match(/^\s*(\d{1,2})[/.\-:](\d{1,2})/);
    if (m) return `Khách ${pad(m[1])}/${pad(m[2])}`;
    return job && job.startedAt ? `Khách ${ddmm(new Date(job.startedAt))} lúc ${hhmm(new Date(job.startedAt))}` : 'Khách';
  }

  where(job) { return job && job.target === 'photos' ? 'Google Photos' : 'Drive'; }

  linkButtons(job) {
    if (!job) return null;
    const row = [];
    if (job.target !== 'photos') {
      if (job.publicLink) row.push({ text: '🔗 Link gửi khách', url: job.publicLink });
      else if (job.linkParentId && this.prefs.commands) row.push({ text: '🔗 Lấy link gửi khách', data: `link:${job.id}` });
    }
    if (job.link) row.push({ text: job.target === 'photos' ? 'Mở Google Photos' : 'Mở trên Drive', url: job.link });
    return row.length ? [row] : null;
  }

  // ── Sự kiện upload ──
  onStart(job) {
    this._clearTimer();
    this.job = job;
    this.s = { progressKey: `p:${job.id}`, lastEdit: 0, lastText: '', lastCount: -1, lastProgressAt: this.now(), stalled: false, doneKey: null, doneAt: 0 };
  }

  onBytes(bytes) {
    if (bytes !== this.s.lastBytes) { this.s.lastBytes = bytes; this.s.lastProgressAt = this.now(); this._unstall(); }
  }

  onStats(st) {
    if (!this.job || !st) return;
    this.stats = st;
    if (st.cumulativeUploaded !== this.s.lastCount || st.phase !== this.s.lastPhase) {
      if (st.cumulativeUploaded !== this.s.lastCount && this.s.lastCount >= 0) this._unstall();
      this.s.lastCount = st.cumulativeUploaded;
      this.s.lastPhase = st.phase;
      this.s.lastProgressAt = this.now();
    }
    if (!this.on('progress') || st.phase === 'done' || st.phase === 'stopped') return;
    const busy = st.phase === 'uploading' || st.phase === 'verifying' || st.phase === 'paused';
    const key = this.s.progressKey;
    if (!busy && !this.tg.hasMessage(key)) return;
    if (st.remaining <= 0 && !this.tg.hasMessage(key)) return; // đã lên đủ: không mở tin tiến độ mới
    const text = this.progressText(st);
    if (text === this.s.lastText) return;
    const t = this.now();
    if (this.tg.hasMessage(key)) {
      const wait = PROGRESS_EVERY_MS - (t - this.s.lastEdit);
      if (wait > 0 && st.phase !== 'paused') {
        // Giãn nhịp sửa tin; hẹn sửa bù để tin không đứng ở số cũ khi upload đã ngừng gửi cập nhật
        if (!this.s.timer) this.s.timer = setTimeout(() => { const s = this.s; s.timer = null; if (this.stats && this.job) this.onStats(this.stats); }, wait + 50);
        return;
      }
      this.tg.edit(key, text);
    } else {
      this.tg.send(text, { silent: true, key });
    }
    this.s.lastEdit = t;
    this.s.lastText = text;
  }

  progressText(st, title = true) {
    const target = Math.max(st.target || 0, st.total || 0);
    const pct = target ? Math.floor((st.cumulativeUploaded / target) * 100) : 0;
    const head = title ? `<b>${esc(this.label(this.job))}</b>\n` : '';
    const icon = { paused: '⏸', verifying: '🔎', waiting: '⏳' }[st.phase] || '⬆️';
    let line = `${icon} ${num(st.cumulativeUploaded)}/${num(target)} ảnh (${pct}%)`;
    if (st.phase === 'paused') line += ' · đang tạm dừng';
    else if (st.phase === 'verifying') line += ' · đang đối chiếu với nơi lưu';
    else if (st.phase === 'waiting') line += ' · chờ Lightroom xuất thêm';
    else if (st.etaSec) line += ` · còn khoảng ${fmtDur(st.etaSec * 1000)}`;
    if (st.failed) line += `\n⚠️ ${num(st.failed)} ảnh lỗi`;
    return head + line;
  }

  _clearTimer() { if (this.s && this.s.timer) { clearTimeout(this.s.timer); this.s.timer = null; } }

  onDone(sum) {
    const job = this.job;
    if (!job || !sum) return;
    this._clearTimer();
    const key = this.s.progressKey;
    if (this.tg.hasMessage(key)) {
      this.tg.edit(key, `<b>${esc(this.label(job))}</b>\n✅ ${num(sum.onDrive)}/${num(sum.total)} ảnh đã lên ${this.where(job)}`);
      this.tg.forget(key);
      this.s.lastText = '';
      this.s.progressKey = `p:${job.id}:${this.now()}`; // có ảnh mới sau đó thì mở tin tiến độ mới
    }
    if (!this.on('done')) return;
    const dur = job.startedAt ? ` · ${fmtDur(this.now() - new Date(job.startedAt).getTime())}` : '';
    const text = sum.failed
      ? `⚠️ <b>Xong nhưng còn lỗi: ${esc(this.label(job))}</b>\n${num(sum.onDrive)}/${num(sum.total)} ảnh đã lên ${this.where(job)}, còn <b>${num(sum.failed)}</b> ảnh lỗi. Mở app bấm “Kiểm tra ngay” để thử lại.`
      : `✅ <b>Xong: ${esc(this.label(job))}</b>\n${num(sum.onDrive)} ảnh đã lên ${this.where(job)}${dur}${sum.conflicts ? `\n${num(sum.conflicts)} file trùng tên không ghi đè` : ''}`;
    const t = this.now();
    // Lightroom xuất từng đợt → mỗi đợt xong đều báo; đợt sát nhau thì sửa tin cũ cho đỡ ồn
    if (this.s.doneKey && t - this.s.doneAt < DONE_MERGE_MS && this.tg.hasMessage(this.s.doneKey)) {
      this.tg.edit(this.s.doneKey, text, { buttons: this.linkButtons(job) });
    } else {
      this.s.doneKey = `d:${job.id}:${t}`;
      this.tg.send(text, { buttons: this.linkButtons(job), key: this.s.doneKey });
    }
    this.s.doneAt = t;
  }

  onBlocked({ reason, message } = {}) {
    const ev = reason === 'auth' ? 'auth' : 'error';
    if (!this.on(ev)) return;
    const st = this.stats;
    const left = st && st.remaining ? `\nCòn ${num(st.remaining)} ảnh chưa lên.` : '';
    const hint = reason === 'auth' ? '\nMở app → Cài đặt → <b>Kết nối lại</b>, xong bấm Chạy tiếp.'
      : reason === 'quota' ? '\nDrive hết chỗ hoặc vượt giới hạn tải lên trong ngày. Dọn bớt rồi bấm Chạy tiếp.' : '';
    const buttons = this.prefs.commands ? [[{ text: '▶️ Chạy tiếp', data: 'resume' }]] : null;
    this.tg.send(`⛔ <b>Upload đã tạm dừng: ${esc(this.label(this.job))}</b>\n${esc(message || '')}${left}${hint}`, { buttons });
    if (reason === 'auth') this.saveState({ authWarnedAt: this.now() });
  }

  onStopped(st) {
    this._clearTimer();
    const job = this.job;
    if (job && this.tg.hasMessage(this.s.progressKey)) {
      const s = st || this.stats;
      this.tg.edit(this.s.progressKey, `<b>${esc(this.label(job))}</b>\n⏹ Đã dừng theo dõi${s ? ` — ${num(s.cumulativeUploaded)}/${num(Math.max(s.target || 0, s.total || 0))} ảnh` : ''}`);
      this.tg.forget(this.s.progressKey);
    }
    this.job = null;
    this.stats = null;
    this.s = {};
  }

  _unstall() {
    if (!this.s.stalled) return;
    this.s.stalled = false;
    if (this.on('error')) this.tg.send(`▶️ Upload <b>${esc(this.label(this.job))}</b> đã chạy lại.`, { silent: true });
  }

  // ── Gọi mỗi phút ──
  tick() {
    const t = this.now();
    const st = this.stats;
    if (this.job && st && st.phase === 'uploading' && !this.s.stalled && t - this.s.lastProgressAt >= STALL_MS) {
      this.s.stalled = true;
      if (this.on('error')) {
        this.tg.send(`🐢 <b>Upload đứng yên ${fmtDur(t - this.s.lastProgressAt)}: ${esc(this.label(this.job))}</b>\nCòn ${num(st.remaining)} ảnh. Mạng ở máy có thể đang rớt — app vẫn tự thử lại, chạy lại sẽ báo.`);
      }
    }
    const now = new Date(t);
    const p = this.prefs;
    const [h, m] = String(p.dailyAt || '22:00').split(':').map(Number);
    if (this.on('daily') && now.getHours() * 60 + now.getMinutes() >= (h || 0) * 60 + (m || 0) && this.state().dailyDone !== dayKey(now)) {
      this.saveState({ dailyDone: dayKey(now) });
      const text = this.dailyText(now);
      if (text) this.tg.send(text, { silent: true });
    }
    const login = this.deps.loginInfo ? this.deps.loginInfo() : null;
    if (login && login.own && login.at && this.on('auth') && t - login.at >= LOGIN_WARN_MS && this.state().loginWarned !== login.at) {
      this.saveState({ loginWarned: login.at });
      const left = Math.max(0, login.at + 7 * 24 * 60 * MIN - t);
      this.tg.send(`🔑 <b>Sắp phải đăng nhập Google lại</b>\nCòn khoảng ${left ? fmtDur(left) : 'vài phút'} nữa Google sẽ bắt đăng nhập lại (Client ID riêng đang ở chế độ Testing). Ngồi vào máy thì mở app → Cài đặt → <b>Kết nối lại</b> cho chắc.\nNếu bạn đã bấm Publish app thì bỏ qua tin này.`);
    }
  }

  dailyText(d = new Date(this.now()), always = false) {
    const key = dayKey(d);
    const jobs = (this.deps.history ? this.deps.history() : []).filter((j) => j.startedAt && dayKey(new Date(j.startedAt)) === key);
    if (!jobs.length && !always) return '';
    const lines = jobs.slice(0, 15).map((j) => {
      const ok = j.total > 0 && j.onDrive >= j.total;
      return `${ok ? '✅' : j.endedAt ? '⚠️' : '⬆️'} ${esc(this.label(j))} — ${num(j.onDrive)}/${num(j.total)} ảnh${!ok && j.endedAt ? ' (còn dở)' : ''}`;
    });
    const sum = jobs.reduce((a, j) => a + (j.onDrive || 0), 0);
    const head = `🌙 <b>Hôm nay ${ddmm(d)}</b>`;
    if (!jobs.length) return `${head}\nChưa có buổi upload nào.`;
    return `${head}\n${lines.join('\n')}${jobs.length > 15 ? `\n… và ${jobs.length - 15} buổi khác` : ''}\nTổng: <b>${num(sum)}</b> ảnh · ${jobs.length} buổi`;
  }

  // Kiểm tra đăng nhập Google định kỳ (main gọi)
  authFailed(message) {
    if (!this.on('auth')) return;
    const last = this.state().authWarnedAt || 0;
    if (this.now() - last < AUTH_REPEAT_MS) return;
    this.saveState({ authWarnedAt: this.now() });
    this.tg.send(`🔑 <b>Google đã đăng xuất Snappy Drive</b>\n${esc(message || '')}\nUpload sẽ không chạy được cho tới khi mở app → Cài đặt → <b>Kết nối lại</b>.`);
  }

  authOk() { if (this.state().authWarnedAt) this.saveState({ authWarnedAt: 0 }); }

  quota(q) {
    if (!q || !(q.total > 0) || q.used == null) return;
    const free = Math.max(0, q.total - q.used);
    const ratio = free / q.total;
    const warned = this.state().quotaWarned;
    if (ratio > 0.15 && warned) this.saveState({ quotaWarned: false });
    if (ratio >= 0.1 || warned || !this.on('quota')) return;
    this.saveState({ quotaWarned: true });
    this.tg.send(`💾 <b>Drive sắp đầy</b>\nCòn trống ${fmtBytes(free)} / ${fmtBytes(q.total)} (${Math.round(ratio * 100)}%). Dọn thùng rác hoặc album cũ trước buổi chụp tới.`);
  }

  filterDone(r) {
    if (!this.on('filter') || !r) return;
    this.tg.send(`🗂 <b>Lọc ảnh xong</b>\nĐã chép ${num(r.copied)} ảnh vào “${esc(r.outName || 'Lọc')}”${r.missing ? `, thiếu ${num(r.missing)} mã` : ''}.`, { silent: true });
  }

  // ── Lệnh từ điện thoại ──
  helpText() {
    return '<b>Snappy Drive</b> — các lệnh:\n'
      + '/trangthai — máy đang upload gì\n'
      + '/link <i>tên khách</i> — lấy link gửi khách\n'
      + '/homnay — tóm tắt hôm nay\n'
      + '/drive — dung lượng Drive\n'
      + '/tamdung — tạm dừng upload\n'
      + '/tieptuc — chạy tiếp upload';
  }

  statusText() {
    const job = this.deps.getJob ? this.deps.getJob() : this.job;
    const st = this.deps.getStats ? this.deps.getStats() : this.stats;
    if (!job) return '😴 Máy đang nghỉ — không có buổi upload nào.';
    if (!st) return `<b>${esc(this.label(job))}</b>\n⏳ Đang chuẩn bị…`;
    if (st.phase === 'done') return `<b>${esc(this.label(job))}</b>\n✅ Đã đủ ${num(st.cumulativeUploaded)}/${num(st.total)} ảnh — đang chờ Lightroom xuất thêm`;
    let t = `<b>${esc(this.label(job))}</b>\n${this.progressText({ ...st }, false)}`;
    if (st.blocked) t += `\n⛔ ${esc(st.blocked.message)}`;
    if (st.waitingExport) t += `\n📤 Lightroom đang xuất ${num(st.waitingExport)} ảnh`;
    return t;
  }

  async reply(chatId, text, buttons) {
    try { await this.tg.sendNow(text, { chatId, buttons }); } catch { /* mất mạng: thôi */ }
  }

  async onCommand({ cmd, args, chatId, bot }) {
    if (bot && this.deps.botName && bot.toLowerCase() !== String(this.deps.botName()).toLowerCase()) return;
    const p = this.prefs;
    if (cmd === 'start' || cmd === 'help' || cmd === 'trogiup' || cmd === 'lenh') return this.reply(chatId, p.commands ? this.helpText() : 'Đã kết nối Snappy Drive. Lệnh điều khiển đang tắt trong app.');
    if (!p.commands) return this.reply(chatId, 'Lệnh điều khiển đang tắt. Bật ở app → Cài đặt → Thông báo Telegram.');
    switch (cmd) {
      case 'trangthai': case 'status': return this.reply(chatId, this.statusText());
      case 'homnay': case 'today': return this.reply(chatId, this.dailyText(new Date(this.now()), true));
      case 'link': return this.cmdLink(chatId, args);
      case 'tamdung': case 'pause': {
        const r = this.deps.pause ? this.deps.pause() : null;
        return this.reply(chatId, r && r.ok ? '⏸ Đã tạm dừng upload. Gõ /tieptuc để chạy tiếp.' : 'Không có buổi upload nào đang chạy.');
      }
      case 'tieptuc': case 'resume': {
        const r = this.deps.resume ? this.deps.resume() : null;
        return this.reply(chatId, r && r.ok ? '▶️ Đã cho chạy tiếp.' : 'Không có buổi upload nào để chạy tiếp.');
      }
      case 'drive': {
        const q = this.deps.driveAbout ? await this.deps.driveAbout() : null;
        if (!q || !(q.total > 0)) return this.reply(chatId, 'Chưa xem được dung lượng Drive lúc này.');
        return this.reply(chatId, `💾 Drive: đã dùng ${fmtBytes(q.used)} / ${fmtBytes(q.total)}, còn trống <b>${fmtBytes(q.total - q.used)}</b>.`);
      }
      default: return this.reply(chatId, `Không hiểu lệnh /${esc(cmd)}.\n\n${this.helpText()}`);
    }
  }

  async cmdLink(chatId, args) {
    const all = (this.deps.history ? this.deps.history() : []).filter((j) => j.target !== 'photos');
    const q = fold(args);
    const hits = q ? all.filter((j) => fold(`${realName(j)} ${j.folderName || ''}`).includes(q)) : all.slice(0, 6);
    if (!hits.length) return this.reply(chatId, q ? `Không thấy buổi upload nào có “${esc(args)}”.` : 'Chưa có buổi upload nào lên Drive.');
    if (hits.length === 1) return this.sendLink(chatId, hits[0].id);
    const buttons = hits.slice(0, 8).map((j) => [{ text: `${this.label(j)}${j.startedAt ? ` · ${ddmm(new Date(j.startedAt))}` : ''}`.slice(0, 60), data: `link:${j.id}` }]);
    return this.reply(chatId, q ? `Có ${hits.length} buổi khớp “${esc(args)}”, chọn một:` : 'Chọn buổi cần lấy link:', buttons);
  }

  async sendLink(chatId, id) {
    const job = (this.deps.history ? this.deps.history() : []).find((j) => j.id === id);
    if (!job) return this.reply(chatId, 'Buổi này không còn trong lịch sử của app.');
    const r = this.deps.publicLink ? await this.deps.publicLink(id) : { success: false, message: 'Không hỗ trợ' };
    if (!r || !r.success) return this.reply(chatId, `Chưa lấy được link cho <b>${esc(this.label(job))}</b>: ${esc((r && r.message) || 'lỗi không rõ')}`);
    return this.reply(chatId, `🔗 <b>${esc(this.label(job))}</b>\n${esc(r.url)}\n<i>Ai có link đều xem được — chuyển tiếp tin này cho khách.</i>`);
  }

  async onCallback({ id, data, chatId }) {
    if (!this.prefs.commands) { await this.tg.answerCallback(id, 'Lệnh điều khiển đang tắt trong app'); return; }
    if (data.startsWith('link:')) {
      await this.tg.answerCallback(id, 'Đang lấy link…');
      return this.sendLink(chatId, data.slice(5));
    }
    if (data === 'resume') {
      const r = this.deps.resume ? this.deps.resume() : null;
      await this.tg.answerCallback(id, r && r.ok ? 'Đã cho chạy tiếp' : 'Không có upload nào đang dừng');
      return;
    }
    await this.tg.answerCallback(id);
  }
}

module.exports = { Notifier, DEFAULT_PREFS, mergePrefs, fmtBytes, fmtDur, fold, realName };
