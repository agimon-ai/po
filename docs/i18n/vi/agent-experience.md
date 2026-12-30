# Agent Experience

[Quay lại Po](../../../README.vi.md) | [English](../../agent-experience.md) | [简体中文](../zh-CN/agent-experience.md)

## Giới thiệu

Bạn giao cho một agent cập nhật màn hình cài đặt rồi đi ăn trưa. Chưa ăn xong, nó đã nhắn hỏi cách khởi chạy ứng dụng, xin ảnh chụp màn hình vì không tự xem được trang vừa sửa, rồi mang về đúng bố cục bạn đã từ chối hôm qua ở một cuộc trò chuyện khác. Thay vì duyệt thành phẩm, bạn phải ngồi trực máy để lấp những khoảng trống mà sản phẩm bỏ sót.

**Agent Experience (AX) là việc thiết kế môi trường làm việc của agent và cách con người cộng tác với nó.** Chúng tôi xem đây là cùng một bài toán thiết kế vì mọi khoảng trống trong môi trường của agent đều biến thành việc thủ công cho con người.

Tài liệu này định nghĩa một phương pháp xây dựng phần mềm và không gian làm việc lấy agent làm trung tâm nhằm:

- Cung cấp cho agent bản đồ rõ ràng về môi trường làm việc, giảm thiểu câu hỏi thiết lập và đoán mò;
- Cung cấp công cụ kiểm tra và xác minh trực tiếp thay vì nhờ người kiểm tra từng bước hoặc gửi ảnh chụp màn hình;
- Mã hóa các quyết định đã thống nhất thành mẫu (template) và kiểm tra tự động để không phải suy luận lại quy ước ở mỗi tác vụ;
- Gắn kế hoạch, bản nháp và góp ý vào các đối tượng dùng chung thay vì chôn vùi trong lịch sử trò chuyện;
- Khôi phục an toàn khỏi các lỗi thông thường trong quyền hạn hiện có, và báo cáo quyết định rõ ràng khi bị chặn;
- Tách quyền kiểm soát của con người khỏi sự hiện diện trực tiếp để phê duyệt tồn tại qua lần mất kết nối và thực hiện được trên điện thoại;
- Giữ các cấu hình mặc định có thể thay thế, và chỉ cho phép môi trường tiến hóa qua phê duyệt rõ ràng có thể hoàn tác.

Phương pháp này áp dụng cho mọi công cụ, quy trình, API hoặc giao diện xây dựng cho agent và người điều phối chúng. Phần lớn các yếu tố này đã có mặt trong Po hôm nay, trong khi một số phạm vi rộng hơn vẫn đang được phát triển (xem [Trạng thái triển khai trong Po](#trạng-thái-triển-khai-trong-po)).

## Bối cảnh

User Experience (UX) đặt câu hỏi làm sao một người thao tác trực tiếp với sản phẩm. Agent Experience đặt câu hỏi làm sao một người giao việc, rà soát và giữ quyền kiểm soát đối với công việc mà agent thực hiện xuyên suốt thời gian.

Một mô hình mạnh hơn tự nó không giải quyết được vấn đề này. Khi không gian làm việc thiếu trạng thái dùng chung, thiếu công cụ kiểm tra trực tiếp hoặc thiếu quy trình phê duyệt bất đồng bộ có thể trả lời sau, khả năng suy luận tốt hơn cũng chỉ đi được một đoạn: con người vẫn phải nhảy vào lấp khoảng trống.

Bài kiểm tra khả năng mở rộng của chúng tôi rất rõ ràng: một người phải có thể để 100 agent làm việc mà không cần giám sát liên tục. Bất kỳ thiết kế nào đòi hỏi con người phải trực tuyến liên tục, nhắc lại các quy ước đã chốt, hoặc đọc lại năm mươi tin nhắn chỉ để phê duyệt một hành động đều không đạt chuẩn.

## Ai nên đọc tài liệu này?

Các kỹ sư và nhà thiết kế xây dựng công cụ, quy trình, API hoặc giao diện trong Po. Các đội ngũ thiết kế không gian làm việc cho agent nơi con người ủy quyền công việc thực tế nhưng vẫn cần kiểm soát rõ ràng.

## Bảy yếu tố

- **[I. Bản đồ năng lực](#i-bản-đồ-năng-lực):** Giữ bộ công cụ hoạt động gọn nhẹ, và để mọi thứ khác đều có thể tra cứu từ môi trường
- **[II. Bằng chứng trực tiếp](#ii-bằng-chứng-trực-tiếp):** Trao cho agent cách trực tiếp kiểm tra và xác minh công việc của chính nó
- **[III. Quy ước đã chốt](#iii-quy-ước-đã-chốt):** Mã hóa các quyết định lặp lại vào mẫu và bộ kiểm tra, không chỉ ghi bằng văn bản
- **[IV. Đối tượng dùng chung](#iv-đối-tượng-dùng-chung):** Gắn kế hoạch, bản nháp và góp ý trực tiếp vào công việc, không chôn trong lịch sử chat
- **[V. Khôi phục có giới hạn](#v-khôi-phục-có-giới-hạn):** Chẩn đoán và thử lại an toàn trong quyền hạn hiện có, và chỉ chuyển cấp khi có quyết định cùng bằng chứng rõ ràng
- **[VI. Phê duyệt bất đồng bộ](#vi-phê-duyệt-bất-đồng-bộ):** Tách quyền kiểm soát khỏi sự có mặt trực tiếp
- **[VII. Cấu hình thay thế và tiến hóa được](#vii-cấu-hình-thay-thế-và-tiến-hóa-được):** Giữ mặc định thay thế được, và chặn mọi thay đổi môi trường sau bước phê duyệt cùng khả năng hoàn tác

---

### I. Bản đồ năng lực

**Giữ bộ công cụ hoạt động gọn nhẹ, và để mọi thứ khác đều có thể tra cứu từ môi trường.**

Môi trường làm việc của agent gồm các công cụ, kỹ năng, chế độ và dịch vụ mà nó có thể dùng. Sai lầm phổ biến là nạp sẵn mọi công cụ và mọi tài liệu hướng dẫn vào mọi phiên ngay từ đầu. Công cụ chồng chéo tạo thêm lựa chọn thừa, phụ thuộc không ghi rõ khiến agent đoán mò, còn prompt quá dài biến việc tìm đúng hướng dẫn thành một bài toán nữa cho agent hoặc con người.

Sai lầm ngược lại là giấu năng lực mà không có đường tra cứu. Khi tác vụ cần một công cụ hoặc phần mở rộng chưa bật, agent không có bản đồ sẽ bị đứng lại hoặc hỏi người xem máy đang cài gì.

Một môi trường đạt chuẩn AX giữ bộ công cụ đang hoạt động tập trung, đồng thời cung cấp một bản đồ duy nhất có thể truy vấn cho cả năng lực đang bật lẫn năng lực sẵn có. Hướng dẫn nằm ngay cạnh từng năng lực và chỉ nạp khi cần, nêu rõ khi nào dùng và khi nào phải xin phép. Trong Po, cả agent và con người đều đọc cùng một bản đồ runtime để thấy thứ gì đã cài, thứ gì có thể bật và các phần liên kết với nhau ra sao. Khi cần một năng lực chưa bật, agent gửi yêu cầu phê duyệt để bật thay vì nhờ người giải thích cấu hình.

**Bài kiểm tra nhanh:** Nếu câu trả lời cho một câu hỏi cấu hình đã nằm sẵn trong môi trường, agent phải tự tìm được trong vài bước mà không cần hỏi người.

### II. Bằng chứng trực tiếp

**Trao cho agent cách trực tiếp kiểm tra và xác minh công việc của chính nó.**

Một agent không thể quan sát kết quả thay đổi của mình sẽ phải đoán hoặc nhờ người kiểm tra hộ. Điều này thấy rõ nhất ở công việc UI: một màn hình thường nằm sau bước đăng nhập, nhiều thao tác điều hướng và dữ liệu cụ thể. Nhờ người đi tới đó, chụp màn hình rồi dán vào khung chat tạo thêm việc thủ công cho mỗi lần sửa.

Phụ thuộc vào kiểm tra thủ công cho bước xác minh thường nhật là vi phạm yếu tố này. Agent cần quyền truy cập trực tiếp vào cùng loại bằng chứng mà lập trình viên dùng: bản xem trước UI độc lập hiển thị riêng một màn hình, phiên trình duyệt hoặc trình giả lập thật khi cần, log lệnh có cấu trúc và các bài kiểm thử tự động trọng tâm. Bản xem trước chỉ chứng minh trạng thái mà nó hiển thị nên kiểm thử toàn ứng dụng vẫn là bước riêng, nhưng agent có thể tự xác minh thay đổi trước khi mời người rà soát.

**Bài kiểm tra nhanh:** Agent có thể tự xác minh thay đổi của nó chạy đúng và hiển thị đúng mà không cần nhờ người chạy lệnh hay gửi ảnh chụp màn hình không?

### III. Quy ước đã chốt

**Mã hóa các quyết định lặp lại vào mẫu và bộ kiểm tra, không chỉ ghi bằng văn bản.**

Đội ngũ dần tích lũy các quy tắc về cách tổ chức gói, cách nối mã và các mẫu được phép dùng. Chỉ viết những quy tắc này trong tài liệu rất mong manh: quy tắc trong tài liệu chỉ phát huy tác dụng nếu agent nhớ mở đúng tài liệu vào đúng lúc. Ngay cả khi agent suy luận đúng quy ước từ các tệp lân cận, công sức đó vẫn bị lặp lại vô ích. Còn khi nó suy ra một biến thể hơi lệch, con người phải trả giá ở bước rà soát.

Khi một quyết định đã chốt, nó thuộc về chính quy trình làm việc. Mẫu khởi tạo (scaffolding template) ghi lại cách tạo gói, công cụ hay tài liệu mới để agent bắt đầu từ đúng cấu trúc đã chọn. Các bộ kiểm tra lint và rà soát tự động hiển thị quy tắc áp dụng ngay tại thời điểm tệp được đọc hoặc sửa, kèm bước kiểm tra rõ ràng cho các chỉnh sửa ngoài hook thông thường.

**Bài kiểm tra nhanh:** Nếu người rà soát đã phải sửa cùng một quy ước hai lần, quy ước đó đã được thực thi bằng mẫu hoặc kiểm tra tự động chưa?

### IV. Đối tượng dùng chung

**Gắn kế hoạch, bản nháp và góp ý trực tiếp vào công việc, không chôn trong lịch sử chat.**

Khung chat là nơi rất tệ cho rà soát có cấu trúc. Người rà soát tài liệu muốn chỉ thẳng vào đoạn văn sai. Người rà soát màn hình muốn đánh dấu vùng giao diện bị chật. Bắt họ dịch những điều đó thành một đoạn prompt dài vừa tốn công vừa giảm độ chính xác.

Kế hoạch và quyết định cũng gặp vấn đề tương tự. Một kế hoạch chỉ tồn tại trong cuộc trò chuyện dài cuối cùng sẽ buộc con người tự ghép lại. Đổ toàn bộ tin nhắn vào kho lưu trữ cũng không giải quyết được: agent phải truy xuất được các quyết định đã chốt, và con người phải kiểm tra, chỉnh sửa được chúng trực tiếp.

Một không gian làm việc đạt chuẩn AX xoay quanh các đối tượng dùng chung: tài liệu, màn hình, bảng tính, bảng trực quan, kế hoạch và tệp kết quả mà cả người lẫn agent đều tham chiếu trực tiếp. Góp ý luôn gắn vào đúng mục cần sửa, và lịch sử chỉnh sửa cho thấy điều gì đã thay đổi. Khi có góp ý đính kèm, agent xác minh rằng mọi mục đều đã được xử lý và nêu rõ bất kỳ điểm nào chưa rõ hoặc không thể làm thay vì im lặng bỏ qua.

**Bài kiểm tra nhanh:** Con người có thể chỉ thẳng vào mục muốn sửa mà không phải dịch góp ý thành cả đoạn hướng dẫn trong khung chat không?

### V. Khôi phục có giới hạn

**Chẩn đoán và thử lại an toàn trong quyền hạn hiện có, và chỉ chuyển cấp khi có quyết định cùng bằng chứng rõ ràng.**

Agent cần tiến triển ổn định trên công việc đã được ủy quyền mà không bị đứng lại vì lỗi nhỏ hay cần người canh từng bước. Đồng thời, nó tuyệt đối không được âm thầm vượt qua ranh giới an toàn khi có sự cố.

Khi một bước thất bại, agent cần tự kiểm tra lỗi qua log, trace và đầu ra lệnh, thử các cách khắc phục có giới hạn và hoàn tác được trong quyền hạn hiện có, rồi xác minh kết quả. Nó phải dừng ngay khi cách sửa không an toàn, đã hết lượt khôi phục, hoặc cần con người phê duyệt. Vượt rào kiểm soát hay mù quáng lặp lại hành động có tác dụng phụ không chắc chắn đều vi phạm yếu tố này.

Khi cần chuyển cấp, agent phải trao cho con người một quyết định rõ ràng thay vì một chuỗi manh mối thô để tự điều tra. Một báo cáo chuyển cấp đầy đủ nêu rõ điểm tắc hoặc hành động đề xuất, tác động, bằng chứng đã thu thập, những gì đã thử và lựa chọn cụ thể cần quyết định. Các bước kiểm tra thường kỳ và tiến độ bình thường cần giữ im lặng để thông báo chỉ dành cho những sự kiện thực sự cần phán đoán của con người.

**Bài kiểm tra nhanh:** Con người có thể ra quyết định chỉ dựa trên thông báo chuyển cấp mà không cần đi lại các bước của agent không?

### VI. Phê duyệt bất đồng bộ

**Tách quyền kiểm soát khỏi sự có mặt trực tiếp.**

Một người phải luôn trực tuyến để giữ quyền kiểm soát thì mới chỉ ủy quyền được một phần công việc. Họ vẫn phải túc trực mỗi khi agent chạm ranh giới. Bài viết của Anthropic về [always-on agents](https://claude.com/resources/articles/building-always-on-agents) tách bạch giữa việc luôn sẵn sàng và việc chạy liên tục. Sự tách bạch tương tự áp dụng cho con người: giữ quyền kiểm soát không nên đòi hỏi phải luôn có mặt.

Hãy xét một báo cáo tuần. Agent chuẩn bị bản nháp và danh sách người nhận đề xuất, rồi để quyết định đó chờ rà soát. Trong lúc chờ, các công việc không liên quan đã được cấp phép vẫn tiếp tục. Khi người dùng quay lại, dù ở bàn làm việc hay trên điện thoại, họ thấy chính xác nội dung sẽ gửi và người nhận, rồi phê duyệt hoặc từ chối.

Để phê duyệt bất đồng bộ luôn đáng tin cậy, bốn quy tắc sau được áp dụng nghiêm ngặt:

1. **Bền bỉ:** Hành động đề xuất, bằng chứng đi kèm và trạng thái chờ vẫn còn nguyên sau khi mất kết nối hoặc khởi động lại.
2. **Ràng buộc chính xác:** Phê duyệt chỉ áp dụng cho đúng hành động đã được rà soát. Nếu nội dung, người nhận hoặc phạm vi thay đổi trước khi chạy, phải xin quyết định mới.
3. **Không ngầm đồng ý:** Im lặng không cấp quyền gì cả. Yêu cầu đang chờ không bao giờ tự động được duyệt khi hết thời gian chờ.
4. **Ngữ cảnh sẵn sàng cho điện thoại:** Giao diện phê duyệt mang đủ mọi bằng chứng cần thiết để ra quyết định trên màn hình nhỏ.

**Bài kiểm tra nhanh:** Nếu việc phê duyệt một hành động đòi hỏi phải đọc năm mươi tin nhắn chat, giao diện phê duyệt đã thất bại.

### VII. Cấu hình thay thế và tiến hóa được

**Giữ mặc định thay thế được, và chặn mọi thay đổi môi trường sau bước phê duyệt cùng khả năng hoàn tác.**

Thói quen ủy quyền, cách rà soát và mức chịu rủi ro khác nhau ở mỗi người và mỗi nhóm. Cấu hình mặc định của bất kỳ sản phẩm nào cũng chỉ là điểm khởi đầu. Cố định quy trình, bộ công cụ hay giao diện mặc định chỉ buộc người dùng phải tìm cách lách qua sản phẩm.

Po đóng gói năng lực, quy trình, chế độ và giao diện web cùng native thành các lớp và plugin mô-đun để đội ngũ có thể thay thế hoặc mở rộng cách agent làm việc và cách hiển thị công việc vượt xa việc chỉnh prompt hay đổi màu giao diện.

Theo thời gian, một agent liên tục gặp cùng một khoảng trống cũng ở vị trí thuận lợi để đề xuất cải thiện: thêm kỹ năng, lưu một tùy chọn hoặc biến quy trình lặp lại thành workflow. Cho phép agent âm thầm tự sửa môi trường của chính nó là vi phạm yếu tố này, vì một bản sửa cục bộ có thể vô tình thay đổi hành vi ở nơi khác hoặc mở rộng quyền vượt quá ý định của con người. Mọi đề xuất thay đổi cấu hình đều phải qua bước phê duyệt rõ ràng hiển thị đúng phần thay đổi, khoảng trống được lấp, cách kiểm chứng và cách hoàn tác sạch sẽ.

**Bài kiểm tra nhanh:** Con người có thể kiểm tra, phê duyệt và hoàn tác gọn gàng mọi thay đổi mà agent đề xuất cho chính cấu hình của nó không?

---

## Trạng thái triển khai trong Po

Nhiều yếu tố trong số này đã có mặt trong Po hôm nay: bản đồ năng lực runtime và kỹ năng nạp theo nhu cầu (`packages/modes/po-help`), bản xem trước UI story (`layers/dev/po-style-system`), kiểm tra trình duyệt và trình giả lập (`layers/web/po-browse`, `layers/dev/po-ios`), mẫu khởi tạo (`packages/foundations/po-scaffold`), kiểm tra lint và rà soát trong tiến trình (`layers/dev/po-lint`, `packages/foundations/po-review`), kế hoạch lưu trữ (`packages/modes/po-plan`), log lỗi (`packages/tooling/po-logsink`), phê duyệt bất đồng bộ và duyệt trên điện thoại (`packages/foundations/po-approval`, `packages/foundations/po-remote`), giao diện web và native thay thế được bằng plugin, cùng cơ chế bật plugin và ghi đè prompt có cổng phê duyệt. Các phạm vi rộng hơn vẫn đang được phát triển tích cực: bình luận và theo dõi chỉnh sửa thống nhất trên mọi loại đối tượng dùng chung, khôi phục có giới hạn nhất quán trên mọi công cụ, tiếp tục công việc không liên quan trong cùng phiên khi đang chờ phê duyệt, và đề xuất thay đổi cấu hình tổng quát kèm hoàn tác tự động.
