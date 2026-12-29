# SCALVIS — Danh sách lỗi nghiêm trọng & tối ưu Token (Cập nhật 29/12/2026)

> File này ghi lại các lỗi gây **đốt token nặng**, **vòng lặp vô ích**, hoặc **sai lệch kết quả thật** đo trực tiếp từ log và mã nguồn `scalably-dev-hub` giai đoạn 28–29/12/2026.

---

## P0 — Đốt Token Nghiêm Trọng Nhất (Nên sửa ngay)

### 1. Session `conversationId` của BA / QA / OPS / PM không bao giờ tự reset khi phình to
- **Bằng chứng thực tế:** Ảnh log 28/12 ghi nhận `SCALVIS BA` đốt **1,251k tokens (~1.25 triệu token) chỉ trong 1 lượt chạy** (346.4s) vì cứ `resume` mãi cùng một `conversationId` cũ qua hàng chục lượt quét Discord.
- **Tác động:** Đốt quota cực nhanh (gấp 5–10x bình thường), làm agent chậm và hay bị timeout.
- **Cách sửa:**
  - Theo dõi `turnCount` hoặc `totalTokens` (từ `usage` của CLI) cho từng role (`pm`, `ba`, `dev`, `qa`, `ops`).
  - Tự động **ngắt `conversationId` cũ & mở phiên mới** (giữ lại tóm tắt 3–5 lượt gần nhất từ `chat-memory.mjs`) khi `inputTokens >= 180k` hoặc quá `12–15 lượt` trên cùng 1 phiên.

### 2. `GET /api/tasks` trả nguyên 277 KB (`tasks.json`) gồm toàn bộ 56 task đã `done`
- **Vị trí:** `server.mjs` dòng `5178` (`return sendJson(res, 200, readTasksStore())`).
- **Bằng chứng thực tế:** `tasks.json` hiện nặng **277.2 KB (~70,000 tokens)**. Mỗi lần BA / PM / DEV / QA / OPS gọi `GET /api/tasks` là nhồi thẳng ~70k token lịch sử `done` (kèm `description`, `qaNotes`, `opsNotes` rất dài) vào context window.
- **Cách sửa:**
  - Hỗ trợ query filter chuẩn trên `GET /api/tasks`: `?status=open` (loại `done`), `?compact=1` (chỉ trả `id, code, title, status, featureCode, branchName, priority, qaVerdict` — giảm từ ~277 KB xuống **< 4 KB**!), và `GET /api/tasks/:id` khi cần đọc chi tiết 1 task duy nhất.
  - Cập nhật prompt của cả 5 agent luôn gọi `/api/tasks?status=open&compact=1` mặc định.

### 3. Thiếu trạng thái `blocked` & không đọc lịch `startDate` → vòng lặp vô ích `PM ↔ DEV ↔ QA`
- **Bằng chứng thực tế:** Log 28–29/12 ghi nhận `QA` dính **79 lần từ khóa `loop/duplicate`**, `TASK-33` (chờ BE + Design copy) và `TASK-57` (tiêu đề ghi rõ `[Lịch 08/01–22/01]`) vẫn bị giữ ở `in_progress`, dẫn tới **6 escalation đối chất QA↔DEV** và hàng chục lượt chạy thừa đốt token.
- **Cách sửa:**
  - Thêm status `blocked` (kèm `blockedReason`, `startDate` / `blockedUntil`).
  - Tự nhận diện `[Lịch DD/MM]` ở tương lai → gắn `blocked` tới ngày bắt đầu.
  - `Auto-Pilot`, `PM`, `DEV`, `QA` **bỏ qua hoàn toàn** task `blocked`, chỉ tự mở lại khi tới ngày, có tin nhắn Discord mới liên quan, hoặc người dùng bấm "Gỡ chặn".

### 4. BA bị `quota/429` tới 27 lần vì không debounce tin nhắn Discord + resume phiên quá lớn
- **Bằng chứng thực tế:** Log BA ghi nhận **27 lần `quota/429`** (gấp 5 lần DEV). Khi Chị Vân / Anh Đăng nhắn 3–4 câu rời trong 10 giây, Discord Watcher kích hoạt BA chạy liên tiếp nhiều lượt trong khi mỗi lượt lại resume phiên hàng trăm nghìn token.
- **Cách sửa:**
  - Thêm **debounce 10–15 giây** trên Discord Watcher trước khi bắn trigger cho BA (gom mọi tin nhắn liên tiếp trong cùng 1 kênh thành 1 lần gọi BA duy nhất).
  - Kết hợp auto-reset `conversationId` ở mục #1 để mỗi lần BA quét tin mới chỉ tốn ~15–25k token thay vì 500k–1.25M token.

---

## P1 — Hiệu năng App, Quy trình Git, Escalation & Kiểm chứng Thật

### 5. Spam Escalation trùng & không tự đóng khi task đã `done`
- **Bằng chứng thực tế:** Trong `escalations.json` hiện có **16 escalation đang mở**, trong đó:
  - `TASK-57: QA ↔ Dev đã đối chất 1 vòng nhưng chưa chốt` bị tạo **trùng 3 lần** (`28/12`, `28/12`, `29/12`).
  - `TASK-33: QA ↔ Dev đã đối chất 1 vòng nhưng chưa chốt` bị tạo **trùng 3 lần** (`28/12`, `28/12`, `29/12`).
  - Hơn phân nửa escalation mở thuộc các task **đã `done` từ 23–29/12** (`TASK-23`, `TASK-27`, `TASK-50..55`, `TASK-58..61`), làm tab **Chờ** luôn báo số giả gây nhiễu.
- **Cách sửa:**
  - Dedupe trong `POST /api/escalations`: nếu đã có escalation `open` cùng `taskId` + `title` tương tự thì chỉ cập nhật `updatedAt`, **không tạo dòng mới**.
  - Auto-resolve mọi escalation gắn với `taskId` ngay khi task chuyển sang `done` (trừ mục ghi rõ cần xác nhận sau deploy).

### 6. DEV gặp `156 lần needsLogin`, `56 lần git err`, `10 lần ECONNREFUSED (:3000)`
- **Bằng chứng thực tế:** Quét `chat-transcript.json` (DEV) thấy DEV cứ thử gọi lại MD/Figma dù phiên đã báo `needsLogin`, nhiều lần lỗi `git checkout/merge` do working tree bẩn/nhánh tồn tại sẵn, và QA/DEV gọi `localhost:3000` khi server Next.js chưa bật (`ECONNREFUSED`).
- **Cách sửa:**
  - **Pre-flight check trước khi chạy QA:** tự kiểm tra `http://localhost:3000` (hoặc tự bật/báo rõ chưa chạy dev server) trước khi gọi QA, tránh QA đánh FAIL oan rồi đá ngược về DEV.
  - **Fail-fast cho `needsLogin`:** nếu `readMd` / `captureFigma` trả `needsLogin: true` sau khi đã thử `safeStorage` auto-login, dừng gọi lại cùng URL trong phiên đó thay vì thử lặp.
  - **Git hygiene tự động:** trước khi chuyển nhánh Feature, kiểm tra `git status` sạch (hoặc stash an toàn) thay vì để lệnh `git checkout` lỗi giữa chừng.

### 7. File lịch sử chat HTML phình to không giới hạn (`> 1 MB` / file)
- **Bằng chứng thực tế (29/12):**
  - `chat-transcript.json`: **1,198.7 KB** (300 turns)
  - `qa-chat-history.json`: **1,134.0 KB**
  - `ops-chat-history.json`: **672.0 KB**
  - `ba-chat-history.json`: **469.7 KB**
- **Tác động:** Mỗi lần lưu/mở tab đều serialize & ghi đè >1 MB HTML, gây nặng RAM và lag UI Electron.
- **Cách sửa:** Giới hạn lưu tối đa **40–50 card gần nhất** trong `*-chat-history.json` (phần cũ hơn archive sang file tháng hoặc cắt gọn `---DETAILS---`).

### 8. Khóa cứng luật `1 Feature = 1 Nhánh (tách từ origin/main) = 1 PR`
- **Bằng chứng thực tế:** Sáng 29/12 AI tạo tới **6 PR lẻ/trùng (`#1527–#1531`)** cho cùng `FEAT-004`, phải đóng tay toàn bộ để gom vào PR `#1534`.
- **Cách sửa:** Trước khi tạo PR trong OPS/DEV, kiểm tra nhánh `featureBranches[featureCode]` và danh sách PR đang mở trên GitHub — nếu đã có nhánh Feature thì commit chung vào đó thay vì tách nhánh lẻ theo từng `TASK-xx`.

### 9. Bắt buộc "Bằng chứng thật" (Proof-of-Work) trước khi báo Done / hỏi BE
- **Bằng chứng thực tế:**
  - Hỏi anh Tâm suýt thừa câu về `/reviews/summary` trong khi tự `fetch` 3 giây là biết Guest gọi `200 OK`.
  - Task UI đôi lúc thiếu ảnh `after` để người dùng đối chiếu trực tiếp.
- **Cách sửa:**
  - Prompt DEV/QA bắt buộc tự `fetch` kiểm tra API staging trước khi viết câu hỏi cho BE.
  - Task UI bắt buộc đính kèm `afterScreenshotFile` trước khi QA cho `PASS`.

### 10. Cache tóm tắt MD Spec theo URL (`readMd` đang cắt 32,000 ký tự lặp lại)
- **Vị trí:** `electron-headless.cjs` (`mainText.slice(0, 32000)`).
- **Tác động:** BA, DEV, QA cùng đọc lại 1 file MD 3 lần → mỗi lần tốn thêm ~8k–10k tokens.
- **Cách sửa:** Lưu cache nội dung MD + timestamp trong `knowledge.json` (TTL 2–4 giờ) hoặc ghi bản tóm tắt chuẩn lên chính task để DEV/QA không phải kéo lại cả 32k ký tự.

---

## P2 — Lỗi nhỏ / Test kỹ thuật còn tồn

### 11. 2 unit test cũ bị fail trong `tests/app-update.test.mjs`
- **Bằng chứng thực tế:** `app update endpoint finds the newest local installer` và `same-version installer finished moments after the build is not flagged newer...` đang fail (do thay đổi đường dẫn/mặc định `dist` local).
- **Cách sửa:** Cập nhật fixture/mock trong `tests/app-update.test.mjs` cho độc lập với thư mục `dist/` thật trên máy.

---

## Đã sửa xong trong đợt 28–29/12 (Chờ build cài lên Desktop)
- [x] **Code Automation #1 — BA Pre-Filter kênh chung (`shouldTriggerBaForWatchMessage`, `server.mjs`):** Lọc trước bằng `annotateMessagesForMe`, bỏ qua tin nhắn không liên quan (`@Hoàng`, `@Tâm`, tin của chính bạn) với **0 token**.
- [x] **Code Automation #5 — QA Precheck Short-Circuit (`runQaPrecheck`, `server.mjs`):** Luôn chạy `git status` + `tsc --noEmit` + `node --test` kể cả khi QA resume; nếu fail trả thẳng về DEV với **0 token QA**.
- [x] **Code Automation #6 — `1 Feature = 1 PR` thuần code (`POST /api/git/ensure-pr`, `server.mjs`):** Chặn push nhánh `main`/`develop`, kiểm tra PR mở sẵn trước khi tạo mới → **0 PR trùng**.
- [x] **Code Automation #7 — `Auto-Ship` thuần code (`handleDeployWatchAndNotify`, `server.mjs`):** Gọi ngay webhook build staging (bỏ chờ oan 12 phút), poll `buildId` thật của staging, verify HTTP 200, thả 😇 (có verify DOM) → `PATCH done` + tự đóng escalation (**0 token OPS**).
- [x] **Demo Sandbox E2E giả lập 100% (`tests/demo-automation-sandbox.test.mjs`):** Đã kiểm chứng trơn tru cả 4 luồng trên Git bare remote + repo demo + Mock Staging + Mock Webhook + Mock Discord + Mock PR (**16/16 tests PASS**, không đụng data thật).
- [x] **UI Tasks:** Thêm nút lọc `Blocked (N)` vào [public/index.html](public/index.html) để tổng trạng thái khớp 100% `All (N)`.
- [x] **P0 #1 — Auto-reset session phình to (`chat-memory.mjs`, `server.mjs`):** `canResume` tự ngắt phiên khi `turnCount >= 14` hoặc `lastInputTokens >= 180k` → không bao giờ lặp lại cảnh BA đốt 1.25M token/lượt.
- [x] **P0 #2 — `GET /api/tasks?status=open&compact=1` + `GET /api/tasks/:id` (`server.mjs`):** Giảm payload từ 277 KB (~70k token) xuống < 4 KB.
- [x] **P0 #3 — Status `blocked` + tự nhận diện `[Lịch DD/MM]` tương lai (`server.mjs`):** PM/Auto-Pilot/DEV/QA bỏ qua hoàn toàn task `blocked`; đã chuyển `TASK-33` và `TASK-57` sang `blocked`.
- [x] **P0 #4 — Debounce 12s trên Discord Watcher (`server.mjs`):** Gom các tin nhắn liên tiếp trong 12 giây thành 1 lượt gọi BA duy nhất, chống sập `quota/429`.
- [x] **P1 #5 — Dedupe Escalation + dọn sạch tab Chờ (`server.mjs`, `escalations.json`):** Không tạo trùng escalation cùng task/tiêu đề; tự đóng escalation của task đã `done`.
- [x] **P1 #6 — Pre-flight check `:3000` ở `/api/preview/qa` + cắt gọn file chat HTML ≤ 260 KB (`server.mjs`):** Báo rõ `serverDown: true` nếu dev server chưa bật và chặn file `*-chat-history.json` phình >1 MB.
- [x] Fix BA crash 1.2s do resume chéo engine/session (`server.mjs`, `chat-memory.mjs`).
- [x] Fix OPS báo `RUN FAILED` ảo (`think.finish({ ok })`) và `401 Unauthorized` sau restart (`API_TOKEN`).
- [x] Fix `reactDiscordMessage` bấm nhầm tin nhắn khác & báo `reacted: true` ảo → khóa phạm vi trong đúng `li` + verify `reactionMe` (`electron-headless.cjs`).
- [x] Thêm `safeStorage` Vault mã hóa Windows DPAPI: tự đăng nhập lại **MD Tools** & **Staging**, chụp **Figma 2x qua REST API** (không treo 98% WebGL), và **Discord Session Keep-Alive** mỗi 6 giờ (`electron-headless.cjs`, `electron-main.cjs`, `server.mjs`, `public/index.html`).
- [x] Nâng cấp thanh công cụ Tasks dạng Option B 1 dòng + Feature Dropdown + xóa Feature sau merge.
- [x] Tắt `autoPilotOnLaunch` khi mới mở app.
