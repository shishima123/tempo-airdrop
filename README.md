# TAO-WORKER — Tempo Worker Bot

Bot tự động gọi API trả phí bằng USDC qua Tempo CLI. Chạy trong Docker, có lịch hoạt động, ngẫu nhiên hoá payload, và tự giám sát số dư.

## Yêu cầu

- Docker Desktop (Windows / macOS) hoặc Docker Engine + Compose plugin.
- Một ít USDC trên Tempo cho mỗi worker (mỗi ví dùng riêng một volume).

## Cấu trúc thư mục

```
.
├── config/
│   └── workers.json          # Định nghĩa các worker
├── scripts/
│   ├── scheduler.mjs         # Vòng lặp chính (chạy trong container)
│   ├── tasks-worker-01.json  # Danh sách task cho worker-01
│   ├── tasks-worker-02.json  # Danh sách task cho worker-02
│   ├── check-log.mjs         # Xem kết quả & trạng thái
│   └── relogin.mjs           # Đăng nhập lại ví
├── runtime/
│   └── worker-XX/            # Dữ liệu runtime mỗi worker (tự sinh)
│       ├── results/
│       ├── alerts/
│       ├── payloads/
│       ├── logs/
│       └── state/
├── Dockerfile
├── docker-compose.yml
└── package.json
```

## Khởi tạo lần đầu

```bash
# 1) Build image
docker compose build

# 2) Đăng nhập ví cho từng worker (sẽ hiện URL để xác thực trong trình duyệt)
docker compose run --rm -it worker-01 tempo wallet login
docker compose run --rm -it worker-02 tempo wallet login

# 3) Kiểm tra đăng nhập
docker compose run --rm worker-01 tempo wallet -t whoami
docker compose run --rm worker-02 tempo wallet -t whoami

# 4) Nạp USDC vào địa chỉ ví hiển thị ở bước trên
```

## Chạy

```bash
# Tất cả worker
docker compose up -d

# Riêng từng cái
docker compose up -d worker-01

# Theo dõi log
docker compose logs -f worker-01

# Dừng
docker compose down
```

## Giám sát

```bash
# Xem trạng thái toàn bộ worker
node scripts/check-log.mjs all

# Xem chi tiết một worker
node scripts/check-log.mjs worker-01

# Đăng nhập lại khi ví hết hạn ủy quyền
node scripts/relogin.mjs worker-01
```

Mỗi lần task chạy sẽ tạo:
- `runtime/<worker>/payloads/<task-id>_<timestamp>.json` — payload đã gửi
- `runtime/<worker>/results/<task-id>_<timestamp>.json` — kết quả + exit code
- `runtime/<worker>/logs/payment.log` — log thanh toán dạng dòng
- `runtime/<worker>/alerts/*.json` — cảnh báo (số dư thấp, lỗi vòng lặp)
- `runtime/<worker>/state/current.json` — trạng thái hiện tại (idle / running / sleeping)

## Cấu hình

### `config/workers.json`

Mỗi worker có ví, thư mục runtime và ngưỡng số dư riêng:

```json
{
  "id": "worker-01",
  "tasksFile": "./scripts/tasks-worker-01.json",
  "balance": {
    "lowThresholdUsdc": 1.0,
    "stopThresholdUsdc": 0.25,
    "checkEveryNTasks": 5
  }
}
```

- `lowThresholdUsdc` — dưới mức này sẽ ghi alert nhưng vẫn chạy.
- `stopThresholdUsdc` — dưới mức này thì tạm dừng task, ngủ 30 phút rồi kiểm tra lại.
- `checkEveryNTasks` — cứ N task kiểm tra số dư một lần (tiết kiệm CLI call).

### `scripts/scheduler.mjs` — lịch và khoảng cách

```js
const WORKER_PROFILES = {
  'worker-01': { minInterval: 30, maxInterval: 120, startupDelay: 0 },
  'worker-02': { minInterval: 30, maxInterval: 120, startupDelay: [10, 25] },
};

const WORKER_SCHEDULE = {
  'worker-01': { start: 8,  end: 17 },  // Ca ngày 8h–17h
  'worker-02': { start: 17, end: 3  },  // Ca đêm 17h–3h (qua ngày)
};
```

Múi giờ mặc định +7 (Asia/Bangkok). Nếu `start > end` thì hiểu là ca đêm.

### Task JSON

```json
{
  "id": "web-search",
  "name": "Tim kiem tin tuc",
  "service": "Web Search",
  "method": "POST",
  "url": "https://your-tempo-proxy.example.com/search",
  "payload": { "q": "" },
  "randomize": {
    "q": ["bitcoin news today", "ethereum updates this week"]
  }
}
```

| Trường | Ý nghĩa |
|---|---|
| `id` | Tên ngắn, dùng đặt tên file kết quả. |
| `name` | Mô tả dễ đọc trong log. |
| `service` | Ghi chú dịch vụ. |
| `method` | `POST` hoặc `GET`. |
| `url` | Endpoint API đi qua Tempo payment proxy. |
| `payload` | Body request mặc định. |
| `randomize` | Mỗi key sẽ được thay bằng 1 giá trị ngẫu nhiên trong mảng. |
| `pollJob` | (tuỳ chọn) `true` nếu API trả về `jobId` cần polling. |

> Đổi `https://your-tempo-proxy.example.com/...` thành endpoint thật của bạn trước khi chạy.

## Cách scheduler hoạt động

```
[KHỞI ĐỘNG]
  - Đọc WORKER_ID từ env
  - Tải config + task JSON
  - Lấy số dư lần đầu

[VÒNG LẶP VÔ HẠN]
  - Trong giờ làm việc?
    - không -> sleep tới giờ start
    - có ->
        - cứ N task: check balance
            - < stop: ghi alert + sleep 30'
            - < low : ghi alert (vẫn chạy)
        - chọn ngẫu nhiên 1 task
        - apply randomize -> payload
        - tempo request -t -X <METHOD> -d <payload> <url>
        - ghi payload + result + log
        - sleep ngẫu nhiên minInterval..maxInterval (phút)
```

## Thêm Worker mới — Checklist

- [ ] Thêm mục vào `config/workers.json`
- [ ] Tạo `scripts/tasks-worker-XX.json`
- [ ] Thêm profile + schedule vào `scripts/scheduler.mjs` (`WORKER_PROFILES`, `WORKER_SCHEDULE`)
- [ ] Thêm service + volume vào `docker-compose.yml`
- [ ] `docker compose build`
- [ ] `docker compose run --rm -it worker-XX tempo wallet login`
- [ ] `docker compose run --rm worker-XX tempo wallet -t whoami`
- [ ] `docker compose up -d worker-XX`
- [ ] `docker compose logs -f worker-XX`

## Triết lý thiết kế

- **Ngẫu nhiên hoá** — Mỗi task có nhiều biến thể query nên hai lần gọi liên tiếp không bao giờ giống nhau.
- **Cô lập ví** — Mỗi worker có Docker volume riêng (`tempo-wallet-XX`). Một ví lộ không ảnh hưởng ví khác. Nạp/rút độc lập.
- **Chia ca** — Phân tán lượt gọi đều trong 24h, mô phỏng hành vi tự nhiên.
- **Bảo vệ số dư** — Tự dừng khi sắp hết tiền, ghi alert để bạn nạp thêm.

## Mẹo tiết kiệm chi phí

Mặc định ~ <$10/tháng. Muốn giảm thêm:
- Tăng `minInterval` / `maxInterval` trong `WORKER_PROFILES`.
- Rút ngắn khung giờ trong `WORKER_SCHEDULE`.
- Bớt task hoặc bớt số biến thể trong `randomize`.
