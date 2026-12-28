# Agent review code và tạo testcase

Khi có Pull Request vào nhánh chính (`main`/`master`) của một repo `bamboosg` (mở mới, thêm commit, mở lại),
agent phân tích diff, tìm cả các chức năng bị ảnh hưởng, rồi viết bộ testcase vào Google Sheet
**"Testcase review code"** trên Google Drive. Push thẳng vào nhánh chính (không qua PR) cũng được review.

## Cách hoạt động

Apps Script **không gọi GitHub và không giữ token GitHub**. Việc đọc PR và source do Claude Managed Agent
**"Review PR → Testcase"** (Claude Console) làm, qua GitHub MCP `https://api.githubcopilot.com/mcp` với thông tin
đăng nhập trong vault **"PM assistant vault"**. Agent chỉ được bật các tool đọc của GitHub MCP; mọi tool ghi đều tắt.

1. Yêu cầu review đến từ GitHub Action (`.github/workflows/notify-review.yml`, khi PR mở / có commit mới /
   push thẳng vào nhánh chính) hoặc từ trang web của app (dán link PR, gồm cả repo `ebisol/boleto-*`).
2. `processQueue` tạo một phiên cho agent. Agent đọc diff, tự đọc thêm file để tìm chức năng bị ảnh hưởng,
   rồi gọi custom tool `save_review`.
3. Lượt `processQueue` sau (mỗi ~45 giây khi có việc) đọc sự kiện của phiên, lấy kết quả và ghi vào Sheet:
   tab **Tổng hợp** và một tab chi tiết (vấn đề, chức năng bị ảnh hưởng, testcase có cột Phạm vi).

Cài đặt agent: chạy `setupAgent()` một lần trong trình soạn thảo (tạo môi trường + agent, lưu `AGENT_ID`,
`ENVIRONMENT_ID`, `VAULT_ID` vào Script Properties). Sửa prompt/tool rồi chạy lại để cập nhật agent.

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
