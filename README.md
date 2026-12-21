# SUNWIN JSON API

Service Node.js tự đăng nhập Sunwin, nhận dữ liệu phiên qua WebSocket, dự đoán theo 4 công thức đã cung cấp và trả JSON. Dashboard được nhúng trực tiếp trong `server.js`. Source chỉ còn 3 file: `README.md`, `package.json`, `server.js`.

## Deploy Render

- Runtime: Node.js 22 hoặc 24
- Build command: `npm install --no-audit --no-fund && npm run check`
- Start command: `npm start`
- Environment variables:
  - `SUNWIN_USER`: tài khoản Sunwin
  - `SUNWIN_PASS`: mật khẩu Sunwin
  - `API_KEY`: khóa bảo vệ API JSON (tạo bằng `openssl rand -hex 32`)
  - `DATA_DIR`: tùy chọn, ví dụ `/var/data` khi gắn Persistent Disk

Gắn Persistent Disk tại `/var/data` và đặt `DATA_DIR=/var/data` để giữ lịch sử sau khi deploy/restart. Không commit thông tin đăng nhập hoặc API key lên GitHub.

## API

Gửi header `Authorization: Bearer YOUR_API_KEY` cho các endpoint dữ liệu.

- `GET /health` — trạng thái service
- `GET /api/sunwin` — phiên hiện tại và dự đoán
- `GET /api/sunwin?history=1` — kèm lịch sử 45 phiên
- `GET /history?limit=45` — lịch sử kết quả thực tế, mỗi phiên một dòng JSON
- `GET /history/predictions?limit=100` — lịch sử các phiên đã phát dự đoán
- `GET /prediction` — thông tin dự đoán gọn

Lịch sử kết quả và lịch sử dự đoán được lưu riêng trong `history.json` và `predictions.json` dưới `DATA_DIR`. JSON history có mỗi object phiên trên một dòng; object dự đoán được pretty-print để dễ đọc.

## Lưu ý

API chỉ đăng nhập, đọc dữ liệu và dự đoán; không thực hiện đặt cược. Tỷ lệ là kết quả kiểm chứng lịch sử, không đảm bảo xác suất thắng. Kiểm thử WebSocket thực tế cần credential hợp lệ và môi trường Render có thể kết nối tới máy chủ Sunwin.
