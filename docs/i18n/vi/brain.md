# Po Brain

[Quay lại Po](../../../README.vi.md) | [English](../../brain.md) | [简体中文](../zh-CN/brain.md)

**Po Brain** (`packages/modes/po-help`) là bản đồ năng lực trực tiếp và trình kiểm tra tương tác của Po cho biết một phiên, workspace hoặc máy chủ có thể thấy gì và làm gì. Thay vì buộc trợ lý hay lập trình viên phải đoán xem năng lực nào đang bật, năng lực nào có thể bật, hay chúng kết nối với nhau ra sao, Po Brain cung cấp đồ thị năng lực trực tiếp để mọi người kiểm tra, xem trước và thao tác ngay trên từng nút.

## Kiểm tra và thao tác tương tác

Po Brain kết hợp các truy vấn chỉ đọc an toàn dành cho trợ lý với các điều khiển tương tác trong giao diện Brain và HTTP API:

- **Truy vấn code-mode chỉ đọc:** Mọi phiên (ngay cả khi tắt chế độ Help hoặc đang ở chế độ Plan) đều có thể truy vấn đồ thị năng lực trực tiếp để liệt kê năng lực đang hoạt động, lần theo công cụ hay kỹ năng liên quan, kiểm tra dịch vụ và slot, hoặc đọc các đoạn prompt mà không gây tác dụng phụ.
- **Thao tác tương tác trên nút:** Plugin có thể đóng góp nút hành động cho các nút phù hợp trong trình kiểm tra Session Brain (ví dụ quản lý máy chủ MCP chiều đi, mở kết nối MCP cho phiên, hoặc nhảy sang phiên ngang hàng).
- **Xem trước prompt và mô phỏng bố cục:** Giao diện Brain và API hỗ trợ xem trước bản chỉnh sửa prompt đề xuất trên phiên bản đang chạy và bật tắt trạng thái mô phỏng đồ thị workspace hoặc phiên.
- **Đường dẫn kích hoạt và tự cải thiện:** Các chế độ, plugin, lớp mở rộng workspace và scaffold chưa bật đều xuất hiện trên đồ thị kèm đường dẫn kích hoạt qua phê duyệt. Ở chế độ Help, Brain cũng hiển thị các đề xuất tự cải thiện gắn liền với quy trình sync, reload và hoàn tác.

## Thực thi runtime vs kiểm tra Po Brain

Po tách biệt **phụ thuộc thực thi runtime** với **kiểm tra Po Brain**:

- **Thực thi runtime** dùng các hợp đồng dịch vụ định kiểu do máy chủ cung cấp (máy chủ cục bộ Node.js, Cloudflare Workers và Durable Objects, ứng dụng web hoặc ứng dụng native). Các gói không bao giờ rẽ nhánh theo `process.env` hay `node:fs` trong mã nguồn runtime.
- **Kiểm tra Po Brain** đọc các dịch vụ, slot, hook, kỹ năng và nút ngang hàng đã đăng ký từ máy chủ mà không chạy công cụ gây tác dụng phụ.

## Các phạm vi của đồ thị

Po Brain mô hình hóa năng lực trên bảy phạm vi kết nối với nhau:

1. **Dịch vụ backend và điểm mở rộng:** Dịch vụ do máy chủ cung cấp, plugin đang gắn và các slot định danh nơi plugin đăng ký hành vi.
2. **Cấu trúc ứng dụng Web:** Các bảng điều khiển web, route, theme và mẫu giao diện đang hoạt động.
3. **Cấu trúc ứng dụng Native:** Các bề mặt iOS và Android, bộ xử lý phê duyệt qua thông báo đẩy và liên kết Live Activity.
4. **Vòng đời và hook:** Thứ tự đăng ký, các hook khởi tạo phiên, lượt chạy, nén ngữ cảnh và ranh giới phạm vi của plugin.
5. **Lắp ghép prompt:** Các đoạn prompt đang hoạt động, nội dung từng đoạn và bản xem trước chỉnh sửa prompt trực tiếp.
6. **Danh mục kỹ năng:** Gồm cả kỹ năng đang bật lẫn kỹ năng thuộc plugin hoặc lớp mở rộng workspace chưa được chọn.
7. **Cấu trúc ngang hàng và sơ đồ tổ chức:** Các workspace ngang hàng có thể liên lạc, liên kết phiên và ranh giới quyết định của chúng.

## Khám phá năng lực chưa bật hoặc không khả dụng

Một trong những nhiệm vụ chính của Po Brain là trả lời câu hỏi _"vì sao hiện tại tôi không làm được X?"_ trong tối đa ba bước:

- **Plugin hoặc lớp mở rộng chưa được chọn:** Truy vấn năng lực liên quan, danh mục plugin hoặc lớp mở rộng workspace sẽ cho thấy những năng lực đã cài hoặc cấu hình cho workspace nhưng chưa bật cho phiên hiện tại. Việc bật vẫn yêu cầu phê duyệt rõ ràng từ con người.
- **Năng lực bị loại trừ theo nền tảng:** Trên Cloudflare Workers và Durable Objects, chính sách tương thích đám mây đánh dấu các năng lực chỉ chạy cục bộ (máy chủ stdio MCP cục bộ, lint cục bộ, sandbox cục bộ, điều khiển máy tính và xác thực do máy chủ tự quản lý) là không khả dụng theo chính sách nền tảng thay vì báo lỗi runtime khó hiểu.

## Khám phá các thành phần đóng góp trí tuệ chủ động

Các thành phần đóng góp trí tuệ chạy nền có thể được tìm thấy trong ba bước ngay cả khi tắt chế độ Help. Quá trình khám phá chỉ đọc siêu dữ liệu tóm tắt công khai (ID thành phần, gói sở hữu, loại kiểm tra đã đăng ký, trạng thái sẵn sàng và hướng dẫn sử dụng) mà không chạy thu thập dữ liệu hay lộ tín hiệu riêng tư, bằng chứng hoặc tên tổ chức:

1. Đọc đồ thị năng lực phiên để tìm dịch vụ trí tuệ và không gian tên truy vấn của nó.
2. Kiểm tra nút đó và các mục liên quan để xem gói sở hữu, thành phần đã đăng ký, không gian tên kiểm tra và hướng dẫn sử dụng.
3. Nạp hướng dẫn sử dụng gắn sẵn hoặc gọi công cụ truy vấn trí tuệ để xem kết quả đã cấp phép một cách an toàn.

Plugin bên thứ ba có thể đăng ký thành phần đóng góp trí tuệ riêng dựa trên [`@agimon-ai/po-core`](../../../packages/core/po-core/README.md) mà không cần phụ thuộc chế độ Help; dùng các mẫu scaffold để sinh mã khung.

## Tài liệu liên quan

- [Kiến trúc Po](architecture.md)
- [Po Framework](framework.md)
- [Ma trận nền tảng](platforms.md)
