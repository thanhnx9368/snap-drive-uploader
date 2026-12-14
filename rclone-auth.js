// ═══════════════════════════════════════════
// Snappy Drive — đăng nhập Google cho rclone
// Mọi thay đổi làm trên BẢN SAO của rclone.conf; chỉ khi đăng nhập thành công mới ghi vào bản thật.
// Nhờ vậy đóng trình duyệt giữa chừng không làm mất kết nối đang có.
// Không phụ thuộc Electron.
// ═══════════════════════════════════════════

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

// ─── Đọc / sửa rclone.conf (INI đơn giản) ────────────────
function parseIni(text) {
  const out = {};
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const h = /^\s*\[(.+)\]\s*$/.exec(line);
    if (h) { cur = out[h[1]] = out[h[1]] || {}; continue; }
    const kv = /^\s*([^#;=\s][^=]*?)\s*=\s*(.*)$/.exec(line);
    if (kv && cur) cur[kv[1]] = kv[2].trim();
  }
  return out;
}

/** Đặt giá trị trong một mục; giá trị null = xoá dòng. Các mục khác giữ nguyên từng chữ. */
function setIni(text, section, values) {
  const left = { ...values };
  const out = [];
  let inside = false;
  let found = false;
  const flush = () => {
    let at = out.length;
    while (at > 0 && out[at - 1].trim() === '') at--;
    const add = Object.entries(left).filter(([, v]) => v != null).map(([k, v]) => `${k} = ${v}`);
    out.splice(at, 0, ...add);
    for (const k of Object.keys(left)) delete left[k];
  };
  for (const line of text.split(/\r?\n/)) {
    const h = /^\s*\[(.+)\]\s*$/.exec(line);
    if (h) {
      if (inside) flush();
      inside = h[1] === section && !found;
      if (inside) found = true;
      out.push(line);
      continue;
    }
    const kv = inside && /^\s*([^#;=\s][^=]*?)\s*=/.exec(line);
    if (kv && Object.prototype.hasOwnProperty.call(left, kv[1])) {
      const v = left[kv[1]];
      delete left[kv[1]];
      if (v != null) out.push(`${kv[1]} = ${v}`);
      continue;
    }
    out.push(line);
  }
  if (inside) flush();
  if (!found) {
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    out.push(`[${section}]`);
    flush();
  }
  return out.join('\n').replace(/\n*$/, '\n');
}

function hasToken(section) {
  try { return !!JSON.parse((section || {}).token || 'null')?.refresh_token; } catch { return false; }
}

// ─── Đăng nhập ───────────────────────────────────────────
class RcloneAuth {
  constructor({ bin = 'rclone', env = process.env, timeoutMs = 300000 } = {}) {
    this.bin = bin;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.child = null;
  }

  get busy() { return this.working === true; }

  cancel() { if (this.child) { this.cancelled = true; this.child.kill('SIGTERM'); } }

  configPath() {
    return new Promise((resolve, reject) => {
      execFile(this.bin, ['config', 'file'], { env: this.env, timeout: 10000 }, (err, out) => {
        if (err) return reject(err);
        const p = out.trim().split('\n').pop().trim();
        if (!path.isAbsolute(p)) return reject(new Error('Không tìm thấy rclone.conf'));
        resolve(p);
      });
    });
  }

  /**
   * @param {string} remote  tên remote, VD 'drive'
   * @param {object} values  giá trị cần đặt trong mục đó (null = xoá)
   * @param {(s:string)=>void} onOutput
   */
  async login(remote, values, onOutput = () => {}) {
    if (this.working) return { success: false, message: 'Đang chờ đăng nhập ở trình duyệt' };
    this.working = true;
    this.cancelled = false;
    let dir = null;
    try {
      let real = await this.configPath();
      try { real = fs.realpathSync(real); } catch { /* chưa có file */ }
      const before = fs.existsSync(real) ? fs.readFileSync(real, 'utf-8') : '';
      if (/^RCLONE_ENCRYPT_V/m.test(before)) return { success: false, message: 'rclone.conf đang đặt mật khẩu — hãy đăng nhập bằng lệnh rclone config' };

      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snappy-auth-')); // thư mục 0700, chỉ người dùng này đọc được
      const tmp = path.join(dir, 'rclone.conf');
      fs.writeFileSync(tmp, setIni(before, remote, { ...values, token: null }), { mode: 0o600 });

      const { code, tail } = await this._run(['--config', tmp, 'config', 'reconnect', `${remote}:`, '--auto-confirm'], onOutput);
      if (this.cancelled) return { success: false, message: 'Đã huỷ — kết nối cũ vẫn giữ nguyên' };
      const section = parseIni(fs.readFileSync(tmp, 'utf-8'))[remote];
      if (code !== 0 || !hasToken(section)) {
        return { success: false, message: `Chưa đăng nhập được: ${tail || 'Google không trả về quyền truy cập'}. Kết nối cũ vẫn giữ nguyên.` };
      }

      // Chỉ chép đúng mục vừa đăng nhập vào bản thật (bản thật có thể đã đổi trong lúc chờ)
      const now = fs.existsSync(real) ? fs.readFileSync(real, 'utf-8') : '';
      const removed = Object.fromEntries(Object.keys(parseIni(now)[remote] || {}).filter((k) => !(k in section)).map((k) => [k, null]));
      fs.mkdirSync(path.dirname(real), { recursive: true });
      const next = `${real}.snappy-new`;
      fs.writeFileSync(next, setIni(now, remote, { ...removed, ...section }), { mode: 0o600 });
      fs.renameSync(next, real);
      return { success: true };
    } catch (e) {
      return { success: false, message: e.message };
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      this.child = null;
      this.working = false;
    }
  }

  _run(args, onOutput) {
    return new Promise((resolve) => {
      const child = spawn(this.bin, args, { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child = child;
      let tail = '';
      const onData = (d) => { tail = (tail + d).slice(-2000); onOutput(String(d)); };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      const timer = setTimeout(() => { tail = 'Quá 5 phút không thấy đăng nhập'; child.kill('SIGTERM'); }, this.timeoutMs);
      const end = (code, msg) => {
        clearTimeout(timer);
        resolve({ code, tail: (msg || tail).trim().split('\n').pop().replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d \w+\s*:\s*/, '') });
      };
      child.on('close', (code) => end(code));
      child.on('error', (e) => end(-1, e.message));
    });
  }
}

module.exports = { RcloneAuth, parseIni, setIni, hasToken };
