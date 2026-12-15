const test = require('node:test');
const assert = require('node:assert');
const { clusterAverage, groupPeople, similarity, nms, rotateRgb, exifOrientation } = require('../face-scan');

const unit = (v) => { const n = Math.hypot(...v); return Float32Array.from(v.map((x) => x / n)); };

test('clusterAverage: gom theo độ giống trung bình, cắt ở ngưỡng', () => {
  // 2 người rõ ràng (A gần trục x, B gần trục y) + 1 mặt lạ
  const embs = [unit([1, 0.1, 0]), unit([1, 0.15, 0.05]), unit([0.95, 0, 0.1]), unit([0.1, 1, 0]), unit([0, 1, 0.1]), unit([0, 0, 1])];
  const l = clusterAverage(embs, 0.6);
  assert.equal(l[0], l[1]);
  assert.equal(l[1], l[2]);
  assert.equal(l[3], l[4]);
  assert.notEqual(l[0], l[3]);
  assert.notEqual(l[5], l[0]);
  assert.notEqual(l[5], l[3]);
  assert.deepEqual(clusterAverage([]), []);
});

test('groupPeople: bỏ người < 2 ảnh, xếp nhiều ảnh trước, đánh số từ 1', () => {
  const f = (file, e) => ({ file, emb: unit(e), score: 0.9, size: 100 });
  const faces = [f('a', [1, 0]), f('b', [1, 0.1]), f('c', [1, 0.05]), f('d', [0, 1]), f('e', [0, 1]), f('x', [1, 1])];
  const people = groupPeople(faces, [0, 0, 0, 3, 3, 5]);
  assert.deepEqual(people.map((p) => [p.no, p.photos]), [[1, ['a', 'b', 'c']], [2, ['d', 'e']]]);
});

test('similarity: tìm đúng phép xoay + co giãn + dời', () => {
  const src = [[0, 0], [10, 0], [0, 10], [5, 5], [10, 10]];
  // xoay 90°, nhân 2, dời (3, 4): (x, y) → (-2y + 3, 2x + 4)
  const dst = src.map(([x, y]) => [-2 * y + 3, 2 * x + 4]);
  const m = similarity(src, dst);
  assert.ok(Math.abs(m.a) < 1e-9 && Math.abs(m.b - 2) < 1e-9);
  assert.ok(Math.abs(m.tx - 3) < 1e-9 && Math.abs(m.ty - 4) < 1e-9);
});

test('nms: bỏ khung trùng, giữ khung điểm cao', () => {
  const keep = nms([{ score: 0.7, box: [0, 0, 100, 100] }, { score: 0.9, box: [5, 5, 105, 105] }, { score: 0.8, box: [300, 300, 350, 350] }]);
  assert.deepEqual(keep.map((d) => d.score), [0.9, 0.8]);
});

test('rotateRgb: xoay 90° theo EXIF 6', () => {
  // ảnh 2×1: đỏ | xanh → xoay 90° chiều kim đồng hồ: 1×2 đỏ trên, xanh dưới
  const r = rotateRgb({ w: 2, h: 1, data: Uint8Array.from([255, 0, 0, 0, 0, 255]) }, 6);
  assert.equal(r.w, 1);
  assert.equal(r.h, 2);
  assert.deepEqual(Array.from(r.data), [255, 0, 0, 0, 0, 255]);
  assert.equal(exifOrientation(__filename), 1);
});
