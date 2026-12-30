# Tự lưu trữ Po

[Quay lại Po](../../../README.vi.md) | [English](../../self-hosting.md) | [简体中文](../zh-CN/self-hosting.md)

Bạn có thể chạy Po trên hạ tầng riêng dưới dạng máy chủ Node.js (Linux VPS, Docker hoặc Kubernetes) hoặc trên Cloudflare Workers và Durable Objects. Máy chủ Node hỗ trợ cả **SQLite** (mặc định không cần cấu hình) và **PostgreSQL** để lưu trữ bền bỉ dữ liệu máy chủ và phiên.

## Các lựa chọn triển khai

- **Máy chủ Node.js (VPS, Docker hoặc Kubernetes):** Chạy đầy đủ runtime Po trên Linux hoặc macOS với Node.js 24+, lưu trữ SQLite hoặc PostgreSQL, và quyền dùng công cụ cục bộ, sandbox cùng máy chủ stdio MCP.
- **Cloudflare Workers và Durable Objects:** Chạy runtime máy chủ lõi của Po trên hạ tầng Cloudflare. Các năng lực cần máy cục bộ (máy chủ stdio MCP cục bộ, lint cục bộ, sandbox hệ điều hành cục bộ, điều khiển máy tính và xác thực do máy chủ tự quản lý) được loại trừ rõ ràng theo chính sách. Xem so sánh đầy đủ tại [Ma trận nền tảng](platforms.md).

## Bắt đầu nhanh với `po-deploy`

Dùng [`@agimon-ai/po-deploy`](../../../packages/cli/po-deploy/README.md) trong một thư mục riêng cho mỗi bản cài đặt (yêu cầu Node.js 24.11.1+ trên Linux hoặc macOS). Gói đi kèm Alchemy và lưu trạng thái triển khai trong `.po-deploy/`.

Xem trước kế hoạch triển khai VPS mà chưa cần kết nối máy chủ:

```sh
npx @agimon-ai/po-deploy vps admin@your-vps.example --plan
```

Trước khi áp dụng kế hoạch VPS, đặt `PO_VPS_PO_VERSION` và `PO_VPS_PO_WEB_VERSION` theo cặp phiên bản đã kiểm duyệt. Xem điều kiện tiên quyết cho VPS và Cloudflare tại [Po Deploy](../../../packages/cli/po-deploy/README.md).

## Cơ sở dữ liệu: SQLite và PostgreSQL

Lớp cơ sở dữ liệu của Po (`@agimon-ai/po-db`) làm việc với cả SQLite và PostgreSQL trên máy chủ Node.

### SQLite (mặc định)

Mặc định, máy chủ Node lưu dữ liệu máy chủ và phiên trong `<po home>/db/po.sqlite`. Hãy giữ tệp này trên ổ đĩa cục bộ một tiến trình ghi có hỗ trợ khóa tệp POSIX (không dùng NFS).

### PostgreSQL

Với cơ sở dữ liệu được quản lý, triển khai container hoặc mô hình nhiều máy chủ, cài đặt adapter tùy chọn [`@agimon-ai/po-db-postgres`](../../../packages/hosts/po-db-postgres/README.md) và chọn trong `~/.po/config.yaml`:

```yaml
database:
  adapter: postgres
  urlEnv: PO_DATABASE_URL
```

Truyền chuỗi kết nối qua biến môi trường `PO_DATABASE_URL`, hoặc thay `urlEnv` bằng `secretFile` trỏ tới một tệp chỉ chủ sở hữu đọc được (`0600`) nằm ngoài `<po home>/db`. Máy chủ dùng chung một connection pool cho cả dữ liệu máy chủ lẫn lưu trữ phiên, và báo lỗi rõ ràng thay vì tự quay về SQLite nếu thiếu adapter hoặc bí mật. Đổi adapter không tự động di chuyển dữ liệu SQLite hiện có.

Mọi kho dữ liệu đang dùng đều cần mô hình và migration cho PostgreSQL. Đổi bộ điều hợp không sao chép dữ liệu SQLite. Máy chủ edge chỉ hỗ trợ SQLite.

### Ghi đè từ máy chủ đáng tin cậy

Plugin chỉ có mô hình SQLite sẽ dừng trên PostgreSQL kèm thông báo nêu tên plugin đó. Bạn có thể tự cung cấp mô hình còn thiếu trong `config.yaml` của máy chủ, theo gói, tên mô hình và phương ngữ:

```yaml
database:
  adapter: postgres
  urlEnv: PO_DATABASE_URL
  models:
    '@example/po-notes':
      notes:
        postgres:
          entry: ./database-models/notes.postgres.server.ts
```

Đường dẫn tính từ thư mục chứa `config.yaml`, và tệp phải thực sự nằm trong thư mục đó. Export mặc định của tệp là một `definePostgresModel` có các bảng khớp với bảng SQLite của plugin. Cài `@agimon-ai/po-build`, `@agimon-ai/po-db-postgres` và `drizzle-orm` trong thư mục đó, rồi chạy:

```sh
po db prepare @example/po-notes
po db approve @example/po-notes <digest>
po db migrate --dry-run
po db migrate --apply
```

`prepare` biên dịch tệp, in ra SQL và một mã digest. Không có gì được dùng cho đến khi bạn phê duyệt digest đó. Máy chủ không bao giờ biên dịch các tệp này: khi khởi động, nó kiểm tra bản đã phê duyệt trong `<po home>/db-models` và dừng plugin nếu có bất kỳ thay đổi nào.

- Chỉ `config.yaml` của máy chủ được đặt mục này. Cấu hình từ workspace, kho mã, phiên hoặc plugin đều bị từ chối.
- Mục này chỉ lấp chỗ thiếu. Không thể thay thế các gói của Po hay phương ngữ mà plugin đã có sẵn.
- Khi bản cập nhật plugin thay đổi các bảng, hãy cập nhật tệp của bạn, rồi chuẩn bị và phê duyệt lại. Các phiên bản đã áp dụng không bao giờ bị viết lại.
- Nếu phiên bản plugin sau này có sẵn PostgreSQL, plugin sẽ dừng cho đến khi bạn so sánh migration đầu tiên của nó với các bảng của mình và xóa mục này.

### Nâng cấp và migration

Trước khi nâng cấp Po hoặc thêm plugin có sở hữu bảng cơ sở dữ liệu:

1. Tạo bản sao lưu có thể khôi phục cho tệp SQLite hoặc cơ sở dữ liệu PostgreSQL của bạn.
2. Kiểm tra các thay đổi đang chờ bằng `po db status` và `po db migrate --dry-run`.
3. Áp dụng kế hoạch migration đã rà soát bằng `po db migrate --apply`, rồi kiểm tra lại với `po db status`.

## Truy cập trình duyệt riêng tư

Các bản triển khai Node tự lưu trữ không mở cổng cục bộ của Po ra internet công khai theo mặc định:

- **SSH tunnel (mặc định trên VPS):** Chuyển tiếp cổng loopback qua SSH khi bạn cần mở Po Home.
- **HTTPS riêng tư với Tailscale Serve (tùy chọn):** Làm theo [hướng dẫn Tailscale Serve](../../../templates/po-selfhost-vps/README.md#optional-private-https-with-tailscale-serve) để kết thúc TLS trong tailnet và định tuyến tới cổng đã ghim nguồn của Po. Không bật Tailscale Funnel hay mở trực tiếp cổng lắng nghe Po Home cục bộ.

## Trạng thái xác minh từng mục tiêu

Các mẫu khởi đầu tạo máy chủ Po mới hoàn toàn và không di chuyển workspace, phiên hay thông tin xác thực hiện có. Nhiều mục tiêu dưới đây hiện có kiểm thử fixture cục bộ thay vì xác minh đầu cuối trên đám mây; hãy chạy danh sách kiểm tra vận hành bên dưới trên bản triển khai của bạn trước khi đưa vào dùng thật.

| Mục tiêu                                                                                                                                                                                                        | Mô hình truy cập                           | Trạng thái hiện tại                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Linux VPS](../../../templates/po-selfhost-vps/)                                                                                                                                                                | SSH tunnel (mặc định) hoặc Tailscale Serve | Đã kiểm thử fixture cho cài đặt, thiết lập ban đầu, khởi động lại, nâng cấp có khôi phục hội thoại, hoàn tác và khôi phục nguội.                                                |
| [Cloudflare Workers](../../../templates/po-selfhost-cloudflare/)                                                                                                                                                | URL HTTPS kèm đăng nhập bằng owner token   | Đã kiểm thử trên Worker dùng một lần cho đăng nhập, lượt gọi mô hình và mở lại hội thoại; nâng cấp và khôi phục đã kiểm thử cục bộ trên `workerd`.                              |
| [Docker](../../../templates/po-selfhost-docker/)                                                                                                                                                                | Không mở cổng công khai (SSH / mạng riêng) | Đã kiểm thử trên arm64 cục bộ và Docker từ xa qua SSH cho khởi chạy non-root, loại trừ ghi đơn tiến trình và giữ volume.                                                        |
| [Kubernetes](../../../templates/po-selfhost-kubernetes/)                                                                                                                                                        | `kubectl port-forward` giới hạn theo RBAC  | Đã kiểm thử trên cụm `kind` cục bộ cho loại trừ ghi một pod, giữ PVC và kiểm tra sẵn sàng; xác minh CSI đám mây thực tế còn mở.                                                 |
| [Hetzner](../../../templates/po-selfhost-hetzner/) & [AWS EC2](../../../templates/po-selfhost-ec2/)                                                                                                             | Cấp phát VM chỉ SSH + mẫu VPS              | Đã kiểm thử fixture kế hoạch cấp phát; xác minh đầu cuối trên đám mây thực tế còn mở.                                                                                           |
| [Railway](../../../templates/po-selfhost-railway/), [Fly Machines](../../../templates/po-selfhost-fly/), [AWS ECS](../../../templates/po-selfhost-ecs/), [Cloud Run](../../../templates/po-selfhost-cloud-run/) | Đánh giá nền tảng ban đầu                  | Chưa sẵn sàng làm mẫu SQLite trọn gói do giới hạn ghim replica, giữ volume hoặc WebSocket/khóa tệp. Hãy dùng PostgreSQL hoặc VM/container có lưu trữ một tiến trình ghi bền bỉ. |

### Danh sách kiểm tra cho người vận hành

Chạy các bước sau trên bất kỳ mục tiêu đã triển khai nào trước khi tin dùng cho công việc thật:

1. **Từ chối truy cập trái phép:** Xác nhận các yêu cầu ngoài tunnel, port-forward hoặc phiên đã xác thực đều bị từ chối.
2. **Xác minh cấu hình nhà cung cấp:** Đăng nhập và xác nhận nhà cung cấp mô hình hiện trong **Settings > Providers**.
3. **Chạy một lượt đánh dấu:** Gửi prompt thật chứa một chuỗi đánh dấu duy nhất và xác nhận mô hình trả lời.
4. **Xác minh kết nối lại:** Ngắt và kết nối lại trình duyệt, xác nhận nó quay lại đúng phiên đó.
5. **Xác minh lưu trữ bền bỉ sau khởi động lại hoặc khôi phục:** Khởi động lại, nâng cấp hoặc khôi phục từ bản sao lưu và xác nhận lịch sử phiên vẫn còn lượt đánh dấu của bạn.

## Cloudflare Worker tùy chỉnh với plugin riêng

Để đóng gói phần mở rộng Po riêng của bạn vào Cloudflare Worker mà không sửa Po, xem [ứng dụng mẫu Cloudflare](../../../tests/po-cloudflare-sample/). Build phần mở rộng trước, truyền thư mục của nó cho `buildCloudflare` từ `@agimon-ai/po-cloudflare-kit/build`, và thay các phụ thuộc `workspace:*` bằng phiên bản Po đã xuất bản tương ứng khi build ngoài kho mã này.

## Tiêu chí phát hành

Trước khi phát hành một mục tiêu tự lưu trữ hoặc bản phát hành đa máy chủ, cần xác nhận bằng chứng trên hạ tầng mục tiêu (không chỉ kế hoạch chạy thử hay kiểm tra `/healthz`):

- Cài đặt sạch, truy cập trình duyệt đã xác thực, kết nối lại WebSocket và một lượt gọi mô hình thật.
- Khôi phục đúng bản ghi hội thoại sau khởi động lại, nâng cấp và khôi phục bản sao lưu mà không phát lại âm thầm.
- Quyền sở hữu lưu trữ độc quyền (với SQLite) hoặc migration PostgreSQL đã kiểm chứng, và gỡ cài đặt vẫn giữ dữ liệu người dùng trừ khi yêu cầu xóa sạch.
- Với triển khai đa máy chủ và remote relay, xác minh rằng thu hồi quyền truy cập sẽ đóng luồng đang mở ngay lập tức, mất gói xác nhận không tạo phiên hay workflow trùng lặp, và hoàn tác sẽ tắt kết nối từ xa mới gọn gàng.
- Tuân thủ [Chính sách SemVer cho Native Host API](architecture.md#chính-sách-semver-cho-native-host-api) khi phát hành cập nhật máy chủ.
