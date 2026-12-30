# Sử dụng Po

[Quay lại Hướng dẫn Po](README.md) | [English](../../../guide/using-po.md) | [简体中文](../../zh-CN/guide/using-po.md)

Sau khi cài đặt Po (xem [Cài đặt và khởi chạy](../../../../README.vi.md#cài-đặt-và-khởi-chạy)), hướng dẫn này trình bày cách thiết lập nhà cung cấp mô hình, workspace, cấu hình, phê duyệt, tự động hóa và xử lý sự cố hằng ngày.

## Nhà cung cấp và tầng mô hình

Mở URL do lệnh `po` in ra:

1. **Kết nối nhà cung cấp:** Đăng nhập hoặc thêm API key trong bước khởi tạo ban đầu, hoặc về sau tại **Settings > Providers**.
2. **Đặt mặc định:** Tại **Settings > Providers**, chọn mức suy luận mặc định và ghim các mô hình bạn muốn lên đầu danh sách chọn mô hình.
3. **Cấu hình tầng mô hình:** Tại **Settings > Providers > Models**, gán mô hình cho từng tầng (`fast`, `standard`, `strong`) và chọn tầng mặc định cho phiên mới. Phiên mới sẽ chọn mô hình đã đăng nhập đầu tiên trong tầng đó và quay về `models.default` nếu không có mô hình nào khả dụng.

Các thiết lập này được lưu theo máy chủ trong `~/.po/config.yaml` (thay các ID mô hình ví dụ bằng mô hình nhà cung cấp của bạn hỗ trợ):

```yaml
models:
  defaultTier: strong
  default: anthropic/claude-opus-5
  thinking: medium
  pinned: [anthropic/claude-opus-5, openai-codex/gpt-5.6-sol]
  tiers:
    strong:
      models: [anthropic/claude-opus-5, openai-codex/gpt-5.6-sol:high]
providers:
  packages: [npm:some-provider-package]
```

Để thêm nhà cung cấp đóng gói dạng Pi package (như Vertex hoặc Bedrock), chạy `po install-pi <source>` (trong đó `<source>` là `npm:<package>`, `git:<host>/<repo>` hoặc đường dẫn cục bộ) rồi khởi động lại Po. Xem [Providers](../../../../packages/cli/po-cli/README.md#providers).

## Workspace và phiên làm việc

**Workspace** là một thư mục hoặc kho mã nguồn được máy chủ Po chấp nhận. **Phiên (Session)** là một cuộc hội thoại chạy trong workspace.

- Chạy `po` bên trong một kho mã nguồn sẽ đăng ký thư mục đó làm workspace (khi `po sync` chạy) và mở giao diện web.
- Để chạy từng bước thiết lập riêng lẻ, dùng `po init` để tạo các tệp còn thiếu trong `~/.po` và `po sync` để cài các gói đã cấu hình cùng đăng ký kho mã hiện tại. Đặt `PO_AUTO_SYNC=0` để tắt đồng bộ nền.
- Phiên khởi chạy mà không chọn workspace sẽ thuộc về workspace Default của máy chủ.
- Đặt các dự án không liên quan ở các workspace riêng để mỗi kho mã giữ cấu hình `.po/` và lớp mở rộng của riêng nó.

## Chế độ và năng lực nạp theo nhu cầu

Po giữ bộ công cụ hoạt động gọn nhẹ trong từng phiên thay vì nạp mọi năng lực ngay từ đầu:

- **Chế độ Help:** Bật chế độ Help (từ menu Modes của phiên hoặc `/mode help`) khi bạn muốn trợ lý kiểm tra cấu hình, giải thích những gì đã cài, hoặc đề xuất thay đổi plugin, prompt hay tầng mô hình. Quá trình thiết lập ban đầu mở sẵn chế độ Help trong bộ điều phối Home.
- **Chế độ Plan:** Lập và rà soát kế hoạch có cấu trúc trước khi sửa tệp hoặc chạy các hành động có tác dụng phụ.
- **Chế độ Goal:** Theo dõi mục tiêu nhiều bước xuyên suốt nhiều lượt ([po-goal](../../../../packages/modes/po-goal/README.md)).

Khi tác vụ cần một kỹ năng, plugin hoặc lớp mở rộng workspace chưa bật, trợ lý sẽ đọc bản đồ năng lực runtime ([Po Brain](../brain.md)) để tìm thứ sẵn có và xin bạn phê duyệt bật cho phiên đó.

## Cấu hình

Năm thành phần định hình một phiên làm việc:

- **Plugins** cung cấp năng lực. Dùng trang Plugins để chọn những gì máy chủ hoặc workspace cần.
- **Presets** chọn các lớp gói mà phiên sẽ nạp.
- **Modes** bật hành vi tạm thời trong preset đó: Help, Plan, Goal, Voice và Computer use.
- **Domains** chọn kỹ năng, agent hỗ trợ, hook và quyền truy cập MCP từ các plugin đã cấu hình.
- **Profiles** đặt vai trò tùy chọn và mặc định môi trường.

Mặc định cá nhân nằm ở `~/.po/`, còn ghi đè theo dự án nằm ở `<repo>/.po/`. Cả hai thư mục dùng cùng bốn tệp:

- `config.yaml`: tầng mô hình mặc định, mô hình ghim, mức suy luận, gói nhà cung cấp và thiết lập nạp lại máy chủ.
- `presets.yaml`: gói runtime mặc định, lớp mở rộng định danh và các preset gom nhiều lớp.
- `domains.yaml`: kỹ năng, agent hỗ trợ, hook và quyền truy cập máy chủ MCP được chọn.
- `profiles.yaml`: vai trò và mặc định phiên.

Một kho mã cũng có thể khai báo các workspace định danh trong `<repo>/.po/workspaces.yaml`. Cấu hình home được nạp trước, và cấu hình workspace ghi đè lên theo quy tắc hợp nhất rõ ràng (ví dụ đặt cùng tên lớp trong `<repo>/.po/presets.yaml` sẽ thay thế lớp cùng tên ở home, còn gán `null` sẽ gỡ bỏ nó). Sau khi đổi gói hoặc phần mở rộng cục bộ, chạy `po sync` trong workspace để Po cài và build trước. Xem [Runtime, phạm vi và cấu hình](../development/runtime-and-scopes.md).

## Phê duyệt và truy cập từ xa

Các công cụ cần phê duyệt sẽ hiện thẻ yêu cầu và chờ phản hồi, ngay cả khi bạn ngoại tuyến hoặc Po khởi động lại. Im lặng hay hết thời gian chờ không bao giờ cấp quyền, và không phải mọi công cụ đều hỏi trước; xem [ranh giới bảo mật](../security.md#đầu-vào-thực-thi) về những gì chạy dưới quyền máy chủ.

- **Ràng buộc chính xác:** Phê duyệt chỉ áp dụng cho đúng hành động và bằng chứng bạn đã xem. Nếu đầu vào, đích đến hoặc bản build gói thay đổi trước khi chạy, Po sẽ xin quyết định mới.
- **Rà soát trên điện thoại và máy tính:** Đọc [truy cập từ xa](../security.md#truy-cập-từ-xa) và ghép đôi ứng dụng iOS hoặc Android để xem yêu cầu đang chờ, để lại góp ý và phê duyệt hay từ chối khi rời bàn làm việc. Thẻ chờ duyệt trên máy chủ luôn là bản ghi chính thức; hãy kiểm tra máy chủ, workspace và đúng hành động trước khi duyệt.

## Tự động hóa

- **Tasks:** Với yêu cầu nhiều bước, Po theo dõi các bước trong danh sách tác vụ được lưu bền bỉ qua lần nén ngữ cảnh và có thể giao từng việc cho subagent chạy nền.
- **Calendar:** Dùng [Calendar](../../../../layers/automation/po-calendar/README.md) cho các lần chạy một lần, định kỳ hoặc theo cron gắn với một phiên. Calendar yêu cầu gói của nó nằm trong preset mặc định ở home và máy chủ đang chạy để điều phối lịch. Kiểm tra quyền workspace và tác dụng phụ bên ngoài trước khi lên lịch, và hủy sự kiện đã lưu rõ ràng khi không còn cần.
- **Workflow:** Dùng [Workflow](../../../../layers/automation/po-workflow/README.md) cho các quy trình nhiều bước có tệp kết quả và quan hệ phụ thuộc.

## Chẩn đoán và khôi phục

Từ workspace của bạn, chạy:

```bash
po doctor
po sync --check
```

Hệ thống ổn định sẽ báo `no problems found` và `po sync is up to date`. Nếu thiếu gói hoặc bản build, chạy `po sync` rồi thử lại. Để kiểm tra cách phân giải preset mà không khởi chạy phiên hay máy chủ MCP:

```bash
po --preset copilot --no-domains --no-mcp --explain
```

Khi công cụ lỗi hoặc phiên hoạt động bất thường, Po ghi lại lỗi, trace và mức dùng token vào kho log cục bộ để bạn hoặc trợ lý kiểm tra trực tiếp mà không phải lục lại lịch sử terminal.

- **Mô hình không khả dụng:** Mở **Settings > Providers**, xác nhận nhà cung cấp đang ở trạng thái **Connected**, rồi chọn một mô hình khả dụng trong trình chọn mô hình của phiên. Thay đổi mặc định trong Settings áp dụng cho phiên mới.
- **Nâng cấp và sao lưu:** Không xóa `~/.po` để sửa lỗi: thư mục này lưu cấu hình, lịch sử phiên, trạng thái tin cậy và lịch chạy của bạn. Hãy sao lưu `~/.po` (gồm cả thư mục `calendar`) trước khi nâng cấp, và khởi động lại cả ứng dụng khách lẫn máy chủ sau khi nâng cấp.

## Bước tiếp theo

- [Tạo plugin Po cá nhân](create-personal-plugin.md)
- [Runtime, phạm vi và cấu hình](../development/runtime-and-scopes.md)
- [Bảo mật và ranh giới dữ liệu](../security.md)
