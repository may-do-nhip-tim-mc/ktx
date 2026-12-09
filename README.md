# KTX Sinh Tồn — Online Split-Reality Co-op

## Chạy thử trên máy cá nhân / mạng LAN
```bash
node server.js
```
Mở `http://localhost:3000` (hoặc `http://<IP-máy-bạn>:3000` cho bạn bè cùng Wi-Fi).

## Đưa lên Internet miễn phí (để bạn bè ở nơi khác vào chơi chung)
Project này dùng **0 thư viện ngoài** (`zero-dependency` WebSocket thuần Node.js), deploy rất nhanh:
1. Đẩy thư mục `ktx-online/` lên GitHub (hoặc dán lên Replit / Railway / Fly.io).
2. Trên **Render.com**: chọn **New Web Service** → trỏ vào repo → Build Command để trống → Start Command: `node server.js` → Deploy (miễn phí).
3. Gửi đường link `https://<ten-app>.onrender.com` cho bạn bè:
   - Người 1 tạo phòng → nhận mã `KTX-XXXX` (chơi ở **Mặt A — Quá Khứ**).
   - Người 2 mở link trên điện thoại/máy tính ở nơi khác → nhập mã `KTX-XXXX`, chọn ghế `#2 (Mặt B)` → kết nối qua WebSocket thời gian thực.
   - Server tự động lọc dữ liệu theo từng ghế: hai bên **mù ngữ cảnh 100%** (không thấy bản đồ, sổ tay, nhật ký hay vật phẩm 22:00 của nhau).
