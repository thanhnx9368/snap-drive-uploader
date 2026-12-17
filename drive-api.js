// ═══════════════════════════════════════════
// Snappy Drive — gọi thẳng Google Drive API theo ID
// Dùng cho: xoá / chia sẻ (rclone làm theo TÊN, mà Drive cho phép trùng tên → có thể nhầm),
// tìm thư mục tháng, và tải về (mỗi ảnh chỉ 1 lượt gọi).
// Dùng token rclone đã đăng nhập sẵn, chỉ gửi tới googleapis.com.
// Không phụ thuộc Electron.
// ═══════════════════════════════════════════

const ID_RE = /^[A-Za-z0-9_-]{10,}$/;
const FILES = 'https://www.googleapis.com/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const FILE_FIELDS = 'id,name,size,mimeType,md5Checksum,modifiedTime,shortcutDetails';

class DriveError extends Error {
  constructor(message, status, reason) {
    super(reason && !message.includes(reason) ? `${message} (${reason})` : message);
    this.status = status;
    this.reason = reason || '';
  }
}

// Bị từ chối vì gọi quá dày / máy chủ Google trục trặc → chờ rồi gọi lại là được
function isRetryable(err) {
  if (err.status === 429 || err.status >= 500) return true;
  return err.status === 403 && /rateLimitExceeded|RATE_LIMIT_EXCEEDED|quota metric/i.test(`${err.reason} ${err.message}`);
}

function abortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(signal.reason || new Error('aborted'));
    const stop = () => { clearTimeout(t); reject(signal.reason || new Error('aborted')); };
    const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', stop); resolve(); }, ms);
    if (signal) signal.addEventListener('abort', stop, { once: true });
  });
}

class DriveApi {
  constructor(rc, { fetchImpl = (...a) => fetch(...a), baseMs = 800, maxMs = 8000, rateMaxMs = 4000, maxTries = 24 } = {}) {
    this.rc = rc;
    this.fetch = fetchImpl;
    this.baseMs = baseMs;
    this.maxMs = maxMs;
    this.rateMaxMs = rateMaxMs;
    this.maxTries = maxTries;
    this.cached = null;       // { token, until }
    this.refreshing = null;
    this.throttledAt = 0;     // lần gần nhất bị Google từ chối vì quá dày
    this.resourceKeys = new Map(); // id -> khoá trong link chia sẻ kiểu cũ (?resourcekey=)
  }

  // ─── Token ─────────────────────────────────
  async _readToken() {
    const dump = await this.rc.call('config/dump', {}, 10000);
    try { return JSON.parse((dump.drive || {}).token || 'null'); } catch { return null; }
  }

  async _loadToken(force) {
    let t = await this._readToken();
    const stale = (x) => !x || !x.access_token || !x.expiry || new Date(x.expiry).getTime() < Date.now() + 60000;
    if (force || stale(t)) {
      // Gọi một lệnh bất kỳ để rclone tự làm mới token. Lệnh có thể bị 403 hoặc chậm, nhưng token vẫn được làm mới.
      try { await this.rc.call('operations/about', { fs: 'drive:' }, 20000); } catch (e) {
        if (/invalid_grant|invalid_client|empty token|couldn't fetch token/i.test(e.message)) throw e;
      }
      t = await this._readToken();
    }
    if (!t || !t.access_token) throw new Error('empty token found');
    const until = t.expiry ? new Date(t.expiry).getTime() - 60000 : Date.now() + 300000;
    this.cached = { token: t.access_token, until: Math.max(until, Date.now() + 15000) };
    return t.access_token;
  }

  token(force = false) {
    if (!force && this.cached && this.cached.until > Date.now()) return Promise.resolve(this.cached.token);
    if (!this.refreshing) this.refreshing = this._loadToken(force).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  forgetToken() { this.cached = null; }

  // ─── Gọi HTTP + thử lại ────────────────────
  // Đo thực tế (12/2026): Client ID chung của rclone bị Google từ chối gần như suốt 40 giây đầu mỗi phút. Gọi dồn dập không
  // xong sớm hơn, nên chờ vừa phải; tối đa 4 giây để Google mở lại là chạy ngay. Có Client ID riêng thì hiếm khi gặp.
  _delay(attempt, rejected) {
    const d = rejected ? Math.min(this.rateMaxMs, this.baseMs * 1.5 ** (attempt - 1)) : Math.min(this.maxMs, this.baseMs * 1.6 ** (attempt - 1));
    return d * (0.7 + Math.random() * 0.6);
  }

  /** @param {object} o  headers, body, signal, safe (gọi lại có an toàn không khi mất mạng giữa chừng) */
  async _send(method, url, { headers = {}, body, signal, safe = true, timeoutMs = 30000, id } = {}) {
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      if (signal && signal.aborted) throw signal.reason || new Error('aborted');
      // Giới hạn thời gian chờ Google TRẢ LỜI; phần tải dữ liệu sau đó không bị giới hạn ở đây
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(new Error('timeout: Google không trả lời')), timeoutMs);
      let res;
      try {
        const token = await this.token();
        const key = id && this.resourceKeys.get(id);
        res = await this.fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            ...(key ? { 'X-Goog-Drive-Resource-Keys': `${id}/${key}` } : {}),
            ...headers,
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal,
        });
      } catch (e) {
        if (signal && signal.aborted) throw e;
        if (!safe || attempt >= this.maxTries || /token|invalid_grant/i.test(e.message)) throw e;
        await abortable(this._delay(attempt), signal);
        continue;
      } finally {
        clearTimeout(timer);
      }
      if (res.ok) return res;
      const data = await res.json().catch(() => ({}));
      const e = data.error || {};
      const err = new DriveError(e.message || `HTTP ${res.status}`, res.status, (e.errors && e.errors[0] && e.errors[0].reason) || e.status || '');
      if (res.status === 401 && !refreshed) { refreshed = true; this.forgetToken(); await this.token(true); continue; }
      const retry = isRetryable(err) && (safe || res.status === 403 || res.status === 429);
      if (retry && attempt < this.maxTries) {
        const rejected = res.status === 403 || res.status === 429;
        if (rejected) this.throttledAt = Date.now();
        await abortable(this._delay(attempt, rejected), signal);
        continue;
      }
      throw err;
    }
  }

  async _json(method, url, o) { const r = await this._send(method, url, o); return r.json().catch(() => ({})); }

  _url(id, path, query) {
    if (id !== null && !ID_RE.test(id || '')) throw new Error('Thiếu ID Google Drive');
    return `${FILES}${id === null ? '' : `/${id}`}${path}?${new URLSearchParams({ supportsAllDrives: 'true', ...query })}`;
  }

  // ─── Đọc ───────────────────────────────────
  async info(id, signal) {
    const f = await this._json('GET', this._url(id, '', { fields: `${FILE_FIELDS},parents` }), { signal, id });
    return { ...f, size: Number(f.size) || 0, isDir: f.mimeType === FOLDER_MIME };
  }

  /** Mọi mục nằm trong một thư mục (tự lật trang) */
  async children(folderId, { signal, foldersOnly = false, extraFields = '' } = {}) {
    if (!ID_RE.test(folderId || '')) throw new Error('Thiếu ID Google Drive');
    const out = [];
    let pageToken = '';
    do {
      const q = `'${folderId}' in parents and trashed = false${foldersOnly ? ` and mimeType = '${FOLDER_MIME}'` : ''}`;
      const url = this._url(null, '', {
        q, pageSize: '1000', fields: `nextPageToken,files(${FILE_FIELDS}${extraFields ? `,${extraFields}` : ''})`, includeItemsFromAllDrives: 'true', ...(pageToken ? { pageToken } : {}),
      });
      const r = await this._json('GET', url, { signal, id: folderId });
      out.push(...(r.files || []));
      pageToken = r.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  /** Nội dung file. start/end = chỉ lấy một đoạn. */
  async media(id, { start = 0, end = null, signal, abuse = false } = {}) {
    const ranged = start > 0 || end !== null;
    try {
      return await this._send('GET', this._url(id, '', { alt: 'media', ...(abuse ? { acknowledgeAbuse: 'true' } : {}) }), {
        signal, id, headers: ranged ? { Range: `bytes=${start}-${end === null ? '' : end}` } : {},
      });
    } catch (e) {
      if (!abuse && /cannotDownloadAbusiveFile/i.test(e.message)) return this.media(id, { start, end, signal, abuse: true });
      throw e;
    }
  }

  // ─── Ghi ───────────────────────────────────
  /** Chuyển vào thùng rác (khôi phục được 30 ngày) */
  async trash(id) { return this._json('PATCH', this._url(id, '', { fields: 'id,trashed' }), { body: { trashed: true }, id }); }

  /** Bật "Ai có link đều xem được" rồi trả về link */
  async publicLink(id) {
    await this._json('POST', this._url(id, '/permissions', {}), { body: { role: 'reader', type: 'anyone' }, safe: false, id });
    const f = await this._json('GET', this._url(id, '', { fields: 'webViewLink' }), { id });
    if (!/^https:\/\//.test(f.webViewLink || '')) throw new Error('Google không trả về link');
    return f.webViewLink;
  }

  /** Chuyển file sang thư mục khác (giữ nguyên ID, link) */
  async move(id, fromId, toId) {
    if (!ID_RE.test(fromId || '') || !ID_RE.test(toId || '')) throw new Error('Thiếu ID Google Drive');
    return this._json('PATCH', this._url(id, '', { addParents: toId, removeParents: fromId, fields: 'id,parents' }), { body: {}, id });
  }

  async mkdir(parentId, name) {
    if (!ID_RE.test(parentId || '')) throw new Error('Thiếu ID Google Drive');
    return this._json('POST', this._url(null, '', { fields: 'id,name' }), { body: { name, mimeType: FOLDER_MIME, parents: [parentId] }, safe: false });
  }

  // ─── Thư mục tháng ─────────────────────────
  /**
   * Từ một thư mục tháng đang dùng (VD "T11" nằm trong "2026") tìm thư mục của tháng khác.
   * @returns {null | { found, id?, name, path, parentId?, created? }}  null = tên thư mục không theo kiểu tháng
   */
  async monthFolder(monthId, year, month, { create = false } = {}) {
    const cur = await this.info(monthId);
    const names = monthNames(cur.name, year, month);
    const parentId = cur.parents && cur.parents[0];
    if (!names || !parentId) return null;
    let box = await this.info(parentId);
    let boxName = box.name;

    // Thư mục cha là năm: 2026 › T12 → 2027 › T1
    const y = /(?<!\d)(20\d\d)(?!\d)/.exec(box.name || '');
    if (y && y[1] !== String(year)) {
      const grand = box.parents && box.parents[0];
      if (!grand) return null;
      boxName = box.name.replace(y[1], String(year));
      const hit = pickByName(await this.children(grand, { foldersOnly: true }), [boxName]);
      if (hit) box = hit;
      else if (create) box = await this.mkdir(grand, boxName);
      else return { found: false, name: names[0], path: `${boxName} › ${names[0]}` };
    }
    const path = `${boxName} › ${names[0]}`;
    const hit = pickByName(await this.children(box.id, { foldersOnly: true }), names);
    if (hit) return { found: true, id: hit.id, name: hit.name, path: `${boxName} › ${hit.name}` };
    if (!create) return { found: false, name: names[0], path };
    const made = await this.mkdir(box.id, names[0]);
    return { found: true, created: true, id: made.id, name: made.name, path };
  }
}

const norm = (s) => String(s || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
function pickByName(list, names) {
  for (const n of names) { const hit = list.find((f) => norm(f.name) === norm(n)); if (hit) return hit; }
  return null;
}

/** "T11" + (2026, 12) → ["T12"]; "T9" + (2026, 1) → ["T1", "T01"]; "T11-2026" → ["T12-2026"]. null nếu không phải tên tháng */
function monthNames(name, year, month) {
  const hasYear = /(?<!\d)(20\d\d)(?!\d)/.exec(name || '');
  const masked = hasYear ? name.replace(hasYear[1], '\u0001') : String(name || '');
  const m = /(?<!\d)(0?[1-9]|1[0-2])(?!\d)/.exec(masked);
  if (!m) return null;
  // Chỉ nhận tên ngắn kiểu T11, Tháng 11, 11, T11/2026… để không nhầm thư mục của khách ("11 An Nhiên")
  if (!/^\s*(t|th|thg|tháng|thang)?\s*[.\-_]?\s*$/i.test(masked.slice(0, m.index).replace('\u0001', '').replace(/[/.\-_\s]+/g, ''))
    || /[a-zà-ỹ]/i.test(masked.slice(m.index + m[0].length))) return null;
  const put = (num) => (masked.slice(0, m.index) + num + masked.slice(m.index + m[0].length)).replace('\u0001', String(year));
  const plain = put(String(month));
  const padded = put(String(month).padStart(2, '0'));
  return [...new Set(m[0].startsWith('0') ? [padded, plain] : [plain, padded])];
}

module.exports = { DriveApi, DriveError, isRetryable, monthNames, abortable, ID_RE, FOLDER_MIME, SHORTCUT_MIME };
