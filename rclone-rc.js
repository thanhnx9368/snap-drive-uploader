// ═══════════════════════════════════════════
// Snappy Drive — rclone remote control
// Chạy MỘT tiến trình `rclone rcd` duy nhất cho cả app và gọi nó qua HTTP.
// Lợi ích so với mỗi file một tiến trình rclone:
//  - Chỉ một nơi làm mới token Google → không còn cảnh nhiều tiến trình cùng ghi rclone.conf
//  - Không tốn thời gian khởi động rclone cho từng file (quan trọng khi có hàng nghìn ảnh)
//  - Theo dõi được tốc độ / tiến độ (core/stats) và huỷ từng job (job/stop)
// Không phụ thuộc Electron để có thể test bằng Node thuần.
// ═══════════════════════════════════════════

const { spawn } = require('child_process');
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
  constructor({ bin = 'rclone', env = process.env, flags = [] } = {}) {
    super();
    this.bin = bin;
    this.env = env;
    this.flags = flags;
    this.child = null;
    this.ready = null;
    this.base = '';
    this.auth = '';
  }

  get running() { return !!this.child; }

  start() {
    if (this.ready) return this.ready;
    this.ready = this._spawn().catch((e) => { this.stop(); throw e; });
    return this.ready;
  }

  async _spawn() {
    const port = await freePort();
    const user = 'snappy';
    const pass = crypto.randomBytes(18).toString('hex');
    this.base = `http://127.0.0.1:${port}/`;
    this.auth = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');

    const args = [
      'rcd',
      `--rc-addr=127.0.0.1:${port}`,
      `--rc-user=${user}`,
      `--rc-pass=${pass}`,
      '--rc-job-expire-duration=10m',
      '--log-level=NOTICE',
      ...this.flags,
    ];
    const child = spawn(this.bin, args, { env: this.env, stdio: ['ignore', 'ignore', 'pipe'] });
    this.child = child;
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
    const { jobid } = await this.call(method, { ...params, _async: true });
    if (onJob) onJob(jobid);
    for (;;) {
      await sleep(pollMs);
      const st = await this.call('job/status', { jobid }, 15000);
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

module.exports = { RcloneRC, isNotFound };
