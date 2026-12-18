# SDHS-BAZAAR-2026-Server

서울디지텍고등학교 2026 디지텍 바자회 · 크레딧 결제 시스템 API 서버 (Node.js + TypeScript + Express)

> 지금은 **헬스 체크(`GET /health`)** 와 MySQL 사용 예시인 **앱 버전 API(`/app-versions`)** 가 있어요.
> DB는 **MySQL 8**이고, ORM 없이 [`mysql2`](https://sidorares.github.io/node-mysql2/docs) 로 SQL을 직접 써요. 테이블은 `migrations/` 의 SQL 파일로 만들어요. Docker · 배포 설정은 아직 없어요.

**API 명세:** [디지텍 바자회 API 명세](https://claude.ai/artifact/Qk2heDHJUYqTrHR9WLBoYR) — 새 API는 이 문서를 기준으로 만들어요.

## 시작하기

준비물: **Node.js 22.13 이상** (22 LTS 권장 · CI도 최신 22.x), npm, **MySQL 8**

- ESLint · vitest가 22.13 이상을 요구해요. 24 · 26도 되지만 **23 · 25는 지원하지 않아요.** (`package.json`의 `engines`)
- nvm을 쓴다면 `nvm install && nvm use` 로 `.nvmrc`(22)에 맞춰요.

```bash
npm install            # 처음 한 번 (CI처럼 lock 파일 그대로 설치하려면 npm ci)
cp .env.example .env   # DB_* 값을 내 MySQL에 맞게 채워요 (아래 'MySQL 준비')
npm run db:migrate     # 테이블 만들기 (migrations/ 중 아직 안 한 것만)
npm run dev            # DB 연결을 확인한 뒤 http://localhost:3000/health
```

| 명령                 | 하는 일                                           |
| -------------------- | ------------------------------------------------- |
| `npm run dev`        | 개발 서버 실행 (파일을 저장하면 자동 재시작)      |
| `npm test`           | 테스트 (vitest + supertest), `npm run test:watch` |
| `npm run test:db`    | 실제 MySQL(테스트 DB)에 붙는 테스트 (`tests/db/`) |
| `npm run db:migrate` | `migrations/` 의 SQL 중 아직 안 한 것을 실행      |
| `npm run lint`       | ESLint 검사                                       |
| `npm run typecheck`  | 타입 검사                                         |
| `npm run format`     | Prettier로 코드 정리 (`format:check`는 검사만)    |
| `npm run build`      | TypeScript → `dist/` 빌드                         |
| `npm start`          | 빌드한 `dist/server.js` 실행                      |

PR 올리기 전에 CI와 같은 검사를 한 번에:

```bash
npm run format:check && npm run lint && npm run typecheck && npm test && npm run build
```

DB 쪽(SQL · 마이그레이션 · 저장소)을 바꿨다면 `npm run test:db` 도 돌려요. CI는 MySQL 8.0을 띄워서 마이그레이션 → DB 테스트까지 돌려요.

### MySQL 준비

서버는 켜질 때 DB에 연결해 보고, 연결이 안 되면 켜지지 않아요.

1. 내 컴퓨터의 MySQL(8.0 이상)에 개발용 DB · 테스트용 DB · 계정을 만들어요. (`mysql -u root -p` 로 들어가서)

   ```sql
   CREATE DATABASE sdhs_bazaar CHARACTER SET utf8mb4;
   CREATE DATABASE sdhs_bazaar_test CHARACTER SET utf8mb4;
   CREATE USER 'bazaar'@'localhost' IDENTIFIED BY '내가 정한 비밀번호';
   GRANT ALL PRIVILEGES ON sdhs_bazaar.* TO 'bazaar'@'localhost';
   GRANT ALL PRIVILEGES ON sdhs_bazaar_test.* TO 'bazaar'@'localhost';
   ```

2. `.env` 의 `DB_USER` · `DB_PASSWORD` · `DB_NAME` 을 위에서 정한 값으로 채워요.
3. `npm run db:migrate` 로 테이블을 만들어요.
4. (DB 테스트를 돌릴 때) `cp .env.test.example .env.test` → `npm run test:db`. 테스트는 `.env.test` 의 `sdhs_bazaar_test` 를 써요.

팀 서버 DB는 밖에서 바로 열리지 않아요(127.0.0.1 전용). 접속 정보는 팀장에게 받아서, SSH 터널을 연 뒤 `.env` 의 `DB_PORT` 에 터널 포트를 적어요.

## API

| 요청                               | 응답                                                                                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                      | `200` `{ "status": "ok", "db": "ok", "time": "2026-10-17T09:00:00.000Z" }` · DB 실패면 `503`                                                                                    |
| `GET /app-versions`                | `200` `{ "items": [앱 버전, …] }` (최근 순)                                                                                                                                     |
| `GET /app-versions/latest`         | `200` 지금 앱 버전 · 없으면 `404`                                                                                                                                               |
| `GET /app-versions/:id`            | `200` 앱 버전 · 없으면 `404`                                                                                                                                                    |
| `POST /app-versions`               | 본문 `{ "version": "1.2.0", "forceUpdate": true }` → `201` 앱 버전 · 같은 버전이 있으면 `409`                                                                                   |
| `PATCH /app-versions/:id`          | 본문 `{ "forceUpdate": false }` 처럼 바꿀 값만 → `200` 앱 버전                                                                                                                  |
| `POST /auth/social`                | 본문 `{ "provider": "google", "token": "…", "platform": "android" }` → `200` 토큰 · `user` (GET /users/me 와 같은 모양)                                                         |
| `POST /auth/refresh`               | 본문 `{ "refreshToken": "…" }` → `200` 새 토큰 · 만료 · 폐기됐으면 `401`                                                                                                        |
| `POST /auth/logout`                | 본문 `{ "refreshToken": "…" }` → `204` (이미 폐기된 토큰도 `204`)                                                                                                               |
| `GET /uploads/<경로>`              | 이미지 파일 그대로 (`jpg` · `jpeg` · `png` · `webp` · `gif`) · 없으면 `404`                                                                                                     |
| `GET /booths/{id}`                 | `200` 부스 상세 (소개 · 운영진 포함) · 인증 필요 · 없거나 숨김 · 삭제된 부스면 `404`                                                                                            |
| `GET /booths/{id}/menus`           | `200` `{ "items": [메뉴, …] }` (표시 순서) · `onSale=true`·`false` 판매 중 필터 · 없으면 `404`                                                                                  |
| `GET /booths/map`                  | `200` `{ "floorId", "markers": [마커, …] }` · 인증 필요 · `floorId`(선택)로 층을 고르고 `x` · `y` · `myFloorId` 를 보내면 거리 · 도보 시간 포함                                 |
| `GET /booths/locations`            | `200` `{ "buildings": [건물, …] }` (건물 → 층 → 구역) · 앱 토큰 또는 백오피스 세션                                                                                              |
| `GET /me/credit`                   | `200` `{ "balance": 12400, "used": 17600, "pendingChargeAmount": 0, "asOf": "…" }` · `401` · `503` `APP_NOT_OPEN`                                                               |
| `GET /transactions`                | `?type=charge\|purchase&limit=30&cursor=…` → `200` `{ "items": [거래, …], "summary", "nextCursor" }` · `400`                                                                    |
| `POST /credits/charge`             | 본문 `{ "amount": 10000 }` + `Idempotency-Key` → `201` 새 충전 요청 · 이미 대기 중(pending)인 내 요청이 있으면 `200` 그 요청 · 같은 키에 다른 금액이면 `422`                    |
| `GET /credits/charge/{id}`         | `200` 충전 요청 상태 · 없거나 내 요청이 아니면 `404`                                                                                                                            |
| `GET /admin/classes`               | 백오피스 세션 → `200` `{ "items": [반, …] }` (배정 인원 · 부스 · 반장) · `?grade=2` · 관리자 · 선생님만                                                                         |
| `GET /admin/members`               | `?page=1&size=20&classId=8&q=2214&status=verified&accountType=student` → `200` `{ page, size, total, stats, items }` · `400`                                                    |
| `POST /admin/members/verify`       | 본문 `{ "userIds": [1051, 1052] }` → `200` `{ "verified": 2, "alreadyVerified": 1 }` · CSRF 필요 · `400`                                                                        |
| `GET /admin/members/export`        | `200` `text/csv` (BOM · 한국어 헤더) — 목록과 같은 필터                                                                                                                         |
| `GET /admin/settings`              | `200` 바자회 설정 (기간 · 앱 공개 · 입금 계좌 · 입금자명 규칙 · 한도 · QR 정책 · 수정자) · 백오피스 세션 + 관리자 · 선생님만 (`403` `NOT_ADMIN`)                                |
| `PATCH /admin/settings`            | 본문 `{ "eventName": "2026 디지텍 바자회" }` 처럼 바꿀 값만 → `200` 바뀐 설정 · 관리 기록 `settings.update`                                                                     |
| `GET /admin/group-mapping`         | `200` `{ "classGroups": [반 그룹, …], "teacherGroups": [선생님 그룹, …] }`                                                                                                      |
| `PUT /admin/group-mapping`         | 본문 `{ "classGroups": [{ "classId": 8, "groupEmail": "sdh2503@sdh.hs.kr" }] }` → `200` 바뀐 연결 · 바뀐 것마다 `google_group.create` · `update` · `delete`                     |
| `GET /pay/qr/{code}`               | `200` 결제 화면 정보(부스 · 메뉴 · 내 잔액) · `?src=print`·`board` · 모르는 QR 은 `404` `QR_INVALID`                                                                            |
| `POST /payments`                   | 본문 `{ qrCode, source, items, clientTotal }` + `Idempotency-Key` → `200` 영수증 · 잔액 부족 `409` `INSUFFICIENT_CREDIT`                                                        |
| `GET /payments/{id}`               | `200` 결제 상세(영수증 + 상태 · 출처 · 환불 시각) · 내 결제가 아니면 `404`                                                                                                      |
| `GET /admin/admins`                | 백오피스 세션 → `200` `{ "items": [계정, …] }` (id 순 · `scope` 는 `GET /admin/me` 와 같은 모양) · **관리자만** (`403` `NOT_ADMIN`)                                             |
| `POST /admin/admins`               | 본문 `{ "email", "name", "role", "scope", "userId" }` → `201` 만든 계정 · 이메일이 겹치면 `409` `CONFLICT`                                                                      |
| `PATCH /admin/admins/{id}`         | 본문 `{ "name": "김민정" }` 처럼 바꿀 값만 → `200` 바뀐 계정 · 없으면 `404` · 마지막 관리자를 내리면 `409` `CONFLICT`                                                           |
| `DELETE /admin/admins/{id}`        | `204` 본문 없음 · 없으면 `404` · 마지막 관리자 · 자기 계정이면 `409` `CONFLICT`                                                                                                 |
| `GET /admin/payments`              | `?page=1&size=20&date=2026-10-23&boothId=23&source=board&refunded=false&q=2205` → `200` `{ page, size, total, stats, items }` · 반장은 자기 부스만 · `400`                      |
| `GET /admin/payments/ranking`      | `?date=2026-10-23` (생략하면 바자회 전체 기간 · `date` 는 `null`) → `200` `{ "date", "items": [{ rank, boothId, boothName, paymentCount, amount }] }` · 관리자 · 선생님만       |
| `POST /admin/payments/{id}/refund` | 본문 `{ "reason": "잘못 결제" }`(본문 · 사유 모두 선택) → `200` 환불한 결제 + `refund` · CSRF 필요 · 이미 환불 / 환불 기간 지남은 `409` `CONFLICT`                              |
| `GET /admin/payments/export`       | `200` `text/csv` (BOM · 한국어 헤더) — 목록과 같은 필터의 **전체** 결과(상한 없음)                                                                                              |
| `POST /boards/connect`             | 본문 `{ "boothCode": "483920" }` → `200` `{ "token": "…", "boothId": 23 }` · 없는 부스 코드면 `404` · 시도가 너무 많으면 `429` `RATE_LIMITED`                                   |
| `GET /boards/me`                   | `Authorization: Board <token>` → `200` `{ "booth", "menus", "orderingPaused", "pausedAt", "closesAt", "popularMenuIds", "orderQrValue" }` · 기기 토큰이 없거나 폐기됐으면 `401` |
| 없는 경로                          | `404` `{ "code": "NOT_FOUND", "message": "..." }`                                                                                                                               |
| 잘못된 본문                        | `400` `INVALID_JSON` · `413` `PAYLOAD_TOO_LARGE` · `415` `UNSUPPORTED_MEDIA_TYPE`                                                                                               |

앱 버전 모양: `{ "id": 1, "version": "1.2.0", "forceUpdate": true, "createdAt": "…", "updatedAt": "…" }`. 본문이 틀리면 `400` `VALIDATION_FAILED`.

### 부스 상세 · 메뉴 (SRV-23)

앱 로그인(`Authorization: Bearer <accessToken>`)이 필요해요. 앱이 공개되지 않았으면 `503` `APP_NOT_OPEN`.

- `GET /booths/{id}` — 부스 목록의 부스 모양에 `description`(소개, 마크다운 가능) · `staff`(운영진)를 더해 돌려줘요. 운영진 한 사람은 `{ name, role, className }` 이고, `role` 은 `class_leader`(반장) · `cashier`(캐셔)예요. `className` 은 반장이면 부스의 반(`2학년 3반`), 캐셔면 그 사람의 반이고 반이 없으면 `null` 이에요. 반장이 캐셔로도 지정돼 있으면 반장 하나만 나와요.
- `status` 는 `manual_status` 만 쓰지 않고 운영 시간(Asia/Seoul)까지 보고 계산해요(SRV-13 `checkBoothOperation`). `preparing` 은 손으로 준비 중이거나 운영 시작 전, `open` 은 운영 시간 안이며 손으로 마감하지 않은 상태(주문 일시 정지 포함), `closed` 는 손으로 마감했거나 운영 종료 후예요. 목록(SRV-21) · 인기 부스(SRV-22)도 같은 함수(`computeBoothStatus`)로 계산해요.
- `GET /booths/{id}/menus` — `{ id, name, description, price, onSale, sortOrder, imageUrl }` 를 표시 순서대로 돌려줘요. `onSale=true` 면 판매 중인 메뉴만, `onSale=false` 면 판매하지 않는 메뉴만, 없으면 모두 돌려줘요. 그 밖의 값은 `400` `VALIDATION_FAILED` (`fields.onSale`).
- 숨김(`hidden`) · 삭제(`deleted_at`)된 부스는 두 API 모두 `404` `NOT_FOUND` 예요. 없는 부스와 똑같이 알려 줘요.
- `:id` 가 숫자가 아니면(`/booths/map` 같은 고정 경로) 이 라우터가 `next('route')` 로 다음 라우터에 넘겨요. 그래서 고정 경로 라우터를 `/:id` 보다 먼저 붙이지 않아도 돼요. 아무 라우터도 받지 않으면 공통 `404` `NOT_FOUND` 예요.

### 충전 요청 · 상태 (SRV-26)

앱 로그인(`Authorization: Bearer <accessToken>`)이 필요하고, 두 API 모두 `requireAppAuth` → `requireAppOpen` 아래에 있어요. 토큰이 없거나 위조면 `401` `UNAUTHORIZED`, 만료면 `401` `TOKEN_EXPIRED`, 앱이 아직 공개되지 않았으면 `503` `APP_NOT_OPEN` 이에요.

- `POST /credits/charge` — 본문 `{ "amount": 10000 }` 과 헤더 `Idempotency-Key`(UUID v4)를 보내요. 새 요청을 만들면 `201`, **아직 입금을 기다리는(pending) 내 요청이 하나 있으면** 새로 만들지 않고 그 요청을 `200` 으로 돌려줘요. (앱은 `200` 이면 "이미 보낸 충전 요청이 있어요"를 보여 줘요)
  - 응답: `{ "id": 512, "amount": 10000, "status": "pending", "depositorName": "2205 이재원", "depositAccount": { "bank": "예시은행", "accountNo": "000-1234-5678-90", "holder": "디지텍 학생회" }, "reason": null, "requestedAt": "2026-10-23T03:20:00.000Z", "approvedAt": null, "rejectedAt": null }`
  - 같은 `(userId, Idempotency-Key)` 요청이 이미 있으면 **상태와 상관없이** 그 요청을 먼저 찾아요. (ERD 규칙 16) 같은 키 · 같은 금액이면 그 요청을 그대로 `200` 으로 돌려주고(이미 승인 · 반려된 요청도 같아요), 같은 키 · 다른 금액이면 `422` `VALIDATION_FAILED` (`fields['Idempotency-Key']`) 예요. Redis 에 저장한 응답이 사라진 뒤 재시도해도 DB 에서 같은 판단을 해요.
  - 재사용하는 대상은 **살아 있는 `pending` 한 건**뿐이에요. `needs_review`(확인 필요)는 재사용하지 않고 새 `pending` 을 받을 수 있어요. 다만 `needs_review` 금액도 입금될 돈이라 보유 한도에는 함께 더해요.
  - `amount` 는 1 이상의 정수여야 하고(아니면 `400` `VALIDATION_FAILED` · `fields.amount`), 설정의 최소 금액(`chargeMin`) · 한 번 최대 금액(`chargeMax`) · 보유 한도(`balanceLimit`: `잔액 + 확인 중인 충전(pending · needs_review) + 이번 충전`)를 넘으면 같은 `400` 에 이유를 담아 돌려줘요.
  - `depositorName` 은 설정 규칙으로 만들어요. 재학생은 `{studentNo} {name}` (학번이 곧 입금 코드 · 규칙 17), 그 밖(방문객 · 선생님)은 `{depositCode} {name}` 이고, 입금 코드가 없으면 이때 처음 발급해요(`V0001` ~ `V9999`, `deposit_code_counters`).
  - `depositAccount` 는 캐시 없이 **지금 설정의 입금 계좌**를 읽어서 응답 · 요청 행(`charge_requests.deposit_account_id`)에 남겨요. 계좌가 나중에 바뀌어도 요청 당시 계좌를 보여 줘요.
  - 같은 `Idempotency-Key` 는 첫 응답을 그대로 돌려주고(`Idempotent-Replayed: true`), 아직 처리 중이면 `409` `IDEMPOTENCY_IN_PROGRESS`, 같은 키로 다른 요청을 보내면 `422` `VALIDATION_FAILED` 예요. (SRV-11)
  - 바자회가 끝난 다음 날부터는 `409` `EVENT_ENDED`, 10분에 5번을 넘기면 `429` `RATE_LIMITED` (`Retry-After`) 예요. (SRV-13 · SRV-12)
  - 요청 한 건은 한 트랜잭션에서 **회원 행을 먼저 잠그고**(`FOR UPDATE`) → 같은 `Idempotency-Key` 요청 확인 → `pending` 확인 → 금액 한도 확인 → (필요하면) 입금 코드 발급 → `charge_requests` INSERT 순서로 처리해요. 그래서 같은 회원의 요청이 동시에 와도 `pending` 이 둘 생기지 않아요. (queries/08 `MULTIPLE_PENDING_CHARGES`)
  - `depositor_name_normalized` 는 은행 CSV 와 맞출 때 쓰는 값이에요. ERD 서버 규칙 6에 따라 공백과 괄호 `(){}[]` 를 지우고 영문은 대문자로 저장해요. 학번·방문 코드는 이름 앞이나 뒤에 있어도 같은 값이 돼요. (`2205 이재원` ↔ `이재원2205`, `V0001 (Test)` → `V0001TEST`) `src/utils/depositor-name.ts` 의 `normalizeDepositorName()` 하나를 SRV-27 입금 매칭(은행 CSV)도 그대로 써요.
- `GET /credits/charge/{id}` — 내 충전 요청 한 건을 위와 같은 모양으로 돌려줘요. 없거나 다른 사람 요청이면 `404` `NOT_FOUND`, `id` 가 1 이상의 정수가 아니면 `400` `VALIDATION_FAILED` (`fields.id`) 예요.

### 입금 자동 매칭 · 30분 확인 (SRV-27)

서버가 시작되면 1분 간격으로 미연결 은행 입금과 `pending` 충전 요청을 대사하고, 30분이 지난 요청을 확인해요. 입금 CSV 저장 기능(SRV-40)은 `bank_deposits` 에 행을 저장하면 별도 호출 없이 다음 작업 주기에 매칭돼요.

- 계좌와 입금 시각이 맞고, 입금자명·금액이 모두 일치하는 유일한 요청만 자동 승인해요. 충전 요청 승인, 은행 입금 연결, 크레딧 원장 기록, 잔액 갱신, `charge.auto_approve` 감사 로그는 사용자 → 충전 요청 → 입금 순서의 잠금과 같은 트랜잭션에서 처리해요.
- 입금자명 표기가 다르거나 식별 코드가 없고, 금액이 다르거나 후보가 여러 개면 크레딧을 지급하지 않고 `needs_review` 로 바꿔요. 사유는 각각 `spacing_mismatch`, `missing_identifier`, `amount_mismatch`, `multiple_matches` 이며, 단일 추천 입금이 있으면 `suggested_bank_deposit_id` 에 남겨요.
- 요청 후 30분 동안 후보 입금이 확인되지 않으면 `no_deposit_30m` 사유로 `needs_review` 처리해요. 자동 처리와 확인 대기 전환은 모두 `charge.needs_review` / `charge.auto_approve` 시스템 감사 로그를 남겨요.
- 유일한 정확 매칭 외에는 자동 승인하지 않아요. 다시 실행해도 승인된 요청이나 확인 대기 요청을 재처리하지 않고, 동일 입금을 두 요청에 연결할 수 없어요.

### 지도 마커 · 건물 · 층 · 구역 (SRV-24)

`GET /booths/map` 은 앱 로그인(`Authorization: Bearer <accessToken>`)이 필요하고, 앱이 공개되지 않았으면 `503` `APP_NOT_OPEN` 이에요. `GET /booths/locations` 는 앱 토큰과 **백오피스 세션 쿠키(`sid`)** 를 모두 받아요. (백오피스 위치 드롭다운도 이 API 를 써요)

- `GET /booths/map?floorId=12` — 고른 층의 부스 마커를 돌려줘요. 쿼리는 `floorId`(선택, 1 이상의 정수) · `x` · `y` · `myFloorId`(선택, 셋을 함께)예요.
  - `floorId` 를 안 보내면 **모든 층**의 마커를 돌려주고 응답의 `floorId` 는 `null` 이에요.
  - 응답은 `{ floorId, markers: [{ boothId, name, category, type, status, grade, floorId, building, floor, x, y, distanceM, walkMinutes }] }` 이에요. `x` · `y` 는 층 지도 이미지 기준 비율(0~1)이고, `grade` 는 운영하는 반의 학년이라 특별 부스는 `null` 이에요.
  - 앱이 마커 아이콘 · 학년 칩을 그릴 수 있게 API 문서의 마커에 `type` · `grade` 를 더했어요. (앱 `MapMarker` 모델이 그 두 값을 읽어요)
  - `x` · `y` · `myFloorId` 를 보내면 그 자리에서 각 마커까지의 직선 거리를 층의 실제 크기(`floors.width_m` · `height_m`)로 재서 `distanceM`(m, 반올림) · `walkMinutes`(분)를 채우고 가까운 순서로 정렬해요. 안 보내면 두 값이 `null` 이고 부스 id 순서예요. `x` · `y` 는 내가 있는 층(`myFloorId`)의 지도 기준이고, 셋 중 일부만 보내면 `400` 이에요.
  - 도보 시간은 API 문서대로 `거리 ÷ 1.2m/s + 층 차이 × 30초` 를 분 단위로 올림해요. (`WALKING_METERS_PER_SECOND` · `SECONDS_PER_FLOOR`) 같은 층의 0m 면 0분, 같은 층 72m 면 1분, 1층 차이면 30초를 더해요. 층 차이는 마커의 층 번호(`floor`)와 `myFloorId` 층의 번호 차이예요.
  - 숨김(`hidden`) · 삭제(`deleted_at`) 부스는 빼요. 부스 위치는 그 부스의 **가장 최근** `booth_locations` 한 건이라, 위치를 옮긴 부스는 옮긴 층에만 나와요.
  - 없는 층 · 지운 층이면 `404` 가 아니라 `{ floorId, markers: [] }` 예요. (API 문서의 `GET /booths/map` 상태 표에 `404` 가 없어요)
  - `floorId` · `myFloorId` 가 정수가 아니거나 0 이하면 `400` `VALIDATION_FAILED` (`fields.floorId` · `fields.myFloorId`), 내 위치 셋 중 일부만 보내거나 `x` · `y` 가 0~1 밖이면 `400` (`fields.x` · `fields.y`)예요. `myFloorId` 가 없는 층 · 지운 층이면 `400` (`fields.myFloorId`)이에요.
- `GET /booths/locations` — `{ buildings: [{ name, floors: [{ id, level, label, mapImageUrl, widthM, heightM, zones: [{ id, name }] }] }] }` 를 돌려줘요.
  - 순서는 건물 `sort_order` → 층 `level` → 구역 이름이에요. 층이 없는 건물은 `floors: []`, 구역이 없는 층은 `zones: []` 예요.
  - 지운 건물 · 층 · 구역은 빼요.
  - 앱 토큰으로 오면 앱이 비공개일 때 `503` `APP_NOT_OPEN` 이지만, 유효한 백오피스 세션으로 오면 앱 공개 여부와 상관없이 조회돼요. (`requireAppOrAdminSession` · `requireAppOpenForAppAuth`)
- `/booths/map` · `/booths/locations` 는 고정 경로라 `routes/index.ts` 에서 부스 상세(`/:id`)보다 **먼저** 붙여요. 상세의 `/:id` 가 `requireAppAuth` 를 먼저 타서, 순서가 바뀌면 토큰 없는 `/booths/map` 이 상세 쪽 `401` 끝나 버려요.

### QR 결제 (SRV-28)

앱 로그인(`Authorization: Bearer <accessToken>`)이 필요해요. 앱이 공개되지 않았으면 `503` `APP_NOT_OPEN`.

- `GET /pay/qr/{code}?src=` — QR 로 결제 화면 정보를 읽어요. 응답은 `{ code, source, booth, menus, balance }` 예요.
  - `booth` 는 `GET /booths` 의 한 줄과 같은 모양(부스 요약)이고, `menus` 는 **판매 중인 메뉴만** 표시 순서대로 넣어요. 품절 · 삭제된 메뉴는 빠지고, 결제할 때 다시 확인해 `409` `MENU_CHANGED` 로 알려 줘요.
  - `source` 는 인쇄 QR 이면 `print`, 메뉴판 QR 이면 `board` 예요. 쿼리 `src` 가 없으면 `print`, 모르는 값이면 `400` (`fields.src`).
  - 없는 · 삭제된 QR · 숨김 부스는 `404` `QR_INVALID`, 재발급 전 QR 은 `409` `QR_INVALID` 예요. (설정 `block_old_qr` 이 꺼져 있으면 지난 QR 도 열어 줘요)
  - 주문 일시 정지면 `409` `ORDERING_PAUSED` (`pausedAt` · `booth`), 준비 중 · 운영 시간 밖 · 마감이면 `409` `BOOTH_CLOSED` 예요.
- `POST /payments` — QR 결제. 본문은 `{ "qrCode": "K7Q2M9X4TB", "source": "print", "items": [{ "menuId": 301, "quantity": 1 }], "clientTotal": 4800 }` 이고 `Idempotency-Key`(UUID v4) 헤더가 꼭 필요해요.
  - 응답은 `{ id, no, booth: { id, name }, total, balanceBefore, balanceAfter, items: [{ menuId, name, unitPrice, quantity, amount }], paidAt }` 이고, 결제 · 결제 메뉴 · 원장 · 잔액이 **한 트랜잭션으로 커밋된 뒤에** `200` 으로 보내요.
  - 서버가 메뉴 가격으로 다시 계산해요. 이 부스 메뉴가 품절 · 삭제됐으면 `409` `MENU_CHANGED` (`serverTotal: null` · `changedMenuIds`), 앱이 보여 준 합계(`clientTotal`)와 다르면 `409` `MENU_CHANGED` (`serverTotal` · `changedMenuIds`) 예요. 앱은 메뉴 단가를 보내지 않아서, 합계만 다를 때 `changedMenuIds` 는 빈 목록이에요.
  - **다른 부스의 메뉴 id · 없는 메뉴 id** 는 QR 을 다시 읽어도 풀리지 않는 잘못된 요청이라 `400` `VALIDATION_FAILED` (`fields.items`) 예요. 결제 · 원장 · 결제 번호가 하나도 남지 않아요.
  - 잔액이 모자라면 `409` `INSUFFICIENT_CREDIT` (`balance` · `total` · `shortfall`) 이고 결제 행도 남기지 않아요.
  - 결제 번호(`no`)는 부스별 · 한국 날짜(`business_date`) 기준으로 올라가요. 그날 첫 번호는 설정 `daily_payment_no_reset` 이 켜져 있으면 `1`, 꺼져 있으면 **직전 날짜(오늘보다 앞선 가장 최근 날짜)의 마지막 번호 + 1** 이에요. (ERD 규칙 12) 오래전에 더 큰 번호를 썼더라도 그 값이 아니라 직전 날짜에서 이어 가요. (예: 사흘 전 100번 · 어제 7번이면 오늘 첫 번호는 8) 같은 부스의 결제가 겹쳐도 부스 행 잠금으로 줄을 서서 번호가 겹치지 않고, 날짜가 바뀌는 첫 결제가 동시에 와도 그날 카운터는 하나예요.
  - 결제 시각(`paidAt`)과 결제일(`business_date`)은 트랜잭션에서 읽은 **DB 시각 T 하나**에서 나와요. (ERD 규칙 6) 앱이 보낸 시각을 쓰지 않아서, 자정 직전에 들어온 요청이 잠금을 기다렸다 자정 뒤에 저장되더라도 `paidAt` 의 한국 날짜와 결제일 · 결제 번호 날짜가 함께 넘어가요.
  - 결제 메뉴에는 결제 당시 이름 · 단가를 복사해 둬요. (`payment_items.menu_name` · `unit_price`)
  - 같은 `Idempotency-Key` 로 다시 오면 DB 에 남은 결제를 그대로 `200` 으로 돌려줘요. 다른 본문이면 `422` `VALIDATION_FAILED` 예요. (Redis 응답이 사라져도 결제가 두 번 되지 않아요 — 공통 규칙 11)
  - 결제가 끝나면 부스 결제 스트림(`booth:{부스 id}:payments`)에 `payment.created` 로 알려요. (`data` 는 SRV-30 오늘 결제 목록 한 건과 같은 모양, 결제자 이름은 `이*원` 처럼 가려요) 스트림 발행이 실패해도 결제는 이미 커밋됐으므로 `200` 과 영수증을 그대로 주고, 실패는 로그에 남겨요. 화면은 정해진 시간에 오늘 결제 목록 API 로 다시 맞춰요.
- `GET /payments/{id}` — 내 결제 상세예요. 결제 영수증에 `status`(`completed` · `refunded`) · `source` · `refundedAt` 이 더 붙어요. 다른 사람 결제 · 없는 결제는 `404` `NOT_FOUND` 예요.

### 이미지 정적 서빙

`UPLOAD_DIR`(기본 `uploads/`) 안의 이미지를 경로 그대로 내려줘요. 예: `uploads/menus/12.webp` → `GET /uploads/menus/12.webp` (테스트 서버: `https://api.wkrdjqtlf.work/bazaar/uploads/menus/12.webp`)

- 이미지(`jpg` · `jpeg` · `png` · `webp` · `gif`)만 내려줘요. SVG · 다른 파일 · 폴더 목록 · 점(.) 파일은 `404`.
- 하루 동안 캐시돼요. 사진을 바꿀 때는 같은 이름에 덮어쓰지 말고 **새 이름으로 저장**하고 DB의 경로를 바꿔요.
- 사진을 받아서 저장하는 API(부스 · 메뉴 사진 올리기)는 각 기능 티켓에서 만들어요. 저장할 때 `UPLOAD_DIR` 아래에 두면 바로 이 주소로 보여요.

### 메뉴판 기기 인증

메뉴판 기기 토큰은 `Authorization: Board <token>` 으로 보내요 (공통 규칙 4). `Bearer` 는 앱 Access 토큰 자리라 받지 않아요. SRV-07의 `boardDeviceAuth` 미들웨어는 토큰 원문을 저장하지 않고 SHA-256 해시로 `board_devices` 를 조회해요. 통과하면 컨트롤러에서 `res.locals.boardDevice.id` · `res.locals.boardDevice.boothId` 를 써요 (타입 `BoardDeviceLocals`). 유효한 요청의 `last_seen_at` 은 최대 60초에 한 번만 갱신해요.

- 기기 연결(`POST /boards/connect`)은 부스 코드로 부스를 찾은 뒤 `connectBoardDevice(boothId)`(`services/board-device.service.ts`)를 불러요. 한 트랜잭션에서 부스 행을 잠그고 → 그 부스의 살아 있는 기기를 폐기하고 → 새 기기를 넣은 뒤 토큰 원문을 한 번만 돌려줘요. 동시에 두 기기가 연결돼도 살아 있는 기기는 하나예요.
- 폐기된 기기의 예전 토큰은 다음 요청부터 `401 BOARD_REPLACED` 를 받아요.
- 이미 열려 있던 요청(`/boards/me/stream`)은 폐기되는 순간 서버가 응답을 끝내요. 스트림 쪽은 응답의 `close` 이벤트에서 구독 · 타이머를 정리하면 돼요.

### 메뉴판 — 기기 연결 · 메뉴판 정보 · 실시간 스트림 (SRV-32)

키오스크(메뉴판) 화면이 쓰는 API 세 개예요. 로그인 없이 부스 코드로 연결하고, 그 뒤로는 기기 토큰을 써요.

- `POST /boards/connect` — 본문 `{ "boothCode": "483920" }`(숫자 6자리, `booths.booth_code`)로 기기를 연결해요. 응답은 `{ "token": "…", "boothId": 23 }` 이고 `token` 은 base64url 43자예요. **토큰 원문은 이 응답에서만** 볼 수 있어요. (DB 에는 SHA-256 해시만 남아요) 같은 부스에 새 기기가 연결되면 이전 기기는 폐기돼요. 없거나 지운 부스 코드는 `404 NOT_FOUND`, 본문이 틀리면 `400 VALIDATION_FAILED`(`fields.boothCode`) 예요.
  - 메뉴판은 부스를 열기 전에 먼저 설치하므로 **숨김(`hidden`) 부스도 연결 · 조회할 수 있어요.** (앱에 보이는 목록 · 상세는 숨김 부스를 빼요. SRV-23)
  - 요청 횟수 제한(SRV-12 `rateLimitPolicies.menu`)은 **IP + 검증을 통과한 부스 코드** 기준으로 10분에 5번이에요. 그래서 부스 코드를 먼저 확인(`resolveBoardBooth`)한 뒤 제한을 붙여요. 없는 코드는 횟수에 세지 않아요.
  - 메뉴판은 앱 공개 여부와 상관없이 켜 두는 기기라서 `APP_NOT_OPEN`(503) 검사를 하지 않아요.
- `GET /boards/me` — 이 기기에 연결된 부스의 메뉴판 정보예요. API 문서의 `BoardMe` 계약대로 **모든 필드가 필수**예요.
  - `booth` 는 부스 목록(SRV-21)의 부스 모양과 같고, `menus` 는 부스 메뉴(SRV-23)와 같은 모양으로 **판매 중지 메뉴도 함께** 보내요.
  - `orderingPaused` · `pausedAt` 은 부스 운영(SRV-13 · SRV-30)의 주문 정지 상태예요. 정지 시각은 ISO 8601(`pausedAt`)이고, 정지 중이 아니면 `false` · `null` 이에요.
  - `closesAt` 은 **오늘(Asia/Seoul) 마감 시각**이에요. 한국 날짜의 마감 순간을 계산해 **UTC 로 직렬화**해요. (API 4855~4858행 — 예: 한국 2026-12-07 15:00 → `2026-12-07T06:00:00.000Z`)
  - `popularMenuIds` 는 오늘 완료 결제에서 가장 많이 팔린 메뉴 **id 를 최대 2개**예요. (판매 수량 내림차순, 같으면 id 오름차순) 오늘 결제가 없으면 빈 배열이에요.
  - `orderQrValue` 는 메뉴판에 띄우는 주문 QR 값이에요. 지금 쓰는 QR 코드를 `<웹 주소>/q/{코드}?src=board` 모양으로 만들어요. **`BoardMe.required` 라서 200 응답에서는 항상 문자열**이고, 활성 QR 이 하나도 없는 부스는 그 자리에서 QR 을 하나 발급해요. (설정 행 → 부스 행 순서로 잠그고 다시 확인해 활성 QR 은 하나 — ERD 규칙 28, 발급 관리자는 `NULL`) 새 코드는 **이전 발급 이력 전체(비활성 · 지운 이력 포함)** 와 대조해 겹치면 다시 뽑고, 겹치지 않는 코드만 저장해요. 다시 뽑아도 계속 겹치면 `500 QR_CODE_GENERATION_FAILED` 예요.
    - 웹 주소는 `.env` 의 `ORDER_QR_WEB_ORIGIN`(배포한 웹 주소)을 써요. 설정이 없으면 요청이 들어온 주소(`<프로토콜>://<호스트>`)를 써요. 예시 도메인을 코드에 박지 않아요.
    - 앱은 이 값을 읽어 코드와 `src=board` 를 꺼내요. (앱 `QrPayload` → `POST /payments` 의 `source: "board"`) QR 인쇄용 `boardQrValue`(SRV-34)도 같은 모양이라 `ORDER_QR_WEB_ORIGIN` 을 함께 쓰면 돼요.
  - 연결한 부스가 그사이 지워졌으면 `404 NOT_FOUND` 예요.
- `GET /boards/me/stream` — 메뉴판 실시간 스트림(SRV-17)이에요. 채널은 `board:{부스 id}` 이고 이벤트는 `menu.updated` · `booth.status` · `qr.reissued` 예요. 기기가 폐기되면 서버가 응답을 끝내요.

### 앱 인증 (SRV-18)

앱은 Google · 카카오 · Apple SDK 로 로그인한 뒤 받은 토큰을 `POST /auth/social` 로 보내요. 응답은 API 명세(`디지텍 바자회 API`) 그대로 `{ accessToken, accessTokenExpiresIn, refreshToken, refreshTokenExpiresIn, tokenType, isNewUser, user }` 예요. `user` 는 `GET /users/me` 와 같은 모양(`id`, `name`, `email`, `provider`, `accountType`, `schoolAccount`, `studentNo`, `depositCode`, `class`, `role`, `teacherClasses`, `assigned`, `verified`, `verifiedAt`, `operatingBooths`)이고, `role` · `accountType` · `operatingBooths` 는 SRV-08 의 범위 계산을 그대로 써요. Access 토큰은 HS256 JWT(30분, `accessTokenExpiresIn` = 1800)이고 `Authorization: Bearer <accessToken>` 으로 보내요. Refresh 토큰(14일, `refreshTokenExpiresIn` = 1209600)은 원문 대신 SHA-256 해시만 `refresh_tokens` 에 저장해요.

- `POST /auth/social` 본문: `{ "provider": "google" | "kakao" | "apple", "token": "…", "platform": "ios" | "android" | "web" }`. Google · Apple 은 ID 토큰, 카카오는 Access 토큰을 보내요. `platform` 은 생략하면 `null` 로 저장돼요.
- `POST /auth/refresh` 는 토큰을 회전해요. 응답은 `{ accessToken, accessTokenExpiresIn, refreshToken, refreshTokenExpiresIn, tokenType }` 이에요. 한 번 쓴 Refresh 토큰은 `rotated` 로 폐기되고, 폐기된 토큰을 다시 보내면 탈취 의심(`reuse_detected`)으로 그 회원의 모든 기기 토큰을 끊어요.
- `POST /auth/logout` 은 로그인한 본인의 Access 토큰(`Authorization: Bearer`)이 있어야 하고, 그 Refresh 토큰만 `logout` 으로 폐기해요. 없는 · 이미 폐기된 토큰, 다른 사람 토큰이어도 `204` 로 끝나요.
- 학교 명부 자동 연결은 학교 Google Workspace 계정(`hd` = `sdh.hs.kr`)이 확인한 학교 이메일일 때만 해요. 카카오 · Apple · 개인 Gmail 은 이메일이 같아도 연결하지 않고, 명부 한 줄에 회원이 둘 붙지 않게 사용자 행 → 구성원 행 순서로 잠가요. 명부에 없으면 방문객으로 남아요. 탈퇴한 계정(`deleted_at`)으로 다시 로그인하면 새 계정(잔액 0)을 만들어요. (ERD 규칙 39)
- 첫 로그인이 동시에 와도 회원이 하나만 생기게 설정 1행(`bazaar_settings`)을 `FOR UPDATE` 로 잠그고 다시 찾은 뒤 INSERT 해요.
- 로그인 · 갱신에는 SRV-12 의 `login` 횟수 제한(IP 기준 1분 300번)을 걸어요.
- `.env` 에 `GOOGLE_CLIENT_IDS` · `APPLE_CLIENT_IDS`(쉼표 구분 audience) 와 `KAKAO_APP_ID` 를 적어야 각 provider 로그인이 동작해요. 카카오는 Access 토큰 정보 API(`/v1/user/access_token_info`)의 `app_id` 가 우리 앱 ID 와 같을 때만 통과시켜요.

### 내 정보 · 계정 삭제 (SRV-19)

앱 로그인이 필요한 두 API예요. 라우트에 `requireAppAuth` 를 먼저 붙여서 토큰이 없거나 위조면 `401 UNAUTHORIZED`, 만료면 `401 TOKEN_EXPIRED` 예요.

- `GET /users/me` — 내 정보를 돌려줘요. 응답은 `POST /auth/social` 의 `user` 와 **같은 모양**이라, 두 곳 모두 `buildAppUser()` 로 만들어요. (`id`, `name`, `email`, `provider`, `accountType`, `schoolAccount`, `studentNo`, `depositCode`, `class`, `role`, `teacherClasses`, `assigned`, `verified`, `verifiedAt`, `operatingBooths`)
- `DELETE /users/me` — 내 계정을 탈퇴 처리해요. 응답은 `{ "deletedAt": "2026-10-24T06:10:00.000Z", "forfeitedCredit": 3000 }` 이에요.
  - 본문은 없어도 되고, `{ "reason": "…" }`(200자까지)를 보내면 관리 기록(`audit_logs.reason`)에 남겨요. 틀리면 `400 VALIDATION_FAILED` 예요.
  - 한 트랜잭션에서 회원 행을 잠그고 → 지울 수 없는 상태인지 확인하고 → 반장 · 캐셔 · 반장 웹 계정 권한을 끄고 → `users.deleted_at` 을 채우고 이름 · 이메일만 지워요. (`DB-04 탈퇴 익명화` · ERD 규칙 43)
  - 입금 코드(`deposit_code`)는 발급한 코드를 바꾸지 않는다는 규칙대로 **남겨요**. 구성원 연결 · 확인 기록 · 마지막 로그인 시각 · 도메인도 그대로 두고, 이름 · 이메일 두 칸만 비워요.
  - 탈퇴를 막지 않고 같은 트랜잭션에서 권한을 꺼요. 반장 표시(`school_members.is_class_leader`)를 끄고, 반장 웹 계정(`admin_accounts.role = 'class_leader'`)을 비활성화하고, 캐셔 지정(`booth_cashiers`)을 소프트 삭제해요. 선생님 웹 계정은 끄지 않아요.
  - 남은 Refresh 토큰은 `account_deleted` 로 모두 폐기하고, 푸시 기기 등록도 지워요. Access 토큰은 만료 전까지 서명이 유효해도 `app-auth` 가 탈퇴 회원을 `401` 로 막아요.
  - 남은 크레딧은 **소멸**해요. `forfeitedCredit` 으로 돌려주고, `users.credit_balance` 는 대사 규칙(`queries/01`)대로 **그대로 둬요**. (원장 항목을 넣지 않아요 — 0 으로 만들면 원장 합계와 어긋나 대사 검사가 실패해요)
  - `409 CONFLICT`: 처리 중(`pending` · `needs_review`)인 충전 요청이 있거나 이미 탈퇴한 계정이면 탈퇴할 수 없어요. (같은 계정의 탈퇴 요청이 겹쳐도 회원 행 잠금으로 한 번만 처리돼요)
  - 학생의 `depositCode` 는 학번이에요. (`users.deposit_code` 는 비어 있고, `buildAppUser()` 가 명부 학번으로 계산해요. 방문객은 첫 충전 때 SRV-26 이 발급한 V 코드)
  - 같은 트랜잭션에 관리 기록 `user.delete`(누가 · 전후 값 · 사유 · 요청 ID)를 남겨요. (SRV-14)

### 크레딧 잔액 · 거래 내역 (SRV-25)

앱 로그인이 필요하고, 두 API 모두 `requireAppAuth` → `requireAppOpen` 아래에 있어요. 토큰이 없거나 위조면 `401 UNAUTHORIZED`, 만료면 `401 TOKEN_EXPIRED`, 앱이 아직 공개되지 않았으면 `503 APP_NOT_OPEN` 이에요.

- `GET /me/credit` — `{ "balance": 12400, "used": 17600, "pendingChargeAmount": 0, "asOf": "2026-10-23T03:05:00.000Z" }`
  - `balance` 는 지금 잔액(`users.credit_balance`)이에요.
  - `used` 는 **지금까지 쓴 크레딧 = 결제로 나간 합계 − 환불로 돌아온 합계**예요. 관리자 조정은 쓴 돈이 아니라서 넣지 않아요. (원장의 `payment` · `refund` 항목만 셈)
  - `pendingChargeAmount` 는 아직 승인되지 않은 충전 요청(`pending` · `needs_review`)의 합계예요. 승인 · 반려된 요청은 빠져요.
  - 네 값을 **한 번의 SELECT 로** 읽어서, 잔액과 사용액이 서로 다른 시점의 값이 되지 않아요. `asOf` 가 그 시각이에요.
- `GET /transactions` — 거래 내역을 최신 순으로 한 페이지씩 돌려줘요. 원장(`credit_ledger_entries`)과 **승인 전 충전 요청**(`pending` · `needs_review` · `rejected`)을 합쳐서 읽어요. 승인된 충전은 원장 한 줄로만 나와 두 번 나오지 않아요.
  - 쿼리: `type`(선택, `charge` · `purchase`), `limit`(선택, 1~100 · 기본 30), `cursor`(선택, 앞 페이지 응답의 `nextCursor` 를 그대로)
  - `type=purchase` 는 **구매 탭**이라 결제와 환불을 함께 돌려줘요. (환불 항목의 `type` 은 `refund` 예요) `type` 을 안 보내면 전부 — 조정(`adjustment`)도 여기에만 나와요.
  - 응답: `{ "items": [ … ], "summary": { "chargeTotal": 10000, "useTotal": 2000 }, "nextCursor": "eyJ0Ijoi…" }`. `summary` 는 **첫 페이지에만** 있고 다음 페이지는 `null` 이에요. `chargeTotal` 은 승인된 충전 합계, `useTotal` 은 결제 − 환불이에요. (조정 · 승인 전 요청은 넣지 않아요)
  - 거래 한 줄: `{ "id": "payment-5702", "type": "purchase", "title": "3-1 로제떡볶이", "subtitle": "로제떡볶이 외 1개", "occurredAt": "2026-10-23T02:41:10.000Z", "status": "completed", "amount": -3500, "refId": 5702 }`
    - `id` 는 `{종류}-{출처 id}` 예요. (`charge-498` · `payment-5702` · `refund-88` · `adjustment-12`)
    - `type` 은 원장의 `payment` 를 앱에 **`purchase`(구매)** 로 바꿔 보내요. 승인 전 충전 요청도 `type` 은 `charge` 이고 `status` 가 `pending` · `needs_review` · `rejected` 입니다.
    - `title` · `subtitle`: 충전은 `크레딧 충전` / `입금자명 2205 이재원`, 구매 · 환불은 **부스 이름** / `첫 메뉴 외 N개`(환불은 뒤에 `환불`), 조정은 `크레딧 조정` / 조정 사유예요. 메뉴가 없는 결제는 `subtitle` 이 `null` 이에요.
    - `status`: 충전은 충전 요청 상태(`approved` · `pending` · `needs_review` · `rejected`), 구매는 결제 상태(`completed` · `refunded`), 환불 · 조정은 `completed` 예요.
    - `amount` 는 부호가 있어요. 충전 · 환불은 `+`, 결제는 `−`, 조정은 지급이면 `+` · 차감이면 `−` 예요.
    - `refId` 는 충전 요청 id · 결제 id 이고, **환불은 원래 결제 id** (앱이 결제 상세를 열 수 있게) · 조정은 원장 id 예요.
  - 페이지는 **(시각, id) 내림차순**이고, `cursor` 는 그 두 값과 출처를 담은 **base64url** 이에요. 같은 밀리초에 원장과 충전 요청이 섞여도 다음 페이지가 빠지거나 겹치지 않아요. cursor 모양 · 값이 틀리면 `400` (`fields.cursor`) 이에요.
  - 쿼리가 틀리면 `400 VALIDATION_FAILED` 이고 `fields` 에 칸별 이유가 붙어요. (예: `fields.type`, `fields.limit`, `fields.cursor`)

### 부스 관리 · 웹 메뉴 (SRV-35)

백오피스 로그인 후 `sid` 쿠키와 허용된 `Origin`, CSRF 토큰을 함께 보내세요. 담당 부스만 수정할 수 있어요.

| 요청                                           | 요청 본문 예시                                                                   | 성공 응답                                          |
| ---------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------- |
| `POST /admin/booths/{id}/menus`                | `{ "name": "타코야끼 6알", "price": 3000 }`                                      | `201` 추가한 메뉴                                  |
| `PATCH /admin/booths/{id}/menus/{menuId}`      | `{ "price": 2500, "onSale": false }`                                             | `200` 수정한 메뉴                                  |
| `DELETE /admin/booths/{id}/menus/{menuId}`     | 없음                                                                             | `200` 남은 메뉴 목록 `{ "items": [...] }`          |
| `POST /admin/booths/{id}/menus/{menuId}/image` | `multipart/form-data`의 `file` 필드에 JPG, PNG, WEBP 중 하나를 최대 5MB까지 첨부 | `200` `{ "imageUrl": "/files/menus/….webp" }`      |
| `PUT /admin/booths/{id}/menus/order`           | `{ "menuIds": [303, 301, 302] }`                                                 | `200` 변경된 순서의 메뉴 목록 `{ "items": [...] }` |

- 추가할 때는 이름(`name`, 1~30자)과 가격(`price`, 1~100,000 정수)이 필수예요. 설명(`description`, 최대 40자)은 기본값이 `null`, 판매 여부(`onSale`)는 기본값이 `true`예요. 수정할 때는 네 필드 중 하나 이상을 보내세요.
- 순서를 바꿀 때는 판매 중지 메뉴까지 포함해 부스의 모든 메뉴 ID를 원하는 순서로 한 번씩 보내세요. 중복, 누락, 다른 부스의 ID가 있으면 `400 VALIDATION_FAILED`를 반환해요.
- 삭제하면 남은 메뉴의 순서를 1부터 다시 매겨요. 부스의 최저가와 메뉴 수는 판매 중인 메뉴만 집계해요.

### 회원 · 학교 명부 (SRV-36)

백오피스 세션(`sid` 쿠키)이 필요해요. 쿠키가 없거나 세션이 만료 · 막힌 계정이면 `401 UNAUTHORIZED`, `POST` 는 Origin · `X-CSRF-Token` 까지 확인해요. (SRV-06) `GET /admin/classes` 는 **관리자 · 선생님만** 볼 수 있고 (반장은 `403 NOT_ADMIN`), 회원 목록 · CSV · 일괄 확인은 **반장도 자기 반에 한해** 할 수 있어요. 다른 반을 콕 집어 물으면 `403 FORBIDDEN` 이에요.

- `GET /admin/classes` — `{ "items": [{ "id": 8, "grade": 2, "classNo": 3, "name": "2학년 3반", "assignedCount": 28, "booth": { "id": 23, "name": "2-3 타코야끼" }, "leader": { "userId": 1042, "name": "이재원" } }] }`
  - 학년 · 반 순서예요. `?grade=2` 로 학년을 거를 수 있어요. (1~3 밖이면 `400` · `fields.grade`)
  - `assignedCount` 는 그 반에 배정된 **학생** 수예요. (선생님은 반에 배정되지 않아요 — `class_teachers`)
  - `booth` 는 그 반의 부스이고, 한 반에 부스가 여럿이면 id 가 가장 작은 부스를 보여 줘요. 없으면 `null` 이에요.
  - `leader` 는 반장과 **그 반장의 앱 회원**. 반장 표시는 있는데 앱에 가입하지 않았으면 회원 id 가 없어서 `null` 이에요. (반장 지정은 SRV-38)
- `GET /admin/members` — `{ page, size, total, stats, items }`
  - 쿼리: `page`(기본 1) · `size`(1~100, 기본 20) · `classId` · `grade`(1~3) · `q`(이름 · 이메일 · 학번, 50자까지) · `status`(`verified` · `pending_verification` · `unlinked`) · `accountType`(`student` · `teacher` · `visitor`). 틀리면 `400 VALIDATION_FAILED` (`fields.page` 등)
  - 회원 한 줄: `{ userId, name, email, provider, accountType, schoolAccount, studentNo, class, role, teacherClasses, assignmentSource, status, creditBalance, joinedAt }` — `role` 은 로그인 응답과 같은 규칙(선생님 > 반장 > 캐셔 > 학생, SRV-08)이고, `status` 는 확인됨 · 확인 전 · 명부에 없음(`unlinked`)이에요.
  - `stats`: `students`(명부의 학생) · `appJoined`(그중 앱에 가입한 수) · `unlinked`(명부에 없는 앱 회원) · `pendingVerification`(명부에 연결됐지만 확인 전) · `teachers`(선생님) · `schoolNoGroup`(Google 그룹이 연결되지 않은 명부 인원)이에요. `stats` 는 검색 · 학년 · 반 필터와 무관하게 담당 범위 전체를 세요.
  - 순서는 학년 · 반 · 학번이고, 명부에 없는 회원(방문객)은 맨 뒤예요.
- `POST /admin/members/verify` — 본문 `{ "userIds": [1051, 1052] }` (1~200개) → `{ "verified": 2, "alreadyVerified": 1 }`
  - 확인 전 회원만 `users.verified_at` · `verified_by_admin_id` 를 채우고, 회원마다 관리 기록(`member.verify`)을 **같은 트랜잭션**에 남겨요. (SRV-14) 이미 확인된 회원은 처음 확인 시각 · 관리자를 그대로 둬요.
  - 요청한 회원을 **모두** 검증한 뒤 확인해요. 담당 범위 밖 회원이 섞이면 `403 FORBIDDEN`, 명부에 연결되지 않은 회원(방문객) · 없는 · 탈퇴한 회원이 섞이면 `400 VALIDATION_FAILED` 로 **전부 취소**하고 확인 상태 · 관리 기록을 하나도 바꾸지 않아요.
- `GET /admin/members/export` — 목록과 같은 필터(`classId` · `grade` · `q` · `status` · `accountType`)로 전체를 `text/csv` 로 내려줘요. 맨 앞에 BOM(`\uFEFF`)을 붙이고 줄바꿈은 CRLF 라서 엑셀에서 한글이 깨지지 않아요. 파일 이름은 오늘(한국 날짜) `members-2026-10-23.csv` 예요.
  - 열: `회원 ID, 이름, 이메일, 계정 종류, 학번, 반, 역할, 배정 출처, 상태, 크레딧, 가입일` (코드 값은 API 응답과 같은 영문 그대로)
  - 이름 · 이메일 같은 외부 문자열이 `=` · `+` · `-` · `@` · 탭 · 줄바꿈으로 시작하면 앞에 `'` 를 붙여 스프레드시트가 수식으로 실행하지 않게 해요. (CSV 인젝션)

### 백오피스 인증 (SRV-33)

백오피스(관리자 웹)가 Google 로 로그인하고, 새로고침 뒤에도 세션 · 담당 범위를 다시 받는 API 예요. 세션은 SRV-06 의 Redis 세션(`sid` 쿠키, 12시간)과 CSRF 토큰을 그대로 써요.

- `POST /admin/auth/google` — 본문 `{ "idToken": "…" }`(백오피스 화면이 Google 로그인 SDK 에서 받은 ID 토큰) 하나로 로그인해요.
  - 응답 `200`: `{ "id": 7, "name": "이재원", "email": "jaewon@example.com", "role": "class_leader", "scope": { "all": false, "boothIds": [23], "canReviewPayments": false, "canReviewCharges": false }, "csrfToken": "9c1f…" }`
  - 성공하면 `sid` 쿠키(httpOnly · secure · SameSite=Lax · 12시간)를 심어요. 다시 로그인하면 세션을 새로 만들어 **새 `sid`·`csrfToken` 을 발급하고, 요청 쿠키에 실려 온 이전 세션(그 브라우저의 `sid`)은 폐기**해요. 폐기한 `sid` 로는 `GET /admin/me` 가 `401` 이에요. 같은 관리자의 **다른 기기 세션은 그대로** 살아 있어요. (여러 기기에서 동시에 쓸 수 있게) 로그인이 실패하면(401·403) 이전 세션은 지우지 않아요.
  - 토큰 검증은 앱 로그인(SRV-18)과 같은 `social-token.service` 를 쓰지만, audience 는 **백오피스 웹 클라이언트 ID**(`GOOGLE_WEB_CLIENT_IDS`)만 허용해요. 서명·만료는 그대로 확인하고, 웹 클라이언트가 아닌 모바일·iOS·다른 앱의 audience 토큰은 `401 UNAUTHORIZED` 예요. 잘못됐거나 만료여도 `401 UNAUTHORIZED`.
  - 구글 계정의 **이메일이 없거나 확인되지 않았으면**(`email_verified`) `401 UNAUTHORIZED` 예요.
  - 확인한 이메일의 **관리자 계정이 없거나 삭제 · 사용 중지(`disabled_at`)됐으면** `403 NOT_ADMIN` 이에요. 명부(`school_members`)에 있다는 것만으로는 로그인되지 않고, `admin_accounts` 행이 있어야 해요. (DB-07 · SRV-09)
  - 로그인하면 `admin_accounts.last_login_at` 을 남겨요. (Redis 세션과 따로 DB 에 기록)
  - `idToken` 이 없거나 비었거나 문자열이 아니면 `400 VALIDATION_FAILED` (`fields.idToken`), 1분에 300번을 넘기면 `429 RATE_LIMITED` (`Retry-After`) 예요. (SRV-12 로그인 정책)
  - 세션이 아직 없어서 `requireAdminOrigin` 으로 Origin(없으면 Referer)만 확인해요. `ADMIN_WEB_ORIGINS` 의 주소가 아니면 `403 FORBIDDEN` 이고, 토큰을 확인하기 전에 막아요.
- `POST /admin/auth/logout` — 지금 세션 하나를 지우고 `sid` 쿠키도 지워요. `204`(본문 없음). 세션이 없거나 만료면 `401 UNAUTHORIZED`, Origin · `X-CSRF-Token` 이 맞지 않으면 `403 FORBIDDEN` 이에요.
- `GET /admin/me` — 로그인 응답과 같은 모양(`id` · `name` · `email` · `role` · `scope` · `csrfToken`)을 돌려줘요. 새로고침한 화면이 이 API 로 세션과 CSRF 토큰을 다시 받아요. 세션이 없으면 `401 UNAUTHORIZED`.
  - `role` · `scope` 는 토큰 · 세션에 넣지 않고 **요청마다** DB 에서 다시 계산해요. (SRV-09 `computeAdminScope` · `loadAdminScope`) 그래서 담당 부스 · 반이나 반장 플래그가 바뀌면 다음 요청부터 바로 반영돼요.
  - `name` 은 **항상 문자열**이에요. (API 문서 `AdminMe.name`) DB 이름(`admin_accounts.name`)은 비어 있을 수 있어서(DB-07), 계정에 이름이 없으면(null · 공백) **이메일을 대신** 넣어요. 로그인 응답도 같은 규칙(`toAdminProfile`)을 써요.
- 라우터는 `/admin/auth/google` · `/admin/auth/logout` · `/admin/me` 라서 `routes/index.ts` 에 루트로 붙여요. 뒤에 붙는 백오피스 라우터(`/admin/booths` 등)는 각자 `requireAdminSession` · `loadAdminScope` 를 붙이면 돼요.

### 설정 · Google 그룹 연결 (SRV-42)

백오피스(관리자 웹)에서는 **관리자 · 선생님**만 써요. 반장이 부르면 `403 NOT_ADMIN` 이고, 바꾸는 요청(`PATCH` · `PUT`)은 세션 쿠키와 함께 `Origin` · `X-CSRF-Token` 이 맞아야 해요. (SRV-06 · SRV-09)

- `GET /admin/settings` — 바자회 설정 한 벌을 돌려줘요. `eventStartDate` · `eventEndDate` 는 `YYYY-MM-DD`, `defaultOpenTime` · `defaultCloseTime` 은 `HH:mm` 이고, 금액 한도(`chargeMax` · `balanceLimit`)는 제한이 없으면 `null` 이에요. `depositAccount` 는 지금 쓰는 계좌 `{ id, bank, accountNo, holder }` (없으면 `null`), `updatedBy` 는 마지막으로 저장한 관리자 `{ adminId, name }` (한 번도 저장하지 않았으면 `null`) 예요. `name` 은 항상 문자열이고, 관리자 계정에 이름이 없으면 이메일을 써요. (API 응답 `AdminRef.name` 계약)
- `PATCH /admin/settings` — 바꿀 값만 보내고, 보내지 않은 값은 그대로 둬요. **API 문서에 본문 표가 없어 응답 필드에 맞춰 정했어요.**
  - `eventName` · `eventStartDate` · `eventEndDate` · `defaultOpenTime` · `defaultCloseTime` · `appOpen` · `depositorNameRule` · `depositorNameRuleWithCode` · `chargeMin` · `chargeMax` · `balanceLimit` · `refundWindowHours` · `dailyPaymentNoReset` · `blockOldQr`
  - 입금 계좌는 두 방법 중 **하나만** 보내요. `depositAccountId` 는 이미 등록된 계좌로 바꾸고(없는 id 면 `400`, `null` 이면 계좌 없음), `depositAccount` `{ bank, accountNo, holder }` 는 그 계좌로 바꿔요. 보낸 (은행, 계좌번호)가 지금 계좌가 아닌 **살아 있는 다른 계좌**와 같으면 새 행을 만들지 않고 그 계좌를 골라요. (ERD 서버 규칙 46 — 살아 있는 (은행, 계좌번호)는 하나만) 이전 계좌는 지우지 않고 이력으로 남겨요. (`GET /admin/deposit-accounts` 에 `current: false` 로 보여요)
  - 값 사이의 약속은 **보낸 값 + 지금 값 + 계좌 변경을 합친 최종 설정**으로 보고, 어긋나면 `400 VALIDATION_FAILED` + `fields` 를 돌려주고 설정 · 계좌 · 관리 기록을 하나도 바꾸지 않아요.
    - 행사 시작일이 종료일보다 늦을 수 없어요.
    - 운영 시작 시간(`defaultOpenTime`) < 종료 시간(`defaultCloseTime`) — 같은 시각도 안 돼요.
    - `chargeMax` · `balanceLimit` 은 `chargeMin` 보다 작을 수 없고, 둘 다 유한하면 `balanceLimit` ≥ `chargeMax` 예요.
    - `appOpen` 이 `true` 면 살아 있는 입금 계좌가 꼭 있어요. (앱을 공개한 채로 계좌를 비울 수 없어요)
  - 입금자명 규칙은 두 규칙을 따로 검사해요. 학생용 `depositorNameRule` 은 `{studentNo}` 가 필수, 코드용 `depositorNameRuleWithCode` 는 `{depositCode}` 가 필수이고, `{name}` 은 둘 다 선택이에요. 두 규칙은 서로의 식별자를 쓰지 않아요. (학생용에 `{depositCode}`, 코드용에 `{studentNo}` 는 `400`)
  - 저장은 설정 1행을 `FOR UPDATE` 로 잠근 뒤 관리 기록 `settings.update`(누가 · 전후 값 · 요청 ID)와 **같은 트랜잭션**에서 해요. (SRV-14) 커밋이 끝나면 공개 설정 캐시(`settings:public`)를 지워서 `GET /settings/public` 이 바뀐 값을 바로 내려줘요. (SRV-20)
- `GET /admin/group-mapping` — 반 그룹 `{ class: { id, grade, classNo, name }, groupEmail, lastMemberCount }` 와 선생님 그룹 `{ groupEmail, displayName, lastMemberCount }` 를 돌려줘요. `lastMemberCount` 는 그 그룹으로 연결된 학교 명부 인원(`school_members.google_group_id`)이에요.
- `PUT /admin/group-mapping` — **보낸 배열만** 통째로 바꿔요. 배열을 빼면 그 종류는 지금 연결을 그대로 둬요. `classGroups` 는 `{ classId, groupEmail }`, `teacherGroups` 는 `{ groupEmail, displayName }` 이고, 빈 배열을 보내면 그 종류를 모두 해제해요.
  - 같은 반 · 같은 그룹 이메일이 두 번 나오면 `400` 이에요. 반 그룹은 반(`classId`)으로 맞추고, 선생님 그룹은 이메일로 맞춰요. 목록에서 빠진 연결은 지워요. (`deleted_at` 만 채워서 동기화 기록이 가리키는 행은 남겨요)
  - 없는 반 · 이미 다른 연결이 쓰는 이메일은 `400` (`fields`) 이고, 바뀐 연결마다 관리 기록 `google_group.create` · `google_group.update` · `google_group.delete` 를 남겨요. (SRV-14)
  - 교체는 설정 1행(`bazaar_settings`)을 `FOR UPDATE` 로 **먼저 잠근 뒤** 지금 매핑을 다시 읽어서 해요. 매핑이 비어 있어도 공통 잠금점이 있어 두 요청이 직렬화되고, 같은 이메일 행이 둘 생기지 않아요. (ERD 서버 규칙 38)

에러 응답은 모두 `{ code, message }` 모양이에요. 코드에서 에러를 내려면 `throw new HttpError(404, 'BOOTH_NOT_FOUND', '부스를 찾을 수 없습니다.')`.

### 설정 — 관리자 계정 (SRV-43)

백오피스 계정(관리자 · 선생님 · 반장)을 추가 · 수정 · 삭제하는 API 네 개예요. **관리자(`admin`)만** 쓸 수 있어요.
선생님 · 반장이 부르면 `403 NOT_ADMIN`, 세션이 없으면 `401 UNAUTHORIZED` 이고, 바꾸는 요청(`POST` · `PATCH` · `DELETE`)은 `Origin` · `X-CSRF-Token` 이 맞아야 해요. (SRV-06 · SRV-09 · SRV-33)

- `GET /admin/admins` — 살아 있는 계정을 id 순으로 돌려줘요. 한 건은 `{ id, email, name, role, scope: { all, boothIds, canReviewPayments, canReviewCharges }, createdAt, lastLoginAt }` 이에요. `scope` 는 `GET /admin/me` 와 같은 모양 · 같은 계산(`computeAdminScope`)이라 화면이 같은 코드로 그려요. 그래서 관리자 · 선생님은 `all: true` · `boothIds: []`, 반장은 반장 플래그에서 계산한 담당 부스가 나와요.
- `POST /admin/admins` — 본문 `{ email, name?, role, scope?, userId? }` → `201` 만든 계정.
  - `role` 은 **`admin` · `teacher` 만** 받아요. 반장(`class_leader`) 계정은 반장 지정(SRV-38) 트랜잭션에서만 만들어요. (`400 VALIDATION_FAILED`, `fields.role` — ERD 규칙 31 · 45, WEB-32)
  - `email` 은 소문자로 저장하는 로그인 키예요. 살아 있는 계정과 겹치면 `409 CONFLICT` 예요.
  - **관리자 · 선생님은 범위 · 검토 권한이 항상 전체**예요. (SRV-10) API 문서(POST 설명)대로 `scope.all` · `canReviewPayments` · `canReviewCharges` 는 boolean 이고, `false` 를 보내도 400 으로 막지 않고 역할에 맞게 `true` 로 정규화해 저장 · 응답해요.
  - `userId`(앱 회원 연결)는 역할과 상관없이 **사용자당 살아 있는 계정 하나**예요. (ERD 규칙 45) 없는 · 탈퇴한 회원이면 `400` (`fields.userId`), 이미 연결된 회원이면 `409 CONFLICT` 예요. 이 검사는 **설정 행을 잠근 뒤 같은 트랜잭션**에서 해요.
  - `scope.boothIds` 는 담당 부스 id 배열이에요. 중복은 빼고 오름차순으로 저장하고, 없거나 지운 부스가 섞여 있으면 `400` (`fields.scope.boothIds`) 예요. 보낸 담당 부스는 관리 기록(`admin_account.create`)에 남지만, 선생님의 실제 권한은 전체라 응답 `scope.boothIds` 는 빈 배열이에요.
- `PATCH /admin/admins/{id}` — 보낸 값만 바꿔요. `scope.boothIds` 를 보내면 담당 부스를 **통째로 교체**해요. (빠진 부스 매핑은 `deleted_at` 만 채워 이력으로 남겨요) 없는 계정은 `404 NOT_FOUND`, 이메일이 겹치면 `409 CONFLICT`, 반장 역할로 바꾸거나 반장 계정의 역할을 바꾸려 하면 `400 VALIDATION_FAILED`(`fields.role`) 예요. 기존 반장 계정은 역할을 생략해도 회원 연결(`userId`) · 담당 부스(`scope.boothIds`)를 바꿀 수 없어요. (`400`, `fields.userId` · `fields.scope.boothIds` — 그 값은 반장 지정(SRV-38)이 관리해요) 이름만 고치는 수정은 연결 · 권한을 그대로 두고 통과해요.
- `DELETE /admin/admins/{id}` — `204`(본문 없음). 계정을 soft delete 하고 담당 범위 매핑도 함께 지우며, **그 계정의 백오피스 세션도 지워요.** (Redis)
  - **마지막 관리자**는 지울 수도, 관리자 역할에서 내릴 수도 없어요. (`409 CONFLICT`)
  - **자기 계정**은 지울 수 없어요. (`409 CONFLICT` — 스스로 잠기지 않게)
  - 커밋 뒤 Redis 세션 정리가 실패해도 **삭제는 이미 끝난 일이라 `204` 를 그대로** 돌려줘요. (지운 계정은 인증 미들웨어가 DB 에서 다시 확인해 막아요) 실패는 서버 로그에 남기고 한 번 더 시도해요.
- 쓰기는 설정 1행(`bazaar_settings`)과 관리자(`role = 'admin'`) 행을 `FOR UPDATE` 로 잠근 뒤 **같은 트랜잭션**에서 확인 · 저장 · 관리 기록(`admin_account.create` · `update` · `delete`)을 해요. (ERD 서버 규칙 1 · 2 · 45, SRV-14)
- 관리 기록의 `before` 에는 **바꾸기 전에 읽은** 담당 부스 목록이, `after` 에는 바꾼 뒤 목록이 들어가요. (ERD 규칙 9 — 변경 전 값을 복구할 수 있게) 그래서 계정 삭제 기록의 `before.scope.boothIds` 에도 지우기 전 담당 부스가 남아요.

### 크레딧 조정 (SRV-39)

`POST /admin/users/{userId}/credit-adjustments` — 백오피스 세션 쿠키(`sid`)와 `X-CSRF-Token` 헤더가 필요해요. (SRV-06 · SRV-33)

- **관리자만** 할 수 있어요. 선생님 · 반장 계정은 `403` `NOT_ADMIN`, 세션이 없거나 만료되면 `401` `UNAUTHORIZED`, Origin(`ADMIN_WEB_ORIGINS`) · CSRF 토큰이 틀리면 `403` `FORBIDDEN` 이에요.
- 본문: `{ "amount": -5000, "reason": "같은 입금으로 두 번 승인된 충전 정정" }` — `amount` 는 **0 이 아닌 정수**(양수면 지급, 음수면 차감), `reason` 은 필수 1~200자예요. 아니면 `400` `VALIDATION_FAILED` (`fields.amount` · `fields.reason`) 이고, `userId` 가 1 이상의 정수가 아니면 `fields.userId` 예요.
- 응답(201): `{ "id": 12, "userId": 1042, "amount": -5000, "reason": "같은 입금으로 두 번 승인된 충전 정정", "balanceBefore": 17400, "balanceAfter": 12400, "adjustedBy": { "adminId": 1, "name": "정하늘" }, "adjustedAt": "2026-10-23T02:20:00.000Z" }`. `id` 는 원장 항목 id, `adjustedAt` 은 그 원장 행의 `created_at` 이에요. `adjustedBy.name` 은 **항상 문자열**이에요. 관리자 계정(`admin_accounts.name`)은 이름이 없을 수 있지만(DB 컬럼은 nullable), 그때는 세션으로 확인한 관리자 이메일을 대신 넣어요.
- 없는 회원 · 탈퇴한 회원은 `404` `NOT_FOUND`, 차감액이 잔액보다 크면 `409` `INSUFFICIENT_CREDIT` (`balance` · `total` · `shortfall`) 이고, 이때는 원장 · 잔액 · 관리 기록 어디에도 아무것도 남지 않아요.
- 한 번의 호출이 **트랜잭션 하나**예요. 잔액 · 원장(`adjustment` 한 줄)은 SRV-44 공통 함수(`recordAdjustmentInTransaction`)가 처리하고, 같은 트랜잭션에서 관리 기록(`credit.adjust`, 바꾸기 전 · 뒤 잔액 · 사유 · 요청 ID)을 남겨요. (SRV-14) 그래서 원장에만 남고 관리 기록이 빠지는 상태가 되지 않아요.

### 결제 내역 · 집계 · 환불 (SRV-41)

네 API 모두 백오피스 세션(`sid` 쿠키)이 필요해요. 쿠키가 없거나 세션이 만료 · 막힌 계정이면 `401` `UNAUTHORIZED` 예요. (SRV-06 · SRV-33)

- **역할 · 범위**: 관리자 · 선생님은 모든 부스, 반장은 자기 반 부스 결제만 볼 수 있어요. 다른 부스를 `boothId` 로 콕 집으면 `403` `FORBIDDEN` 이에요. 순위(`/ranking`)는 관리자 · 선생님만(`403` `NOT_ADMIN`) 이에요.
- **환불 권한**: 관리자 · 결제 검토 권한자(`canReviewPayments`)는 모든 부스 결제를, 그 부스 담당 선생님 · 반장은 **자기 부스** 결제만 환불할 수 있어요. (ERD `payment_refunds` 처리자) 다른 부스는 `403` `FORBIDDEN` 이고, 반장 플래그가 꺼져 담당 부스가 없으면 `403` 이에요.
- 쿼리는 첨부 `openapi.yaml` 의 요청 파라미터를 그대로 따라요.
  - `date`: 결제일(`payments.business_date`, 한국 날짜 `YYYY-MM-DD`) — 목록은 보내지 않으면 **오늘**이에요.
  - `page` · `size`: 기본 1 페이지 · 20건, `size` 는 1~100.
  - `boothId`: 부스로 걸러요.
  - `source`: `print`(인쇄 QR) · `board`(메뉴판 QR).
  - `refunded`: `true`(환불한 결제) · `false`(환불하지 않은 결제).
  - `q`: **학번 또는 결제 번호** 검색(20자까지). 숫자로 보내면 결제 번호도 함께 찾아요.
- `GET /admin/payments` — `{ page, size, total, stats, items }` 이에요. `stats` 는 목록 · CSV · `total` 과 **같은 필터**로 세요. `{ "count": 97, "amount": 312600, "boardRatio": 0.64, "refundCount": 2 }` — `count` · `amount` 는 완료 결제 수 · 금액, `boardRatio` 는 완료 결제 중 메뉴판 QR(`source = 'board'`) 비율(0~1, 소수 둘째 자리, 결제가 없으면 `0`), `refundCount` 는 환불 결제 수예요. `refunded=true` 로 거르면 완료 결제가 없어 `count` · `amount` · `boardRatio` 가 `0` 이에요.
- 한 줄은 `{ id, no, booth: { id, name }, buyer: { userId, name, studentNo, className }, items: [{ menuId, name, unitPrice, quantity, amount }], total, paidAt, status, source, refundedAt, refundedBy }` 이에요. 메뉴는 **결제 당시 이름 · 단가**(`payment_items`)이고, `no` 는 부스별 일일 결제 번호, `paidAt` · `refundedAt` 은 UTC ISO 8601 이에요. 반 정보가 없는 방문객은 `studentNo` · `className` 이 `null` 이에요. `refundedBy` 는 환불한 관리자 `{ adminId, name }` 이고 환불 전에는 `null` 이에요. (이름이 없는 관리자 계정이면 이메일)
- `GET /admin/payments/ranking` — **완료** 결제만 부스별로 모아 금액 큰 순 → 결제 많은 순으로 `rank` 를 1부터 붙여요. (환불된 결제는 빠져요) `date` 를 보내면 그날, 보내지 않으면 **바자회 전체 기간**(`GET /admin/settings` 의 행사 기간)을 집계하고 응답 `date` 는 `null` 이에요.
- `POST /admin/payments/{id}/refund` — 본문은 선택이고(`requestBody.required: false`), `{ "reason": "잘못 결제" }` 의 사유도 선택(200자까지)이에요. 본문 없이 보내면 사유 없이 환불해요. Origin · `X-CSRF-Token` 이 필요해요. 한 번의 호출이 **트랜잭션 하나**예요. (서버 규칙 1 · 15) 사용자 행 → 결제 행 순서로 잠그고 `payments.status = 'refunded'` → `payment_refunds` 한 줄 → 원장 `refund` 한 줄 · 잔액 복원(SRV-44 `recordRefundInTransaction`) → 관리 기록 `payment.refund` 를 같은 트랜잭션에서 해요. 그래서 환불됐는데 크레딧이 안 돌아오거나, 원장만 남고 기록이 빠지는 상태가 되지 않아요.
  - 없는 결제는 `404` `NOT_FOUND`, 이미 환불한 결제와 **환불 가능 기간이 지난 결제**는 `409` `CONFLICT` 예요.
  - 환불 가능 기간은 설정의 `refundWindowHours`(`GET /admin/settings`, 기본 24시간)예요. `paid_at + 기간` 이 지난 결제는 환불하지 않아요. (`0` 을 제한 없음으로 보는 예외는 없어요 — 기간 0시간으로 계산해요) `409` 에는 `paidAt` · `refundableUntil` 이 함께 나가요.
  - 응답은 목록 한 줄과 같은 모양에 `refund: { id, adminId, name, reason, refundedAt, balanceAfter }` 를 더해 돌려줘요. (API 문서 응답이 `total` 뒤가 잘려 있어서 이렇게 정했어요 — PR 본문 확인 요청) `name` 은 관리자 이름이고, 이름이 없는 계정이면 이메일이에요.
- `GET /admin/payments/export` — 목록과 같은 필터의 **전체** 결과를 `text/csv` 로 내려줘요. 상한이 없어서 `PAYMENTS_EXPORT_BATCH_SIZE`(1,000)건씩 나눠 읽어 끝까지 이어 붙여요. 맨 앞에 BOM(`\uFEFF`), 줄바꿈은 CRLF 라서 엑셀에서 한글이 깨지지 않고, 한 결제의 메뉴는 `타코야끼 8알 × 2 · 라무네` 처럼 한 칸에 모여요. 파일 이름은 오늘(한국 날짜) `payments-2026-10-23.csv` 이에요.

## 폴더 구조

요청 흐름: `routes` → `controllers` → `services` → `repositories`

```
src/
  app.ts            # createApp(): 미들웨어 · 라우터 · 404 · 에러 핸들러 조립 (테스트에서도 사용)
  server.ts         # 환경 변수를 읽고 DB 연결을 확인한 뒤 서버 실행 (app.listen)
  migrate.ts        # npm run db:migrate 가 실행하는 파일
  config/           # 환경 변수 검사 (env.ts, zod)
  db/               # MySQL 연결 풀 (pool.ts) · 트랜잭션 (transaction.ts) · 마이그레이션 도구 (migrator.ts)
  routes/           # URL ↔ 컨트롤러 연결 (index.ts에서 모든 라우터를 모아요)
  controllers/      # 요청을 받아 응답을 보내요 (health.controller.ts)
  services/         # 비즈니스 로직 (예: credit.service.ts)
  repositories/     # DB 읽기/쓰기 · SQL은 여기에만 (app-version.repository.ts)
  models/           # 데이터 타입 · zod 스키마
  middlewares/      # 공통 미들웨어 (not-found.ts, error-handler.ts, uploads.ts, board-device-auth.ts)
  utils/            # 작은 도움 코드 (http-error.ts)
tests/              # 테스트 (*.test.ts, supertest로 createApp() 호출) · tests/db/ 는 실제 DB 테스트
migrations/         # 테이블을 만들고 바꾸는 SQL (001_create_app_versions.sql …)
uploads/            # 올린 이미지 (UPLOAD_DIR 기본값, git에 안 올라가요)
```

## MySQL 쓰는 법 (앱 버전 API 예시)

요청 하나가 지나가는 길: `routes/app-version.routes.ts`(입력 스키마를 `validateRequest` 에 연결) → `middlewares/validate-request.ts`(body · query · params 검사) → `controllers/app-version.controller.ts`(검증된 `res.locals.validated` 사용) → `services/app-version.service.ts`(규칙: 없으면 404, 같은 버전이면 409) → `repositories/app-version.repository.ts`(SQL)

새 API에서 입력을 검사할 때는 라우트에 `validateRequest({ body, query, params })` 를 연결하고, 컨트롤러에서는 `res.locals.validated` 값만 사용해요. 실패한 값은 SRV-03 공통 에러 핸들러로 전달되며 `fields` 키는 `amount` 처럼 필드 이름만 사용해요. 특정 필드가 아닌 본문 전체 오류는 `_root` 키에 담아요.

앱 로그인이 필요한 API는 라우트에 `requireAppAuth` 를 먼저 연결해요. `Authorization: Bearer <accessToken>` 을 확인해서, 없거나 위조면 401 `UNAUTHORIZED`, 만료면 401 `TOKEN_EXPIRED`, 탈퇴한 회원이면 401 `UNAUTHORIZED` 로 응답해요. 통과하면 컨트롤러에서 `res.locals.auth.userId` · `res.locals.auth.user` 를 써요. 서버를 켜려면 `.env` 에 `JWT_ACCESS_SECRET`(32자 이상)이 있어야 해요.

```ts
import { getPool } from '../db/pool.js';

// 읽기: 결과는 [rows, fields]. rows 는 한 줄이 객체 하나인 배열이에요.
const [rows] = await getPool().execute<AppVersionRow[]>(
  'SELECT id, version, force_update FROM app_versions WHERE id = ?',
  [id],
);

// 쓰기: 결과의 insertId(새 id) · affectedRows(바뀐 줄 수)를 볼 수 있어요.
const [result] = await getPool().execute<ResultSetHeader>(
  'INSERT INTO app_versions (version, force_update) VALUES (?, ?)',
  [version, forceUpdate],
);
```

- **값은 꼭 `?` 자리에** 넣어요. `` `... WHERE id = ${id}` `` 처럼 문자열로 이어 붙이면 SQL 인젝션이 생겨요.
- `getPool()` 은 연결 풀이에요. 연결을 직접 열고 닫지 않아도 돼요. 새 연결마다 UTC 시각 · READ COMMITTED 설정을 먼저 실행해요.
- DB 컬럼은 `snake_case`, API는 `camelCase` 예요. 저장소의 `toAppVersion()` 처럼 한곳에서 바꿔요.
- `BOOLEAN` 은 MySQL 안에서 `TINYINT(1)` 이라 `0` / `1` 로 와요. `=== 1` 로 `true` / `false` 로 바꿔요.
- `TIMESTAMP` 는 JS `Date` 로 와요. 응답에는 `toISOString()` 으로 보내요.
- 테스트(`tests/app-version.test.ts`)는 DB 없이 돌도록 저장소를 메모리 가짜로 바꿔요(`vi.mock`).

### 테이블 만들기 · 바꾸기 (마이그레이션)

1. `migrations/` 에 다음 번호로 SQL 파일을 만들어요. 이름 규칙: 숫자 3자리 + 소문자 설명 (예: `002_create_classes.sql`)
2. `npm run db:migrate` → 아직 실행하지 않은 파일만 번호 순서대로 실행하고, `schema_migrations` 표에 기록해요.
3. SQL 파일도 PR에 같이 올려요. 다른 사람은 받은 뒤 `npm run db:migrate` 한 번이면 같은 테이블이 생겨요.

- **이미 실행한 파일은 고치지 않아요.** 바꿀 게 생기면 `ALTER TABLE` 을 담은 새 파일을 추가해요. (고치면 도구가 멈춰요)
- 새 파일에는 `IF NOT EXISTS` 를 붙이지 않아요. 이미 있으면 에러가 나야 실수를 알 수 있어요. (001만 예외: 팀 서버에 손으로 먼저 만들어 둔 표)
- MySQL은 `CREATE` · `ALTER` 를 되돌릴 수 없어요. 파일 중간에서 실패하면 앞 문장은 실행된 상태라, 손으로 정리한 뒤 파일을 고쳐 다시 실행해요.

### 트랜잭션 (여러 쿼리를 한 번에)

돈이 움직이는 일처럼 "전부 되거나 전부 안 되거나" 해야 하면 `withTransaction` 을 써요. (서버 규칙 1)

```ts
import { withTransaction } from '../db/transaction.js';

const paymentId = await withTransaction(async (connection) => {
  await connection.execute('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
  const [result] = await connection.execute<ResultSetHeader>('INSERT INTO payments …', [/* … */]);
  return result.insertId;
});
```

- 끝까지 성공하면 COMMIT, 에러가 나면 ROLLBACK 하고 에러를 다시 던져요.
- 교착(1213) · 잠금 대기 초과(1205)는 처음부터 다시 실행해요(최대 3번). 그래서 `fn` 은 여러 번 실행될 수 있어요.
- 안에서는 꼭 넘겨받은 `connection` 으로 쿼리해요. `getPool()` 로 하면 트랜잭션 밖에서 실행돼요.
- 외부 호출(Google · Redis · 파일 · 알림)은 트랜잭션 밖, 커밋이 끝난 뒤에 해요.

새 API 추가 순서(예: 부스 목록): `controllers/booth.controller.ts` → `routes/booth.routes.ts` → `routes/index.ts`에 `router.use('/booths', boothRouter)` 한 줄 → `tests/booth.test.ts`.

알아 두기

- import 경로 끝에는 `.js`를 붙여요 (예: `import { createApp } from './app.js'`). ESM 규칙이라 `.ts` 파일이어도 `.js`로 씁니다.
- 환경 변수를 추가하면 `src/config/env.ts`와 `.env.example`을 같이 고쳐요. `.env`는 git에 올리지 않아요.
- `JWT_ACCESS_SECRET` · `GOOGLE_CLIENT_IDS` · `GOOGLE_WEB_CLIENT_IDS` · `APPLE_CLIENT_IDS` 는 DB 없이 도는 테스트에서도 쓸 수 있게 `src/config/auth.ts` · `src/config/social.ts` 에서 필요한 순간에 읽어요. (`ADMIN_WEB_ORIGINS` 도 `src/config/admin.ts` 에서 읽어요)
- `package.json`의 `overrides.vite`는 npm 10에서 vitest 설치가 실패하는 문제를 피하려고 넣은 설정이에요. 지우지 마세요.

## 브랜치 · PR 규칙

- `main`에서 브랜치를 만들어요: `feat/…` (기능), `fix/…` (버그), `chore/…` (설정 · 기타)
- `main`에 직접 push 하지 않아요. PR → 리뷰 → **Squash merge**
- CI(format · lint · typecheck · test · build)가 통과해야 머지해요.
- 커밋 메시지는 Conventional Commits: `feat: 부스 목록 API 추가`, `fix: …`, `chore: …`

백오피스(관리자 웹) API는 `requireAdminSession` 을 먼저 연결해요. 쿠키 `sid` 로 Redis 세션을 찾고, 관리자 계정이 삭제 · 사용 중지됐으면 세션과 쿠키를 지워요. 쿠키가 없거나 세션이 만료 · 계정이 막혔으면 401 `UNAUTHORIZED` 예요. POST · PUT · PATCH · DELETE 는 Origin(없으면 Referer)이 `ADMIN_WEB_ORIGINS` 의 백오피스 주소인지, `X-CSRF-Token` 헤더가 세션의 csrfToken 과 같은지까지 확인하고, 아니면 403 `FORBIDDEN` 이에요. 통과하면 컨트롤러에서 `res.locals.admin.account` · `res.locals.admin.session` 을 써요. 로그인(`POST /admin/auth/google`)처럼 세션이 아직 없는 API는 Origin 만 확인하는 `requireAdminOrigin` 을 붙여요. 서버를 켜려면 `.env` 에 `ADMIN_WEB_ORIGINS`(쉼표 구분, 예: `http://localhost:5173`)가 있어야 해요. 브라우저의 preflight(OPTIONS) 요청에는 쿠키가 없으니, CORS 미들웨어가 `requireAdminSession` 보다 먼저 응답을 끝내야 해요.

## 회원·학교 명부 변경 API (SRV-38)

백오피스 세션 쿠키, 허용된 Origin, `X-CSRF-Token`이 필요합니다. 성공 시 반장 지정은 변경된 반을, 나머지 경로는 변경된 회원을 200으로 반환합니다.

| 메서드와 경로                               | JSON 요청 본문                                                                       | 권한          |
| ------------------------------------------- | ------------------------------------------------------------------------------------ | ------------- |
| PUT /admin/classes/{id}/leader              | `{"userId":1042}` 지정, `{"userId":null}` 해제                                       | 관리자·선생님 |
| PUT /admin/members/{userId}/assignment      | 학생은 `{"accountType":"student","classId":8}`, 선생님은 `{"accountType":"teacher"}` | 관리자        |
| DELETE /admin/members/{userId}/assignment   | 본문 없음                                                                            | 관리자        |
| PUT /admin/members/{userId}/teacher-classes | `{"classes":[{"classId":8,"homeroom":true}]}`로 전체 교체, 빈 배열로 해제            | 관리자        |
| PATCH /admin/members/{userId}/student-no    | `{"studentNo":"3192"}`처럼 숫자 4~5자리 문자열, `{"studentNo":null}`로 해제          | 관리자·선생님 |

담당 반 설정에서 대상 회원이 선생님이 아니면 400을, 다른 선생님이 이미 그 반의 담임이면 409를 반환합니다. 반장 지정 시 백오피스 계정이 충돌하면 409를 반환하고 이전 반장을 유지합니다.
