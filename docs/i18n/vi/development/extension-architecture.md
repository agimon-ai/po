# Kiến trúc phần mở rộng

[Quay lại Phát triển Po](README.md) | [English](../../../development/extension-architecture.md) | [简体中文](../../zh-CN/development/extension-architecture.md)

Hầu như mọi năng lực trong Po đều được đóng gói thành phần mở rộng. Một gói đơn lẻ có thể đặt cùng nhau runtime backend, không gian tên code-mode, kỹ năng, migration cơ sở dữ liệu và giao diện web hoặc native.

## Bố cục thư mục và điểm vào suy ra từ build

Chỉ `src/extensions/` (hoặc số ít `src/extension/`) có ý nghĩa với bộ build Po. Theo quy ước tương tự Next.js và TanStack Start, bộ build đọc đường dẫn thư mục và tên tệp trong `src/extensions/` để tự động tạo điểm vào cho server, web, native, MCP và `package.json`:

- **Nhóm `(name)/`:** Thư mục tổ chức không thêm đoạn đường dẫn, trong khi nội dung bên trong vẫn được quét. `(backend)/` và `(frontend)/` là nhóm dành riêng để chọn phía build; các thư mục `(group)/` khác nhóm tệp liên quan mà không đổi route hay phạm vi.
- **Thư mục riêng tư `_<dir>/`:** Thư mục đặt cạnh (như `_lib/` hoặc `_components/`) không thuộc quy trình build Po. Bộ build bỏ qua hoàn toàn để mô-đun hỗ trợ cục bộ nằm ngay cạnh các tệp định tuyến.
- **Phạm vi và cổng:** `src/extensions/` là phạm vi `host`, `workspaces/` là phạm vi `workspace`, và `workspaces/sessions/` là phạm vi `session`. Các thư mục tùy chọn `mode/<id>/` và `domain/<id>/` giới hạn đóng góp cho một chế độ hoặc lĩnh vực.
- **Bề mặt và tên tệp:** Thư mục bề mặt (`contract/`, `api/`, `channel/`, `method/`, `tool/`, `skill/`, `hook/`, `model/`, `slot/`, `fill/`, `action/`, `template/`) khai báo loại đóng góp, còn tên tệp theo mẫu `{name}[.{target}][.{platform}].{ext}` (dùng `root` cho thiết lập phạm vi, `route` và `[param]`/`[...catchall]` dưới `api/`, và `.target` nêu tên slot cho `fill/` và `action/`). Hậu tố nền tảng là `server` và `mcp` ở backend; `web`, `native`, `ios`, `android` và `desktop` ở frontend. Tệp có trung tố `.test`, `.spec`, `.stories` hoặc `.edge` được bỏ qua khỏi định tuyến chuẩn.

Ngoài `src/extensions/`, cấu trúc nội bộ gói do bạn tự quyết định. Trong monorepo này, các gói tuân theo bố cục nhất quán:

- `src/services/`: logic nghiệp vụ thuần túy và bản cài đặt dịch vụ Effect, tách khỏi phần đấu nối framework.
- `src/schemas/`: schema xác thực cho đầu vào công cụ, hợp đồng API và payload dịch vụ.
- `src/types/`: giao diện TypeScript công khai và hợp đồng cổng.
- `src/constants/`: ID dùng chung, tên lệnh và tên công cụ.
- `src/prompts/`: kỹ năng thuộc gói (thư mục `SKILL.md`) được nạp theo nhu cầu.
- `src/extensions/(backend)/model/`: mỗi mô hình có một tệp `<name>.sqlite.server.ts`. Thêm `<name>.postgres.server.ts` cho tất cả mô hình hoặc không thêm cho mô hình nào. Bản dựng tạo các tệp migration trong `drizzle/`.

## Định nghĩa định tuyến khai báo

Phần mở rộng đăng ký hành vi theo lối khai báo bằng các hàm trợ giúp từ `@agimon-ai/po-core/pluginAbi` thay vì gọi API đăng ký mệnh lệnh:

- `defineRoot`: gắn dịch vụ cấp phạm vi, đăng ký dịch vụ máy chủ dùng chung hoặc gắn bộ dọn dẹp kết thúc.
- `defineCommand`: đăng ký lệnh slash cho phiên.
- `defineHook`: đăng ký lắng nghe sự kiện vòng đời tại giai đoạn rõ ràng hoặc thứ tự tương đối.
- `defineRoute`: mở một HTTP endpoint trên máy chủ.

Khai báo các hợp đồng dịch vụ cần thiết qua `inject` và `readiness` (`defineReadinessContract`) để runtime tự quản lý thứ tự khởi động, phân giải phụ thuộc và trạng thái sẵn sàng mà không cần viết vòng lặp thử lại hay polling thủ công.

## Mã runtime trung lập với máy chủ

Mã runtime dưới `src/` phải giữ khả năng chạy linh hoạt trên cả máy chủ Node cục bộ lẫn Cloudflare Workers/Durable Objects:

- Phụ thuộc vào hợp đồng dịch vụ Effect được tiêm do máy chủ gắn vào thay vì đọc trực tiếp `process.env`, `node:fs` hay `node:os`.
- Dùng `environment` và `homeDirectory` đã được phiên cấp phép cùng bộ đọc hệ thống tệp.
- Khi một mô-đun cần bản cài đặt riêng cho edge, khớp các export của `X.edge.ts` với `X.ts`; giữ các hàm hỗ trợ đồng bộ chỉ dành cho Node trong `sync.ts`.
- Mọi dịch vụ quảng bá là bản thay thế thư viện chuẩn (như `node:fs` hoặc `node:path` được chặn) phải bảo toàn chữ ký chuẩn, ngữ nghĩa tùy chọn, hình dạng trả về và lỗi cho tập con được hỗ trợ, đồng thời báo lỗi rõ ràng với tùy chọn chưa hỗ trợ trước khi thay đổi dữ liệu. Các dịch vụ chuyên biệt của Po giữ hợp đồng riêng.

## Hợp đồng công khai và ranh giới gói

Các gói chỉ giao tiếp qua export công khai rõ ràng, không bao giờ truy cập tệp nội bộ của gói khác. Import một hợp đồng không bao giờ kích hoạt nhà cung cấp của nó.

Trong monorepo Po, phụ thuộc giữa các gói Po dùng `workspace:*`, còn phụ thuộc ngoài dùng phiên bản npm đã xuất bản. Xem [Po Framework](../framework.md) về phân tầng core, foundation và layer, và [Contributing](../../../../CONTRIBUTING.md#choose-the-right-package) về nơi đặt gói mới.

## Tùy biến UI: slot, vùng và mẫu

Giao diện web và native tích hợp sẵn là mặc định thay thế được:

- **Slot và fill:** Phần mở rộng đóng góp bảng điều khiển, thẻ công cụ, mục cài đặt hoặc khung hoạt động vào các slot định danh do gói UI máy chủ export.
- **Vùng (Regions):** Phần mở rộng có thể bọc hoặc thay thế các vùng UI định danh.
- **Mẫu và chủ đề (Templates & Themes):** Một phần mở rộng có thể cung cấp mẫu workspace và theme tùy chỉnh cho web hoặc native. Mẫu web và native được chọn độc lập.

Phần ghi đè vùng và mẫu sẽ quay về giao diện mặc định nếu phát sinh lỗi lúc chạy để các điều khiển tin cậy, phê duyệt và kết nối cốt lõi luôn dùng được. Trạng thái không phụ thuộc DOM được chia sẻ giữa web và native; chỉ mô-đun native khai báo rõ mới đi vào gói di động.

## Plugin code-mode

Các phần mở rộng cung cấp năng lực cho agent trong code mode tuân theo bốn quy tắc:

1. **Một bản cài đặt duy nhất:** Dùng chung logic nền giữa công cụ độc lập và không gian tên code-mode thay vì nhân đôi hành vi.
2. **Gắn theo từng lượt chạy:** Gắn phương thức không gian tên với ngữ cảnh lượt chạy hiện tại và trả về kết quả có cấu trúc, tách rời trạng thái nội bộ.
3. **Tôn trọng ranh giới subagent:** Subagent kế thừa các giới hạn của phiên cha. Thao tác đòi hỏi người dùng trực tiếp hoặc hành động thay cho agent chính phải đặt `mainAgentOnly: true`.
4. **Đính kèm kỹ năng hướng dẫn cố định:** Kèm hướng dẫn `SKILL.md` bên cạnh năng lực và khai báo siêu dữ liệu `when` cùng `access` để agent khám phá qua Po Brain và nạp hướng dẫn khi cần.

## Đọc thêm

- [Runtime, phạm vi và cấu hình](runtime-and-scopes.md)
- [Tạo plugin Po cá nhân](../guide/create-personal-plugin.md)
- [Po Framework](../framework.md)
