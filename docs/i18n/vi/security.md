# Bảo mật và ranh giới dữ liệu

[Quay lại Po](../../../README.vi.md) | [English](../../security.md) | [简体中文](../zh-CN/security.md)

Po chạy cục bộ trên máy của bạn theo mặc định. Không có gì mở ra mạng trừ khi bạn bật truy cập từ xa, các hành động chịu chính sách phê duyệt sẽ tạm dừng chờ quyết định của bạn, và sandbox workspace tùy chọn giúp cô lập tiến trình agent khỏi phần còn lại của máy tính.

Trang này giải thích cách Po bảo vệ máy tính, thông tin xác thực, kết nối từ xa và dữ liệu của bạn, cùng giới hạn rõ ràng của từng lớp.

## Phê duyệt và kiểm soát

Các hành động nhạy cảm không chạy âm thầm. Po tách công việc thường nhật khỏi những hành động thay đổi môi trường, mở rộng quyền hạn hoặc chạm tới hệ thống bên ngoài:

- **Phê duyệt bất đồng bộ:** Công cụ cần phê duyệt sẽ dừng lại và lưu một yêu cầu hiển thị chính xác hành động cùng bằng chứng đi kèm. Yêu cầu chờ cho đến khi bạn phản hồi, kể cả khi bạn ngoại tuyến hoặc khởi động lại Po.
- **Ràng buộc chính xác:** Phê duyệt chỉ áp dụng cho đúng hành động, tham số và bằng chứng bạn đã xem. Nếu đầu vào quan trọng thay đổi, Po sẽ hỏi lại.
- **Không ngầm đồng ý:** Im lặng không bao giờ duyệt yêu cầu, và các thao tác bị gián đoạn sau sự cố sập không bao giờ tự chạy lại.
- **Phần mở rộng theo phiên:** Khi agent xin bật một lớp workspace chưa kích hoạt, bạn phê duyệt đúng bản build gói cho phiên đó. Gói được build lại cần phê duyệt mới.

Chính sách phê duyệt áp dụng theo từng thao tác chứ không phải tường lửa toàn cục. Các thao tác chỉ đọc thông thường và công cụ không có chính sách phê duyệt sẽ chạy trực tiếp dưới quyền của phiên.

## Đầu vào thực thi

Phần mở rộng, plugin, hook, máy chủ MCP, workflow và lệnh shell đều thực thi mã. Hãy đối xử với chúng giống như khi cài công cụ lập trình cục bộ: xem mã nguồn trước khi bật.

Po áp dụng các ranh giới tin cậy rõ ràng trước khi chạy mã từ kho mã nguồn:

- **Tin cậy workspace rõ ràng:** `po sync` sẽ không chạy script build phần mở rộng cục bộ trong một workspace cho đến khi bạn tin cậy rõ ràng bằng cách chạy `po sync` từ workspace đó. Đồng bộ nền không bao giờ cấp quyền tin cậy.
- **Plugin nhà cung cấp chỉ do máy chủ kiểm soát:** Các gói nhà cung cấp cấu hình trong `~/.po/config.yaml` do chủ máy chủ kiểm soát; cấu hình workspace và phiên không thể chèn chúng vào.
- **Mô hình cơ sở dữ liệu chỉ do máy chủ kiểm soát:** Các tệp mô hình nêu trong `database.models` ở `~/.po/config.yaml` chỉ chạy khi chủ máy chủ chuẩn bị chúng. Máy chủ chỉ nạp bản đã biên dịch mà chủ máy chủ phê duyệt theo digest, và dừng plugin nếu bản đó thay đổi. Xem [tự lưu trữ](self-hosting.md).
- **Bảo vệ bí mật:** Thông tin đăng nhập nhà cung cấp và API key được lưu trong `~/.po/agent/auth.json` và `models.json` với quyền tệp chỉ dành cho chủ sở hữu (`0600`). Truyền bí mật qua [Po Vault](../../../packages/foundations/po-vault/README.md) hoặc thông tin xác thực có phạm vi thay vì tin nhắn chat hay tham số dòng lệnh.

## Cô lập

Theo mặc định, một phiên Po cục bộ chạy dưới tài khoản người dùng hệ điều hành của bạn để có thể dùng các công cụ phát triển quen thuộc. Các rào chắn quy trình như chế độ Plan giới hạn công cụ mà agent được gọi, nhưng không phải là cô lập cấp hệ điều hành.

Khi bạn muốn cô lập cấp hệ điều hành cho một workspace, hãy bật [sandbox workspace](../../../layers/dev/po-sandbox/README.md). Các phiên mới trong workspace có sandbox chạy trong ranh giới cô lập giới hạn quyền ghi vào workspace, thư mục sandbox và thư mục Artifacts, đồng thời chặn truy cập tới thông tin xác thực máy chủ (`auth.json`, `models.json`) và socket động cơ container.

Po chọn backend sandbox khả dụng đầu tiên trên máy của bạn:

| Backend     | Cách cô lập workspace                                                                                                                                                   |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `system`    | macOS Seatbelt hoặc Linux bubblewrap (`bwrap`) bọc quanh runtime Po cục bộ. Chặn ghi ngoài workspace và từ chối truy cập thông tin xác thực máy chủ cùng engine socket. |
| `unkernel`  | Máy khách Linux chạy trong WebAssembly MicroVM. Chặn loopback máy chủ và endpoint siêu dữ liệu cục bộ, chỉ mở workspace và thư mục Artifacts.                           |
| `container` | Container với runtime chỉ đọc, chỉ gắn thư mục workspace, phiên và Artifacts. Không bao giờ gắn thông tin xác thực máy chủ hay engine socket.                           |

**Các giới hạn cần lưu ý:**

- Lời gọi API mô hình vẫn đi qua cổng của máy chủ và truy cập mạng chiều đi không bị chặn theo mặc định.
- Sandbox hệ điều hành cục bộ (`system`) hỗ trợ macOS và Linux, chưa hỗ trợ Windows. Xem [Ma trận nền tảng](platforms.md) cho từng hệ điều hành.
- Sandbox bảo vệ máy chủ khỏi workspace; nó không bảo vệ các tệp đã gắn vào trong chính workspace đó khỏi agent đang làm việc trên chúng.

## Truy cập từ xa

Truy cập từ xa tắt theo mặc định. Máy chủ Po không thể truy cập từ bên ngoài cho đến khi bạn chủ động bật truy cập từ xa và ghép đôi thiết bị.

- **Ghép đôi cần máy chủ phê duyệt:** Quét mã QR chỉ gửi yêu cầu ghép đôi; bạn phải xác nhận thiết bị mới trực tiếp trên máy chủ.
- **Truyền tải đóng kín đầu cuối:** Với thiết bị ghép đôi bằng QR và Cloud relay riêng tư, Po ghim danh tính ký của máy chủ và mã hóa yêu cầu để relay chỉ thấy siêu dữ liệu kết nối và kích thước bản mã, không bao giờ thấy đường dẫn yêu cầu, cookie hay nội dung tin nhắn.
- **Xác nhận tăng cường cho thay đổi tác động lớn:** Nhắc việc thông thường và phê duyệt công cụ trên điện thoại đã ghép đôi không đòi hỏi thao tác sinh trắc học mới. Các thay đổi làm thay đổi những gì trợ lý được làm về sau mà không cần hỏi đòi hỏi xác nhận sinh trắc học hoặc passkey mới cho đúng yêu cầu đó.

Khi dùng chia sẻ phiên theo tài khoản giữa các thiết bị, đăng nhập, tham gia nhóm, liên kết máy tính, cấp quyền truy cập cho điện thoại và chia sẻ phiên là năm bước tách biệt. Tham gia nhóm không bao giờ lộ các phiên cục bộ của bạn, và phiên cục bộ mới vẫn giữ cục bộ trừ khi bạn chủ động chia sẻ.

Để xem chi tiết giao thức về truyền tải web, bằng chứng ghép đôi và liên kết đa máy chủ, xem [Bảo mật Web](../../../packages/clients/po-web/docs/security.md) và [Po Mesh README](../../../packages/core/po-mesh/README.md).

## Dữ liệu

- **Cục bộ theo mặc định:** Lịch sử phiên, tệp kết quả và workspace nằm trên máy chủ của bạn.
- **Nhà cung cấp mô hình:** Các nhà cung cấp mô hình đã cấu hình nhận prompt và ngữ cảnh công cụ cần thiết để trả lời yêu cầu. Kiểm tra chính sách lưu giữ dữ liệu của nhà cung cấp.
- **Lưu trữ Vault:** [Po Vault](../../../packages/foundations/po-vault/README.md) dùng keychain hệ điều hành hoặc lưu trữ phần cứng khi có, chỉ quay về tệp khóa cục bộ trên môi trường không có keychain.
- **Đo từ xa và log:** Log vận hành của Po lược bỏ nội dung prompt và thân công cụ. Đặt `AGENT_TELEMETRY_DISABLED=1` hoặc `OTEL_SDK_DISABLED=1` trước khi khởi chạy để tắt hoàn toàn việc xuất telemetry.

## Xóa dữ liệu

- **Tệp workspace luôn an toàn:** Xóa một phiên chỉ gỡ bản ghi hội thoại và tệp kết quả của phiên; không bao giờ xóa tệp trong workspace của bạn.
- **Khoảng thời gian khôi phục:** Xóa phiên trên máy chủ cục bộ giữ cửa sổ khôi phục bảy ngày trước khi xóa vĩnh viễn (phiên container xóa ngay lập tức).
- **Hủy liên kết thiết bị gọn gàng:** Quên một máy tính trên điện thoại sẽ xóa khóa cục bộ và dữ liệu đệm mà không đụng tới workspace hay phiên trên máy chủ.
- **Dọn dẹp độc lập:** Tác dụng phụ bên ngoài (commit đã đẩy, email đã gửi, ghi API bên thứ ba) và log phía nhà cung cấp phải được quản lý tại các dịch vụ bên ngoài đó.

## Tệp nhị phân đi kèm

Hai bề mặt phân phối đóng gói sẵn các tệp nhị phân gốc:

- **Các gói npm Runner:** `packages/utils/po-runner-{rmux,rtk}-*/vendor/` đóng gói sẵn RMUX (`Helvesec/rmux`, quản lý phiên terminal bền vững) và RTK (`rtk-ai/rtk`, lọc đầu ra lệnh) tải từ bản phát hành GitHub gốc qua `scripts/fetch-runner-binaries.mjs`. Mọi tệp đều được xác minh với checksum SHA-256 cố định trước khi ghi, và `node scripts/fetch-runner-binaries.mjs --check` kiểm tra lại toàn bộ tệp đối chiếu với checksum cố định trong CI và quy trình chuẩn bị phát hành.
- **Po Desktop:** Được bảo trì riêng; đóng gói `cloudflared` (`cloudflare/cloudflared`) cho đường hầm từ xa tùy chọn và trên macOS arm64 đi kèm `vercel-labs/agent-desktop` cùng `po-computer-use-helper` do Po biên dịch cho thao tác điều khiển máy tính theo ngữ nghĩa.

Hãy báo cáo lỗ hổng của tệp nhị phân bên thứ ba cho dự án gốc và thông báo cho nhóm bảo trì Po qua thẻ **Security** của kho lưu trữ để Po ghim phiên bản đã vá.
