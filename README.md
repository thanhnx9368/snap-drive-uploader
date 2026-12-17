# Snappy Drive

<p align="center"><img src="assets/icon.png" width="128" alt="Snappy Drive"></p>

App macOS tự động upload ảnh lên **Google Drive hoặc Google Photos ngay trong lúc Lightroom đang export** — không phải đợi export xong rồi mới kéo cả folder lên. Kèm xem Drive và tải ảnh về máy. Làm cho Snappy Photo Studio.

> **Việc cần làm sớm:** tạo [Client ID riêng](#tạo-client-id-riêng). Client ID dùng chung của rclone [sẽ ngừng hoạt động trong năm 2026](https://rclone.org/drive/#making-your-own-client-id); sau đó app không đăng nhập Google được nữa nếu chưa có Client ID riêng.

## Có gì mới ở 2.5

- **Thông báo Telegram** (Cài đặt → *Thông báo Telegram*): upload xong (kèm nút lấy link gửi khách), upload bị dừng / lỗi / đứng yên 10 phút, Google bắt đăng nhập lại (nhắc trước 1 ngày khi dùng Client ID riêng ở chế độ Testing), Drive sắp đầy, tiến độ trong một tin tự cập nhật, tóm tắt cuối ngày
- **Điều khiển từ điện thoại:** `/trangthai`, `/link tên khách`, `/homnay`, `/drive`, `/tamdung`, `/tieptuc`. Bot chỉ nghe đúng tài khoản hoặc nhóm đã kết nối
- Mất mạng thì tin được giữ lại và gửi bù khi có mạng, ghi rõ giờ xảy ra. Mã bot cất trong Keychain của Mac
- Có thể gửi vào nhóm có trợ lý, và ẩn tên khách trong tin
- **Thay ảnh buổi cũ, giữ link (2.5.6):** Buổi đã tải lên → *Thay ảnh…* → chọn thư mục vừa xuất lại từ Lightroom. App so trước số ảnh thay / thêm / không còn, đè ảnh trùng tên ngay trong file cũ (giữ link, album giữ tim khách), ảnh cũ không còn thì chuyển vào `_Bản cũ` (không xoá), xong tự cập nhật album
- **Tự chọn ảnh: phóng to lưới (2.5.5):** thanh trượt cỡ ảnh, chụm 2 ngón trên trackpad, hoặc ⌘+ / ⌘− (⌘0 về mặc định); ô to thì ảnh tự nét hơn, app nhớ cỡ đã chọn
- **Lọc ảnh: duyệt thư mục ngay trong app (2.5.4):** bấm ô thư mục ở trang Lọc ảnh khách chọn sẽ mở trang duyệt có ảnh xem trước, rồi bấm *Lọc thư mục này*; vẫn có thể mở bằng hộp thoại Finder
- **Nút Làm mới (2.5.3):** góc phải tiêu đề các trang Tải ảnh lên, Tải ảnh về, Lọc ảnh, Buổi đã tải lên, Cài đặt; hoặc bấm ⌘R ở bất kỳ trang nào
- **Lọc ảnh ngay trên link Google Drive (2.5.2):** trang Lọc ảnh khách chọn → *Ảnh ở đâu: Link Google Drive*. Dán link thư mục thợ gửi + mã khách chọn, app chỉ tải đúng những ảnh đó về (không tải cả thư mục), chia nhóm như lọc thường, kèm log
- **Tải ảnh về (2.5.1):** có nút *Tạm dừng* / *Tiếp tục* cho từng lượt; lịch sử tải về được giữ lại khi tắt hoặc cập nhật app; lượt đang tải dở lúc tắt app tự tải tiếp khi mở lại (chỉ tải phần còn thiếu)

## Có gì mới ở 2.4

- **Tự chọn ảnh trên lưới** (trang Lọc ảnh khách chọn → *Tự chọn ảnh*): bấm vào ảnh để chọn, giữ Shift để chọn cả dải, bấm đúp để xem to rồi bấm phím cách để chọn / bỏ chọn. Hợp để nhặt 40–50 tấm đăng Facebook mà không phải copy từng ảnh
- **Thu nhỏ để đăng Facebook:** chép ra ảnh JPG cạnh dài 2048px (cỡ Facebook giữ nét nhất), ảnh gốc giữ nguyên
- *Copy mã đã chọn* để gửi khách hoặc lưu lại

## Có gì mới ở 2.3

- **Lọc ảnh khách chọn:** dán nguyên tin nhắn khách gửi (mỗi mã một dòng, cách nhau dấu phẩy, lẫn chữ đều được), xem trước mã nào có / thiếu, rồi chép đúng những ảnh đó vào thư mục `Lọc` kèm log. Tìm đúng mã (không lấy nhầm `08860` khi tìm `0886`), chọn lấy JPG (mặc định), RAW + `.xmp` hoặc cả hai, có thể tìm cả trong thư mục con, chia nhóm bằng dòng có dấu hai chấm (VD `Album:`), chép xong bấm *Tải lên Drive* là đẩy luôn thư mục Lọc lên

## Có gì mới ở 2.2

- **Giao diện mới** sáng / tối, menu xếp theo việc, màn hình tải lên chia 3 bước, có trang Hướng dẫn trong app
- **Sang tháng mới chỉ cần một cú bấm:** app tự tìm thư mục tháng theo ngày chụp (VD `2026 › T12`), chưa có thì hỏi để tạo
- **Không quên buổi dở:** mở app là nhắc buổi gần đây còn thiếu ảnh, bấm *Tải tiếp*; có danh sách thư mục vừa dùng
- **Nói rõ lý do khi dừng hoặc chậm:** hết hạn đăng nhập, rút ổ cứng, Google giới hạn tốc độ; ảnh nào lỗi thì hiện lý do cạnh ảnh đó
- **Tải về** viết lại: kiểm tra từng ảnh có nguyên vẹn không (MD5), đứt mạng thì nối tiếp, không bao giờ ghi đè ảnh có sẵn trên máy
- **Tải lên:** nhớ ảnh đã lên theo từng nơi lưu, không tạo ảnh trùng khi mạng chậm, tự giảm số luồng khi Google giới hạn
- **Trợ lý tạo Client ID riêng** trong Cài đặt; đăng nhập bị huỷ giữa chừng không làm mất kết nối đang có
- **Xoá / chia sẻ trên Drive** theo ID nên không nhầm khi có hai mục trùng tên
- App bị tắt đột ngột thì lần mở sau tự dọn tiến trình rclone còn sót

## Có gì mới ở 2.0

- **Chọn thư mục ngay trong app**: duyệt ổ đĩa, xem trước thumbnail
- **Google Photos**: upload vào album, tự đặt tên theo `dd/mm Tên khách`
- **Thư mục trên Drive**: duyệt *Drive của tôi* / *Được chia sẻ*, tạo thư mục, copy link công khai, chuyển vào thùng rác, tải về
- **Tải ảnh về** từ link Drive người khác gửi
- **Một tiến trình `rclone rcd` duy nhất** thay vì mỗi ảnh một tiến trình

---

Chọn folder Lightroom export ra, chọn thư mục tháng trên Drive, bấm **Bắt đầu tải lên**. Ảnh nào export xong là được đẩy lên ngay; khi hết ảnh mới, app tự đối chiếu với Drive và báo hoàn tất để bạn gửi link cho khách.

## Tính năng

**Upload**
- Upload từng ảnh ngay khi export xong (file không đổi trong ~3 giây), mặc định 8 ảnh song song (chỉnh trong Cài đặt)
- Tự thử lại khi lỗi mạng (sau 5s, 15s, 45s); khi hết ảnh mới sẽ đối chiếu tên + dung lượng với Drive, thiếu file nào thì upload lại
- Ảnh export lại (đã sửa) tự thay bản cũ trên Drive; file trùng tên có sẵn trên Drive (không do app upload) không bị đè
- Tạm dừng / tiếp tục, Dừng (ảnh đang lên vẫn chạy nốt), Huỷ ngay
- Chạy lại folder cũ thì chỉ upload ảnh mới — app nhớ ảnh nào đã lên

**Thư mục trên Drive**
- Lưu link **thư mục tháng** (VD `T11`), tối đa 8 tháng gần nhất để chọn nhanh
- Mỗi buổi chụp tự tạo thư mục **`dd/mm Tên khách`** trong thư mục tháng; đã có thì upload tiếp vào đó
- Ngày chụp lấy từ EXIF của ảnh, tên khách lấy theo tên folder (tự bỏ ngày ở đầu)
- Ngày chụp không cùng tháng với thư mục đang chọn thì app báo và đưa sẵn nút chuyển sang đúng tháng
- **Copy link cho khách**: bật chia sẻ *"Ai có link đều xem được"* cho thư mục khách rồi copy link

**Giao diện**
- Nền sáng (mặc định), tối hoặc theo máy
- Kéo thả folder vào app (hoặc ⌘O)
- Danh sách ảnh có thumbnail và trạng thái từng ảnh (đọc được cả RAW qua QuickLook); chuyển dạng danh sách / lưới
- Bấm vào ảnh để xem lớn — `←` `→` chuyển ảnh, `Esc` đóng
- **Buổi đã tải lên** (Copy link khách / Mở Drive / Tải tiếp) và **Nhật ký** chi tiết
- Phím tắt: ⌘O chọn thư mục, ⌘1 – ⌘5 chuyển trang, ⌘, mở Cài đặt
- Tiến độ hiện trên thanh menu macOS và badge trên Dock; thông báo khi upload xong
- Chặn máy ngủ khi còn upload; tuỳ chọn cho máy sleep sau khi xong

## Yêu cầu

- macOS trên chip Apple (M1 trở lên)
- [rclone](https://rclone.org) đã cài và kết nối Google Drive với tên remote là **`drive`** — app có sẵn nút kết nối trong **Cài đặt**
- Muốn upload lên Google Photos: kết nối thêm remote **`gphotos`** (nút *Kết nối* ở dòng Google Photos trong Cài đặt)

```bash
brew install rclone
```

## Cài đặt

1. Mở file `Snappy Drive-<phiên bản>-arm64.dmg`, kéo **Snappy Drive** vào **Applications**
2. Lần đầu mở: **chuột phải vào app → Mở → Mở** (app chưa ký bằng tài khoản Apple Developer nên macOS sẽ chặn nếu mở bằng double-click)
3. Vào **Cài đặt** → bấm **Kết nối** ở dòng Google Drive → đăng nhập Google trên trình duyệt
4. Tạo [Client ID riêng](#tạo-client-id-riêng) (một lần, khoảng 10 phút)

### Tạo Client ID riêng

Trong app: **Cài đặt → Làn riêng tới Google → Hướng dẫn từng bước**. Mỗi bước có nút mở đúng trang. Tóm tắt:

1. [Tạo dự án](https://console.cloud.google.com/projectcreate) tên `Snappy Drive`
2. [Bật Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com)
3. [Khai báo app](https://console.cloud.google.com/auth/overview): **Get started**, loại **External**
4. [Thêm Gmail của bạn](https://console.cloud.google.com/auth/audience) vào **Test users**
5. [Tạo client](https://console.cloud.google.com/auth/clients) loại **Desktop app** rồi **Download JSON**
6. Trong app bấm **Chọn file JSON…** và đăng nhập

Dừng ở đây thì Google bắt đăng nhập lại mỗi 7 ngày. Muốn khỏi, bấm **Publish app** ở trang bước 4 (Google có thể đòi thêm link trang chủ và trang quyền riêng tư ở mục Branding).

## Cách dùng

1. **Lần đầu tiên**: ở mục *Lưu ảnh vào đâu?*, dán link thư mục tháng (VD `T11`), đặt tên gợi nhớ (VD `T11/2026`) → **Lưu**. Các tháng sau app tự tìm thư mục đúng tháng và hiện nút để chuyển; muốn tự chọn thì bấm **Thêm**.
2. **Mỗi buổi chụp**:
   - Kéo thả folder Lightroom export ra vào app
   - Kiểm tra *Ngày chụp* và *Tên khách* (đã điền sẵn), có thể nhập *Số ảnh dự kiến* để thấy % và thời gian còn lại
   - Bấm **Bắt đầu tải lên** — có thể bấm trước khi export, ảnh ra đến đâu lên đến đó
3. Export trong Lightroom như bình thường. Có thể thu nhỏ app, tiến độ hiện trên thanh menu.
4. Khi app báo **Hoàn tất**: bấm **Copy link cho khách** để gửi link xem công khai, rồi **Dừng** → **Buổi chụp mới**.

Kết quả trên Drive:

```
T11                         ← thư mục tháng (bạn dán link)
 ├─ 13/11 Thôi nôi Bảo An   ← app tự tạo
 └─ 14/11 Kỷ yếu Khánh Vân
```

### Tuỳ chọn nâng cao

| Tuỳ chọn | Tác dụng |
|---|---|
| Lưu thẳng vào thư mục tháng, không tạo thư mục khách | Không tạo thư mục khách, upload vào chính thư mục đang chọn |
| Sleep máy sau khi xong | Cho Mac ngủ sau N phút kể từ khi upload xong mà không có ảnh mới |
| Chỉ upload từ mã ảnh | Bỏ qua các file có tên đứng trước mã này (VD `_NXT3311`) |
| Đè file trùng tên trên Drive | Thay cả file trùng tên đã có sẵn trên Drive |

### Dữ liệu app lưu ở đâu

| File | Nội dung |
|---|---|
| `<folder ảnh>/appuploadanh-log.json` | Danh sách ảnh đã upload của folder (để lần sau không upload lại) |
| `<folder ảnh>/upload-logs/upload-log-YYYY-MM-DD.txt` | Nhật ký chi tiết theo ngày |
| `~/Library/Application Support/snappy-drive/settings.json` | Thư mục tháng đã lưu, tuỳ chọn, lịch sử các buổi upload, cài đặt Telegram (mã bot đã mã hoá bằng Keychain) |
| `~/Library/Application Support/snappy-drive/telegram-queue.json` | Tin Telegram chưa gửi được (mất mạng), gửi bù ở lần sau |
| `~/Library/Application Support/snappy-drive/downloads.json` | Lịch sử tải về (100 lượt gần nhất); lượt đang dở lúc tắt app sẽ tự tải tiếp |

Các file log trong folder ảnh **không** được upload lên Drive.

## Phát triển

```bash
npm install
```

```bash
npm start
```

Build bản macOS (dmg + zip) vào thư mục `dist/`:

```bash
npm run build:mac
```

### Cấu trúc code

| File | Vai trò |
|---|---|
| `main.js` | Electron main process: cửa sổ, IPC, thông báo, thanh menu, sáng/tối, lưu cài đặt & lịch sử, duyệt ổ đĩa, xem Drive, protocol `snappy://` cho thumbnail |
| `rclone-rc.js` | Chạy và gọi một tiến trình `rclone rcd` dùng chung cho phần tải lên và duyệt Drive (HTTP, mật khẩu ngẫu nhiên, chỉ nghe 127.0.0.1). Phân loại lỗi Google |
| `uploader.js` | Engine upload: theo dõi folder, hàng đợi, thử lại, đối chiếu với nơi lưu, log JSON |
| `downloads.js` | Quản lý các lượt tải về: đọc link, chỗ lưu, tự thử lại, tiến độ, huỷ |
| `drive-download.js` | Bộ máy tải về: gọi thẳng Google Drive, nhiều ảnh cùng lúc, nối tiếp khi đứt, so MD5 |
| `drive-target.js` | Tìm / tạo thư mục khách trên Drive (xử lý dấu `/` trong tên) |
| `rclone-auth.js` | Đăng nhập Google cho rclone, sửa trên bản sao của `rclone.conf` |
| `drive-api.js` | Gọi Google Drive theo ID: xoá, chia sẻ, thư mục tháng, tải file |
| `test/` | Test tự động, chạy bằng `npm test` (không đụng Google Drive thật) |
| `photo-filter.js` | Lọc ảnh khách chọn: đọc mã từ tin nhắn, tìm ảnh, chép ra thư mục Lọc |
| `replace.js` | Thay ảnh buổi cũ bằng bản xuất mới: so với Drive, chuyển ảnh thừa vào `_Bản cũ` |
| `drive-filter.js` | Lọc ngay trên link Google Drive: liệt kê thư mục Drive, khớp mã, chỉ tải ảnh được chọn |
| `telegram.js` | Gọi Telegram Bot API: hàng đợi gửi bù, sửa tin tại chỗ, nhận lệnh (long polling), ghép đôi bằng mã `/start` |
| `telegram-notify.js` | Chọn tin gì gửi lúc nào (xong, lỗi, đứng yên, đăng nhập, Drive đầy, tóm tắt ngày) và trả lời lệnh từ điện thoại |
| `exif.js` | Đọc ngày chụp (EXIF) từ JPG / TIFF / RAW dạng TIFF |
| `preload.js` | Cầu nối an toàn giữa giao diện và main process |
| `index.html`, `renderer.js`, `styles.css` | Giao diện |
| `assets/` | Logo và icon app |

Trừ `main.js`, `preload.js` và giao diện, các file còn lại không phụ thuộc Electron nên test được bằng Node thuần.

### Chạy thử không đụng Drive thật

Tạo một file cấu hình rclone giả trỏ `drive:` về thư mục trên máy; `SNAPPY_USER_DATA` tách cài đặt khỏi bản thật:

```bash
mkdir -p /tmp/snappy-test/drive && cd /tmp/snappy-test/drive && printf '[drive]\ntype = local\n' > ../fake.conf && SNAPPY_USER_DATA=/tmp/snappy-test/data RCLONE_CONFIG=/tmp/snappy-test/fake.conf npx electron /đường/dẫn/tới/AppUploadAnh
```

Thêm `SNAPPY_TG_API=http://127.0.0.1:<cổng>` để trỏ phần Telegram vào một máy chủ Telegram giả (khi đó app không mở Telegram thật mà ghi link ghép đôi ra `tg-open-url.txt` trong thư mục dữ liệu).

Ảnh sẽ được "upload" vào `/tmp/snappy-test/drive`. Remote giả không có ID thư mục, nên hãy bật *Lưu thẳng vào thư mục tháng, không tạo thư mục khách*.

## Xử lý sự cố

| Hiện tượng | Cách xử lý |
|---|---|
| macOS báo không mở được app | Chuột phải vào app → **Mở** |
| "rclone chưa cài đặt" | `brew install rclone` rồi bấm **Kiểm tra lại** |
| "Mất kết nối Google Drive" | Mở **Cài đặt** → **Kết nối lại** (token Google hết hạn) |
| "Google chặn upload" | Đã chạm giới hạn ~750GB/ngày của Google hoặc Drive hết dung lượng. App tự tạm dừng — bấm **Tiếp tục** khi muốn thử lại |
| Tải về báo không có quyền | Nhờ người gửi chia sẻ link cho tài khoản Google bạn đang dùng trong app |
| Chậm, báo Google giới hạn tốc độ | Đang dùng Client ID chung của rclone. Tạo [Client ID riêng](#tạo-client-id-riêng) |
| Cứ 7 ngày phải đăng nhập lại | Client ID riêng chưa bấm **Publish app** — xem [Tạo Client ID riêng](#tạo-client-id-riêng) |
| Ảnh báo "Không đè" / trùng tên | Trên Drive đã có file cùng tên khác nội dung. Bật *Đè file trùng tên trên Drive* nếu muốn thay |
| Ảnh báo lỗi sau nhiều lần thử | Bấm **Kiểm tra** để thử lại ngay; lý do hiện cạnh tên ảnh, chi tiết ở **Nhật ký** |
