# Kiến trúc Po

[Quay lại Po](../../../README.vi.md) | [English](../../architecture.md) | [简体中文](../zh-CN/architecture.md)

**Po là một agent harness và framework có định hướng rõ ràng, tùy biến hoàn toàn: đi kèm cấu hình mặc định chạy được ngay, đồng thời mọi lớp mở rộng, dịch vụ và mẫu giao diện đều có thể thay thế hoặc mở rộng trên máy chủ cục bộ, edge runtime, web, desktop và ứng dụng di động native.**

Runtime của agent chạy tập trung tại một nơi (máy chủ cục bộ hoặc triển khai edge), còn mọi ứng dụng khách (web, desktop, di động, CLI) kết nối tới đó. Các năng lực được đóng gói thành phần mở rộng trung lập với máy chủ để cùng một tính năng có thể chạy trên server hoặc edge và hiển thị trên cả giao diện web lẫn native.

```text
  Ứng dụng khách (Web, Desktop, iOS & Android, CLI)
                    |
                    v
  Po Host (Máy chủ cục bộ hoặc Edge Runtime)
    - Phạm vi: Host -> Workspace -> Session
    - Phần mở rộng: năng lực backend + giao diện khách
    - Po Brain: bản đồ năng lực trực tiếp
                    |
                    v
  Mô hình, Công cụ, Dịch vụ ngoài, Máy chủ ngang hàng
```

## Hệ thống phân cấp

Po tổ chức quyền sở hữu thành bốn tầng:

| Tầng                            | Sở hữu những gì                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| Session (Phiên)                 | Một cuộc hội thoại và các năng lực đang bật, thuộc về một workspace                         |
| Workspace (Không gian làm việc) | Một thư mục gốc làm việc (như kho mã nguồn) và các phiên của nó                             |
| Host (Máy chủ)                  | Một máy chủ Po và các workspace đã được chấp nhận                                           |
| Global (Toàn cục)               | Cài đặt di động và danh tính của một người xuyên suốt các máy chủ (do bên cấp phát nắm giữ) |

Chỉ **host**, **workspace** và **session** là phạm vi phía máy chủ. Danh tính toàn cục nằm ngoài bất kỳ máy chủ đơn lẻ nào. Một phiên khởi chạy mà không chọn workspace sẽ thuộc về workspace Default của máy chủ.

Các phạm vi máy chủ tạo thành cây `host -> workspace -> session`. Dịch vụ truyền xuống dưới và được phân giải ở nhà cung cấp gần nhất, nên các workspace hoặc phiên ngang hàng giữ được sự tách biệt về dịch vụ. Sự kiện truyền lên tổ tiên hoặc xuống hậu duệ. Các phạm vi này định nghĩa ranh giới phụ thuộc và dọn dẹp tài nguyên, không phải sandbox cấp hệ điều hành.

Cấu hình kế thừa theo thứ tự từ mặc định -> cấu hình toàn cục đã cấp quyền -> cấu hình máy chủ -> cấu hình workspace. Cấu hình toàn cục chỉ chứa các tùy chọn di động và đòi hỏi cấp quyền rõ ràng cho máy chủ. Xem [Bảo mật và ranh giới dữ liệu](security.md) về ranh giới danh tính và ủy quyền.

Điều phối đa workspace và phát hiện nút ngang hàng tách biệt khỏi phạm vi máy chủ. Một bộ điều phối kho mã đã được phê duyệt có thể điều phối các workspace thành viên mà không đánh thức các workspace đang ngủ, và các phiên có thể tìm kiếm các nút chuyên môn qua [Po Brain](brain.md) với từng yêu cầu liên phiên được cấp phép độc lập.

## Cấu hình

Mặc định cá nhân nằm trong thư mục home của máy chủ, còn ghi đè của kho mã nằm trong workspace. Cấu hình home được nạp trước cấu hình workspace theo quy tắc hợp nhất rõ ràng thay vì deep merge không kiểm soát.

Bốn khái niệm tách biệt việc đấu nối runtime với hướng dẫn dành cho agent:

- **Presets (Bộ cấu hình sẵn):** Chọn một nhóm lớp runtime cho phiên.
- **Layers (Lớp):** Bổ sung các gói runtime (công cụ, dịch vụ, UI) theo thứ tự khai báo.
- **Domains (Lĩnh vực):** Chọn kỹ năng, tài liệu hướng dẫn, agent hỗ trợ và quyền truy cập dịch vụ mà không cài thêm gói runtime mới.
- **Profiles (Hồ sơ):** Cung cấp vai trò và mặc định cho phiên mà không thay đổi đồ thị gói.

Các gói và phần mở rộng cục bộ được cài đặt và build trước để khi khởi động phiên chỉ cần đọc kết quả đã chuẩn bị sẵn thay vì biên dịch tại chỗ. Khai báo trong kho mã không bao giờ tự động đưa workspace vào hệ thống hay cấp quyền điều phối; chủ sở hữu máy chủ phải phê duyệt rõ ràng.

## Phần mở rộng

Hầu như mọi năng lực trong Po đều được đóng gói thành phần mở rộng. Một tính năng đơn lẻ có thể đặt cùng nhau cả năng lực backend lẫn giao diện web và native, và bước build tự suy ra điểm vào cho máy chủ từ bố cục thư mục đó.

Phần mở rộng tuân theo ba ranh giới kiến trúc:

- **Mã runtime trung lập với máy chủ:** Các gói tính năng phụ thuộc vào hợp đồng dịch vụ được tiêm vào thay vì biến toàn cục của OS hay runtime, cho phép máy chủ gắn bản cài đặt server cục bộ hoặc edge lúc khởi động.
- **Hợp đồng công khai rõ ràng:** Các gói giao tiếp qua giao diện công khai thay vì import nội bộ của nhau. Import một hợp đồng không bao giờ tự kích hoạt nhà cung cấp của nó. Các bản thay thế thư viện chuẩn giữ nguyên ngữ nghĩa chuẩn; các dịch vụ chuyên biệt của Po giữ hợp đồng riêng.
- **Hạ tầng do máy chủ sở hữu:** Lưu trữ bền bỉ, thành viên đa máy chủ và định tuyến liên máy chủ nằm trong các lớp lõi chuyên biệt thay vì viết lại trong từng gói tính năng.

Xem [Po Framework](framework.md) về hợp đồng phần mở rộng và [Contributing](../../../CONTRIBUTING.md#choose-the-right-package) về quy tắc đặt gói.

Máy chủ cung cấp bộ điều hợp `po/db`. Kho dữ liệu dùng `tx.query<Model>('name')` mà không nhập trình điều khiển. Node mặc định dùng SQLite và có thể dùng PostgreSQL. Máy chủ edge chỉ tải SQLite.

## Vòng đời

Mỗi phạm vi máy chủ sở hữu một runtime được quản lý, và mỗi phần mở rộng được gắn vào chạy trong phạm vi vòng đời riêng. Tác vụ nền, bộ theo dõi và đăng ký sự kiện gắn liền với phạm vi tạo ra chúng và tự động dọn dẹp khi phần mở rộng hoặc phiên đó dừng.

Phần mở rộng quan sát và bảo vệ các sự kiện runtime thông qua các hook vòng đời theo thứ tự mà không phụ thuộc trực tiếp vào plugin khác. Hook bảo vệ có thể chặn thao tác trước khi chạy, còn hook hậu sự kiện quan sát trạng thái đã hoàn tất.

Các phiên đang chạy giữ nguyên bản build gói lúc chúng khởi động; build lại phần mở rộng không bao giờ âm thầm thay đổi mã của phiên đang hoạt động. Bản build mới được đưa vào phạm vi máy chủ và workspace tại các điểm kiểm tra sạch (và áp dụng cho phiên mới), sử dụng thay thế hai pha khi có thể để bản cập nhật lỗi không làm sập công việc đang chạy.

## Tùy biến

Hành vi và giao diện tích hợp sẵn đều là mặc định có thể thay thế. Phần mở rộng có thể thêm hoặc thay dịch vụ backend, điền vào slot của gói khác, bọc hoặc thay vùng giao diện, hoặc cung cấp mẫu và giao diện web hay native riêng.

Các phần ghi đè vùng và mẫu sẽ tự quay về giao diện mặc định khi gặp lỗi để các điều khiển tin cậy và kết nối cốt lõi luôn dùng được.

## Thiết kế

Giao diện ưu tiên hiển thị kết quả, công việc hiện tại và quyết định cần đưa ra, với một hành động chính rõ ràng. Các câu hỏi tùy chọn và gợi ý ưu tiên thấp giữ vẻ điềm tĩnh thay vì dùng cảnh báo khẩn cấp.

Các token ngữ nghĩa dùng chung đi theo cặp nhất quán trên cả giao diện sáng và tối của web và native:

- **Jade (Xanh ngọc):** Báo hiệu công việc của Po, trạng thái chọn và thành công.
- **Rose (Hồng):** Báo hiệu tùy chọn của người dùng và lời nhắc không khẩn cấp.
- **Red (Đỏ):** Báo hiệu lỗi thật sự và hành động mang tính phá hủy.

Mọi văn bản quan trọng đều đạt độ tương phản WCAG AA trên tất cả giao diện đi kèm, có vùng focus rõ ràng, hỗ trợ bàn phím và nhãn đầy đủ. Thay đổi UI tuân theo quy trình ưu tiên story: story thành phần mang tính xác định nằm cùng mã nguồn, không bao giờ lọt vào gói runtime và được xác minh qua ảnh kết xuất trước khi phát hành.

## Kiểu chữ

Dùng **IBM Plex Sans** cho giao diện và **JetBrains Mono** cho mã nguồn, đường dẫn, khóa và định danh. Kiểu chữ tuân theo thang cỡ chữ và độ đậm ngữ nghĩa của gói theme thay vì giá trị pixel tùy tiện, giữ văn bản thiết yếu từ 12px trở lên theo kiểu viết hoa chữ cái đầu câu. Thêm phông chữ mới cần bản so sánh kết xuất và phê duyệt rõ ràng.

## Ứng dụng di động Native

Ứng dụng di động đáp ứng đầy đủ năng lực như bản web đồng thời tuân theo thói quen di động native: bố cục một cột, vùng chạm ưu tiên ngón tay, điều hướng và bảng trượt native, cùng xử lý vùng an toàn và bàn phím.

Trạng thái không phụ thuộc DOM được chia sẻ giữa web và native, trong khi chỉ các mô-đun native khai báo rõ ràng mới đi vào gói di động. Một mục tiêu native phục vụ cả iOS và Android, mẫu web và native được chọn độc lập, và khi mẫu lỗi sẽ quay về giao diện mặc định.

### Chính sách SemVer cho Native Host API

Các gói plugin native đã ký nhắm tới ứng dụng chủ qua hợp đồng `NATIVE_HOST_API_VERSION` riêng, đánh phiên bản độc lập với phiên bản kho ứng dụng di động và bản phát hành npm:

- **Patch (`x.y.Z`):** Bản sửa lỗi tương thích ngược hoặc tái cấu trúc nội bộ không gây thay đổi hiển thị với plugin.
- **Minor (`x.Y.0`):** Bổ sung năng lực, export hoặc tham số tùy chọn cho native host.
- **Major (`X.0.0`):** Gỡ bỏ, thay đổi chữ ký hàm hoặc thay đổi hành vi không tương thích đối với plugin.

Xem [`@agimon-ai/po-native`](../../../packages/clients/po-native/README.md) về kiểm tra phiên bản phát hành.

## Tài liệu liên quan

- [Phát triển Po](development/README.md): chi tiết về phạm vi runtime, quy tắc hợp nhất cấu hình, chính sách nạp lại và kiến trúc phần mở rộng
- [Hướng dẫn Po](guide/README.md): sử dụng hằng ngày và tạo plugin Po cá nhân
- [Agent Experience](agent-experience.md)
- [Po Brain](brain.md)
- [Po Framework](framework.md)
- [Ma trận nền tảng](platforms.md)
- [Bảo mật và ranh giới dữ liệu](security.md)
