// ═══════════════════════════════════════════
// Snappy Drive — rclone remote control
// Chạy MỘT tiến trình `rclone rcd` duy nhất cho cả app và gọi nó qua HTTP.
// Lợi ích so với mỗi file một tiến trình rclone:
//  - Chỉ một nơi làm mới token Google → không còn cảnh nhiều tiến trình cùng ghi rclone.conf
//  - Không tốn thời gian khởi động rclone cho từng file (quan trọng khi có hàng nghìn ảnh)
//  - Theo dõi được tốc độ / tiến độ (core/stats) và huỷ từng job (job/stop)
// Không phụ thuộc Electron để có thể test bằng Node thuần.
// ═══════════════════════════════════════════

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const { EventEmitter } = require('events');
const net = require('net');
const crypto = require('crypto');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

class RcloneRC extends EventEmitter {
  /**
   * @param {object} opts
   *  bin   đường dẫn rclone (mặc định 'rclone')
   *  env   biến môi trường cho tiến trình rclone
   *  flags cờ toàn cục truyền cho `rclone rcd` (VD --drive-chunk-size=32M)
   */
  constructor({ bin = 'rclone', env = process.env, flags = [], pidFile = null } = {}) {
    super();
    this.bin = bin;
    this.env = env;
    this.flags = flags;
    this.pidFile = pidFile; // ghi số tiến trình để lần mở sau dọn được nếu app bị tắt đột ngột
    this.child = null;
    this.ready = null;
    this.base = '';
    this.auth = '';
    this.gen = 0;          // tăng mỗi lần chạy lại rcd: jobid cũ không còn giá trị
    this.lostMs = 120000;  // mất liên lạc với rcd quá lâu → tắt hẳn để không có job chạy ngầm
  }

  get running() { return !!this.child; }

  start() {
    if (this.ready) return this.ready;
    this.ready = this._spawn().catch((e) => { this.stop(); throw e; });
    return this.ready;
  }

  _clearPid() { if (this.pidFile) { try { fs.unlinkSync(this.pidFile); } catch { /* chưa có */ } } }

  // App bị tắt đột ngột thì rclone nền vẫn chạy mãi → tìm lại và tắt
  _killStale() {
    if (!this.pidFile) return;
    let pid = 0;
    try { pid = parseInt(fs.readFileSync(this.pidFile, 'utf-8'), 10); } catch { return; }
    this._clearPid();
    if (!pid) return;
    try {
      const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf-8' });
      if (/\brclone\b.*\brcd\b.*--rc-addr=127\.0\.0\.1/.test(cmd)) process.kill(pid, 'SIGTERM');
    } catch { /* tiến trình không còn */ }
  }

  async _spawn() {
    this.gen++;
    this._killStale();
    const port = await freePort();
    const user = 'snappy';
    const pass = crypto.randomBytes(18).toString('hex');
    this.base = `http://127.0.0.1:${port}/`;
    this.auth = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');

    const args = [
      'rcd',
      `--rc-addr=127.0.0.1:${port}`,
      '--rc-job-expire-duration=10m',
      '--log-level=NOTICE',
      ...this.flags,
    ];
    const child = spawn(this.bin, args, { env: { ...this.env, RCLONE_RC_USER: user, RCLONE_RC_PASS: pass }, stdio: ['ignore', 'ignore', 'pipe'] });
    this.child = child;
    if (this.pidFile && child.pid) { try { fs.writeFileSync(this.pidFile, String(child.pid)); } catch { /* skip */ } }
    let tail = '';
    child.stderr.on('data', (d) => { tail = (tail + d).slice(-4000); });

    const exited = new Promise((_, reject) => {
      child.once('error', (e) => reject(e.code === 'ENOENT' ? new Error('không tìm thấy rclone') : e));
      child.once('exit', (code) => reject(new Error(tail.trim().split('\n').pop() || `rclone rcd đã thoát (mã ${code})`)));
    });
    exited.catch(() => {}); // tránh unhandled rejection khi rcd thoát lúc app tắt
    child.once('exit', () => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = null;
      this.emit('exit');
    });

    const ping = (async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        try { await this._post('rc/noop', {}, 2000); return; } catch { await sleep(150); }
      }
      throw new Error('rclone rcd không phản hồi');
    })();
    await Promise.race([ping, exited]);
  }

  stop() {
    const child = this.child;
    this.child = null;
    this.ready = null;
    if (child) this._clearPid();
    if (child) { try { child.kill('SIGTERM'); } catch { /* đã thoát */ } }
  }

  async _post(method, params, timeoutMs) {
    const res = await fetch(this.base + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.auth },
      body: JSON.stringify(params || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body = {};
    try { body = await res.json(); } catch { /* body rỗng */ }
    if (!res.ok) {
      const err = new Error(body.error || `rclone trả về HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return body;
  }

  /** Gọi một lệnh rc, tự khởi động rcd nếu chưa chạy */
  async call(method, params = {}, timeoutMs = 60000) {
    await this.start();
    return this._post(method, params, timeoutMs);
  }

  /**
   * Chạy lệnh dài (copy, sync...) dạng job bất đồng bộ rồi chờ xong.
   * onJob(jobid) được gọi ngay khi có jobid để bên ngoài có thể huỷ bằng stopJob().
   */
  async runJob(method, params = {}, { onJob, pollMs = 500 } = {}) {
    await this.start();
    const gen = this.gen;
    let jobid;
    try {
      ({ jobid } = await this._post(method, { ...params, _async: true }, 60000));
    } catch (e) {
      // Không rõ job đã chạy hay chưa → tắt rcd, tránh job ngầm tạo file trùng khi thử lại
      if (!e.status && this.gen === gen) this.stop();
      throw e;
    }
    if (onJob) onJob(jobid);
    let wait = Math.min(120, pollMs);
    let lostSince = 0;
    for (;;) {
      await sleep(wait);
      wait = Math.min(pollMs, wait * 1.5);
      if (this.gen !== gen || !this.child) throw new Error('rclone đã khởi động lại giữa chừng');
      let st;
      try {
        st = await this._post('job/status', { jobid }, 15000);
        lostSince = 0;
      } catch (e) {
        if (e.status) throw e; // rcd còn sống và từ chối (VD job không tồn tại)
        // Chỉ là hỏi tiến độ bị chậm: job vẫn đang chạy, KHÔNG được coi là lỗi (sẽ gửi trùng)
        lostSince = lostSince || Date.now();
        if (Date.now() - lostSince > this.lostMs) {
          if (this.gen === gen) this.stop();
          throw new Error('Mất kết nối với rclone');
        }
        wait = Math.min(1000, pollMs * 2);
        continue;
      }
      if (st.finished) {
        if (st.success) return st.output || {};
        throw new Error(st.error || 'job thất bại');
      }
    }
  }

  stopJob(jobid) {
    if (jobid == null || !this.child) return Promise.resolve();
    return this._post('job/stop', { jobid }, 5000).catch(() => {});
  }

  /** Thống kê tốc độ / dung lượng của một nhóm job */
  stats(group) {
    if (!this.child) return Promise.resolve(null);
    return this._post('core/stats', group ? { group } : {}, 5000).catch(() => null);
  }
}

// Lỗi "không tìm thấy" từ rclone (file/thư mục/album chưa có)
const isNotFound = (e) => /not found|doesn't exist|no such file|directory not found|object not found/i.test(e && e.message);

const msgOf = (e) => String((e && (e.stderr || e.message)) || e || '');
// Gọi API quá dày (chờ rồi thử lại là được)
const isRateLimit = (e) => /rateLimitExceeded|RATE_LIMIT_EXCEEDED|rate limit exceeded|quota exceeded for quota metric|too many requests|\b429\b/i.test(msgOf(e));
// Hết hạn mức thật: 750GB/ngày, Drive đầy… (thử lại ngay cũng vô ích)
const isQuota = (e) => !isRateLimit(e) && /uploadLimitExceeded|upload limit|storageQuotaExceeded|dailyLimitExceeded|quota.*exceeded|exceeded.*quota/i.test(msgOf(e));
// Google khoá hẳn Client ID đang dùng (Client ID chung của rclone sẽ bị khoá trong năm 2026)
const isClientGone = (e) => /deleted_client|disabled_client|unauthorized_client/i.test(msgOf(e));
// Client ID riêng nhưng quên bật Google Drive API
const isApiOff = (e) => /accessNotConfigured|SERVICE_DISABLED|has not been used in project/i.test(msgOf(e));
const isAuth = (e) => isClientGone(e) || isApiOff(e) || /invalid_grant|invalid_client|empty token|couldn't fetch token|failed to refresh token|token (has )?expired|invalid credentials|\b401\b/i.test(msgOf(e));
const isDiskFull = (e) => /no space left|ENOSPC|disk full/i.test(msgOf(e));
const isNetwork = (e) => /timeout|timed out|aborted|fetch failed|no such host|connection (refused|reset)|network is unreachable|i\/o|EOF|ECONN/i.test(msgOf(e));

/** Câu báo lỗi ngắn, dễ hiểu cho người dùng */
function friendly(e) {
  if (isRateLimit(e)) return 'Google đang giới hạn tốc độ (403)';
  if (isQuota(e)) return 'Hết hạn mức Google (750GB/ngày, Drive đầy, hoặc file bị tải quá nhiều)';
  if (isClientGone(e)) return 'Google đã khoá Client ID đang dùng — vào Cài đặt tạo Client ID riêng rồi đăng nhập lại';
  if (isApiOff(e)) return 'Client ID này chưa bật Google API — vào Cài đặt, mở “Hướng dẫn từng bước” và làm lại bước 2';
  if (isAuth(e)) return 'Đăng nhập Google chưa xong hoặc đã hết hạn — vào Cài đặt để kết nối lại';
  if (isDiskFull(e)) return 'Ổ đĩa trên máy đã đầy';
  if ((e && e.status === 404) || /file not found|\bnotFound\b/i.test(msgOf(e))) return 'Không tìm thấy trên Drive: link sai, đã bị xoá, hoặc chưa chia sẻ cho bạn';
  if (/insufficientFilePermissions|insufficientPermissions|sufficient permissions|cannotDownload|appNotAuthorized/i.test(msgOf(e))) return 'Bạn không có quyền với mục này trên Drive';
  if (/aborted due to timeout|fetch failed|^timeout|no such host|network is unreachable/i.test(msgOf(e))) return 'Mạng chậm hoặc mất kết nối';
  return msgOf(e).trim().split('\n')[0].replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d \w+\s*:\s*/, '').slice(0, 220) || 'Lỗi không rõ';
}

module.exports = { RcloneRC, isNotFound, isRateLimit, isQuota, isAuth, isDiskFull, isNetwork, friendly };
