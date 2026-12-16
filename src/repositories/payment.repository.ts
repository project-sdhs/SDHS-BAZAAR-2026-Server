import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { Pool, PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type { PaymentDetail, PaymentLine, PaymentSource } from '../models/payment.model.js';

/**
 * SRV-28: QR 결제 저장소 (QR 코드 · 메뉴 · 결제 · 결제 번호)
 *
 * - 결제 · 결제 번호 · 원장은 한 트랜잭션이어야 해서, 잠금이 필요한 함수는 호출자의 connection 을 받아요.
 * - 결제 번호(`booth_daily_payment_counters`)는 부스 행을 먼저 잠근 트랜잭션 안에서만 올려요.
 *   (테이블에 (booth_id, business_date) 고유 키가 없어서, 부스 행 잠금이 같은 부스의 동시 결제를 줄 세워요)
 * - 결제 시각(`paid_at`)과 결제일(`business_date`)은 트랜잭션에서 읽은 DB 시각 T 하나에서 나와요. (ERD 규칙 6)
 */

/** QR 코드 한 건 */
export interface QrCodeLookup {
  boothId: number;
  /** 무효화(재발급) 시각. NULL 이면 지금 쓰는 QR 이에요. */
  deactivatedAt: Date | null;
}

interface QrCodeRow extends RowDataPacket {
  booth_id: number;
  deactivated_at: Date | null;
}

interface SettingRow extends RowDataPacket {
  block_old_qr: number;
}

interface PaymentMenuRow extends RowDataPacket {
  id: number;
  booth_id: number;
  name: string;
  price: string | number;
  on_sale: number;
  deleted_at: Date | null;
}

interface CounterRow extends RowDataPacket {
  id: number;
  last_no: number;
}

interface LastNoRow extends RowDataPacket {
  last_no: string | number;
}

interface DailyPaymentNoResetRow extends RowDataPacket {
  daily_payment_no_reset: number;
}

interface TransactionTimeRow extends RowDataPacket {
  now_ms: string;
}

interface StoredPaymentRow extends RowDataPacket {
  id: number;
  request_hash: string;
}

interface PaymentDetailRow extends RowDataPacket {
  id: number;
  payment_no: number;
  status: PaymentDetail['status'];
  source: PaymentSource;
  total_amount: string | number;
  paid_at: Date;
  booth_id: number;
  booth_name: string;
  refunded_at: Date | null;
}

/** 조회 실행자: 트랜잭션 connection 이 있으면 그것을, 없으면 풀을 써요. */
type Executor = PoolConnection | Pool;

interface PaymentItemRow extends RowDataPacket {
  menu_id: number;
  menu_name: string;
  unit_price: string | number;
  quantity: number;
  amount: string | number;
}

interface BalanceRow extends RowDataPacket {
  balance_after: string | number;
}

/** 존재하는 QR 코드인지 찾아요. 삭제된 QR 은 없는 것으로 봐요. */
export async function findQrCode(code: string): Promise<QrCodeLookup | null> {
  const [rows] = await getPool().execute<QrCodeRow[]>(
    `SELECT booth_id, deactivated_at
     FROM booth_qr_codes
     WHERE code = ?
       AND deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
    [code],
  );

  const row = rows[0];

  return row ? { boothId: row.booth_id, deactivatedAt: row.deactivated_at } : null;
}

/**
 * 설정의 `block_old_qr` (재발급 전 QR 막기).
 * 설정 행이 없으면 기본값 `true` 로 봐요. (마이그레이션 025 의 DEFAULT TRUE)
 */
export async function isOldQrBlocked(): Promise<boolean> {
  const [rows] = await getPool().execute<SettingRow[]>(
    `SELECT block_old_qr
     FROM bazaar_settings
     WHERE deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
  );

  const row = rows[0];

  return row ? row.block_old_qr === 1 : true;
}

/**
 * 설정의 `daily_payment_no_reset` (결제 번호를 날짜마다 1부터 다시 셀지).
 * 켜져 있으면(`true`) 날짜마다 1 부터, 꺼져 있으면(`false`) 직전 날짜 마지막 번호 + 1 부터예요. (ERD 규칙 12)
 * 설정 행이 없으면 기본값 `true` 로 봐요. (마이그레이션 025 의 DEFAULT TRUE)
 */
export async function isDailyPaymentNoReset(connection: PoolConnection): Promise<boolean> {
  const [rows] = await connection.execute<DailyPaymentNoResetRow[]>(
    `SELECT daily_payment_no_reset
     FROM bazaar_settings
     WHERE deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
  );

  const row = rows[0];

  return row ? row.daily_payment_no_reset === 1 : true;
}

/** 결제에 쓸 메뉴 한 건 (`findMenusForPayment`) */
export interface PaymentMenu {
  id: number;
  /** 이 메뉴가 속한 부스 id */
  boothId: number;
  name: string;
  price: number;
  onSale: boolean;
  /** 지운 메뉴인지 (`deleted_at` 이 있음) */
  deleted: boolean;
}

/**
 * 결제 요청에 담긴 메뉴를 메뉴 id 로 읽어요. (다른 부스 메뉴 · 삭제된 메뉴도 구분하려고 지운 것도 함께 읽어요)
 *
 * 이 부스 메뉴가 아닌 id 를 400 으로, 이 부스 메뉴가 품절 · 삭제된 경우를 409 로 가르기 위해
 * `booth_id` · `on_sale` · `deleted_at` 을 함께 돌려줘요.
 * 결제 트랜잭션 안에서 같은 connection 을 넘겨 결제와 같은 시점의 가격을 읽어요.
 */
export async function findMenusForPayment(
  connection: PoolConnection,
  menuIds: readonly number[],
): Promise<PaymentMenu[]> {
  if (menuIds.length === 0) {
    return [];
  }

  const [rows] = await connection.query<PaymentMenuRow[]>(
    `SELECT id, booth_id, name, price, on_sale, deleted_at
     FROM menus
     WHERE id IN (?)`,
    [menuIds],
  );

  return rows.map((row) => ({
    id: row.id,
    boothId: row.booth_id,
    name: row.name,
    price: Number(row.price),
    onSale: row.on_sale === 1,
    deleted: row.deleted_at !== null,
  }));
}

/**
 * 부스의 다음 결제 번호를 예약해요. (한국 날짜 기준 · ERD 규칙 12)
 *
 * - 그날 카운터가 있으면 `last_no + 1`
 * - 그날 첫 결제면 `dailyReset` 이 켜져 있을 때 `1`, 꺼져 있을 때 직전 날짜까지 쓴 마지막 번호 + 1
 *
 * **호출자가 같은 트랜잭션에서 부스 행을 먼저 잠가야 해요.** (`findBoothOperation(boothId, connection)`)
 * 그러면 같은 부스의 결제가 줄을 서서 번호가 겹치지 않아요. (다음 날 첫 결제 두 건이 동시에 와도 카운터는 하나예요)
 */
export async function reservePaymentNo(
  connection: PoolConnection,
  boothId: number,
  businessDate: string,
  dailyReset: boolean,
): Promise<number> {
  const [rows] = await connection.execute<CounterRow[]>(
    `SELECT id, last_no
     FROM booth_daily_payment_counters
     WHERE booth_id = ?
       AND business_date = ?
       AND deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1
     FOR UPDATE`,
    [boothId, businessDate],
  );

  const row = rows[0];

  if (row) {
    const nextNo = row.last_no + 1;

    await connection.execute<ResultSetHeader>(
      `UPDATE booth_daily_payment_counters
       SET last_no = ?
       WHERE id = ?`,
      [nextNo, row.id],
    );

    return nextNo;
  }

  // 그날 첫 결제예요. 설정이 꺼져 있으면 어제까지 쓴 번호 뒤에서 이어 가요.
  const nextNo =
    (dailyReset ? 0 : await findLastPaymentNoBefore(connection, boothId, businessDate)) + 1;

  await connection.execute<ResultSetHeader>(
    `INSERT INTO booth_daily_payment_counters (booth_id, business_date, last_no)
     VALUES (?, ?, ?)`,
    [boothId, businessDate, nextNo],
  );

  return nextNo;
}

/**
 * 그 부스가 `businessDate` 바로 앞 날짜에 쓴 마지막 결제 번호. (앞선 날짜가 없으면 0)
 *
 * ERD 규칙 12: 일일 번호 초기화를 끄면 **직전 날짜의 `last_no` + 1** 에서 이어 가요.
 * 그래서 날짜가 가장 늦은 날의 번호를 먼저 고르고, 그날 안에서 가장 큰 번호를 써요.
 * (오래전에 100번까지 받았고 어제는 초기화로 7번까지 받았다면, 오늘 첫 번호는 8이에요 — 101 이 아니에요)
 *
 * 카운터와 결제 행을 함께 봐요. 카운터 행이 없는 날이 있어도 결제 번호로 이어 갈 수 있게요.
 */
async function findLastPaymentNoBefore(
  connection: PoolConnection,
  boothId: number,
  businessDate: string,
): Promise<number> {
  const [rows] = await connection.execute<LastNoRow[]>(
    `SELECT used_no AS last_no
     FROM (
       SELECT business_date, last_no AS used_no
       FROM booth_daily_payment_counters
       WHERE booth_id = ?
         AND business_date < ?
         AND deleted_at IS NULL
       UNION ALL
       SELECT business_date, payment_no AS used_no
       FROM payments
       WHERE booth_id = ?
         AND business_date < ?
         AND deleted_at IS NULL
     ) used
     ORDER BY business_date DESC, used_no DESC
     LIMIT 1`,
    [boothId, businessDate, boothId, businessDate],
  );

  return Number(rows[0]?.last_no ?? 0);
}

/**
 * 트랜잭션 안에서 지금 DB 시각 T 를 읽어요. (ERD 규칙 6)
 *
 * 결제 시각(`paid_at`)과 결제일(`business_date`)을 이 T 하나로 정해요.
 * 자정 직전에 들어온 요청이 잠금을 기다렸다 자정 뒤에 저장되더라도, 결제일과 결제 시각이 어긋나지 않아요.
 *
 * 시간대에 기대지 않도록 epoch 밀리초로 받아요. (세션 시간대가 UTC 가 아니어도 같은 순간이에요)
 */
export async function readTransactionTime(connection: PoolConnection): Promise<Date> {
  const [rows] = await connection.query<TransactionTimeRow[]>(
    'SELECT CAST(ROUND(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) AS CHAR) AS now_ms',
  );

  return new Date(Number(rows[0]?.now_ms));
}

/** 결제 한 건을 넣고 id 를 돌려줘요. (completed · 결제 시각은 트랜잭션에서 읽은 T) */
export interface NewPayment {
  userId: number;
  boothId: number;
  source: PaymentSource;
  paymentNo: number;
  total: number;
  businessDate: string;
  /** 트랜잭션에서 읽은 결제 시각 T (`readTransactionTime`) — `businessDate` 와 같은 시각이에요. */
  paidAt: Date;
  /** 앱이 보낸 Idempotency-Key (소문자 · 36자) */
  idempotencyKey: string;
  /** 요청 본문 SHA-256 (middlewares/idempotency.ts 의 requestHashOf) */
  requestHash: string;
}

export async function insertPayment(
  connection: PoolConnection,
  payment: NewPayment,
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO payments
       (user_id, booth_id, source, status, payment_no, total_amount, paid_at,
        business_date, idempotency_key, request_hash)
     VALUES (?, ?, ?, 'completed', ?, ?, FROM_UNIXTIME(? / 1000), ?, ?, ?)`,
    [
      payment.userId,
      payment.boothId,
      payment.source,
      payment.paymentNo,
      payment.total,
      // epoch 밀리초로 넘겨 세션 시간대와 상관없이 같은 순간을 넣어요.
      payment.paidAt.getTime(),
      payment.businessDate,
      payment.idempotencyKey,
      payment.requestHash,
    ],
  );

  return result.insertId;
}

/** 결제 메뉴를 결제 당시 이름 · 단가로 복사해 넣어요. (line_no 는 1부터) */
export async function insertPaymentItems(
  connection: PoolConnection,
  paymentId: number,
  items: readonly PaymentLine[],
): Promise<void> {
  const values = items.map((item, index) => [
    paymentId,
    item.menuId,
    index + 1,
    item.name,
    item.unitPrice,
    item.quantity,
    item.amount,
  ]);

  await connection.query<ResultSetHeader>(
    `INSERT INTO payment_items
       (payment_id, menu_id, line_no, menu_name, unit_price, quantity, amount)
     VALUES ?`,
    [values],
  );
}

/** 같은 회원이 같은 Idempotency-Key 로 만든 결제를 찾아요. (상태 · 삭제와 상관없이) */
export async function findPaymentByKey(
  connection: PoolConnection,
  userId: number,
  idempotencyKey: string,
): Promise<{ id: number; requestHash: string } | null> {
  const [rows] = await connection.execute<StoredPaymentRow[]>(
    `SELECT id, request_hash
     FROM payments
     WHERE user_id = ?
       AND idempotency_key = ?
     ORDER BY id DESC
     LIMIT 1`,
    [userId, idempotencyKey],
  );

  const row = rows[0];

  return row ? { id: row.id, requestHash: row.request_hash } : null;
}

async function findPaymentItems(executor: Executor, paymentId: number): Promise<PaymentLine[]> {
  const [rows] = await executor.execute<PaymentItemRow[]>(
    `SELECT menu_id, menu_name, unit_price, quantity, amount
     FROM payment_items
     WHERE payment_id = ?
       AND deleted_at IS NULL
     ORDER BY line_no, id`,
    [paymentId],
  );

  return rows.map((row) => ({
    menuId: row.menu_id,
    name: row.menu_name,
    unitPrice: Number(row.unit_price),
    quantity: row.quantity,
    amount: Number(row.amount),
  }));
}

/** 결제 원장의 처리 뒤 잔액 (결제 한 건에 원장 한 줄) */
async function findBalanceAfter(executor: Executor, paymentId: number): Promise<number | null> {
  const [rows] = await executor.execute<BalanceRow[]>(
    `SELECT balance_after
     FROM credit_ledger_entries
     WHERE payment_id = ?
       AND entry_type = 'payment'
       AND deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
    [paymentId],
  );

  const row = rows[0];

  return row ? Number(row.balance_after) : null;
}

/**
 * 본인 결제 한 건의 상세 (영수증 + 상태 · 출처 · 환불 시각).
 * 다른 사람 결제 · 없는 결제면 null 이에요.
 *
 * 결제 트랜잭션 안에서는 connection 을 넘겨 커밋 전에 같은 시점의 값을 읽어요.
 */
export async function findPaymentDetail(
  userId: number,
  paymentId: number,
  connection?: PoolConnection,
): Promise<PaymentDetail | null> {
  const executor = connection ?? getPool();

  const [rows] = await executor.execute<PaymentDetailRow[]>(
    `SELECT
       p.id,
       p.payment_no,
       p.status,
       p.source,
       p.total_amount,
       p.paid_at,
       b.id AS booth_id,
       b.name AS booth_name,
       (
         SELECT MAX(pr.created_at)
         FROM payment_refunds pr
         WHERE pr.payment_id = p.id
           AND pr.deleted_at IS NULL
       ) AS refunded_at
     FROM payments p
     JOIN booths b
       ON b.id = p.booth_id
     WHERE p.id = ?
       AND p.user_id = ?
       AND p.deleted_at IS NULL
     LIMIT 1`,
    [paymentId, userId],
  );

  const row = rows[0];
  if (!row) {
    return null;
  }

  const total = Number(row.total_amount);
  const balanceAfter = await findBalanceAfter(executor, row.id);

  return {
    id: row.id,
    no: row.payment_no,
    booth: { id: row.booth_id, name: row.booth_name },
    total,
    // 결제 원장이 아직 없으면(정상 흐름에서는 있을 수 없어요) 잔액을 0 으로 속이지 않고 그대로 둬요.
    balanceAfter: balanceAfter ?? 0,
    balanceBefore: balanceAfter === null ? 0 : balanceAfter + total,
    items: await findPaymentItems(executor, row.id),
    paidAt: row.paid_at.toISOString(),
    status: row.status,
    source: row.source,
    refundedAt: row.refunded_at === null ? null : row.refunded_at.toISOString(),
  };
}
