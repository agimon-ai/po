# Po Framework

[Quay lại Po](../../../README.vi.md) | [English](../../framework.md) | [简体中文](../zh-CN/framework.md)

Po là một framework plugin toàn phần (full-stack) để xây dựng ứng dụng agent xuyên suốt máy chủ, web và di động từ một bố cục gói duy nhất. Thay vì tự đấu nối thủ công dịch vụ backend, ứng dụng frontend và công cụ cho agent, bạn đóng gói từng năng lực thành một phần mở rộng tự chủ rồi lắp ghép ứng dụng bằng cách chọn lớp, lĩnh vực và mẫu giao diện.

## Framework mang lại gì

- **Tiêm phụ thuộc và vòng đời theo phạm vi:** Cây máy chủ ba tầng (`host`, `workspace`, `session`) xây trên các service và scope của Effect. Dịch vụ truyền xuống dưới, phân giải tại nhà cung cấp gần nhất và tự dọn dẹp khi phạm vi đóng lại.
- **Mô hình plugin toàn phần:** Một gói có thể đồng thời cung cấp route máy chủ, dịch vụ nền, migration cơ sở dữ liệu, công cụ agent, không gian tên code-mode, kỹ năng nạp theo nhu cầu và giao diện web hoặc native.
- **Hợp đồng runtime trung lập với máy chủ:** Mã runtime phụ thuộc vào hợp đồng dịch vụ được tiêm vào thay vì biến toàn cục Node.js, nên cùng một phần mở rộng chạy được trên máy chủ Node cục bộ hoặc trên Cloudflare Workers và Durable Objects.
- **Tổ hợp giao diện thay thế được:** Giao diện web và native được xây từ các slot định danh, vùng thay thế được, mẫu workspace và theme hoán đổi được, tự quay về mặc định nếu giao diện tùy biến gặp lỗi.
- **Khám phá năng lực tích hợp sẵn:** Mọi dịch vụ, slot, hook, kỹ năng, công cụ và thành phần UI đã gắn đều được lập chỉ mục trong đồ thị runtime chỉ đọc (Po Brain) để lập trình viên và agent kiểm tra ứng dụng đang có gì.
- **Khởi tạo mẫu và lint kiến trúc:** Mẫu scaffold sinh phần mở rộng đúng chuẩn, còn Po Lint tự động kiểm tra bố cục thư mục, ranh giới export công khai và quy tắc khả chuyển runtime.

## Kiến trúc plugin

Mọi tính năng trong Po đều được xây như một plugin gắn vào cây host, workspace hoặc session.

- **Ranh giới rõ ràng:** Mỗi plugin chạy trong Effect scope riêng và chỉ giao tiếp với plugin khác qua các export công khai và hợp đồng dịch vụ định kiểu. Import một hợp đồng không bao giờ kích hoạt nhà cung cấp của nó.
- **Đăng ký khai báo:** Plugin dùng các hàm trợ giúp gọn nhẹ (`defineRoot`, `defineRoute`, `defineCommand`, `defineHook`) để khai báo root, HTTP route, lệnh, hook, công cụ, slot và UI fill thay vì viết mã khởi động mệnh lệnh. Dịch vụ cần thiết và hợp đồng sẵn sàng được khai báo trước để runtime tự xử lý thứ tự khởi động, phân giải phụ thuộc và dọn dẹp.
- **Đặt cùng chỗ xuyên bề mặt:** Trình xử lý máy chủ, công cụ và kỹ năng cho agent, cùng thành phần frontend nằm chung trong một gói. Bản build khách chỉ lấy các tệp web hoặc native khai báo rõ ràng, giữ mã máy chủ tách khỏi gói trình duyệt và di động.
- **Nạp lại an toàn:** Các gói máy chủ nạp từ đầu ra đã build. Phiên đang chạy giữ nguyên phiên bản lúc khởi động trong khi phạm vi host và workspace có thể nhận bản build mới tại các điểm kiểm tra an toàn.

## Bố cục phần mở rộng theo thư mục

Po dùng quy ước thư mục tương tự Next.js và TanStack Start để phát hiện điểm vào của phần mở rộng. Chỉ `src/extensions/` (hoặc số ít `src/extension/`) có ý nghĩa với bộ build Po: nó đọc đường dẫn thư mục và tên tệp bên trong để tự sinh điểm vào cho server, web, native, MCP và `package.json`. Phần còn lại của gói bạn tự tổ chức tùy ý.

```text
src/extensions/
  (backend)/
    root.server.ts                 # dịch vụ và vòng đời phạm vi host
    contract/                      # hợp đồng dịch vụ cung cấp ở phạm vi này
    api/[id]/route.server.ts       # HTTP route có đoạn động
    channel/                       # kênh máy chủ và sự kiện thời gian thực
    method/                        # phương thức RPC
    model/                         # mô hình SQLite và mô hình PostgreSQL tùy chọn
    _lib/                          # mô-đun hỗ trợ nội bộ đặt cạnh (bộ build bỏ qua)
  (frontend)/
    slot/                          # slot UI định danh để plugin khác điền vào
    fill/Card.target.web.tsx       # UI fill nhắm vào slot của plugin khác
    action/                        # hành động UI có mục tiêu
    setting/                       # bảng cài đặt
    template/                      # mẫu workspace web hoặc native tùy chỉnh
    _components/                   # thành phần UI hỗ trợ nội bộ (bộ build bỏ qua)
  workspaces/
    (backend)/                     # đóng góp backend phạm vi workspace
    (frontend)/                    # đóng góp UI phạm vi workspace
    sessions/
      (backend)/                   # root, công cụ, kỹ năng, hook, route phạm vi phiên
      (frontend)/                  # UI fill, slot, bộ hiển thị công cụ phạm vi phiên
```

Bộ build đọc sáu quy ước từ cây thư mục này:

1. **Nhóm route `(name)/`:** Thư mục trong ngoặc đơn giúp tổ chức tệp mà không thêm đoạn đường dẫn, giống route group trong Next.js hay TanStack Start. `(backend)/` và `(frontend)/` là nhóm dành riêng đồng thời chọn phía build; mọi thư mục `(group)/` khác chỉ để sắp xếp và nội dung bên trong vẫn được quét.
2. **Thư mục riêng tư `_<dir>/`:** Mọi thư mục bắt đầu bằng `_` (như `_lib/` hoặc `_components/`) chỉ để đặt mã hỗ trợ gần nhau. Nó không thuộc quy trình build Po: bộ build bỏ qua hoàn toàn để mô-đun hỗ trợ nằm cạnh phần mở rộng mà không thành điểm vào định tuyến.
3. **Thư mục phạm vi:** Tệp nằm trực tiếp dưới `src/extensions/` gắn vào phạm vi `host`, `workspaces/` gắn vào phạm vi `workspace`, và `workspaces/sessions/` gắn vào phạm vi `session`.
4. **Thư mục cổng (gate):** `mode/<id>/` và `domain/<id>/` giới hạn các đóng góp bên dưới chỉ áp dụng cho chế độ hoặc lĩnh vực đó.
5. **Thư mục bề mặt và đoạn route:** Tên thư mục khai báo loại đóng góp (`contract/`, `api/`, `channel/`, `method/`, `tool/`, `skill/`, `hook/`, `command/`, `model/`, `slot/`, `fill/`, `action/`, `setting/`, `template/`, `theme/`). Trong `api/`, các thư mục con tạo thành đường dẫn URL, với `[param]/` và `[...catchall]/` cho đoạn động và `route.server.ts` là trình xử lý lá.
6. **Cú pháp tên tệp `{name}[.{target}][.{platform}].{ext}`:** `name` là định danh đóng góp (hoặc `root` cho thiết lập phạm vi và `route` cho HTTP endpoint). Bề mặt có mục tiêu (`fill/` và `action/`) gồm đoạn `.target` nêu tên slot hoặc bề mặt gắn vào. Hậu tố `.platform` chọn runtime (`server` hoặc `mcp` ở backend; `web`, `native`, `ios`, `android` hoặc `desktop` ở frontend). Các tệp chứa `.test`, `.spec`, `.stories` hoặc `.edge` bị loại khỏi định tuyến thường (`.edge` cung cấp bản cài đặt thay thế cho Cloudflare Workers).

## Cách các plugin phối hợp với nhau

Chính các quy ước thư mục đó định nghĩa cách một plugin Po tích hợp với plugin khác mà không ràng buộc chặt hay đấu nối thủ công:

- **Dịch vụ backend (`contract/` và `root.server.ts`):** Một plugin khai báo hợp đồng dịch vụ trong `contract/`, export giao diện định kiểu từ điểm vào công khai của gói và cung cấp bản cài đặt trong `root.server.ts` ở phạm vi `host`, `workspace` hoặc `session`. Plugin khác chỉ import hợp đồng công khai (import hợp đồng không bao giờ kích hoạt nhà cung cấp) và tiêm vào `root.server.ts` hoặc đóng góp của chính mình. Dịch vụ lan truyền xuống cây `host -> workspace -> session` và phân giải ở nhà cung cấp gần nhất.
- **Điểm mở rộng UI (`slot/`, `fill/` và `action/`):** Một plugin mở một slot định danh dưới `(frontend)/slot/`. Plugin khác gắn UI hoặc hành động vào slot đó bằng cách thêm tệp dưới `(frontend)/fill/` hoặc `(frontend)/action/` với tên tệp chỉ ra slot mục tiêu (ví dụ `ApprovalBanner.session.header.web.tsx`).
- **Hook vòng đời (`hook/`):** Plugin đăng ký lắng nghe các sự kiện vòng đời do runtime hoặc plugin khác phát ra tại các giai đoạn rõ ràng, mở rộng hành vi mà không sửa plugin nguồn.
- **Hợp đồng máy chủ định kiểu (`api/`, `channel/`, `method/`):** Route backend, kênh thời gian thực và phương thức RPC được công bố qua bảng route công khai (`src/types/apiRoutes.ts`), từ đó bộ build sinh ứng dụng khách định kiểu cho frontend web và native.
- **Tự động khám phá:** Vì mọi đóng góp đều suy ra từ `src/extensions/`, Po Brain tự lập chỉ mục các dịch vụ, slot, hook, công cụ và kỹ năng đang gắn để plugin và agent kiểm tra năng lực sẵn có lúc chạy.

## Lắp ghép và build ứng dụng

Ứng dụng được lắp ghép theo kiểu khai báo từ các phần mở rộng thay vì fork từ một khối nguyên khối:

1. **Chọn các lớp runtime (`presets.yaml`):** Khai báo các gói mặc định và lớp định danh trong cấu hình host (`~/.po/`) hoặc workspace (`.po/`). Các lớp kích hoạt theo thứ tự khai báo và loại trùng theo định danh gói; mục trong workspace có thể thay thế hoặc gỡ mục kế thừa từ host.
2. **Cấu hình lĩnh vực và hồ sơ (`domains.yaml`, `profiles.yaml`):** Dùng lĩnh vực để chọn kỹ năng, agent, hook và máy chủ MCP mà workspace mở ra, và dùng hồ sơ để đặt vai trò cùng mặc định môi trường mà không tạo thêm đồ thị gói runtime khác.
3. **Thêm phần mở rộng tùy chỉnh:** Khởi tạo gói phần mở rộng mới bằng scaffold, thêm mô-đun định tuyến dưới `src/extensions/` và tham chiếu bằng đường dẫn cục bộ hoặc gói npm trong `presets.yaml`.
4. **Tùy biến hoặc thay thế giao diện:** Thêm bảng điều khiển, cài đặt hoặc bộ hiển thị công cụ vào các slot có sẵn bằng mô-đun `fill/`, bọc hoặc thay vùng định danh, hoặc cung cấp `template/` workspace riêng cho web hoặc native một cách độc lập mà không sửa gói lõi.
5. **Đồng bộ, xác minh và chạy:** Chạy `po sync` để cài các gói đã cấu hình, build phần mở rộng cục bộ và chuẩn bị tài nguyên server, web, native và MCP. Dùng `po sync --check` để kiểm tra sai lệch và chạy Po Lint để xác minh bố cục thư mục, ranh giới export và tính khả chuyển runtime.

## Tài liệu liên quan

- [Kiến trúc Po](architecture.md)
- [Kiến trúc phần mở rộng](development/extension-architecture.md)
- [Runtime, phạm vi và cấu hình](development/runtime-and-scopes.md)
- [Tạo plugin Po cá nhân](guide/create-personal-plugin.md)
