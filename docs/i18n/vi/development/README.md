# Phát triển Po

[Quay lại Kiến trúc Po](../architecture.md) | [English](../../../development/README.md) | [简体中文](../../zh-CN/development/README.md)

Các tài liệu này giải thích cách Po hoạt động bên trong và cách tổ chức phần mở rộng. Hãy đọc [Kiến trúc Po](../architecture.md) trước để nắm mô hình hệ thống tổng quan.

## Nội dung

- [Runtime, phạm vi và cấu hình](runtime-and-scopes.md): cây phạm vi máy chủ, tệp cấu hình và quy tắc hợp nhất, `po sync`, chính sách nạp lại, hook vòng đời, điều phối đa workspace và phát hiện nút ngang hàng.
- [Kiến trúc phần mở rộng](extension-architecture.md): bố cục thư mục gói, điểm vào suy ra từ build, định nghĩa định tuyến khai báo, dịch vụ Effect trung lập với máy chủ, tùy biến UI và plugin code-mode.

## Tài liệu liên quan

- [Po Framework](../framework.md): các lớp gói, ranh giới giấy phép và luồng lắp ghép đầu cuối.
- [Po Brain](../brain.md): đồ thị năng lực chỉ đọc xuyên suốt backend, web, native, prompt, kỹ năng và nút ngang hàng.
- [Tạo plugin Po cá nhân](../guide/create-personal-plugin.md): hướng dẫn từng bước khởi tạo và bật plugin riêng trong workspace của bạn.
- [Contributing](../../../../CONTRIBUTING.md): thiết lập kho mã, quy tắc đặt gói và lệnh kiểm chứng.
