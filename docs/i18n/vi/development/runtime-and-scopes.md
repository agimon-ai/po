# Runtime, phạm vi và cấu hình

[Quay lại Phát triển Po](README.md) | [English](../../../development/runtime-and-scopes.md) | [简体中文](../../zh-CN/development/runtime-and-scopes.md)

Tài liệu này trình bày cơ chế bên trong của phạm vi máy chủ, tệp cấu hình, build trước, chính sách nạp lại, hook vòng đời và điều phối liên workspace trong Po.

## Phạm vi máy chủ và lan truyền dịch vụ

Runtime máy chủ của Po tổ chức quyền sở hữu theo cây ba tầng: **host -> workspace -> session**. Danh tính toàn cục và cài đặt di động của người dùng nằm ngoài mọi máy chủ đơn lẻ cùng bên cấp phát danh tính, và không có phạm vi máy chủ hay thư mục phần mở rộng riêng.

Mỗi phạm vi máy chủ sở hữu một `PoServerScope` và một Effect runtime được quản lý, với một Effect `Scope` cho từng plugin gắn vào:

- **Lan truyền dịch vụ xuống dưới:** Dịch vụ đăng ký ở phạm vi cha lan truyền xuống hậu duệ và phân giải tại nhà cung cấp gần nhất. Các workspace ngang hàng hoặc phiên ngang hàng không nhận dịch vụ của nhau.
- **Sự kiện có hướng:** `emit` phân cấp đi lên tổ tiên; `broadcast` đi xuống hậu duệ.
- **Dọn dẹp theo vòng đời:** Tác vụ nền, bộ theo dõi tệp và đăng ký sự kiện gắn với phạm vi tạo ra chúng và tự hủy khi phần mở rộng hoặc phiên đó dừng.
- **Không phải cô lập cấp OS:** Phạm vi máy chủ là ranh giới phụ thuộc và vòng đời, không phải sandbox hệ điều hành. Xem [Bảo mật và ranh giới dữ liệu](../security.md) về ranh giới cô lập.

Một phiên khởi chạy mà không chọn workspace thuộc về workspace Default của máy chủ.

## Tệp cấu hình và quy tắc hợp nhất

Mặc định cá nhân nằm trong thư mục home của máy chủ (thường là `~/.po/`), còn ghi đè của kho mã nằm trong thư mục `.po/` của workspace. Cả hai thư mục dùng chung bốn tệp:

- `config.yaml`: chính sách runtime, mặc định mô hình, gói nhà cung cấp và thiết lập nạp lại máy chủ.
- `presets.yaml`: gói mặc định, lớp runtime định danh và các preset.
- `domains.yaml`: khám phá plugin và kỹ năng, agent hỗ trợ, hook cùng quyền truy cập MCP đã chọn.
- `profiles.yaml`: định nghĩa vai trò và mặc định phiên.

Khai báo ở home nạp trước khai báo ở workspace. Mỗi tệp dùng quy tắc hợp nhất rõ ràng thay vì deep merge không kiểm soát:

- Trong `presets.yaml`, mục `default` của workspace thay thế toàn bộ `default` ở home. Lớp và preset định danh thay thế theo tên, và gán `null` sẽ gỡ bỏ mục kế thừa.
- Các lớp kích hoạt theo thứ tự khai báo sau mặc định. Po theo dõi nguồn gốc từng mục và loại trùng kích hoạt theo định danh gói đã phân giải.
- Preset chọn lớp runtime; domain chọn hướng dẫn và quyền truy cập mà không cài gói runtime; profile cung cấp vai trò mà không đổi đồ thị gói. Cấu hình riêng của gói đi cùng gói sở hữu nó.
- Thứ tự ưu tiên cài đặt chạy từ mặc định -> cài đặt toàn cục đã cấp quyền -> cài đặt máy chủ -> cài đặt workspace. Cài đặt toàn cục chỉ giữ các khóa di động và cần cấp quyền rõ ràng cho máy chủ. Cài đặt của người khởi tạo phiên được áp dụng khi xác định được danh tính; nếu không sẽ dùng cài đặt của chủ máy chủ.

## Chuẩn bị gói với `po sync`

Po cài đặt gói và chuẩn bị tài nguyên runtime từ trước thay vì biên dịch tại chỗ khi khởi động phiên.

- `po sync` cài các gói đã cấu hình, build các phần mở rộng đường dẫn cục bộ bằng script build riêng của chúng (không cài dependency của chúng) và chuẩn bị tài nguyên server, web, native cùng MCP.
- Bản build cục bộ khai báo trong workspace phải phân giải nằm trong một workspace đáng tin cậy, kể cả sau khi giải quyết symlink. Chỉ chạy `po sync` trực tiếp từ workspace mới cấp quyền tin cậy cho bản build cục bộ; đồng bộ nền không bao giờ cấp quyền tin cậy.
- Bước tiếp nhận đọc đầu ra đã chuẩn bị sẵn. Máy chủ đang chạy có thể kích hoạt đồng bộ nền và cảnh báo nếu workspace mở ra với phần mở rộng chưa đồng bộ. Đặt `PO_AUTO_SYNC=0` để tắt đồng bộ nền.
- Chạy `po sync --check` để kiểm tra sai lệch chỉ đọc trước khi dựa vào một phần mở rộng mới.

## Chính sách nạp lại và thay thế gói

Các điểm vào máy chủ được nạp từ đầu ra đã build qua URL định địa chỉ theo nội dung để phiên đang chạy giữ nguyên đúng bản build lúc khởi động. Build lại phần mở rộng không bao giờ âm thầm đổi mã của phiên đang hoạt động.

Bản build mới đi vào phạm vi host và workspace tại các điểm kiểm tra sạch, và phiên mới dùng chúng ngay khi bắt đầu. Khối `server` trong `config.yaml` của máy chủ điều khiển hành vi nạp lại:

- `watchPackages`: theo dõi mã nguồn gói cục bộ để tự build lại.
- `atomicReload` (mặc định `true`): hoán đổi plugin thay thế theo hai pha để bản cập nhật lỗi không làm sập công việc đang chạy. Đặt `false` để quay lại kiểu dừng trước rồi thay.
- `targetedReload` (mặc định `true`): chỉ nạp lại các gói bị ảnh hưởng bởi chỉnh sửa đang theo dõi và các phiên có đồ thị phụ thuộc sống chạm tới chúng. Đặt `false` để kiểm tra toàn bộ máy chủ.

Bộ nạp đo lường nội dung gói cùng các phụ thuộc runtime của nó. Chỉ một bản sửa đổi đã đo lường mới có thể cấp phép cho bản build máy chủ đã đổi. Tiêm phụ thuộc phân vùng tài nguyên dùng chung theo định danh bản build hiệu lực, phạm vi và phiên bản phụ thuộc khai báo. Thế hệ gắn (mount generation) định danh một lần gắn cụ thể chứ không phải nội dung, nên bước hoàn tác có thể gắn lại bản sửa đổi trước đó.

Trước khi chuẩn bị ghi vào registry khi thay thế, các bản cũ độc lập theo kiểu dừng trước sẽ rút lui theo thứ tự ngược lại để bước dọn dẹp không làm hỏng snapshot trước đó trong cùng lô. Các nhánh ngang hàng đã dừng sẽ được khôi phục nếu lô bị hủy.

## Sự kiện vòng đời và các giai đoạn hook

Sự kiện vòng đời là điểm định danh nơi Po gọi các hook đã đăng ký (như `session_start` hay `agent_settled`). Mọi sự kiện phân phối hook qua năm giai đoạn theo thứ tự và bỏ qua giai đoạn trống:

1. `guard`: kiểm tra tiếp nhận hoặc chặn công việc lỗi thời trước khi các trình xử lý khác chạy.
2. `prepare`: chuẩn bị dữ liệu mà trình xử lý chính cần.
3. `normal` (mặc định): thực hiện công việc chính.
4. `settle`: quan sát trạng thái đã cập nhật sau khi trình xử lý chính trả về.
5. `finalize`: chạy cuối cùng, ví dụ kiểm tra xem tắt khi rảnh có an toàn không.

Mỗi hook chạy tối đa một lần trong mỗi lần phát sự kiện. Hãy để trống `stage` trừ khi hook buộc phải chạy trước hoặc sau cả một nhóm; với phụ thuộc thứ tự đơn lẻ trong cùng sự kiện và giai đoạn, khai báo `before` hoặc `after` với tên hook đích. Kiểm tra thứ tự hook hiệu lực của bất kỳ sự kiện nào bằng `brain.lifecycle({ event })`.

## Điều phối đa workspace và phát hiện nút ngang hàng

Một kho mã nguồn có thể khai báo các workspace định danh và ánh xạ điều phối tùy chọn trong `<repository>/.po/workspaces.yaml` (`~/.po/` cá nhân không cung cấp khai báo workspace):

```yaml
coordination:
  coordinator: app
  members: [docs, tooling]
```

Khai báo trong kho mã không bao giờ tự tiếp nhận workspace hay cấp quyền điều phối. Chủ máy chủ cục bộ phải rà soát và phê duyệt điều phối rõ ràng qua API máy chủ (`GET /api/workspace-coordination` để lấy token rà soát hiện tại, sau đó `PATCH /api/workspaces/{coordinatorWorkspaceId}` kèm `If-Match` và danh sách ID thành viên đã tiếp nhận, hoặc `coordination: null` để xóa phê duyệt).

Sau khi được phê duyệt trên máy chủ Node, bộ điều phối kho mã có thể điều phối bộ điều phối của các workspace thành viên và bao quát các thành viên chưa có bộ điều phối chỉ định, trong khi workspace thành viên vẫn giữ điều phối cục bộ của riêng mình. Một chỉ định đang ngủ sẽ chặn phương án dự phòng mà không đánh thức phiên đang ngủ.

Các phiên cũng có thể phát hiện nút ngang hàng chuyên môn qua [Po Brain](../brain.md). Một hồ sơ tham gia bằng cách khai báo danh sách `peerCapabilities` có giới hạn gồm các mục `{ kind: skill | tool, source, name }`. Khai báo tham chiếu không cài đặt và không cấp quyền gì cả. Po Brain phân biệt khai báo `configured-for` với bằng chứng `applied-in` của một năng lực đang bật. Để liên hệ một nút chuyên môn:

1. Liệt kê các nút ngang hàng có thể tiếp cận bằng `brain.graph({ kind: 'peers' })`.
2. Kiểm tra năng lực bằng `brain.node({ id: capabilityId, kind: 'peers' })` hoặc `brain.related({ id: capabilityId, depth: 1 })` và chọn nút có bằng chứng `applied-in`.
3. Gửi câu hỏi hoặc tin nhắn tới địa chỉ phiên của nút đó bằng `network.ask` hoặc `network.send`. Quá trình chuyển phát sẽ xác thực quyền lại một cách độc lập.
