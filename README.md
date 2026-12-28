# Agent review code và tạo testcase

Khi có Pull Request vào nhánh chính (`main`/`master`) của một repo `bamboosg` (mở mới, thêm commit, mở lại),
agent phân tích diff, tìm cả các chức năng bị ảnh hưởng, rồi viết bộ testcase vào Google Sheet
**"Testcase review code"** trên Google Drive. Push thẳng vào nhánh chính (không qua PR) cũng được review.

## Cách hoạt động

1. Repo được theo dõi có file `.github/workflows/review-on-merge.yml` (mẫu ở `examples/`), gọi workflow
   dùng chung `.github/workflows/notify-review.yml` của repo này.
2. Workflow gửi `{repo, pr, after, ref}` (PR) hoặc `{repo, before, after, ref}` (push) tới web app Apps Script (`src/Code.gs`).
3. Apps Script xếp hàng rồi chạy nền: hỏi GitHub xem PR/commit có thật và còn mới nhất không, lấy diff của PR.
   Claude đọc diff, tự tìm (`search_code`) và đọc (`read_file`) những chỗ đang dùng hàm/component/API bị sửa
   để xác định chức năng bị ảnh hưởng, rồi review và viết testcase.
4. Kết quả ghi vào Sheet: tab **Tổng hợp** (mỗi lần review một dòng) và một tab chi tiết
   (tóm tắt, rủi ro, vấn đề khi review, chức năng bị ảnh hưởng, bảng testcase có cột Phạm vi —
   "Thay đổi trực tiếp" / "Chức năng bị ảnh hưởng" —, Kết quả thực tế / Trạng thái).

Mỗi commit đầu (head) của PR chỉ được review một lần; commit vào nhánh chính đến từ PR đã review thì bỏ qua.
 Không cần mã bí mật trong GitHub; khoá Claude và token GitHub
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
