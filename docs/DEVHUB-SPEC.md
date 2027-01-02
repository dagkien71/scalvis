# Đặc tả kỹ thuật — SCALVIS DevHub (`scalably-dev-hub`)

> **Mục tiêu:** Tài liệu đặc tả kiến trúc, cơ chế cô lập dữ liệu/tiến trình, nhận diện thương hiệu riêng, quy trình Self-Dev và kiểm thử cho **SCALVIS DevHub** — phiên bản/chế độ chạy đội ngũ AI để tự phát triển, kiểm thử và bảo trì chính SCALVIS trên repo `scalably-dev-hub`.

---

## 1. Tổng quan & Vai trò của DevHub

**SCALVIS DevHub** là chế độ chạy độc lập (`isolated instance`) và `workspaceType: "self"` của SCALVIS, dùng để:
- Chạy một instance Electron + Backend (`server.mjs`) riêng biệt (mặc định cổng `4988`), **tách biệt hoàn toàn** với app SCALVIS sản phẩm đang chạy cho repo `scalably-membership-web`.
- Cho phép đội ngũ AI (`PM · BA · DEV · QA · OPS`) và App Studio (`lab`) phát triển trực tiếp trên source code SCALVIS (`scalably-dev-hub`), tự động kiểm tra cú pháp, chạy unit test và hot-reload UI Mobile `/m` mà không cần rebuild `.exe` sau mỗi lần sửa giao diện.

---

## 2. Cơ chế khởi chạy & Cô lập hoàn toàn (Isolation)

### 2.1. Launcher & Lệnh chạy
- **NPM script:** `npm run dev:hub` (`package.json`) → chạy `scripts/launch-devhub.mjs`.
- **PowerShell wrapper (Windows):** `scripts/launch-devhub.ps1`.
- **Cổng mặc định:** `DEVHUB_PORT` (mặc định `4988`, truyền qua `HUB_PORT`).
- **Thư mục `userData` riêng (`DEVHUB_USER_DATA_DIR`):**
  - Windows: `%LOCALAPPDATA%\scalvis-devhub`
  - macOS / Linux: `~/.scalvis-devhub`
  - Khác hoàn toàn với thư mục dữ liệu app chính (`AppData\Roaming\scalvis`), nên `tasks.json`, `config.json`, `escalations.json`, `knowledge.json`, lịch sử chat và session được tách riêng 100%.

### 2.2. Biến môi trường & Bootstrap (`scripts/launch-devhub.mjs` → `electron-main.cjs` → `server.mjs`)
Khi khởi chạy DevHub, launcher thiết lập các biến môi trường:
- `HUB_PORT=4988`
- `SCALVIS_USER_DATA_DIR=<userDataDir riêng>`
- `SCALVIS_INSTANCE_NAME="DevHub AI Team"`
- `SCALVIS_ISOLATED_INSTANCE=1`
- `SCALVIS_APP_ID="com.scalably.scalvis.devhub"`
- `SCALVIS_BOOTSTRAP_WORKSPACE=<repoRoot scalably-dev-hub>`
- `SCALVIS_WORKSPACE_TYPE="self"`

Trong `electron-main.cjs`:
- Đọc `--user-data-dir=...` hoặc `SCALVIS_USER_DATA_DIR` để gọi `app.setPath('userData', resolvedUserData)`.
- Khi `IS_ISOLATED_INSTANCE` bật:
  - Đổi Windows AppUserModelId thành `com.scalably.scalvis.devhub`.
  - Tiêu đề cửa sổ là `SCALVIS · DevHub AI Team` và dùng icon DevHub (`public/icons/devhub-256.png`).
  - Mặc định tắt 24/7 always-on (`closeToTray: false, autoStart: false, preventSleep: false, watchdog: false`) và không tự chạy `headless.startDiscordKeepAlive(6)` để không xung đột với instance chính.
  - Mở cửa sổ ngay khi khởi động (`createMainWindow(IS_ISOLATED_INSTANCE)`).

Trong `server.mjs`:
- `isSelfDevWorkspace(config)` nhận diện `workspaceType === 'self'` hoặc workspace chứa `package.json` (`name === "scalvis"`) + `server.mjs`.
- `ensureUserConfig()` khi boot lần đầu với Self-Dev sẽ tự seed:
  - `workspaceType: 'self'`, `selfSourceDir: resolvedWs`
  - `localhostUrl` & `stagingBaseUrl` trỏ về `http://localhost:<bootPort>`
  - `liveUiFromSource: true`
  - `requireTesterGate: true`
  - `qaUnitTestFile: 'tests/lab-self-isolation.test.mjs'`
- Launcher `ensureDevHubRemoteConfig()` tự bật `remoteAccess.enabled = true`, bind `0.0.0.0`, tạo `sessionSecret` + PIN 6 số (hoặc lấy từ `DEVHUB_PIN`), và seed kênh mẫu `#matchball` nếu chưa có contact.

### 2.3. Quy tắc cô lập App Studio (`lab`) & Repo
- **Cấm đụng repo sản phẩm:** Trong Self-Dev / App Studio, mọi chỉnh sửa, đọc/ghi, git branch, test chỉ thực hiện trong `scalably-dev-hub`; tuyệt đối không sửa/chuyển nhánh/commit trong `scalably-membership-web`.
- **Cô lập `selfSourceDir`:** `/api/lab/info` và guard backend đảm bảo `selfSourceDir` không bao giờ trỏ nhầm vào `workspacePath` sản phẩm (`tests/lab-self-isolation.test.mjs`).
- **Tách lịch sử `lab`:** Lưu riêng tại `lab-chat-history.json`, tách khỏi `pm-chat-history.json` và `chat-history.json`, hỗ trợ dừng riêng qua `POST /api/agy/stop { role: 'lab' }` và trạng thái qua `GET /api/agents/live`.
- **Test dùng dữ liệu tạm:** Toàn bộ unit/integration test phải tạo `os.tmpdir()` (`fs.mkdtempSync`) cho `userDataDir` và repo giả lập, không đọc/ghi dữ liệu live.

---

## 3. Nhận diện thương hiệu & Giao diện riêng (Emerald-Teal Flavor)

Để tránh nhầm lẫn khi mở song song SCALVIS chính (Xanh dương `#36499B`) và SCALVIS DevHub, DevHub có bộ nhận diện **Emerald-Teal (`#059669`)**:

- **Desktop (`public/index.html`):**
  - Gắn class `body.flavor-devhub` với palette `--brand: #059669`, `--brand-hover: #047857`, `--bg-sidebar: #F2FAF6`, `#instanceBadge` xanh ngọc.
- **Mobile PWA (`public/m/index.html`):**
  - Tự đọc `/api/mobile/status` (`isSelfDev || workspaceType === 'self'`) để đặt `data-flavor="devhub"` trên `<html>`, đổi `document.title`, đổi câu khóa PIN (`Mở khóa SCALVIS DevHub`), đổi `theme-color` (`#059669` / `#E6F7F0`) và trỏ manifest sang `/m/manifest-devhub.json`.
- **Bộ icon & PWA manifests:**
  - Script tạo icon: `scripts/make-devhub-icon.cjs` (render từ `assets/icon/devhub-icon.svg` và `assets/icon/devhub-icon-small.svg`).
  - Assets sinh ra: `assets/devhub.ico`, `public/devhub.ico`, `public/devhub-mark.svg`, `public/icons/devhub-{16,32,48,128,256,512}.png`.
  - Manifests: `public/manifest-devhub.json` (Desktop) và `public/m/manifest-devhub.json` (Mobile `/m`).
  - Sơ đồ kiến trúc minh họa: `public/m/scalvis-architecture.svg`.

---

## 4. Live UI Hot-Reload & Cơ chế an toàn

- Khi `liveUiFromSource: true` và `selfSourceDir` hợp lệ, `GET /m` phục vụ trực tiếp `public/m/index.html` từ source repo kèm header `X-Scalvis-Live-Source: 1`, cho phép bấm **"Tải lại UI"** trên điện thoại để nhận bản cập nhật ngay không cần build `.exe`.
- **Kiểm tra cú pháp trước khi phục vụ:** Backend kiểm tra toàn bộ block `<script>` inline bằng `vm.Script`. Nếu file nguồn bị lỗi cú pháp JS, server tự động fallback về bản đóng gói an toàn kèm header `X-Scalvis-Live-Error: syntax-fallback` / `liveUiValid: false` trên `/api/lab/info`.
- **Escape hatch:** Truy cập `/m?safe=1` luôn bỏ qua live source và trả về UI đóng gói gốc.
- Các thay đổi ở `server.mjs`, `electron-main.cjs`, `electron-headless.cjs` vẫn cần **Build App** / khởi động lại tiến trình Electron để có hiệu lực.

---

## 5. Quy trình làm việc, Cổng kiểm soát & Tối ưu Token trong DevHub

### 5.1. Quy trình Git & PR (`workflow-guards.mjs`, `server.mjs`)
- **Luật nhánh Self-Dev:** Trong chế độ Self-Dev, AI không code/commit trực tiếp lên `main` — luôn tạo nhánh feature/fix từ `origin/main`, kiểm tra cú pháp + chạy `npm test`, rồi mở PR về `main`.
- **Cổng `checkEnsurePrGate` (`workflow-guards.mjs`):**
  - Mặc định khóa chặt cả 2 điều kiện: `requireTesterApproval: true` (task trên nhánh phải `done` và `testerApproved`) và `requireStagingVerification: true` (`stagingVerified === true` hoặc `status === 'staging_verified'`).
  - Hỗ trợ chế độ `requireTesterApproval: false` (QA-only gate: kiểm tra `qaVerdict === 'pass' || status === 'done'`) và `requireStagingVerification: false` khi được cấu hình/yêu cầu rõ ràng.
- **Theo dõi PR mở & Trạng thái đã merge vào `main`:**
  - `GET /api/git/open-prs`: Liệt kê các PR đang mở kèm danh sách task chưa merge tương ứng.
  - `POST /api/tasks/sync-main-status`: Quét `origin/main` tốn **0 token AI** (kiểm tra ancestor, cherry-pick/squash patch, mã task trong commit/PR body, loại trừ revert commit và false positive).

### 5.2. QA Precheck ngắn mạch (`runQaPrecheck` trong `server.mjs`)
- Tự chạy `git status`, `tsc --noEmit` (nếu có), kiểm tra `vm.Script` cho `public/m/index.html` & `public/index.html` khi ở `isSelfDevWorkspace`, chạy unit test liên quan (`targetFiles` hoặc `qaUnitTestFile`), và kiểm tra preview localhost.
- Nếu phát hiện `SYNTAX_ERROR` hoặc fail kiểm tra kỹ thuật → trả thẳng về DEV với **0 token QA**.

### 5.3. Tối ưu Token & Vận hành khác
- **Giới hạn ngữ cảnh phiên CLI (`agent-cli.mjs`, `chat-memory.mjs`):** Chuẩn hóa `input_tokens` + `output_tokens` cho Cursor, Codex, OpenCode để `canResume` tự ngắt và mở phiên mới khi chạm ngưỡng token đầu vào (`180k`) hoặc số lượt (`turnCount`).
- **Đọc Spec công khai 0-browser (`fetchPublicSpecDoc` trong `server.mjs`):** Hỗ trợ lấy trực tiếp Markdown/nội dung và trích xuất link Figma từ HackMD, GitHub Gist, Google Docs export và GitHub Issues.
- **Escalation Send & Draft (`server.mjs`):** Sinh nháp phản hồi theo giọng văn mẫu (`POST /api/escalations/:id/generate-draft`) và gửi tin nhắn Discord qua headless có đối chiếu người nhận nghiêm ngặt (`POST /api/escalations/:id/send`).
- **Gzip HTTP responses:** Nén gzip tự động cho các response JSON/HTML lớn hơn `2048` bytes (ví dụ `/m`, `/api/tasks`) khi client gửi `Accept-Encoding: gzip`.
- **Chạy ngầm khi Mobile ngắt kết nối:** Yêu cầu chạy từ `/m` vẫn tiếp tục thực thi trên PC nếu điện thoại đổi tab/mất kết nối giữa chừng và lưu kết quả vào lịch sử + bắn Web Push khi xong.

---

## 6. Kiểm thử & Xác minh

Chạy toàn bộ bộ test tự động (sử dụng `userDataDir` tạm cô lập, không chạm dữ liệu thật):
```bash
npm test
```
Kiểm tra nhanh các suite trọng tâm của DevHub:
```bash
node --test tests/devhub-optimizations.test.mjs tests/lab-self-isolation.test.mjs tests/open-prs-view.test.mjs tests/sync-main-status.test.mjs tests/escalation-send.test.mjs
```
Kiểm tra cú pháp inline `<script>` cho cả 2 UI (`public/m/index.html`, `public/index.html`) được tích hợp sẵn trong `tests/devhub-optimizations.test.mjs`.
