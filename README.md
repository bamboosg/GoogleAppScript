# Agent review code và tạo testcase

Khi có merge (push) vào nhánh chính (`main`/`master`) của một repo `bamboosg`, agent review thay đổi
bằng Claude và viết bộ testcase vào Google Sheet **"Testcase review code"** trên Google Drive.

## Cách hoạt động

1. Repo được theo dõi có file `.github/workflows/review-on-merge.yml` (mẫu ở `examples/`), gọi workflow
   dùng chung `.github/workflows/notify-review.yml` của repo này.
2. Workflow gửi `{repo, before, after, ref}` tới web app Apps Script (`src/Code.gs`).
3. Apps Script xếp hàng rồi chạy nền: hỏi GitHub xem commit có thật và đã nằm trên nhánh chính chưa,
   lấy diff (cả đợt push hoặc commit cuối, kèm thông tin PR nếu có), gửi Claude review và viết testcase.
4. Kết quả ghi vào Sheet: tab **Tổng hợp** (mỗi lần merge một dòng) và một tab chi tiết cho mỗi lần merge
   (tóm tắt, rủi ro, vấn đề khi review, bảng testcase có cột Kết quả thực tế / Trạng thái).

Mỗi commit chỉ được review một lần. Không cần mã bí mật trong GitHub; khoá Claude và token GitHub
chỉ nằm trong Script Properties.

## Cài đặt (một lần)

1. Bật Apps Script API: https://script.google.com/home/usersettings
2. Trong Cloud Shell hoặc máy có Node:

       npm i -g @google/clasp
       clasp login --no-localhost
       git clone https://github.com/bamboosg/GoogleAppScript && cd GoogleAppScript
       clasp create --type standalone --title "Review testcase agent" --rootDir src
       clasp push -f
       clasp deploy -d "v1"

3. Mở project (`clasp open`), vào **Project Settings → Script Properties**, thêm:
   - `ANTHROPIC_API_KEY`: khoá Claude API
   - `GITHUB_TOKEN`: fine-grained token chỉ đọc (Contents: Read, Metadata: Read) cho các repo bamboosg
   - Tuỳ chọn: `CLAUDE_MODEL` (mặc định `claude-sonnet-5-5`), `DRIVE_FOLDER_ID`, `ALLOWED_OWNER`
4. Trong trình soạn thảo, chạy hàm `setup` một lần để cấp quyền và tạo Sheet. Có thể chạy `testLatest` để thử.
5. **Deploy → Manage deployments → Web app**: Execute as *Me*, Who has access *Anyone*. Copy link web app
   vào `REVIEW_WEBAPP_URL` trong `.github/workflows/notify-review.yml`.
6. Thêm `examples/review-on-merge.yml` vào `.github/workflows/` của từng repo muốn theo dõi.

## Cập nhật code

Sửa `src/`, rồi `clasp push -f && clasp deploy -i <DEPLOYMENT_ID>` để giữ nguyên link web app.
