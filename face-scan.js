// ─── Tìm ảnh theo khuôn mặt cho Snappy Album (#26) ─────────────────────────────
// Chạy TRÊN MÁY STUDIO: phát hiện mặt (SCRFD det_10g) → căn mặt 5 điểm → vân mặt (ArcFace w600k_r50)
// → gom nhóm average-link (cosine ≥ 0.6) → mỗi người: ảnh mặt nhỏ + danh sách ảnh.
// Vân mặt (embedding) chỉ nằm trong RAM lúc quét, KHÔNG lưu file và KHÔNG gửi lên máy chủ.
// Mô hình InsightFace "buffalo_l" (dùng lại ~/.insightface nếu có, không thì tải 1 lần vào userData).
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const MODEL_FILES = ['det_10g.onnx', 'w600k_r50.onnx'];
const MODEL_ZIP_URL = 'https://github.com/deepinsight/insightface/releases/download/model-zoo/buffalo_l.zip';
const MAX_SIDE = 1600; // quét ảnh thu nhỏ, như pilot (đủ cho mặt ≥ 48px)
const DET_SIZE = 640;
const DET_THRESH = 0.5;
const NMS_THRESH = 0.4;
const MIN_SCORE = 0.6;
const MIN_FACE = 48;
const CLUSTER_SIM = 0.6;
const MIN_PHOTOS = 2; // máy chủ chỉ cho khách thấy người có ≥ 3 ảnh; admin thấy từ 2
const CROP_PX = 128;
const IMAGE_RE = /\.(jpe?g)$/i;
// Toạ độ chuẩn 5 điểm (mắt trái, mắt phải, mũi, khoé miệng trái, phải) của ArcFace 112×112
const ARC_DST = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];

// ── Mô hình ──
function modelDirs(userData) {
  return [path.join(userData, 'face-models'), path.join(os.homedir(), '.insightface', 'models', 'buffalo_l')];
}
function findModelDir(userData) {
  return modelDirs(userData).find((d) => MODEL_FILES.every((f) => fs.existsSync(path.join(d, f)))) || null;
}

/** Tải buffalo_l.zip (~280MB) 1 lần, giải nén đúng 2 file cần dùng vào userData/face-models. */
async function downloadModels(userData, onProgress = () => {}) {
  const dir = path.join(userData, 'face-models');
  fs.mkdirSync(dir, { recursive: true });
  const zip = path.join(dir, 'buffalo_l.zip.part');
  const res = await fetch(MODEL_ZIP_URL, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`Tải mô hình lỗi ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(zip);
  let got = 0;
  for await (const chunk of res.body) {
    got += chunk.length;
    if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    onProgress(total ? got / total : 0);
  }
  await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
  await new Promise((r, j) => execFile('/usr/bin/unzip', ['-o', '-j', zip, ...MODEL_FILES.map((f) => `*${f}`), '-d', dir], (e) => (e ? j(e) : r())));
  fs.rmSync(zip, { force: true });
  if (!MODEL_FILES.every((f) => fs.existsSync(path.join(dir, f)))) throw new Error('Giải nén mô hình chưa đủ file');
  return dir;
}

// ── Ảnh: đọc + thu nhỏ bằng nativeImage của Electron, trả RGB ──
function exifOrientation(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (buf[0] !== 0xff || buf[1] !== 0xd8) return 1;
    let p = 2;
    while (p + 4 < n) {
      if (buf[p] !== 0xff) return 1;
      const marker = buf[p + 1];
      const len = buf.readUInt16BE(p + 2);
      if (marker === 0xe1 && buf.toString('ascii', p + 4, p + 8) === 'Exif') {
        const t = p + 10;
        const le = buf.toString('ascii', t, t + 2) === 'II';
        const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
        const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
        const ifd = t + u32(t + 4);
        const count = u16(ifd);
        for (let i = 0; i < count; i++) {
          const e = ifd + 2 + i * 12;
          if (e + 12 > n) break;
          if (u16(e) === 0x0112) return u16(e + 8);
        }
        return 1;
      }
      if (marker === 0xda) return 1;
      p += 2 + len;
    }
  } catch {
    return 1;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return 1;
}

function rotateRgb(img, orientation) {
  const { w, h, data } = img;
  const deg = { 3: 180, 6: 90, 8: 270 }[orientation];
  if (!deg) return img;
  const W = deg === 180 ? w : h;
  const H = deg === 180 ? h : w;
  const out = new Uint8Array(W * H * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let X, Y;
      if (deg === 90) { X = h - 1 - y; Y = x; } else if (deg === 270) { X = y; Y = w - 1 - x; } else { X = w - 1 - x; Y = h - 1 - y; }
      const s = (y * w + x) * 3;
      const d = (Y * W + X) * 3;
      out[d] = data[s]; out[d + 1] = data[s + 1]; out[d + 2] = data[s + 2];
    }
  }
  return { w: W, h: H, data: out };
}

/** Đọc ảnh, thu nhỏ cạnh dài về MAX_SIDE, trả { w, h, data: RGB }. nativeImage do main.js truyền vào. */
function loadImage(nativeImage, file) {
  let im = nativeImage.createFromPath(file);
  if (im.isEmpty()) return null;
  const s = im.getSize();
  if (Math.max(s.width, s.height) > MAX_SIDE) {
    im = s.width >= s.height ? im.resize({ width: MAX_SIDE, quality: 'best' }) : im.resize({ height: MAX_SIDE, quality: 'best' });
  }
  const { width: w, height: h } = im.getSize();
  const bgra = im.toBitmap();
  const data = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; i < w * h; i++, j += 4) {
    data[i * 3] = bgra[j + 2];
    data[i * 3 + 1] = bgra[j + 1];
    data[i * 3 + 2] = bgra[j];
  }
  return rotateRgb({ w, h, data }, exifOrientation(file));
}

/** Lấy mẫu song tuyến (như cv2 INTER_LINEAR), ngoài ảnh = 0. */
function sample(img, x, y, out, o) {
  const { w, h, data } = img;
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  for (let c = 0; c < 3; c++) {
    let v = 0;
    for (let dy = 0; dy <= 1; dy++) {
      const yy = y0 + dy;
      if (yy < 0 || yy >= h) continue;
      const wy = dy ? fy : 1 - fy;
      for (let dx = 0; dx <= 1; dx++) {
        const xx = x0 + dx;
        if (xx < 0 || xx >= w) continue;
        v += data[(yy * w + xx) * 3 + c] * wy * (dx ? fx : 1 - fx);
      }
    }
    out[o + c] = v;
  }
}

// ── Phát hiện mặt (SCRFD, theo insightface/model_zoo/scrfd.py) ──
function detBlob(img) {
  const ratio = img.h / img.w;
  const nw = ratio > 1 ? Math.floor(DET_SIZE / ratio) : DET_SIZE;
  const nh = ratio > 1 ? DET_SIZE : Math.floor(DET_SIZE * ratio);
  const scale = nh / img.h;
  const plane = DET_SIZE * DET_SIZE;
  const blob = new Float32Array(3 * plane).fill(-127.5 / 128);
  const px = new Float32Array(3);
  const sx = img.w / nw, sy = img.h / nh;
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      sample(img, Math.min(img.w - 1, Math.max(0, (x + 0.5) * sx - 0.5)), Math.min(img.h - 1, Math.max(0, (y + 0.5) * sy - 0.5)), px, 0);
      const i = y * DET_SIZE + x;
      blob[i] = (px[0] - 127.5) / 128;
      blob[plane + i] = (px[1] - 127.5) / 128;
      blob[2 * plane + i] = (px[2] - 127.5) / 128;
    }
  }
  return { blob, scale };
}

function nms(dets) {
  dets.sort((a, b) => b.score - a.score);
  const keep = [];
  const area = (d) => (d.box[2] - d.box[0] + 1) * (d.box[3] - d.box[1] + 1);
  for (const d of dets) {
    let ok = true;
    for (const k of keep) {
      const w = Math.max(0, Math.min(d.box[2], k.box[2]) - Math.max(d.box[0], k.box[0]) + 1);
      const h = Math.max(0, Math.min(d.box[3], k.box[3]) - Math.max(d.box[1], k.box[1]) + 1);
      const inter = w * h;
      if (inter / (area(d) + area(k) - inter) > NMS_THRESH) { ok = false; break; }
    }
    if (ok) keep.push(d);
  }
  return keep;
}

// ── Căn mặt: biến đổi đồng dạng bình phương tối thiểu (= Umeyama 2D) rồi warp 112×112 ──
function similarity(src, dst) {
  const n = src.length;
  let mx = 0, my = 0, ux = 0, uy = 0;
  for (let i = 0; i < n; i++) { mx += src[i][0]; my += src[i][1]; ux += dst[i][0]; uy += dst[i][1]; }
  mx /= n; my /= n; ux /= n; uy /= n;
  let ss = 0, re = 0, im = 0;
  for (let i = 0; i < n; i++) {
    const x = src[i][0] - mx, y = src[i][1] - my, u = dst[i][0] - ux, v = dst[i][1] - uy;
    ss += x * x + y * y;
    re += x * u + y * v;
    im += x * v - y * u;
  }
  const a = re / ss, b = im / ss;
  return { a, b, tx: ux - (a * mx - b * my), ty: uy - (b * mx + a * my) };
}

function arcBlob(img, kps) {
  const { a, b, tx, ty } = similarity(kps, ARC_DST);
  // nghịch đảo: dst → src
  const det = a * a + b * b;
  const plane = 112 * 112;
  const blob = new Float32Array(3 * plane);
  const px = new Float32Array(3);
  for (let y = 0; y < 112; y++) {
    for (let x = 0; x < 112; x++) {
      const u = x - tx, v = y - ty;
      sample(img, (a * u + b * v) / det, (-b * u + a * v) / det, px, 0);
      const i = y * 112 + x;
      blob[i] = (px[0] - 127.5) / 127.5;
      blob[plane + i] = (px[1] - 127.5) / 127.5;
      blob[2 * plane + i] = (px[2] - 127.5) / 127.5;
    }
  }
  return blob;
}

class FaceModel {
  constructor(ort, modelDir) {
    this.ort = ort;
    this.dir = modelDir;
  }

  async load() {
    const opts = { executionProviders: ['cpu'], intraOpNumThreads: Math.max(2, os.cpus().length - 2) };
    this.det = await this.ort.InferenceSession.create(path.join(this.dir, 'det_10g.onnx'), opts);
    this.rec = await this.ort.InferenceSession.create(path.join(this.dir, 'w600k_r50.onnx'), opts);
  }

  async detect(img) {
    const { blob, scale } = detBlob(img);
    const out = await this.det.run({ [this.det.inputNames[0]]: new this.ort.Tensor('float32', blob, [1, 3, DET_SIZE, DET_SIZE]) });
    const o = this.det.outputNames.map((k) => out[k].data);
    const dets = [];
    [8, 16, 32].forEach((stride, s) => {
      const scores = o[s], boxes = o[s + 3], kps = o[s + 6];
      const fw = Math.ceil(DET_SIZE / stride);
      for (let i = 0; i < scores.length; i++) {
        if (scores[i] < DET_THRESH) continue;
        const cell = i >> 1; // 2 anchor / ô
        const cx = (cell % fw) * stride, cy = Math.floor(cell / fw) * stride;
        const box = [cx - boxes[i * 4] * stride, cy - boxes[i * 4 + 1] * stride, cx + boxes[i * 4 + 2] * stride, cy + boxes[i * 4 + 3] * stride].map((v) => v / scale);
        const pts = [];
        for (let k = 0; k < 5; k++) pts.push([(cx + kps[i * 10 + k * 2] * stride) / scale, (cy + kps[i * 10 + k * 2 + 1] * stride) / scale]);
        dets.push({ score: scores[i], box, kps: pts });
      }
    });
    return nms(dets);
  }

  async embed(img, kps) {
    const out = await this.rec.run({ [this.rec.inputNames[0]]: new this.ort.Tensor('float32', arcBlob(img, kps), [1, 3, 112, 112]) });
    const e = Float32Array.from(out[this.rec.outputNames[0]].data);
    let n = 0;
    for (const v of e) n += v * v;
    n = Math.sqrt(n);
    for (let i = 0; i < e.length; i++) e[i] /= n;
    return e;
  }
}

// ── Gom nhóm: average-link trên độ giống cosine, cắt ở `thr` (NN-chain, O(n²)) ──
function clusterAverage(embs, thr = CLUSTER_SIM) {
  const n = embs.length;
  if (n === 0) return [];
  const d = embs[0].length;
  const S = new Float32Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let s = 0;
      const a = embs[i], b = embs[j];
      for (let k = 0; k < d; k++) s += a[k] * b[k];
      S[i * n + j] = s;
      S[j * n + i] = s;
    }
  }
  const size = new Int32Array(n).fill(1);
  const active = new Uint8Array(n).fill(1);
  const parent = Int32Array.from({ length: n }, (_, i) => i);
  const find = (x) => { while (parent[x] !== x) x = parent[x] = parent[parent[x]]; return x; };
  let left = n;
  const chain = [];
  while (left > 1) {
    if (chain.length === 0) chain.push(active.indexOf(1));
    const a = chain[chain.length - 1];
    const prev = chain.length > 1 ? chain[chain.length - 2] : -1;
    let best = -1, bs = -Infinity;
    for (let k = 0; k < n; k++) {
      if (!active[k] || k === a) continue;
      const s = S[a * n + k];
      if (s > bs || (s === bs && k === prev)) { bs = s; best = k; }
    }
    if (best === prev) {
      chain.length -= 2;
      // gộp prev vào a (a giữ chỉ số), cập nhật độ giống trung bình (Lance–Williams)
      const na = size[a], nb = size[prev];
      for (let k = 0; k < n; k++) {
        if (!active[k] || k === a || k === prev) continue;
        const s = (na * S[a * n + k] + nb * S[prev * n + k]) / (na + nb);
        S[a * n + k] = s;
        S[k * n + a] = s;
      }
      size[a] = na + nb;
      active[prev] = 0;
      left--;
      if (bs >= thr) parent[find(prev)] = find(a);
    } else {
      chain.push(best);
    }
  }
  return Array.from({ length: n }, (_, i) => find(i));
}

/** Gom mặt thành người: mỗi người ≥ MIN_PHOTOS ảnh, kèm chỉ số mặt đại diện. */
function groupPeople(faces, labels) {
  const groups = new Map();
  labels.forEach((l, i) => { if (!groups.has(l)) groups.set(l, []); groups.get(l).push(i); });
  const people = [];
  for (const idx of groups.values()) {
    const photos = [...new Set(idx.map((i) => faces[i].file))].sort();
    if (photos.length < MIN_PHOTOS) continue;
    const dim = faces[idx[0]].emb.length;
    const c = new Float32Array(dim);
    for (const i of idx) for (let k = 0; k < dim; k++) c[k] += faces[i].emb[k];
    let norm = 0;
    for (const v of c) norm += v * v;
    norm = Math.sqrt(norm);
    let best = idx[0], bscore = -Infinity;
    for (const i of idx) {
      let s = 0;
      for (let k = 0; k < dim; k++) s += faces[i].emb[k] * c[k];
      const f = faces[i];
      const score = (2 * s) / norm + f.score + Math.min(f.size, 300) / 300;
      if (score > bscore) { bscore = score; best = i; }
    }
    people.push({ photos, best });
  }
  people.sort((a, b) => b.photos.length - a.photos.length);
  return people.map((p, i) => ({ no: i + 1, ...p }));
}

/** Ảnh mặt vuông 128px (JPEG base64) từ ảnh đã thu nhỏ. */
function cropJpeg(nativeImage, img, box) {
  const cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2;
  const r = Math.max(box[2] - box[0], box[3] - box[1]) * 0.8;
  const bgra = Buffer.alloc(CROP_PX * CROP_PX * 4);
  const px = new Float32Array(3);
  // thu nhỏ nhiều lần: lấy trung bình 3×3 điểm cho mỗi pixel để đỡ răng cưa
  const step = (2 * r) / CROP_PX;
  for (let y = 0; y < CROP_PX; y++) {
    for (let x = 0; x < CROP_PX; x++) {
      const acc = [0, 0, 0];
      for (let sy = -1; sy <= 1; sy++) {
        for (let sx = -1; sx <= 1; sx++) {
          sample(img, cx - r + (x + 0.5 + sx / 3) * step, cy - r + (y + 0.5 + sy / 3) * step, px, 0);
          acc[0] += px[0]; acc[1] += px[1]; acc[2] += px[2];
        }
      }
      const o = (y * CROP_PX + x) * 4;
      bgra[o] = acc[2] / 9; bgra[o + 1] = acc[1] / 9; bgra[o + 2] = acc[0] / 9; bgra[o + 3] = 255;
    }
  }
  return nativeImage.createFromBitmap(bgra, { width: CROP_PX, height: CROP_PX }).toJPEG(82).toString('base64');
}

/** Ảnh JPEG trong thư mục buổi chụp (không đệ quy, bỏ file ẩn). */
function listImages(folder) {
  return fs.readdirSync(folder).filter((f) => IMAGE_RE.test(f) && !f.startsWith('.')).sort().map((f) => path.join(folder, f));
}

/**
 * Quét cả thư mục → payload gửi PUT /api/app/albums/:id/faces.
 * @param {{ ort: any, nativeImage: any, modelDir: string, files: string[], onProgress?: (done:number,total:number,faces:number)=>void, isCancelled?: ()=>boolean }} o
 */
async function scanFolder(o) {
  const model = new FaceModel(o.ort, o.modelDir);
  await model.load();
  const faces = [];
  const t0 = Date.now();
  for (let fi = 0; fi < o.files.length; fi++) {
    if (o.isCancelled?.()) throw new Error('Đã huỷ');
    const file = o.files[fi];
    const img = loadImage(o.nativeImage, file);
    if (img) {
      for (const d of await model.detect(img)) {
        const size = Math.min(d.box[2] - d.box[0], d.box[3] - d.box[1]);
        if (d.score < MIN_SCORE || size < MIN_FACE) continue;
        faces.push({ file, box: d.box, score: d.score, size, emb: await model.embed(img, d.kps) });
      }
    }
    o.onProgress?.(fi + 1, o.files.length, faces.length);
    await new Promise((r) => setImmediate(r)); // nhường event loop cho giao diện
  }
  const labels = clusterAverage(faces.map((f) => f.emb));
  const groups = groupPeople(faces, labels);
  const people = groups.map((g) => {
    const f = faces[g.best];
    const img = loadImage(o.nativeImage, f.file);
    return {
      no: g.no,
      crop: cropJpeg(o.nativeImage, img, f.box),
      photos: g.photos.map((p) => path.basename(p).replace(/\.[^.]+$/, '')),
    };
  });
  for (const f of faces) f.emb = null; // không giữ vân mặt
  return { payload: { people }, stats: { images: o.files.length, faces: faces.length, people: people.length, seconds: Math.round((Date.now() - t0) / 1000) } };
}

module.exports = {
  findModelDir, downloadModels, listImages, scanFolder,
  // để test
  clusterAverage, groupPeople, similarity, exifOrientation, rotateRgb, nms, loadImage, FaceModel,
};
