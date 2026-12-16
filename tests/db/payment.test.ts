import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { HttpError } from '../../src/utils/http-error.js';
import { requestHashOf } from '../../src/middlewares/idempotency.js';
import { getSeoulDate } from '../../src/services/bazaar-operation.service.js';
import { createPayment, getPayment, getQrPayInfo } from '../../src/services/payment.service.js';

/**
 * SRV-28 QR 결제 — 실제 MySQL 8 에서.
 *
 * 행 잠금 · 결제 번호 · 원장 · 잔액은 진짜 DB 에서만 확인할 수 있어요.
 * (같은 사용자 동시 결제 · 같은 부스 동시 결제 · 멱등 키 재전송)
 */

const created = {
  userIds: [] as number[],
  boothIds: [] as number[],
  qrIds: [] as number[],
};

let originalBlockOldQr = 1;
let originalDailyPaymentNoReset = 1;

const BODY_HASH = (body: unknown) => requestHashOf('POST', '/payments', body);

function unique(prefix: string): string {
  return `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 36자 멱등 키 (UUID 처럼 보이게) */
function idempotencyKey(): string {
  return unique('k').padEnd(36, '0').slice(0, 36);
}

async function insert(table: string, row: Record<string, unknown>): Promise<number> {
  const columns = Object.keys(row);
  const [result] = await getPool().query<ResultSetHeader>(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    Object.values(row),
  );
  return result.insertId;
}

async function createUser(creditBalance: number, name = '결제 테스트'): Promise<number> {
  const id = await insert('users', {
    auth_provider: 'google',
    auth_subject: unique('pay-user'),
    name,
    credit_balance: creditBalance,
  });
  created.userIds.push(id);
  return id;
}

async function createBooth(
  options: {
    hidden?: boolean;
    manualStatus?: 'preparing' | 'open' | 'closed';
    orderingPaused?: boolean;
  } = {},
): Promise<number> {
  const id = await insert('booths', {
    name: `결제 테스트 부스 ${created.boothIds.length + 1}`,
    category: '간식',
    type: 'normal',
    manual_status: options.manualStatus ?? 'open',
    hidden: options.hidden ?? false,
    open_time: '00:00:00',
    close_time: '23:59:59',
    booth_code: String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0'),
    ordering_paused: options.orderingPaused ?? false,
  });
  created.boothIds.push(id);
  return id;
}

/** 영문 · 숫자 10자리 QR 코드 */
function qrCodeValue(): string {
  return unique('Q')
    .replace(/[^A-Za-z0-9]/g, '')
    .padEnd(10, 'X')
    .slice(0, 10);
}

async function createQr(boothId: number, deactivatedAt: Date | null = null): Promise<string> {
  const code = qrCodeValue();
  const id = await insert('booth_qr_codes', {
    booth_id: boothId,
    code,
    deactivated_at: deactivatedAt,
  });
  created.qrIds.push(id);
  return code;
}

async function createMenu(
  boothId: number,
  price: number,
  options: { onSale?: boolean; sortOrder?: number; name?: string } = {},
): Promise<number> {
  return insert('menus', {
    booth_id: boothId,
    name: options.name ?? '결제 테스트 메뉴',
    price,
    on_sale: options.onSale ?? true,
    sort_order: options.sortOrder ?? 1,
  });
}

async function balanceOf(userId: number): Promise<number> {
  const [rows] = await getPool().execute<(RowDataPacket & { credit_balance: number })[]>(
    'SELECT credit_balance FROM users WHERE id = ?',
    [userId],
  );
  return Number(rows[0].credit_balance);
}

interface PaymentRow extends RowDataPacket {
  id: number;
  payment_no: number;
  total_amount: number;
  source: string;
  status: string;
  business_date: string;
  idempotency_key: string;
  request_hash: string;
}

async function paymentsOf(userId: number): Promise<PaymentRow[]> {
  const [rows] = await getPool().execute<PaymentRow[]>(
    `SELECT id, payment_no, total_amount, source, status, business_date,
            idempotency_key, request_hash
     FROM payments
     WHERE user_id = ? AND deleted_at IS NULL
     ORDER BY id`,
    [userId],
  );
  return rows;
}

interface LedgerRow extends RowDataPacket {
  amount: number;
  balance_after: number;
  payment_id: number | null;
}

async function ledgerOf(userId: number): Promise<LedgerRow[]> {
  const [rows] = await getPool().execute<LedgerRow[]>(
    `SELECT amount, balance_after, payment_id
     FROM credit_ledger_entries
     WHERE user_id = ? AND deleted_at IS NULL
     ORDER BY id`,
    [userId],
  );
  return rows;
}

interface CounterRow extends RowDataPacket {
  id: number;
  business_date: string;
  last_no: number;
}

/** 부스의 일일 결제 번호 카운터 (삭제되지 않은 것만) */
async function countersOf(boothId: number): Promise<CounterRow[]> {
  const [rows] = await getPool().execute<CounterRow[]>(
    `SELECT id, DATE_FORMAT(business_date, '%Y-%m-%d') AS business_date, last_no
     FROM booth_daily_payment_counters
     WHERE booth_id = ? AND deleted_at IS NULL
     ORDER BY business_date`,
    [boothId],
  );
  return rows;
}

/** 한국 날짜 (daysAgo 만큼 전 날) */
function seoulDate(daysAgo = 0): string {
  return getSeoulDate(new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000));
}

async function expectHttpError(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError) {
      return error;
    }
    throw error;
  }

  throw new Error('HttpError 가 나야 하는데 결제가 성공했어요.');
}

beforeAll(async () => {
  const [rows] = await getPool().query<
    (RowDataPacket & { block_old_qr: number; daily_payment_no_reset: number })[]
  >(
    `SELECT block_old_qr, daily_payment_no_reset
     FROM bazaar_settings
     WHERE deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
  );
  originalBlockOldQr = rows[0]?.block_old_qr ?? 1;
  originalDailyPaymentNoReset = rows[0]?.daily_payment_no_reset ?? 1;
  await getPool().query('UPDATE bazaar_settings SET block_old_qr = TRUE WHERE deleted_at IS NULL');
  await getPool().query(
    'UPDATE bazaar_settings SET daily_payment_no_reset = TRUE WHERE deleted_at IS NULL',
  );
});

afterAll(async () => {
  const ids = (values: number[]) => (values.length > 0 ? values : [0]);
  const userIds = ids(created.userIds);
  const boothIds = ids(created.boothIds);

  await getPool().query('DELETE FROM credit_ledger_entries WHERE user_id IN (?)', [userIds]);
  await getPool().query(
    'DELETE FROM payment_items WHERE payment_id IN (SELECT id FROM payments WHERE user_id IN (?))',
    [userIds],
  );
  await getPool().query('DELETE FROM payments WHERE user_id IN (?)', [userIds]);
  await getPool().query('DELETE FROM booth_daily_payment_counters WHERE booth_id IN (?)', [
    boothIds,
  ]);
  await getPool().query('DELETE FROM booth_qr_codes WHERE id IN (?)', [ids(created.qrIds)]);
  await getPool().query('DELETE FROM menus WHERE booth_id IN (?)', [boothIds]);
  await getPool().query('DELETE FROM booths WHERE id IN (?)', [boothIds]);
  await getPool().query('DELETE FROM users WHERE id IN (?)', [userIds]);
  await getPool().query('UPDATE bazaar_settings SET block_old_qr = ? WHERE deleted_at IS NULL', [
    originalBlockOldQr,
  ]);
  await getPool().query(
    'UPDATE bazaar_settings SET daily_payment_no_reset = ? WHERE deleted_at IS NULL',
    [originalDailyPaymentNoReset],
  );

  await closePool();
});

describe('QR 결제 (DB)', () => {
  it('결제 한 건이 결제 · 결제 메뉴 · 원장 · 잔액에 함께 남고, 결제 번호가 1부터 올라간다', async () => {
    const userId = await createUser(10_000, '이재원');
    const boothId = await createBooth();
    const code = await createQr(boothId);
    const taco = await createMenu(boothId, 3000, { name: '타코야끼 8알', sortOrder: 1 });
    const drink = await createMenu(boothId, 1800, { name: '타코야끼 4알', sortOrder: 2 });

    const body = {
      qrCode: code,
      source: 'print' as const,
      items: [
        { menuId: taco, quantity: 1 },
        { menuId: drink, quantity: 1 },
      ],
      clientTotal: 4800,
    };

    const receipt = await createPayment({
      userId,
      buyerName: '이재원',
      idempotencyKey: idempotencyKey(),
      requestHash: BODY_HASH(body),
      body,
    });

    expect(receipt).toMatchObject({
      no: 1,
      booth: { id: boothId },
      total: 4800,
      balanceBefore: 10_000,
      balanceAfter: 5200,
      items: [
        { menuId: taco, name: '타코야끼 8알', unitPrice: 3000, quantity: 1, amount: 3000 },
        { menuId: drink, name: '타코야끼 4알', unitPrice: 1800, quantity: 1, amount: 1800 },
      ],
    });

    expect(await balanceOf(userId)).toBe(5200);

    const payments = await paymentsOf(userId);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      payment_no: 1,
      total_amount: 4800,
      source: 'print',
      status: 'completed',
      request_hash: BODY_HASH(body),
    });

    const ledger = await ledgerOf(userId);
    expect(ledger).toEqual([{ amount: -4800, balance_after: 5200, payment_id: payments[0].id }]);

    // 결제 상세 (GET /payments/{id})
    const detail = await getPayment(userId, payments[0].id);
    expect(detail).toMatchObject({
      id: payments[0].id,
      no: 1,
      total: 4800,
      balanceBefore: 10_000,
      balanceAfter: 5200,
      status: 'completed',
      source: 'print',
      refundedAt: null,
    });

    // 두 번째 결제는 결제 번호가 2 예요. (부스별 · 한국 날짜)
    const second = await createPayment({
      userId,
      buyerName: '이재원',
      idempotencyKey: idempotencyKey(),
      requestHash: BODY_HASH({
        ...body,
        items: [{ menuId: taco, quantity: 1 }],
        clientTotal: 3000,
      }),
      body: { ...body, items: [{ menuId: taco, quantity: 1 }], clientTotal: 3000 },
    });

    expect(second.no).toBe(2);
    expect(second.balanceAfter).toBe(2200);
  });

  it('같은 키로 두 번 결제해도 결제 · 차감이 한 번만 된다 (DB 2차 방어)', async () => {
    const userId = await createUser(10_000);
    const boothId = await createBooth();
    const code = await createQr(boothId);
    const menuId = await createMenu(boothId, 2000);
    const key = idempotencyKey();

    const body = {
      qrCode: code,
      source: 'board' as const,
      items: [{ menuId, quantity: 1 }],
      clientTotal: 2000,
    };

    const first = await createPayment({
      userId,
      buyerName: '이재원',
      idempotencyKey: key,
      requestHash: BODY_HASH(body),
      body,
    });

    const again = await createPayment({
      userId,
      buyerName: '이재원',
      idempotencyKey: key,
      requestHash: BODY_HASH(body),
      body,
    });

    expect(again.id).toBe(first.id);
    expect(await paymentsOf(userId)).toHaveLength(1);
    expect(await ledgerOf(userId)).toHaveLength(1);
    expect(await balanceOf(userId)).toBe(8000);
  });

  it('같은 키에 다른 본문을 보내면 422 이고 결제가 늘지 않는다', async () => {
    const userId = await createUser(10_000);
    const boothId = await createBooth();
    const code = await createQr(boothId);
    const menuId = await createMenu(boothId, 2000);
    const key = idempotencyKey();

    const body = {
      qrCode: code,
      source: 'print' as const,
      items: [{ menuId, quantity: 1 }],
      clientTotal: 2000,
    };

    await createPayment({
      userId,
      buyerName: '이재원',
      idempotencyKey: key,
      requestHash: BODY_HASH(body),
      body,
    });

    const other = { ...body, clientTotal: 9999 };
    const error = await expectHttpError(
      createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: key,
        requestHash: BODY_HASH(other),
        body: other,
      }),
    );

    expect(error.status).toBe(422);
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(await paymentsOf(userId)).toHaveLength(1);
  });

  it('잔액이 모자라면 409 INSUFFICIENT_CREDIT 이고 결제 · 차감이 없다', async () => {
    const userId = await createUser(1000);
    const boothId = await createBooth();
    const code = await createQr(boothId);
    const menuId = await createMenu(boothId, 2000);

    const body = {
      qrCode: code,
      source: 'print' as const,
      items: [{ menuId, quantity: 1 }],
      clientTotal: 2000,
    };

    const error = await expectHttpError(
      createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe('INSUFFICIENT_CREDIT');
    expect(error.extra).toEqual({ balance: 1000, total: 2000, shortfall: 1000 });
    expect(await paymentsOf(userId)).toHaveLength(0);
    expect(await balanceOf(userId)).toBe(1000);
  });

  it('같은 사용자가 동시에 결제해도 잔액 하나로 줄을 서서, 한 건만 성공한다', async () => {
    const userId = await createUser(5000);
    const boothId = await createBooth();
    const code = await createQr(boothId);
    const menuId = await createMenu(boothId, 4800);

    const body = {
      qrCode: code,
      source: 'print' as const,
      items: [{ menuId, quantity: 1 }],
      clientTotal: 4800,
    };

    const results = await Promise.allSettled([
      createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      }),
      createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      }),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({
      status: 409,
      code: 'INSUFFICIENT_CREDIT',
    });
    expect(await balanceOf(userId)).toBe(200);
    expect(await paymentsOf(userId)).toHaveLength(1);
  });

  it('서로 다른 사용자가 같은 부스에서 동시에 결제해도 결제 번호가 겹치지 않는다', async () => {
    const first = await createUser(10_000);
    const second = await createUser(10_000);
    const boothId = await createBooth();
    const code = await createQr(boothId);
    const menuId = await createMenu(boothId, 1000);

    const body = {
      qrCode: code,
      source: 'print' as const,
      items: [{ menuId, quantity: 1 }],
      clientTotal: 1000,
    };

    const [a, b] = await Promise.all([
      createPayment({
        userId: first,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      }),
      createPayment({
        userId: second,
        buyerName: '박도현',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      }),
    ]);

    expect([a.no, b.no].sort((x, y) => x - y)).toEqual([1, 2]);
  });

  it('품절 · 없는 메뉴면 409 MENU_CHANGED (serverTotal: null)', async () => {
    const userId = await createUser(10_000);
    const boothId = await createBooth();
    const code = await createQr(boothId);
    const menuId = await createMenu(boothId, 2000, { onSale: false });

    const body = {
      qrCode: code,
      source: 'print' as const,
      items: [{ menuId, quantity: 1 }],
      clientTotal: 2000,
    };

    const error = await expectHttpError(
      createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe('MENU_CHANGED');
    expect(error.extra).toEqual({ serverTotal: null, changedMenuIds: [menuId] });
    expect(await paymentsOf(userId)).toHaveLength(0);
    expect(await ledgerOf(userId)).toHaveLength(0);
    expect(await countersOf(boothId)).toHaveLength(0);
  });

  it('앱이 보여 준 합계가 다르면 409 MENU_CHANGED (serverTotal)', async () => {
    const userId = await createUser(10_000);
    const boothId = await createBooth();
    const code = await createQr(boothId);
    const menuId = await createMenu(boothId, 2000);

    const body = {
      qrCode: code,
      source: 'print' as const,
      items: [{ menuId, quantity: 1 }],
      clientTotal: 1500,
    };

    const error = await expectHttpError(
      createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      }),
    );

    expect(error.code).toBe('MENU_CHANGED');
    expect(error.extra).toEqual({ serverTotal: 2000, changedMenuIds: [] });
  });

  it('재발급 전 QR 은 409 QR_INVALID, 설정을 끄면 열린다', async () => {
    const userId = await createUser(10_000);
    const boothId = await createBooth();
    const code = await createQr(boothId, new Date('2026-10-23T04:00:00Z'));
    const menuId = await createMenu(boothId, 1000);

    const body = {
      qrCode: code,
      source: 'print' as const,
      items: [{ menuId, quantity: 1 }],
      clientTotal: 1000,
    };

    const blocked = await expectHttpError(
      createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      }),
    );
    expect(blocked.status).toBe(409);
    expect(blocked.code).toBe('QR_INVALID');

    await getPool().query(
      'UPDATE bazaar_settings SET block_old_qr = FALSE WHERE deleted_at IS NULL',
    );

    const receipt = await createPayment({
      userId,
      buyerName: '이재원',
      idempotencyKey: idempotencyKey(),
      requestHash: BODY_HASH(body),
      body,
    });
    expect(receipt.total).toBe(1000);

    await getPool().query(
      'UPDATE bazaar_settings SET block_old_qr = TRUE WHERE deleted_at IS NULL',
    );
  });

  it('숨김 부스 · 주문 정지 부스는 결제도 QR 조회도 막는다', async () => {
    const userId = await createUser(10_000);

    const hiddenBooth = await createBooth({ hidden: true });
    const hiddenCode = await createQr(hiddenBooth);
    const hiddenMenu = await createMenu(hiddenBooth, 1000);

    const hiddenBody = {
      qrCode: hiddenCode,
      source: 'print' as const,
      items: [{ menuId: hiddenMenu, quantity: 1 }],
      clientTotal: 1000,
    };

    const hidden = await expectHttpError(
      createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(hiddenBody),
        body: hiddenBody,
      }),
    );
    expect(hidden.status).toBe(404);
    expect(hidden.code).toBe('NOT_FOUND');

    const pausedBooth = await createBooth({ orderingPaused: true });
    const pausedCode = await createQr(pausedBooth);
    await createMenu(pausedBooth, 1000);

    const paused = await expectHttpError(getQrPayInfo(pausedCode, 'print', 10_000));
    expect(paused.status).toBe(409);
    expect(paused.code).toBe('ORDERING_PAUSED');
    expect(paused.extra).toMatchObject({ booth: { id: pausedBooth } });
  });

  it('QR 조회는 판매 중인 메뉴만 표시 순서대로 · 내 잔액을 돌려준다', async () => {
    const userId = await createUser(7300, '김서연');
    const boothId = await createBooth();
    const code = await createQr(boothId);
    await createMenu(boothId, 3000, { name: '타코야끼 8알', sortOrder: 1 });
    await createMenu(boothId, 2000, { name: '라무네', sortOrder: 2, onSale: false });
    await createMenu(boothId, 1200, { name: '제로콜라', sortOrder: 3 });
    // 지운 메뉴도 빠져야 해요.
    const removed = await createMenu(boothId, 900, { name: '지난 메뉴', sortOrder: 4 });
    await getPool().execute('UPDATE menus SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [
      removed,
    ]);

    const info = await getQrPayInfo(code, 'board', await balanceOf(userId));

    expect(info).toMatchObject({
      code,
      source: 'board',
      booth: { id: boothId, status: 'open' },
      balance: 7300,
    });
    // 품절(라무네)은 빠지고, 남은 메뉴는 표시 순서 그대로예요.
    expect(info.menus.map((menu) => menu.name)).toEqual(['타코야끼 8알', '제로콜라']);
    expect(info.menus.every((menu) => menu.onSale)).toBe(true);
  });

  it('다른 부스 메뉴 id 로 결제하면 400 이고 결제 · 원장 · 번호가 남지 않는다', async () => {
    const userId = await createUser(10_000);
    const boothId = await createBooth();
    const code = await createQr(boothId);
    const ownMenu = await createMenu(boothId, 1000);

    const otherBooth = await createBooth();
    const otherMenu = await createMenu(otherBooth, 3800);

    const body = {
      qrCode: code,
      source: 'print' as const,
      items: [{ menuId: otherMenu, quantity: 1 }],
      clientTotal: 3800,
    };

    const error = await expectHttpError(
      createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      }),
    );

    expect(error.status).toBe(400);
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(await paymentsOf(userId)).toHaveLength(0);
    expect(await ledgerOf(userId)).toHaveLength(0);
    expect(await balanceOf(userId)).toBe(10_000);
    expect(await countersOf(boothId)).toHaveLength(0);
    expect(await countersOf(otherBooth)).toHaveLength(0);

    // 이 부스 메뉴만 담으면 정상 결제돼요. (400 이 결제를 막아 두지 않는지)
    const receipt = await createPayment({
      userId,
      buyerName: '이재원',
      idempotencyKey: idempotencyKey(),
      requestHash: BODY_HASH({
        ...body,
        items: [{ menuId: ownMenu, quantity: 1 }],
        clientTotal: 1000,
      }),
      body: { ...body, items: [{ menuId: ownMenu, quantity: 1 }], clientTotal: 1000 },
    });
    expect(receipt.no).toBe(1);
  });

  it('daily_payment_no_reset 이 꺼져 있으면 다음 날 첫 번호가 직전 날짜 마지막 번호 + 1 이다', async () => {
    await getPool().query(
      'UPDATE bazaar_settings SET daily_payment_no_reset = FALSE WHERE deleted_at IS NULL',
    );

    try {
      const userId = await createUser(10_000);
      const boothId = await createBooth();
      const code = await createQr(boothId);
      const menuId = await createMenu(boothId, 1000);

      // 어저께 결제 번호를 7까지 썼어요.
      await insert('booth_daily_payment_counters', {
        booth_id: boothId,
        business_date: seoulDate(1),
        last_no: 7,
      });

      const body = {
        qrCode: code,
        source: 'print' as const,
        items: [{ menuId, quantity: 1 }],
        clientTotal: 1000,
      };

      const receipt = await createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      });

      expect(receipt.no).toBe(8);

      const counters = await countersOf(boothId);
      expect(counters.map((counter) => counter.business_date)).toEqual([
        seoulDate(1),
        seoulDate(0),
      ]);
      expect(counters[1].last_no).toBe(8);
    } finally {
      await getPool().query(
        'UPDATE bazaar_settings SET daily_payment_no_reset = TRUE WHERE deleted_at IS NULL',
      );
    }
  });

  it('오래전 번호가 더 커도 직전 날짜의 마지막 번호에서 이어 간다', async () => {
    await getPool().query(
      'UPDATE bazaar_settings SET daily_payment_no_reset = FALSE WHERE deleted_at IS NULL',
    );

    try {
      const userId = await createUser(10_000);
      const boothId = await createBooth();
      const code = await createQr(boothId);
      const menuId = await createMenu(boothId, 1000);

      // 사흘 전 100번까지, 그저께 50번까지 받았고, 어제는 매일 초기화로 7번까지 받았어요.
      // (오래전 번호가 더 커도 오늘 첫 번호는 직전 날짜인 어제의 7 + 1 = 8 이에요)
      for (const [daysAgo, lastNo] of [
        [3, 100],
        [2, 50],
        [1, 7],
      ] as const) {
        await insert('booth_daily_payment_counters', {
          booth_id: boothId,
          business_date: seoulDate(daysAgo),
          last_no: lastNo,
        });
      }

      const body = {
        qrCode: code,
        source: 'print' as const,
        items: [{ menuId, quantity: 1 }],
        clientTotal: 1000,
      };

      const receipt = await createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      });

      expect(receipt.no).toBe(8);
    } finally {
      await getPool().query(
        'UPDATE bazaar_settings SET daily_payment_no_reset = TRUE WHERE deleted_at IS NULL',
      );
    }
  });

  it('초기화를 켰다 끄면 그 직전 날짜의 마지막 번호에서 이어 간다', async () => {
    await getPool().query(
      'UPDATE bazaar_settings SET daily_payment_no_reset = FALSE WHERE deleted_at IS NULL',
    );

    try {
      const userId = await createUser(10_000);
      const boothId = await createBooth();
      const code = await createQr(boothId);
      const menuId = await createMenu(boothId, 1000);

      // 어제까지는 매일 초기화가 켜져 있어서 1번부터 다시 셌고(3번까지), 오늘 끄면 4번부터예요.
      await insert('booth_daily_payment_counters', {
        booth_id: boothId,
        business_date: seoulDate(1),
        last_no: 3,
      });

      const body = {
        qrCode: code,
        source: 'print' as const,
        items: [{ menuId, quantity: 1 }],
        clientTotal: 1000,
      };

      const first = await createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      });
      const second = await createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      });

      expect([first.no, second.no]).toEqual([4, 5]);
    } finally {
      await getPool().query(
        'UPDATE bazaar_settings SET daily_payment_no_reset = TRUE WHERE deleted_at IS NULL',
      );
    }
  });

  it('직전 날짜에 카운터 행이 없어도 그날 결제 번호에서 이어 간다', async () => {
    await getPool().query(
      'UPDATE bazaar_settings SET daily_payment_no_reset = FALSE WHERE deleted_at IS NULL',
    );

    try {
      const userId = await createUser(10_000);
      const boothId = await createBooth();
      const code = await createQr(boothId);
      const menuId = await createMenu(boothId, 1000);

      // 어제 결제 번호 5까지를 결제 행으로만 남겼어요. (카운터 행은 없음)
      await insert('payments', {
        user_id: userId,
        booth_id: boothId,
        source: 'print',
        status: 'completed',
        payment_no: 5,
        total_amount: 1000,
        paid_at: new Date(),
        business_date: seoulDate(1),
        idempotency_key: idempotencyKey(),
        request_hash: 'a'.repeat(64),
      });

      const body = {
        qrCode: code,
        source: 'print' as const,
        items: [{ menuId, quantity: 1 }],
        clientTotal: 1000,
      };

      const receipt = await createPayment({
        userId,
        buyerName: '이재원',
        idempotencyKey: idempotencyKey(),
        requestHash: BODY_HASH(body),
        body,
      });

      expect(receipt.no).toBe(6);
    } finally {
      await getPool().query(
        'UPDATE bazaar_settings SET daily_payment_no_reset = TRUE WHERE deleted_at IS NULL',
      );
    }
  });

  it('다음 날 첫 결제 두 건이 동시에 와도 번호가 이어지고 그날 카운터는 하나다', async () => {
    await getPool().query(
      'UPDATE bazaar_settings SET daily_payment_no_reset = FALSE WHERE deleted_at IS NULL',
    );

    try {
      const first = await createUser(10_000);
      const second = await createUser(10_000);
      const boothId = await createBooth();
      const code = await createQr(boothId);
      const menuId = await createMenu(boothId, 1000);

      await insert('booth_daily_payment_counters', {
        booth_id: boothId,
        business_date: seoulDate(1),
        last_no: 4,
      });

      const body = {
        qrCode: code,
        source: 'print' as const,
        items: [{ menuId, quantity: 1 }],
        clientTotal: 1000,
      };

      const [a, b] = await Promise.all([
        createPayment({
          userId: first,
          buyerName: '이재원',
          idempotencyKey: idempotencyKey(),
          requestHash: BODY_HASH(body),
          body,
        }),
        createPayment({
          userId: second,
          buyerName: '박도현',
          idempotencyKey: idempotencyKey(),
          requestHash: BODY_HASH(body),
          body,
        }),
      ]);

      expect([a.no, b.no].sort((x, y) => x - y)).toEqual([5, 6]);

      const today = (await countersOf(boothId)).filter(
        (counter) => counter.business_date === seoulDate(0),
      );
      expect(today).toHaveLength(1);
      expect(today[0].last_no).toBe(6);
    } finally {
      await getPool().query(
        'UPDATE bazaar_settings SET daily_payment_no_reset = TRUE WHERE deleted_at IS NULL',
      );
    }
  });

  it('결제 시각(paid_at)과 결제일(business_date)이 같은 DB 시각에서 나온다', async () => {
    const userId = await createUser(10_000);
    const boothId = await createBooth();
    const code = await createQr(boothId);
    const menuId = await createMenu(boothId, 1000);

    const body = {
      qrCode: code,
      source: 'print' as const,
      items: [{ menuId, quantity: 1 }],
      clientTotal: 1000,
    };

    const receipt = await createPayment({
      userId,
      buyerName: '이재원',
      idempotencyKey: idempotencyKey(),
      requestHash: BODY_HASH(body),
      body,
    });

    const [rows] = await getPool().execute<
      (RowDataPacket & { paid_at: Date; business_date: string })[]
    >(
      `SELECT paid_at, DATE_FORMAT(business_date, '%Y-%m-%d') AS business_date
       FROM payments
       WHERE id = ?`,
      [receipt.id],
    );

    const paidAt = rows[0].paid_at;

    // 결제 시각은 실제 저장 시각이고, 그 시각의 한국 날짜가 결제일과 같아야 해요.
    expect(Math.abs(Date.now() - paidAt.getTime())).toBeLessThan(5 * 60 * 1000);
    expect(getSeoulDate(paidAt)).toBe(rows[0].business_date);

    const counters = await countersOf(boothId);
    expect(counters.map((counter) => counter.business_date)).toEqual([rows[0].business_date]);
  });

  it('남의 결제는 상세로 볼 수 없다 (404)', async () => {
    const owner = await createUser(10_000);
    const other = await createUser(10_000);
    const boothId = await createBooth();
    const code = await createQr(boothId);
    const menuId = await createMenu(boothId, 1000);

    const body = {
      qrCode: code,
      source: 'print' as const,
      items: [{ menuId, quantity: 1 }],
      clientTotal: 1000,
    };

    const receipt = await createPayment({
      userId: owner,
      buyerName: '이재원',
      idempotencyKey: idempotencyKey(),
      requestHash: BODY_HASH(body),
      body,
    });

    const error = await expectHttpError(getPayment(other, receipt.id));
    expect(error.status).toBe(404);
    expect(error.code).toBe('NOT_FOUND');
  });
});
