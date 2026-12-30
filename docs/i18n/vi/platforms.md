# Ma trận nền tảng

[Quay lại Po](../../../README.vi.md) | [English](../../platforms.md) | [简体中文](../zh-CN/platforms.md)

Po chạy trên máy chủ cục bộ, trình duyệt web, thiết bị di động native, ứng dụng desktop và Cloudflare Workers/Durable Objects. Năng lực thay đổi rõ ràng theo từng runtime máy chủ; Po không tuyên bố tương đương hoàn toàn ở những nơi có giới hạn nền tảng.

## Runtime máy chủ

| Runtime                                  | Trạng thái                     | Cô lập / Sandbox                             | Lưu trữ bền bỉ                  | Ghi chú                                                                                                                                                     |
| ---------------------------------------- | ------------------------------ | -------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **macOS (Node.js 24+)**                  | Máy chủ cục bộ chính           | Seatbelt (`sandbox-exec`), container sandbox | SQLite / Postgres cục bộ        | Đầy đủ stdio MCP cục bộ, `po-lint`, `po-sandbox`, điều khiển máy tính                                                                                       |
| **Linux (Node.js 24+)**                  | Máy chủ cục bộ chính           | bubblewrap (`bwrap`), container sandbox      | SQLite / Postgres cục bộ        | Đầy đủ stdio MCP cục bộ, `po-lint`, `po-sandbox`                                                                                                            |
| **Cloudflare Workers / Durable Objects** | Runtime đám mây (`po-deploy`)  | V8 isolate + trạng thái Durable Object       | Durable Object SQLite / D1 / R2 | Loại trừ stdio MCP cục bộ, `po-lint` cục bộ, `po-sandbox` cục bộ, điều khiển máy tính và xác thực do máy chủ tự quản lý theo chính sách tương thích đám mây |
| **Windows**                              | Chưa phải máy chủ cục bộ chính | Chưa hỗ trợ sandbox cấp hệ điều hành         | N/A                             | Không giả định tương đương sandbox trên Windows cho đến khi có bài kiểm thử chạy đạt trên Windows                                                           |

## Bề mặt ứng dụng khách

| Ứng dụng khách              | Gói / Lớp                    | Năng lực                                                                                   | Ranh giới đã biết                                                    |
| --------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| **Web Console**             | `packages/clients/po-web`    | Giao diện workspace đầy đủ, phê duyệt, chế độ Help, canvas biên tập                        | Chạy trong sandbox trình duyệt; kết nối máy chủ Po cục bộ hoặc từ xa |
| **Native iOS & Android**    | `packages/clients/po-native` | Phê duyệt ưu tiên di động, rà soát bằng chứng đính kèm, thông báo đẩy, iOS Live Activities | Thành phần UI native; không chạy WebGL2 `po-template-3d`             |
| **Không gian 3D (Outback)** | `layers/ui/po-template-3d`   | Môi trường workspace 3D WebGL2 tương tác                                                   | **Chỉ hỗ trợ Web** (không có trên di động native)                    |

## Khả năng sandbox theo hệ điều hành

- **macOS:** Hồ sơ Seatbelt chặn mặc định và sandbox dựa trên container.
- **Linux:** bubblewrap (`bwrap`) chặn mặc định và sandbox dựa trên container.
- **Windows:** Chưa triển khai sandbox hệ điều hành native trong Po; bước kiểm tra khả dụng sandbox sẽ từ chối Windows thay vì âm thầm chạy không sandbox.

## Tài liệu liên quan

- [Bảo mật và ranh giới dữ liệu](security.md)
- [Tự lưu trữ Po](self-hosting.md)
- [Po Framework](framework.md)
