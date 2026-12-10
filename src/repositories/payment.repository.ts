import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { Pool, PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type { BoothMenu } from '../models/booth-detail.model.js';
import type { PaymentDetail, PaymentLine, PaymentSource } from '../models/payment.model.js';

/**
 * SRV-28: QR 결제 저장소 (QR 코드 · 메뉴 · 결제 · 결제 번호)
 *
 * - 결제 · 결제 번호 · 원장은 한 트랜잭션이어야 해서, 잠금이 필요한 함수는 호출자의 connection 을 받아요.
 * - 결제 번호(`booth_daily_payment_counters`)는 부스 행을 먼저 잠근 트랜잭션 안에서만 올려요.
 *   (테이블에 (booth_id, business_date) 고유 키가 없어서, 부스 행 잠금이 같은 부스의 동시 결제를 줄 세워요)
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

interface MenuRow extends RowDataPacket {
  id: number;
  name: string;
  description: string | null;
  price: string | number;
  on_sale: number;
  sort_order: number;
  image_url: string | null;
}

interface CounterRow extends RowDataPacket {
  id: number;
  last_no: number;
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
 * 결제 화면에 보여 줄 부스 메뉴 (품절 포함 · 표시 순서).
 * 결제 트랜잭션 안에서는 같은 connection 을 넘겨 결제와 같은 시점의 가격을 읽어요.
 */
export async function findBoothMenus(
  boothId: number,
  connection?: PoolConnection,
): Promise<BoothMenu[]> {
  const executor = connection ?? getPool();

  const [rows] = await executor.execute<MenuRow[]>(
    `SELECT id, name, description, price, on_sale, sort_order, image_url
     FROM menus
     WHERE booth_id = ?
       AND deleted_at IS NULL
     ORDER BY sort_order, id`,
    [boothId],
  );

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    price: Number(row.price),
    onSale: row.on_sale === 1,
    sortOrder: row.sort_order,
    imageUrl: row.image_url,
  }));
}

/**
 * 부스의 다음 결제 번호를 예약해요. (1부터 · 한국 날짜 기준)
 *
 * **호출자가 같은 트랜잭션에서 부스 행을 먼저 잠가야 해요.** (`findBoothOperation(boothId, connection)`)
 * 그러면 같은 부스의 결제가 줄을 서서 번호가 겹치지 않아요.
 */
export async function reservePaymentNo(
  connection: PoolConnection,
  boothId: number,
  businessDate: string,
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

  if (!row) {
    await connection.execute<ResultSetHeader>(
      `INSERT INTO booth_daily_payment_counters (booth_id, business_date, last_no)
       VALUES (?, ?, 1)`,
      [boothId, businessDate],
    );

    return 1;
  }

  const nextNo = row.last_no + 1;

  await connection.execute<ResultSetHeader>(
    `UPDATE booth_daily_payment_counters
     SET last_no = ?
     WHERE id = ?`,
    [nextNo, row.id],
  );

  return nextNo;
}

/** 결제 한 건을 넣고 id 를 돌려줘요. (completed · 결제 시각은 지금) */
export interface NewPayment {
  userId: number;
  boothId: number;
  source: PaymentSource;
  paymentNo: number;
  total: number;
  businessDate: string;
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
     VALUES (?, ?, ?, 'completed', ?, ?, CURRENT_TIMESTAMP(3), ?, ?, ?)`,
    [
      payment.userId,
      payment.boothId,
      payment.source,
      payment.paymentNo,
      payment.total,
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
