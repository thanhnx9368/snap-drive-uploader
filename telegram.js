// Gửi tin qua Telegram Bot API: hàng đợi gửi bù khi mất mạng, sửa tin tại chỗ, nhận lệnh.
// Không phụ thuộc Electron để test được bằng một Telegram giả.
const fs = require('fs');
const { EventEmitter } = require('events');

const API = 'https://api.telegram.org';
const MAX_QUEUE = 60;
const LATE_MS = 2 * 60 * 1000;
const TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/;

class TgError extends Error {
  constructor(message, { code = 0, retryAfter = 0, network = false } = {}) {
    super(message);
    this.code = code;
    this.retryAfter = retryAfter;
    this.network = network;
  }
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pad = (n) => String(n).padStart(2, '0');
const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

class Telegram extends EventEmitter {
  constructor({ fetch = globalThis.fetch, apiBase = API, queueFile = null, now = () => Date.now(), pollTimeoutSec = 25 } = {}) {
    super();
    this.fetch = fetch;
    this.apiBase = apiBase;
    this.queueFile = queueFile;
    this.now = now;
    this.pollTimeoutSec = pollTimeoutSec;
    this.token = '';
    this.chatId = null;
    this.queue = [];
    this.msgIds = new Map(); // key → message_id, để sửa tin tiến độ tại chỗ
    this.sending = false;
    this.backoff = 0;
    this.wakeTimer = null;
    this.polling = false;
    this.pollAbort = null;
    this.offset = 0;
    this.pair = null; // { code, resolve, reject, timer }
    this.lastError = '';
    this._loadQueue();
  }

  static validToken(t) { return TOKEN_RE.test(String(t || '').trim()); }

  setToken(token) {
    const t = String(token || '').trim();
    if (t !== this.token) { this.token = t; this.offset = 0; }
  }

  setChat(chatId) { this.chatId = chatId == null ? null : String(chatId); }

  get ready() { return !!(this.token && this.chatId); }

  async api(method, params = {}, { timeoutMs = 20000, signal } = {}) {
    if (!this.token) throw new TgError('Chưa có mã bot', { code: 401 });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const onAbort = () => ctl.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    let res;
    try {
      res = await this.fetch(`${this.apiBase}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: ctl.signal,
      });
    } catch (e) {
      throw new TgError(signal && signal.aborted ? 'Đã dừng' : 'Không kết nối được Telegram', { network: true });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    let body = null;
    try { body = await res.json(); } catch { /* không phải JSON */ }
    if (body && body.ok) return body.result;
    const code = (body && body.error_code) || res.status || 0;
    const retryAfter = (body && body.parameters && body.parameters.retry_after) || 0;
    // Mã bot không bao giờ được đưa vào thông báo lỗi
    throw new TgError((body && body.description) || `Telegram trả về lỗi ${code}`, { code, retryAfter, network: code >= 500 });
  }

  getMe() { return this.api('getMe', {}, { timeoutMs: 15000 }); }

  // ── Gửi tin ──
  // key: tin cùng key sẽ được sửa tại chỗ thay vì gửi tin mới (dùng cho tiến độ)
  send(text, { buttons = null, silent = false, key = null } = {}) {
    if (!this.ready) return false;
    this._push({ op: 'send', text, buttons, silent, key, at: this.now() });
    return true;
  }

  edit(key, text, { buttons = null } = {}) {
    if (!this.ready) return false;
    // Gộp: chỉ giữ lần sửa mới nhất của cùng một tin
    this.queue = this.queue.filter((m) => !(m.op === 'edit' && m.key === key));
    this._push({ op: 'edit', text, buttons, key, at: this.now() });
    return true;
  }

  hasMessage(key) { return this.msgIds.has(key) || this.queue.some((m) => m.key === key && m.op === 'send'); }
  forget(key) { this.msgIds.delete(key); }

  _push(m) {
    this.queue.push(m);
    if (this.queue.length > MAX_QUEUE) {
      // Bỏ tin sửa trước, rồi mới tới tin cũ nhất
      const i = this.queue.findIndex((x) => x.op === 'edit');
      this.queue.splice(i >= 0 ? i : 0, 1);
    }
    this._saveQueue();
    this._kick();
  }

  _kick(delay = 0) {
    if (this.sending) return;
    if (this.wakeTimer) { if (delay) return; clearTimeout(this.wakeTimer); this.wakeTimer = null; }
    if (delay) { this.wakeTimer = setTimeout(() => { this.wakeTimer = null; this._kick(); }, delay); return; }
    this._drain();
  }

  async _drain() {
    if (this.sending || !this.ready) return;
    this.sending = true;
    try {
      while (this.queue.length && this.ready) {
        const m = this.queue[0];
        try {
          await this._deliver(m);
          this.queue.shift();
          this.backoff = 0;
          if (this.lastError) { this.lastError = ''; this.emit('status'); }
          this._saveQueue();
        } catch (e) {
          if (e.network || e.code === 429) {
            this.backoff = e.retryAfter ? e.retryAfter * 1000 : Math.min(300000, Math.max(5000, this.backoff * 2));
            this._setError(e.network ? 'Chưa gửi được: không kết nối được Telegram, sẽ gửi bù' : 'Telegram bảo gửi chậm lại');
            this.sending = false;
            this._kick(this.backoff);
            return;
          }
          if (e.code === 401 || e.code === 404) {
            this._setError('Mã bot không còn dùng được — hãy kết nối lại');
            this.emit('unauthorized');
            this.sending = false;
            return;
          }
          if (e.code === 403 || /chat not found/i.test(e.message)) {
            this._setError('Bot bị chặn hoặc đã bị xoá khỏi nhóm — hãy kết nối lại');
            this.sending = false;
            return;
          }
          // Lỗi riêng của tin này (định dạng, tin quá cũ để sửa...) → bỏ tin, đi tiếp
          this.queue.shift();
          this._saveQueue();
        }
      }
    } finally {
      this.sending = false;
    }
  }

  _setError(msg) {
    if (this.lastError !== msg) { this.lastError = msg; this.emit('status'); }
  }

  _markup(buttons) {
    if (!buttons || !buttons.length) return undefined;
    return { inline_keyboard: buttons.map((row) => row.map((b) => (b.url ? { text: b.text, url: b.url } : { text: b.text, callback_data: b.data }))) };
  }

  async _deliver(m) {
    let text = m.text;
    const late = this.now() - m.at > LATE_MS;
    if (late && m.op === 'send') text += `\n<i>(gửi trễ — sự việc lúc ${hhmm(new Date(m.at))})</i>`;
    const reply_markup = this._markup(m.buttons);
    if (m.op === 'edit') {
      const id = this.msgIds.get(m.key);
      if (!id) return this._deliver({ ...m, op: 'send' });
      try {
        await this.api('editMessageText', { chat_id: this.chatId, message_id: id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(reply_markup ? { reply_markup } : {}) });
      } catch (e) {
        if (/not modified/i.test(e.message)) return;
        if (e.code === 400) { this.msgIds.delete(m.key); return this._deliver({ ...m, op: 'send' }); }
        throw e;
      }
      return;
    }
    const r = await this.api('sendMessage', {
      chat_id: this.chatId, text, parse_mode: 'HTML', disable_web_page_preview: true,
      disable_notification: !!m.silent, ...(reply_markup ? { reply_markup } : {}),
    });
    if (m.key && r && r.message_id) this.msgIds.set(m.key, r.message_id);
  }

  // Gửi ngay, không qua hàng đợi (nút Gửi thử, trả lời lệnh)
  async sendNow(text, { buttons = null, chatId = this.chatId } = {}) {
    const reply_markup = this._markup(buttons);
    return this.api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(reply_markup ? { reply_markup } : {}) });
  }

  answerCallback(id, text = '') {
    return this.api('answerCallbackQuery', { callback_query_id: id, ...(text ? { text } : {}) }).catch(() => {});
  }

  clearQueue() { this.queue = []; this.msgIds.clear(); this._saveQueue(); }

  _loadQueue() {
    if (!this.queueFile) return;
    try {
      const q = JSON.parse(fs.readFileSync(this.queueFile, 'utf-8'));
      if (Array.isArray(q)) this.queue = q.filter((m) => m && m.op === 'send' && typeof m.text === 'string').slice(-MAX_QUEUE);
    } catch { /* chưa có */ }
  }

  _saveQueue() {
    if (!this.queueFile) return;
    try {
      // Tin sửa tại chỗ không cần giữ qua lần mở app sau
      const keep = this.queue.filter((m) => m.op === 'send').map((m) => ({ ...m, key: null }));
      fs.writeFileSync(this.queueFile, JSON.stringify(keep), 'utf-8');
    } catch { /* skip */ }
  }

  // ── Nhận tin (long polling) ──
  startPolling() {
    if (this.polling || !this.token) return;
    this.polling = true;
    this._pollLoop();
  }

  stopPolling() {
    this.polling = false;
    if (this.pollAbort) this.pollAbort.abort();
  }

  async _pollLoop() {
    let wait = 0;
    while (this.polling) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      if (!this.polling) break;
      this.pollAbort = new AbortController();
      try {
        const updates = await this.api('getUpdates', { offset: this.offset, timeout: this.pollTimeoutSec, allowed_updates: ['message', 'callback_query', 'my_chat_member'] },
          { timeoutMs: (this.pollTimeoutSec + 15) * 1000, signal: this.pollAbort.signal });
        wait = 0;
        for (const u of updates || []) {
          this.offset = Math.max(this.offset, u.update_id + 1);
          try { this._dispatch(u); } catch (e) { this.emit('dispatch-error', e); }
        }
        if (this.queue.length && !this.sending) this._kick(); // có mạng lại → gửi bù luôn
      } catch (e) {
        if (!this.polling) break;
        if (e.code === 401 || e.code === 404) { this._setError('Mã bot không còn dùng được — hãy kết nối lại'); this.emit('unauthorized'); this.polling = false; break; }
        // 409: có chỗ khác đang nhận tin của bot này (app mở ở máy khác)
        wait = e.code === 409 ? 30000 : e.retryAfter ? e.retryAfter * 1000 : Math.min(60000, Math.max(3000, wait * 2));
      }
    }
    this.pollAbort = null;
  }

  _dispatch(u) {
    const msg = u.message;
    if (msg && this.pair && typeof msg.text === 'string') {
      const m = msg.text.trim().match(/^\/start(?:@\w+)?\s+(\S+)/);
      if (m && m[1] === this.pair.code) {
        const p = this.pair;
        this.pair = null;
        clearTimeout(p.timer);
        const c = msg.chat;
        const title = c.type === 'private' ? [c.first_name, c.last_name].filter(Boolean).join(' ') || c.username || 'Tài khoản của bạn' : c.title || 'Nhóm';
        p.resolve({ id: String(c.id), type: c.type, title });
        return;
      }
    }
    const chat = (msg && msg.chat) || (u.callback_query && u.callback_query.message && u.callback_query.message.chat) || (u.my_chat_member && u.my_chat_member.chat);
    // Chỉ nghe đúng tài khoản / nhóm đã kết nối
    if (!chat || !this.chatId || String(chat.id) !== this.chatId) return;
    if (u.my_chat_member) {
      const st = u.my_chat_member.new_chat_member && u.my_chat_member.new_chat_member.status;
      if (st === 'kicked' || st === 'left') this._setError('Bot bị chặn hoặc đã bị xoá khỏi nhóm — hãy kết nối lại');
      return;
    }
    // Lệnh cũ (máy tắt / mất mạng lâu) thì bỏ, tránh tạm dừng nhầm lúc mở lại app; /start kèm mã là lần ghép đôi đã xong
    const stale = msg && msg.date && this.now() / 1000 - msg.date > 600;
    if (msg && (stale || /^\/start(@\w+)?\s+\S/.test(msg.text || ''))) return;
    if (msg && typeof msg.text === 'string' && msg.text.startsWith('/')) {
      const m = msg.text.trim().match(/^\/([A-Za-z_]+)(?:@(\w+))?\s*([\s\S]*)$/);
      if (m) this.emit('command', { cmd: m[1].toLowerCase(), bot: m[2] || '', args: m[3].trim(), chatId: String(chat.id), messageId: msg.message_id });
    } else if (u.callback_query) {
      const q = u.callback_query;
      this.emit('callback', { id: q.id, data: String(q.data || ''), chatId: String(chat.id), messageId: q.message && q.message.message_id });
    }
  }

  // Chờ người dùng bấm Start với mã ghép đôi. Trả về { id, type, title }
  waitForPair(code, timeoutMs = 180000) {
    this.cancelPair();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (this.pair && this.pair.code === code) { this.pair = null; reject(new Error('Hết thời gian chờ — hãy bấm Kết nối lại')); } }, timeoutMs);
      this.pair = { code, resolve, reject, timer };
      this.startPolling();
    });
  }

  cancelPair() {
    if (!this.pair) return;
    const p = this.pair;
    this.pair = null;
    clearTimeout(p.timer);
    p.reject(new Error('Đã huỷ'));
  }

  stop() {
    this.stopPolling();
    this.cancelPair();
    if (this.wakeTimer) { clearTimeout(this.wakeTimer); this.wakeTimer = null; }
  }
}

module.exports = { Telegram, TgError, esc, hhmm };
