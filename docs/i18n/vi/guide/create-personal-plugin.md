# Tạo plugin Po cá nhân

[Quay lại Hướng dẫn Po](README.md) | [English](../../../guide/create-personal-plugin.md) | [简体中文](../../zh-CN/guide/create-personal-plugin.md)

Hướng dẫn này trình bày từng bước tạo một plugin riêng ngay trong workspace của bạn và bật nó trong một phiên mà không cần clone mã nguồn Po.

## Điều kiện tiên quyết

Kiểm tra rằng `po` đã được cài đặt:

```bash
po --version
```

Po cài các gói runtime qua `upm` vào `<po home>/store` với tệp khóa `upm.lock` thay vì gọi trình quản lý gói bên ngoài. Phiên của bạn cũng cần bật `@agimon-ai/po-lint` để Po xác minh plugin trước khi kích hoạt.

## 1. Khởi tạo khung gói plugin

Po đi kèm bộ mẫu `po-extension` với mẫu `scaffold-po-user-plugin` dành cho plugin workspace riêng tư. Trong một phiên (bật chế độ Help hoặc dùng không gian tên `scaffold`), xem trước và tạo gói với các tham số:

- `packageName`: tên gói npm cho plugin của bạn (ví dụ `@me/po-standup`).
- `packageDescription`: mô tả ngắn gọn công dụng của plugin.
- `commandName`: tên lệnh slash khởi đầu không có dấu `/` phía trước (ví dụ `standup`).
- `poVersion`: phiên bản Po đã cài lấy từ `po --version`.
- `pnpmVersion`: chuỗi phiên bản trình quản lý gói nếu bạn cũng cài dev dependency cục bộ trong thư mục plugin.
  Nếu quá trình khởi tạo dừng giữa chừng và báo kết quả chưa hoàn tất, hãy kiểm tra các tệp đã tạo trước khi sửa hay chạy lại thay vì ghi đè mù quáng.

## 2. Cài đặt hành vi và phụ thuộc

Chỉnh sửa các tệp đã sinh trong `src/` để cài đặt lệnh, hook hoặc route của bạn:

- Dùng các hàm hỗ trợ định tuyến khai báo (`defineCommand`, `defineHook`, `defineRoute`, `defineRoot`) từ `@agimon-ai/po-core/pluginAbi` thay vì các lời gọi đăng ký mệnh lệnh.
- Khai báo dịch vụ cần thiết bằng `inject` và `readiness` (`defineReadinessContract`) để Po quản lý thứ tự khởi động thay vì tự viết vòng lặp thử lại hay polling.
- Giữ mã runtime trung lập với máy chủ bằng cách dùng hợp đồng dịch vụ được tiêm vào thay vì `process.env` hay `node:fs` trực tiếp.

Cài các dev dependency cục bộ trong thư mục plugin mà không chạy lifecycle script, và không tự chạy script build sinh sẵn; bước build thuộc về `po sync`. Chạy `lint.check` trên các tệp plugin và sửa hết mọi lỗi được báo trước khi đi tiếp.

## 3. Khai báo một lớp workspace trong `.po/presets.yaml`

Đăng ký plugin thành một lớp định danh trong tệp `.po/presets.yaml` của workspace bằng đường dẫn tương đối từ thư mục gốc workspace:

```yaml
layers:
  my-standup:
    packages:
      - ./plugins/po-standup
```

Giữ lớp mới nằm ngoài các preset và `default.packages` trong lúc thử nghiệm để bạn phê duyệt và kiểm tra nó trong một phiên trước. Không đăng ký gói Po trong `domains.yaml`.

## 4. Tin cậy workspace và chạy `po sync`

Từ thư mục gốc workspace, chạy:

```bash
po sync
```

`po sync` kiểm tra trạng thái tin cậy của workspace, build gói plugin cục bộ và chuẩn bị các điểm vào runtime của nó. Chỉ khi bạn chạy `po sync` trực tiếp từ workspace mới thiết lập quyền tin cậy cho bản build cục bộ (đồng bộ nền không bao giờ cấp quyền tin cậy).

Trong phiên của bạn, kiểm tra `extensions.list` để xác nhận lớp xuất hiện với `approvable: true`. Nếu chưa thể phê duyệt, đọc lý do được báo (như lỗi lint hoặc chưa đồng bộ) và sửa trước khi tiếp tục.

## 5. Bật lớp thông qua phê duyệt

Yêu cầu kích hoạt cho phiên hiện tại bằng `extensions.enable({ layer: 'my-standup' })`. Po sẽ hiển thị yêu cầu phê duyệt kèm tên lớp, định danh bản build gói và bằng chứng lint.

- Phê duyệt yêu cầu để gắn plugin vào phiên hiện tại. Im lặng hay ngắt kết nối không cấp quyền gì cả.
- Nếu về sau bạn build lại plugin, phê duyệt cũ sẽ hết hiệu lực và Po sẽ xin phê duyệt mới cho bản build mới.
- Sau khi bật, kiểm tra lệnh slash khởi đầu của bạn xuất hiện trong danh sách lệnh của phiên.

## 6. Giữ plugin bật cho các phiên sau

Khi đã hài lòng với plugin, thêm tên lớp của nó vào một preset trong `.po/presets.yaml` để các phiên tương lai tự động nạp.

## Mở rộng vượt ngoài plugin cá nhân

- **Bảng cơ sở dữ liệu:** Nếu phần mở rộng cần bảng SQLite hoặc Postgres riêng, dùng mẫu có thể xuất bản `scaffold-po-extension` kèm tính năng `scaffold-po-database` thay cho `scaffold-po-user-plugin`.
- **Đo chỉ số cho mục tiêu:** Một plugin có thể đăng ký nguồn đo ở cấp máy chủ từ `src/extensions/(backend)/root.server.ts` để máy chủ chạy một bản dùng chung cho các workspace. Hãy trả về trạng thái không khả dụng khi thiếu giá trị hoặc chưa được cấp quyền thay vì trả về `0`.
- **Tìm hiểu sâu hơn:** Đọc [Kiến trúc phần mở rộng](../development/extension-architecture.md) và [Runtime, phạm vi và cấu hình](../development/runtime-and-scopes.md) để xem hợp đồng runtime đầy đủ.
