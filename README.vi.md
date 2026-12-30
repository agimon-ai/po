<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/cli/po-cli/assets/logo.png">
    <source media="(prefers-color-scheme: light)" srcset="packages/cli/po-cli/assets/logo-light.png">
    <img alt="Po" src="packages/cli/po-cli/assets/logo-light.png" width="440">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a> | <strong>Tiếng Việt</strong>
</p>

# Po

**Giao trách nhiệm cho các agent của bạn.**

Po là một agent harness có định hướng rõ ràng và tùy biến hoàn toàn, hoạt động nhất quán trên máy chủ, edge, web và điện thoại của bạn. Các agent chủ động triển khai công việc và chỉ hỏi khi cần bạn ra quyết định. Bạn có thể trả lời trên điện thoại bất cứ lúc nào tiện: phê duyệt công việc, hoặc đánh dấu chính xác chỗ cần sửa để chúng tiếp tục. Bạn không cần ngồi canh từng bước.

![Po koala](packages/cli/po-cli/assets/banner.png)

## Cài đặt và khởi chạy

Yêu cầu macOS hoặc Linux (arm64 hoặc x64), Node.js 24 trở lên, và tài khoản hoặc API key của nhà cung cấp mô hình.

```bash
npm install -g @agimon-ai/po
po
```

Lần chạy đầu tiên sẽ tạo `~/.po`, cài các gói mặc định, build giao diện web và in ra URL cục bộ (mặc định chỉ lắng nghe trên loopback). Mở URL đó để kết nối nhà cung cấp mô hình tại **Settings > Providers** và bắt đầu phiên đầu tiên ở chế độ **Help**. Các lần chạy sau khởi động ngay lập tức.

- **Ứng dụng khách:** [Web](packages/clients/po-web/README.md) và [Native iOS & Android](packages/clients/po-native/README.md).
- **Bước tiếp theo:** Xem [Sử dụng Po](docs/i18n/vi/guide/using-po.md) để cấu hình tầng mô hình, thiết lập, phê duyệt, tự động hóa và xử lý sự cố.
- **Lưu ý bản Alpha:** Cấu hình và hợp đồng gói có thể thay đổi giữa các phiên bản. Các công cụ và plugin được chọn sẽ chạy với quyền của máy chủ trừ khi bạn bật sandbox cho workspace; xem [Bảo mật và ranh giới dữ liệu](docs/i18n/vi/security.md).

## Vì sao chúng tôi xây dựng Po: Agent Experience (AX)

Chúng tôi xây dựng Po xoay quanh **Agent Experience (AX)** để mang lại sự nhất quán và tin cậy cho công việc của agent: thiết kế môi trường làm việc của agent và cách con người cộng tác với nó như cùng một bài toán. Một mô hình mạnh hơn tự nó không loại bỏ việc thủ công nếu không gian làm việc vẫn buộc bạn phải giải thích cách chạy dự án, tự chụp màn hình giao diện vừa sửa, nhắc lại quyết định hôm qua, hoặc ngồi trực để bấm phê duyệt.

Mục tiêu của chúng tôi rất rõ ràng: một người có thể để 100 agent làm việc mà không cần giám sát liên tục.

- **Bản đồ môi trường thay vì một bức tường công cụ:** Mỗi phiên bắt đầu với một bộ công cụ hoạt động gọn nhẹ. Trợ lý tra cứu những gì khác đang cài trên máy chủ và xin phê duyệt để bật lên khi tác vụ cần.
- **Kiểm tra trực tiếp:** Trợ lý tự xem bản xem trước UI story, trình duyệt, trình giả lập iOS, log lỗi và kiểm tra lint thay vì nhờ bạn xác minh từng bước hoặc gửi ảnh chụp màn hình.
- **Đối tượng dùng chung thay vì chìm trong lịch sử chat:** Kế hoạch, danh sách tác vụ, canvas và góp ý rà soát luôn gắn trực tiếp với đầu việc thay vì bị chôn vùi trong đoạn hội thoại.
- **Khôi phục có giới hạn và phê duyệt bất đồng bộ:** Trợ lý tự chẩn đoán và thử lại các lỗi thông thường trong phạm vi quyền hạn hiện có, rồi dừng lại và trình bày chính xác hành động cùng bằng chứng khi cần quyết định. Yêu cầu vẫn được giữ khi bạn mất kết nối để bạn phê duyệt hoặc ghi chú trên điện thoại hay máy tính.
- **Mặc định dùng ngay, thành phần thay thế được:** Bắt đầu với cấu hình hoạt động sẵn, và thay công cụ, dịch vụ, hoặc toàn bộ giao diện web và di động trên cùng một máy chủ.

Đọc đầy đủ phương pháp bảy yếu tố tại [Agent Experience](docs/i18n/vi/agent-experience.md).

## Hai cách dùng Po

### 1. Không gian làm việc Po (Po Workspace)

Chạy cục bộ trên máy cá nhân hoặc tự lưu trữ trên máy chủ:

- **Máy chủ chạy bền bỉ:** Phiên làm việc, kế hoạch, tệp kết quả và tác vụ định kỳ chạy trên máy chủ của bạn, không phụ thuộc vào tab trình duyệt.
- **Phê duyệt khi thuận tiện:** Trước một hành động nhạy cảm, Po dừng lại và hiển thị chính xác việc nó định làm và lý do. Bạn có thể phê duyệt từ máy tính, web hoặc điện thoại (hỗ trợ thông báo đẩy và xác nhận sinh trắc học). Yêu cầu vẫn chờ ngay cả khi bạn ngoại tuyến. Nếu hành động thay đổi, Po sẽ hỏi lại.
- **Chế độ Help:** Kiểm tra cấu hình đang chạy, năng lực đã cài và công cụ còn thiếu, đồng thời phê duyệt các thay đổi cấu hình có hỗ trợ hoàn tác.

### 2. Po Framework

Các hợp đồng lõi và nền tảng mở rộng:

- **Phần mở rộng theo cấu trúc thư mục:** Đặt dịch vụ backend, công cụ, hook, route và slot giao diện web hoặc native dưới `src/extensions/`. Po tự phát hiện và đấu nối theo quy ước thư mục.
- **Po Brain:** Bản đồ chỉ đọc liệt kê các dịch vụ, công cụ, kỹ năng, hook và slot giao diện đang bật hoặc sẵn có để trợ lý nạp năng lực theo nhu cầu.
- **Giao diện thay thế được:** Thay một bảng điều khiển, thêm bộ hiển thị công cụ tùy chỉnh, hoặc thay toàn bộ vỏ web hay native (như không gian làm việc 3D) trên cùng một máy chủ.
- **Runtime đa mục tiêu:** Chạy trên Node.js (SQLite hoặc PostgreSQL) hoặc triển khai runtime lõi lên Cloudflare Workers và Durable Objects.

## Hỗ trợ nền tảng

- **Máy chủ cục bộ (chính):** macOS và Linux, Node.js 24+, SQLite hoặc PostgreSQL, máy chủ stdio MCP cục bộ và sandbox hệ điều hành tùy chọn (Seatbelt trên macOS, bubblewrap trên Linux hoặc container).
- **Ứng dụng khách:** Web, Desktop (Electron), và Native iOS cùng Android (thông báo đẩy và bước xác nhận phê duyệt sinh trắc học).
- **Cloudflare Workers và Durable Objects:** Hỗ trợ cho triển khai đám mây tự lưu trữ. Các tính năng chỉ có ở máy cục bộ (stdio MCP, lint cục bộ, sandbox hệ điều hành, điều khiển máy tính, xác thực do máy chủ tự quản lý) được loại trừ.
- **Windows:** Chưa phải nền tảng máy chủ chính; sandbox hệ điều hành yêu cầu macOS hoặc Linux.

Xem bảng phân tích đầy đủ tại [Ma trận nền tảng](docs/i18n/vi/platforms.md).

## Tài liệu

- [Agent Experience](docs/i18n/vi/agent-experience.md): phương pháp bảy yếu tố định hình không gian làm việc và framework Po.
- [Hướng dẫn Po](docs/i18n/vi/guide/README.md): hướng dẫn sử dụng hằng ngày và từng bước tạo plugin Po cá nhân.
- [Kiến trúc Po](docs/i18n/vi/architecture.md): mô hình hệ thống tổng quan, phạm vi, phần mở rộng, vòng đời và thiết kế giao diện.
- [Po Framework](docs/i18n/vi/framework.md): cách phần mở rộng theo thư mục đấu nối năng lực backend và giao diện frontend.
- [Phát triển Po](docs/i18n/vi/development/README.md): tài liệu nội bộ cho người đóng góp về phạm vi máy chủ, hợp nhất cấu hình, `po sync`, nạp lại và kiến trúc phần mở rộng.
- [Po Brain](docs/i18n/vi/brain.md): bản đồ năng lực trực tiếp và trình kiểm tra tương tác xuyên suốt backend, web, native, prompt, kỹ năng và các nút ngang hàng.
- [Bảo mật và ranh giới dữ liệu](docs/i18n/vi/security.md): phê duyệt, đầu vào thực thi, sandbox workspace, truy cập từ xa, dữ liệu và xóa dữ liệu.
- [Tự lưu trữ Po](docs/i18n/vi/self-hosting.md): triển khai trên Node.js (VPS, Docker, Kubernetes với SQLite hoặc PostgreSQL) và Cloudflare Workers, truy cập riêng tư và tiêu chí phát hành.
- [Ma trận nền tảng](docs/i18n/vi/platforms.md): hỗ trợ năng lực trên macOS, Linux, Windows, Web, Native, Desktop và Cloudflare.
- [Danh mục tham chiếu](docs/reference/packages.md): danh mục gói, năng lực, nền tảng, lưu trữ và mức độ tuân thủ được sinh tự động (tiếng Anh).
- [Thư viện kiểm chứng tái lập](docs/proof/index.md): hướng dẫn kiểm chứng từng bước kèm trường hợp lỗi và giới hạn đã biết (tiếng Anh).

Để đóng góp vào mã nguồn, đọc [Contributing](CONTRIBUTING.md). Báo cáo lỗ hổng bảo mật riêng tư qua [SECURITY.md](SECURITY.md).

## Giấy phép

Po được duy trì bởi [Agimon](https://agimon.ai/about). Bản thân Po được cấp phép theo [Functional Source License 1.1, MIT Future License (FSL-1.1-MIT)](https://agimon.ai/po/license): miễn phí cho mọi mục đích trừ Mục đích Cạnh tranh (Competing Use), và mỗi phiên bản sẽ chuyển sang MIT sau hai năm kể từ ngày phát hành. Chỉ các gói do Po phát triển trong `packages/core/` được phát hành theo giấy phép MIT. Các gói nền tảng và công cụ cơ bản dùng FSL-1.1-MIT. Po Cloud bản lưu trữ sẵn là sản phẩm độc quyền và được duy trì riêng. Kiểm tra tệp `LICENSE` và `package.json` của từng gói để biết giấy phép chính thức. Các thành phần bên thứ ba giữ nguyên giấy phép và thông báo riêng (xem các tệp NOTICE). Các phiên bản phát hành trước đợt chuyển đổi này vẫn áp dụng Business Source License 1.1.
