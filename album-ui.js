// ─── Hộp thoại "Album cho khách" (Snappy Album) ─────────────────────────────
// Dùng chung các hàm của renderer.js: $, toast, escapeHtml, currentHistoryId.
'use strict';

(() => {
  const style = document.createElement('style');
  style.textContent = `
  .alb-back { position: fixed; inset: 0; z-index: 1000; background: rgba(0,0,0,.35); display: grid; place-items: center; }
  .alb-box { width: min(520px, calc(100vw - 40px)); max-height: calc(100vh - 60px); overflow: auto; background: var(--panel);
    color: var(--text); border-radius: var(--r); box-shadow: var(--shadow-up); padding: 20px 22px; font: 14px/1.45 var(--font); }
  .alb-box h3 { margin: 0 0 4px; font-size: 17px; }
  .alb-sub { color: var(--text-3); margin: 0 0 14px; font-size: 13px; }
  .alb-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 12px; }
  .alb-grid .full { grid-column: 1 / -1; }
  .alb-box label.f { display: block; font-size: 12px; color: var(--text-2); margin-bottom: 4px; }
  .alb-box input[type=text], .alb-box input[type=date], .alb-box input[type=password], .alb-box select {
    width: 100%; box-sizing: border-box; padding: 7px 10px; border: 1px solid var(--line-2); border-radius: var(--r-s);
    background: var(--field); color: var(--text); font: inherit; }
  .alb-check { display: flex; gap: 8px; align-items: center; font-size: 13px; margin-top: 2px; }
  .alb-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 18px; flex-wrap: wrap; }
  .alb-msg { width: 100%; box-sizing: border-box; min-height: 190px; resize: vertical; font: inherit; font-size: 13px; line-height: 1.45;
    background: var(--sunken); color: inherit; border: 1px solid var(--line-2); border-radius: var(--r-s); padding: 8px 10px; margin-top: 10px; }
  .alb-link { font-family: var(--mono); font-size: 12px; background: var(--sunken); border-radius: var(--r-s); padding: 8px 10px; word-break: break-all; }
  .alb-err { color: var(--red); background: var(--red-soft); border-radius: var(--r-s); padding: 8px 10px; margin-top: 12px; font-size: 13px; }
  .alb-face { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--line-2); }
  .alb-face h4 { margin: 0 0 4px; font-size: 14px; }
  .alb-face .alb-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 8px; }
  .alb-prog { height: 6px; background: var(--sunken); border-radius: 3px; overflow: hidden; margin-top: 8px; }
  .alb-prog > i { display: block; height: 100%; width: 0; background: var(--accent, var(--green)); transition: width .2s; }
  .alb-ok { color: var(--green); background: var(--green-soft); border-radius: var(--r-s); padding: 8px 10px; margin-bottom: 12px; font-size: 13px; }
  `;
  document.head.appendChild(style);

  const esc = (s) => (typeof escapeHtml === 'function' ? escapeHtml(String(s ?? '')) : String(s ?? ''));
  const money = (n) => `${Math.round(n / 1000).toLocaleString('vi-VN')}k`;
  let catalog = null;
  let back = null;

  function close() { if (back) { back.remove(); back = null; } }

  function show(html) {
    if (!back) {
      back = document.createElement('div');
      back.className = 'alb-back';
      back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
      document.body.appendChild(back);
    }
    back.innerHTML = `<div class="alb-box">${html}</div>`;
    return back.firstElementChild;
  }

  function busy(btn, text) { btn.disabled = true; btn.dataset.label = btn.innerHTML; btn.innerHTML = text; }
  function unbusy(btn) { btn.disabled = false; btn.innerHTML = btn.dataset.label || btn.innerHTML; }

  // ── chưa kết nối: dán token ──
  function connectView(historyId, message) {
    const box = show(`
      <h3>Kết nối Snappy Album</h3>
      <p class="alb-sub">Dán token kết nối (lấy ở file <code>apps/api/.env</code> của dự án snappy-album, dòng SNAPPY_DRIVE_TOKEN). Token được cất trong Keychain của máy.</p>
      <label class="f">Token</label>
      <input type="password" id="alb-token" autocomplete="off">
      ${message ? `<div class="alb-err">${esc(message)}</div>` : ''}
      <div class="alb-actions">
        <button class="btn" id="alb-cancel">Huỷ</button>
        <button class="btn btn-primary" id="alb-connect">Kết nối</button>
      </div>`);
    box.querySelector('#alb-cancel').onclick = close;
    box.querySelector('#alb-token').focus();
    box.querySelector('#alb-connect').onclick = async (e) => {
      busy(e.currentTarget, 'Đang kiểm tra…');
      const r = await window.api.albumConnect(box.querySelector('#alb-token').value);
      if (!r.success) return connectView(historyId, r.message);
      toast('Đã kết nối Snappy Album');
      openAlbumDialog(historyId);
    };
  }

  // ── đã có album ──
  function albumView(historyId, a, note, finalFolderId) {
    const hasFinal = !!(finalFolderId || a.editedFolderId);
    const editedUrl = a.editedUrl || (a.editedFolderId && a.url ? `${a.url.replace(/\/+$/, '')}/edited` : '');
    const editedMsg = a.editedCustomerMessage || (editedUrl ? `Dạ Snappy gửi ba mẹ bộ ảnh đã chỉnh sửa hoàn thiện ạ ❤️\n\n👉 Link xem & tải ảnh đã chỉnh: ${editedUrl}\n\n✨ Ba mẹ bấm vào từng ảnh (hoặc nút "So sánh") để kéo xem Trước / Sau khi chỉnh, rồi tải ảnh gốc nét nhất về máy nhé.\n💬 Ba mẹ kiểm tra giúp Snappy xem đã ưng ý chưa ạ? Nếu cần chỉnh thêm hoặc hỗ trợ gì, ba mẹ cứ nhắn lại cho Snappy nha ❤️` : '');
    const box = show(`
      ${note ? `<div class="alb-ok">${esc(note)}</div>` : ''}
      <h3>${esc(a.title)}</h3>
      <p class="alb-sub">${a.photoCount} ảnh · lưu đến ${esc(String(a.expiresAt).split('-').reverse().join('/'))}</p>
      <div class="alb-link">${esc(a.url)}</div>
      ${a.customerMessage ? `<label class="f" style="margin-top:12px">Tin nhắn gửi khách (sửa được trước khi copy)</label><textarea class="alb-msg" id="alb-msg">${esc(a.customerMessage)}</textarea>` : ''}
      <div class="alb-actions">
        <button class="btn" id="alb-sync">Đồng bộ lại ảnh</button>
        ${finalFolderId ? '<button class="btn" id="alb-sync-edited">Cập nhật ảnh Final</button>' : ''}
        <button class="btn" id="alb-admin">Quản lý</button>
        <button class="btn" id="alb-open">Mở album</button>
        ${a.customerMessage ? '<button class="btn" id="alb-copy">Copy link</button><button class="btn btn-primary" id="alb-copy-msg">Copy tin nhắn gửi khách</button>' : '<button class="btn btn-primary" id="alb-copy">Copy link cho khách</button>'}
      </div>
      ${editedUrl ? `
        <div class="alb-face">
          <h4>Giao ảnh đã chỉnh (Final)${a.editedCount ? ` · ${a.editedCount} ảnh` : ''}</h4>
          <div class="alb-link" style="margin-top:8px">${esc(editedUrl)}</div>
          <label class="f" style="margin-top:10px">Tin nhắn gửi khách báo ảnh Final (sửa được trước khi copy)</label>
          <textarea class="alb-msg" id="alb-edited-msg" style="min-height:140px">${esc(editedMsg)}</textarea>
          <div class="alb-actions" style="margin-top:10px">
            <button class="btn" id="alb-open-edited">Mở ảnh chỉnh</button>
            <button class="btn" id="alb-copy-edited-link">Copy link ảnh chỉnh</button>
            <button class="btn btn-primary" id="alb-copy-edited-msg">Copy tin nhắn giao Final</button>
          </div>
        </div>
      ` : (hasFinal ? `<p class="alb-sub" style="margin:8px 0 0">Buổi này đã có thư mục Final — bấm “Cập nhật ảnh Final” để đưa lên album.</p>` : '')}
      ${faceSection(a)}`);
    wireFaces(box, historyId, a);
    box.querySelector('#alb-copy').onclick = async () => { await window.api.copyText(a.url); toast('Đã copy link album'); };
    const msgBtn = box.querySelector('#alb-copy-msg');
    if (msgBtn) msgBtn.onclick = async () => { await window.api.copyText(box.querySelector('#alb-msg').value); toast('Đã copy tin nhắn, dán vào Zalo cho khách'); };
    box.querySelector('#alb-open').onclick = () => window.api.openUrl(a.url);
    box.querySelector('#alb-admin').onclick = () => window.api.openUrl(a.adminUrl);
    if (editedUrl) {
      box.querySelector('#alb-open-edited').onclick = () => window.api.openUrl(editedUrl);
      box.querySelector('#alb-copy-edited-link').onclick = async () => { await window.api.copyText(editedUrl); toast('Đã copy link ảnh đã chỉnh'); };
      box.querySelector('#alb-copy-edited-msg').onclick = async () => { await window.api.copyText(box.querySelector('#alb-edited-msg').value); toast('Đã copy tin nhắn giao Final, dán vào Zalo cho khách'); };
    }
    box.querySelector('#alb-sync').onclick = async (e) => {
      busy(e.currentTarget, 'Đang đồng bộ…');
      const r = await window.api.albumSync(historyId);
      if (!r.success) { unbusy(e.currentTarget); toast(r.message, 4000); return; }
      albumView(historyId, r.album, `Đã đồng bộ: ${r.album.photoCount} ảnh`, finalFolderId);
    };
    const edBtn = box.querySelector('#alb-sync-edited');
    if (edBtn) {
      edBtn.onclick = async (e) => {
        busy(e.currentTarget, 'Đang cập nhật Final…');
        const r = await window.api.albumSyncEdited(historyId);
        if (!r.success) { unbusy(e.currentTarget); toast(r.message, 4500); return; }
        albumView(historyId, r.album, `Đã cập nhật ${r.total} ảnh Final (${r.matched} ảnh so sánh Trước/Sau) — đã copy tin nhắn giao khách`, finalFolderId);
      };
    }
  }

  // ── tìm ảnh theo khuôn mặt (#26) ──
  const vnTime = (t) => (t ? new Date(String(t).replace(' ', 'T') + 'Z').toLocaleString('vi-VN') : '');
  function faceSection(a) {
    if (a.faceSearch === undefined) return '';
    if (!a.faceSearch) {
      return `<div class="alb-face"><h4>Tìm ảnh theo khuôn mặt</h4>
        <p class="alb-sub" style="margin:0">Khách chạm vào khuôn mặt để lọc ảnh có người đó. Chỉ bật khi khách đã đồng ý (NĐ 13/2023).</p>
        <div class="alb-row"><label class="alb-check"><input type="checkbox" id="alb-face-ok"> Khách đã đồng ý nhận diện khuôn mặt</label>
        <button class="btn" id="alb-face-on" disabled>Bật &amp; quét</button></div></div>`;
    }
    return `<div class="alb-face"><h4>Tìm ảnh theo khuôn mặt · đang bật</h4>
      <p class="alb-sub" style="margin:0" id="alb-face-msg">${a.facesAt ? `Đã gửi kết quả lúc ${esc(vnTime(a.facesAt))}. Quét lại sẽ thay kết quả cũ (mất phần đã ẩn / đặt tên / gộp trong admin).` : 'Chưa quét. Quét chạy trên máy này (~1 phút / 150 ảnh), chỉ gửi ảnh mặt nhỏ, không gửi vân mặt.'}</p>
      <div class="alb-prog" id="alb-face-prog" hidden><i></i></div>
      <div class="alb-row"><button class="btn btn-primary" id="alb-face-scan">${a.facesAt ? 'Quét lại' : 'Quét khuôn mặt & gửi'}</button>
      <button class="btn" id="alb-face-stop" style="display:none">Dừng</button>
      <button class="btn" id="alb-face-off">Tắt (xoá dữ liệu khuôn mặt)</button></div></div>`;
  }

  let faceListener = null;
  function wireFaces(box, historyId, a) {
    const $f = (id) => box.querySelector(id);
    const ok = $f('#alb-face-ok');
    if (ok) {
      ok.onchange = () => { $f('#alb-face-on').disabled = !ok.checked; };
      $f('#alb-face-on').onclick = async (e) => {
        busy(e.currentTarget, 'Đang bật…');
        const r = await window.api.albumFaceConsent(historyId, true);
        if (!r.success) { unbusy(e.currentTarget); toast(r.message, 4500); return; }
        albumView(historyId, r.album);
        scanFaces(historyId);
      };
      return;
    }
    if (!$f('#alb-face-scan')) return;
    $f('#alb-face-scan').onclick = () => scanFaces(historyId);
    $f('#alb-face-stop').onclick = () => window.api.albumFacesCancel();
    $f('#alb-face-off').onclick = async (e) => {
      if (!confirm('Tắt tìm khuôn mặt và XOÁ dữ liệu khuôn mặt của album này trên web?')) return;
      busy(e.currentTarget, 'Đang tắt…');
      const r = await window.api.albumFaceConsent(historyId, false);
      if (!r.success) { unbusy(e.currentTarget); toast(r.message, 4500); return; }
      albumView(historyId, r.album, 'Đã tắt và xoá dữ liệu khuôn mặt');
    };
  }

  async function scanFaces(historyId) {
    const box = back?.firstElementChild;
    const $f = (id) => box?.querySelector(id);
    const msg = $f('#alb-face-msg'), prog = $f('#alb-face-prog'), bar = prog?.firstElementChild;
    const scanBtn = $f('#alb-face-scan');
    if (scanBtn) busy(scanBtn, 'Đang quét…');
    const off = $f('#alb-face-off'), stop = $f('#alb-face-stop');
    if (off) off.style.display = 'none';
    if (stop) stop.style.display = '';
    prog?.removeAttribute('hidden');
    if (!faceListener) {
      faceListener = true;
      window.api.onAlbumFacesProgress((d) => {
        const b = back?.firstElementChild;
        const m = b?.querySelector('#alb-face-msg'), i = b?.querySelector('#alb-face-prog > i');
        if (!m || !i) return;
        if (d.phase === 'model') { m.textContent = `Đang tải mô hình nhận diện (1 lần): ${Math.round(d.ratio * 100)}%`; i.style.width = `${d.ratio * 100}%`; }
        if (d.phase === 'scan') { m.textContent = `Đang quét ${d.done}/${d.total} ảnh · ${d.faces} khuôn mặt`; i.style.width = `${(d.done / d.total) * 100}%`; }
        if (d.phase === 'upload') m.textContent = 'Đang gom nhóm và gửi lên album…';
      });
    }
    if (msg) msg.textContent = 'Đang chuẩn bị…';
    if (bar) bar.style.width = '0';
    const r = await window.api.albumFacesScan(historyId);
    if (!r.success) {
      const p = await window.api.albumPrepare(historyId);
      if (p.success && p.album) albumView(historyId, p.album);
      toast(r.message, 5000);
      return;
    }
    const s = r.stats, res = r.result;
    albumView(historyId, r.album, `Đã gửi ${res.people} người (${s.faces} khuôn mặt / ${s.images} ảnh, ${s.seconds}s)${res.unmatchedCount ? ` · ${res.unmatchedCount} ảnh không có trên album` : ''}. Vào Quản lý để ẩn nhóm ảnh in / khách lạ, đặt tên, gộp.`);
  }

  // ── tạo album ──
  function createView(historyId, s, message) {
    const pk = catalog.packages;
    const box = show(`
      <h3>Tạo album cho khách</h3>
      <p class="alb-sub">Thư mục “${esc(s.folderName)}” · ${s.photoCount} ảnh. Thư mục sẽ được bật “ai có link đều xem được”.</p>
      <div class="alb-grid">
        <div class="full"><label class="f">Tên album (khách thấy)</label><input type="text" id="alb-title" value="${esc(s.title)}"></div>
        <div><label class="f">Ngày chụp</label><input type="date" id="alb-date" value="${esc(s.shootDate || new Date().toISOString().slice(0, 10))}"></div>
        <div><label class="f">SĐT khách (tuỳ chọn)</label><input type="text" id="alb-phone" placeholder="0912345678"></div>
        <div class="full"><label class="f">Gói</label>
          <select id="alb-pkg">${pk.map((p) => `<option value="${p.code}">${esc(p.name)} — ${money(p.price)} · ${p.edits} ảnh chỉnh · mịn da ${p.skin === 'gift' ? 'tặng' : p.skin === 'buyable' ? 'mua 300k' : 'không'}</option>`).join('')}</select>
        </div>
        <div class="full">
          <label class="alb-check"><input type="checkbox" id="alb-skin"> <span id="alb-skin-label">Khách đã mua mịn da (300k)</span></label>
          <label class="alb-check"><input type="checkbox" id="alb-early"> ${esc(catalog.earlyDelivery.name)} (+${money(catalog.earlyDelivery.price)})</label>
        </div>
        <div><label class="f">Lưu ảnh</label>
          <select id="alb-store">${catalog.storagePlans.map((p) => `<option value="${p.code}">${esc(p.label)}${p.price ? ` (+${money(p.price)})` : ''}</option>`).join('')}</select>
        </div>
        <div><label class="f">Mã PIN (tuỳ chọn)</label><input type="text" id="alb-pin" inputmode="numeric" maxlength="8" placeholder="4–8 số"></div>
        <div class="full"><label class="alb-check"><input type="checkbox" id="alb-face" ${s.faceSearch === false ? '' : 'checked'}> Khách đồng ý tìm ảnh theo khuôn mặt (quét ngay sau khi tạo)</label></div>
      </div>
      ${message ? `<div class="alb-err">${esc(message)}</div>` : ''}
      <div class="alb-actions">
        <button class="btn" id="alb-cancel">Huỷ</button>
        <button class="btn btn-primary" id="alb-create">Tạo album ${s.photoCount} ảnh</button>
      </div>`);
    const $b = (id) => box.querySelector(id);
    const pkgSel = $b('#alb-pkg');
    pkgSel.value = pk.find((p) => p.code === 'cao-cap') ? 'cao-cap' : pk[0].code;
    const syncSkin = () => {
      const p = pk.find((x) => x.code === pkgSel.value);
      const skin = $b('#alb-skin');
      skin.disabled = p.skin !== 'buyable';
      if (p.skin === 'gift') skin.checked = true;
      if (p.skin === 'none') skin.checked = false;
      $b('#alb-skin-label').textContent = p.skin === 'gift' ? 'Mịn da: gói đã tặng' : p.skin === 'none' ? 'Mịn da: gói này không mua được' : 'Khách đã mua mịn da (300k)';
    };
    pkgSel.onchange = syncSkin;
    syncSkin();
    $b('#alb-cancel').onclick = close;
    $b('#alb-create').onclick = async (e) => {
      const form = {
        title: $b('#alb-title').value.trim(),
        shootDate: $b('#alb-date').value,
        packageCode: pkgSel.value,
        hasSkin: $b('#alb-skin').checked,
        earlyDelivery: $b('#alb-early').checked,
        storagePlan: $b('#alb-store').value,
        customerPhone: $b('#alb-phone').value.trim() || null,
        pin: $b('#alb-pin').value.trim() || null,
        faceSearch: $b('#alb-face').checked,
      };
      if (!form.title) { toast('Nhập tên album'); return; }
      busy(e.currentTarget, 'Đang tạo album…');
      const r = await window.api.albumCreate(historyId, form);
      if (r.cancelled) { unbusy(e.currentTarget); return; }
      if (!r.success) return createView(historyId, { ...s, title: form.title, shootDate: form.shootDate, faceSearch: form.faceSearch }, r.message);
      albumView(historyId, r.album, r.album.customerMessage ? 'Đã tạo album và copy tin nhắn gửi khách (có link) — dán vào Zalo' : 'Đã tạo album và copy link — dán gửi khách qua Zalo', r.finalFolderId);
      if (form.faceSearch) scanFaces(historyId);
    };
  }

  async function openAlbumDialog(historyId) {
    if (!historyId) { toast('Chưa có buổi upload nào'); return; }
    show('<p class="alb-sub" style="margin:0">Đang kết nối Snappy Album…</p>');
    const st = await window.api.albumStatus();
    if (!st.connected) return connectView(historyId);
    if (!catalog) {
      const c = await window.api.albumCatalog();
      if (!c.success) return c.message && /token|kết nối/i.test(c.message) ? connectView(historyId, c.message) : (close(), toast(c.message, 4500));
      catalog = c;
    }
    const r = await window.api.albumPrepare(historyId);
    if (!r.success) { close(); toast(r.message, 4500); return; }
    if (r.album) return albumView(historyId, r.album, null, r.finalFolderId);
    createView(historyId, r.suggest);
  }

  window.openAlbumDialog = openAlbumDialog;
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  const doneBtn = document.getElementById('btn-album');
  if (doneBtn) doneBtn.addEventListener('click', () => openAlbumDialog(currentHistoryId));
})();
