import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { Pool, PoolConnection } from 'mysql2/promise';
import request from 'supertest';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

import { createApp } from '../../src/app.js';
import { closePool, getPool } from '../../src/db/pool.js';
import { connectRedis, disconnectRedis } from '../../src/db/redis.js';
import type { BoardConnectResult, BoardMe } from '../../src/models/board.model.js';
import { findBoothIdByCode, findBoothSummary } from '../../src/repositories/board.repository.js';
import { getBoardMe } from '../../src/services/board.service.js';

/**
 * SRV-32: 메뉴판 (실제 MySQL · Redis)
 *
 * 1) 저장소 · 서비스는 트랜잭션 안에서 넣은 행으로 확인하고 ROLLBACK 해요. (테스트 DB 에 남지 않아요)
 * 2) 연결 API 는 한 트랜잭션에서 부스 행을 잠그고 이전 기기를 폐기하므로, 실제 커밋으로 확인하고
 *    만든 행을 마지막에 지워요.
 */

/** 운영 시간(10:00~15:00) 안의 시각 — 한국 시간 12:00. 상태 계산을 실행 시각과 무관하게 확인해요. */
const NOON = new Date('2026-12-07T03:00:00.000Z');
/** NOON 의 한국 날짜 (payments.business_date 와 같은 기준) */
const BUSINESS_DATE = '2026-12-07';

let sequence = 0;

function unique(prefix: string): string {
  sequence += 1;
  return `${prefix}-${process.pid}-${Date.now()}-${sequence}`;
}

/** 숫자 6자리 부스 코드 (테스트끼리 겹치지 않게) */
function uniqueBoothCode(): string {
  sequence += 1;
  return String(100000 + ((Date.now() + sequence) % 900000)).slice(0, 6);
}

interface IdRow extends RowDataPacket {
  id: number;
}

describe('board.repository · board.service (실제 DB)', () => {
  let connection: PoolConnection;
  let executeSpy: MockInstance<Pool['execute']>;
  let classId: number;
  let boothId: number;
  let deletedBoothId: number;
  let menuId: number;
  let otherMenuId: number;

  beforeEach(async () => {
    const pool = getPool();
    connection = await pool.getConnection();
    await connection.beginTransaction();
    executeSpy = vi.spyOn(pool, 'execute').mockImplementation(connection.execute.bind(connection));

    async function insert(table: string, row: Record<string, unknown>): Promise<number> {
      const columns = Object.keys(row);
      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        Object.values(row),
      );
      return result.insertId;
    }

    const [classes] = await connection.query<IdRow[]>('SELECT id FROM classes ORDER BY id LIMIT 1');
    classId = classes[0].id;

    const [user] = await connection.query<ResultSetHeader>(
      'INSERT INTO users (auth_provider, auth_subject, name) VALUES (?, ?, ?)',
      ['google', unique('sub'), '메뉴판 손님'],
    );

    // 메뉴판은 부스를 열기 전에 먼저 설치하므로 숨김 부스도 연결 · 조회할 수 있어야 해요.
    boothId = await insert('booths', {
      class_id: classId,
      name: '2-3 타코야끼',
      category: '간식',
      manual_status: 'open',
      hidden: 1,
      open_time: '10:00:00',
      close_time: '15:00:00',
      booth_code: uniqueBoothCode(),
      min_price: 1800,
      menu_count: 2,
    });
    deletedBoothId = await insert('booths', {
      name: '삭제된 부스',
      open_time: '10:00:00',
      close_time: '15:00:00',
      booth_code: uniqueBoothCode(),
      deleted_at: new Date(),
    });

    menuId = await insert('menus', {
      booth_id: boothId,
      name: '타코야끼 8알',
      description: '소스 3종',
      price: 3000,
      on_sale: 1,
      sort_order: 1,
    });
    otherMenuId = await insert('menus', {
      booth_id: boothId,
      name: '타코야끼 4알',
      price: 1800,
      on_sale: 0,
      sort_order: 2,
    });

    // 이전 QR 은 무효화됐고, 지금 쓰는 QR 은 나중에 발급된 것이에요.
    await insert('booth_qr_codes', {
      booth_id: boothId,
      code: 'OLDQR12345',
      deactivated_at: new Date(),
    });
    await insert('booth_qr_codes', { booth_id: boothId, code: 'K7Q2M9X4TB' });

    let paymentNo = 0;
    async function payment(
      quantity: number,
      menuIdForItem: number,
      overrides: Record<string, unknown> = {},
    ) {
      paymentNo += 1;
      const paymentId = await insert('payments', {
        user_id: user.insertId,
        booth_id: boothId,
        payment_no: paymentNo,
        total_amount: 3000 * quantity,
        business_date: BUSINESS_DATE,
        idempotency_key: unique('k').padEnd(36, '0').slice(0, 36),
        request_hash: 'a'.repeat(64),
        status: 'completed',
        ...overrides,
      });
      await insert('payment_items', {
        payment_id: paymentId,
        menu_id: menuIdForItem,
        line_no: 1,
        menu_name: '메뉴',
        unit_price: 3000,
        quantity,
        amount: 3000 * quantity,
      });
      return paymentId;
    }

    // 오늘 완료 결제: 8알 3개, 4알 1개
    await payment(3, menuId);
    await payment(1, otherMenuId);
    // 빠져야 하는 결제: 환불 · 어제 · 다른 부스 · 지운 결제
    await payment(9, otherMenuId, { status: 'refunded' });
    await payment(9, otherMenuId, { business_date: '2026-12-06' });
    await payment(9, otherMenuId, { deleted_at: new Date() });
  });

  afterEach(async () => {
    executeSpy.mockRestore();
    await connection.rollback();
    connection.release();
  });

  afterAll(async () => {
    await closePool();
  });

  it('부스 코드로 부스 id 를 찾고, 지운 부스는 찾지 않는다', async () => {
    const [rows] = await connection.query<RowDataPacket[]>(
      'SELECT booth_code FROM booths WHERE id = ?',
      [boothId],
    );
    const code = String(rows[0].booth_code);

    expect(await findBoothIdByCode(code)).toBe(boothId);

    const [deletedRows] = await connection.query<RowDataPacket[]>(
      'SELECT booth_code FROM booths WHERE id = ?',
      [deletedBoothId],
    );
    expect(await findBoothIdByCode(String(deletedRows[0].booth_code))).toBeNull();
    expect(await findBoothIdByCode('000000')).toBeNull();
  });

  it('숨김 부스도 메뉴판에는 부스 요약을 돌려준다', async () => {
    expect(await findBoothSummary(boothId, NOON)).toMatchObject({
      id: boothId,
      name: '2-3 타코야끼',
      class: { id: classId },
      status: 'open',
      openTime: '10:00',
      closeTime: '15:00',
      minPrice: 1800,
      menuCount: 2,
    });
    expect(await findBoothSummary(999_999_999, NOON)).toBeNull();
  });

  it('메뉴판 정보: 판매 중지 메뉴 · 운영 상태 · 지금 쓰는 QR · 오늘 인기 메뉴 id 를 함께 돌려준다', async () => {
    const me = await getBoardMe(boothId, {
      now: NOON,
      requestOrigin: 'https://bazaar.sdh.hs.kr',
    });

    expect(me.booth.id).toBe(boothId);
    expect(me.menus.map((item) => [item.id, item.onSale])).toEqual([
      [menuId, true],
      [otherMenuId, false],
    ]);

    // 운영 상태 (SRV-13) — 정지하지 않았고, 마감은 오늘(한국 날짜) 15:00 이에요.
    expect(me.orderingPaused).toBe(false);
    expect(me.pausedAt).toBeNull();
    // 오늘(한국 12-07) 15:00 마감은 UTC 06:00 이에요.
    expect(me.closesAt).toBe('2026-12-07T06:00:00.000Z');

    // 무효화된 이전 QR 이 아니라 지금 쓰는 QR 로 만든 주문 QR 값이에요. (src=board)
    expect(me.orderQrValue).toBe('https://bazaar.sdh.hs.kr/q/K7Q2M9X4TB?src=board');

    // 오늘 완료 결제만 세요. (환불 · 어제 · 지운 결제 제외) 8알 3개 > 4알 1개
    expect(me.popularMenuIds).toEqual([menuId, otherMenuId]);
  });

  it('주문을 정지한 부스는 orderingPaused 와 pausedAt 을 돌려준다', async () => {
    const pausedAt = new Date('2026-12-07T03:10:00.000Z');
    await connection.query('UPDATE booths SET ordering_paused = TRUE, paused_at = ? WHERE id = ?', [
      pausedAt,
      boothId,
    ]);

    const me = await getBoardMe(boothId, { now: NOON, requestOrigin: 'https://bazaar.sdh.hs.kr' });

    expect(me.orderingPaused).toBe(true);
    expect(me.pausedAt).toBe(pausedAt.toISOString());
  });

  it('인기 메뉴 id 는 상위 2개까지만 내려준다', async () => {
    // 세 번째 메뉴를 더 팔아 3개를 만든 뒤에도 2개만 나오는지 봐요.
    const [user] = await connection.query<IdRow[]>('SELECT id FROM users ORDER BY id LIMIT 1');
    const thirdMenuId = await connection.query<ResultSetHeader>(
      'INSERT INTO menus (booth_id, name, price, on_sale, sort_order) VALUES (?, ?, 2500, TRUE, 3)',
      [boothId, '타코야끼 12알'],
    );
    const thirdMenu = thirdMenuId[0].insertId;
    const [payment] = await connection.query<ResultSetHeader>(
      `INSERT INTO payments
         (user_id, booth_id, payment_no, total_amount, business_date, idempotency_key, request_hash, status)
       VALUES (?, ?, 900, 2500, ?, ?, ?, 'completed')`,
      [
        user[0].id,
        boothId,
        BUSINESS_DATE,
        unique('k').padEnd(36, '0').slice(0, 36),
        'b'.repeat(64),
      ],
    );
    await connection.query(
      `INSERT INTO payment_items
         (payment_id, menu_id, line_no, menu_name, unit_price, quantity, amount)
       VALUES (?, ?, 1, '타코야끼 12알', 2500, 5, 12500)`,
      [payment.insertId, thirdMenu],
    );

    const me = await getBoardMe(boothId, { now: NOON, requestOrigin: 'https://bazaar.sdh.hs.kr' });

    expect(me.popularMenuIds).toHaveLength(2);
    expect(me.popularMenuIds).toEqual([thirdMenu, menuId]);
  });

  it('연결한 부스가 지워지면 404 NOT_FOUND', async () => {
    await connection.query('UPDATE booths SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [
      boothId,
    ]);

    await expect(
      getBoardMe(boothId, { now: NOON, requestOrigin: 'https://bazaar.sdh.hs.kr' }),
    ).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
  });
});

describe('POST /boards/connect · GET /boards/me (실제 DB · 기기 토큰)', () => {
  const app = createApp();
  let boothCode: string;
  let boothId: number;

  beforeAll(async () => {
    await connectRedis();

    const pool = getPool();
    const [classes] = await pool.query<IdRow[]>('SELECT id FROM classes ORDER BY id LIMIT 1');
    boothCode = uniqueBoothCode();
    const [booth] = await pool.execute<ResultSetHeader>(
      `INSERT INTO booths
         (class_id, name, category, manual_status, hidden, open_time, close_time, booth_code, menu_count)
       VALUES (?, '2-3 타코야끼', '간식', 'open', TRUE, '10:00:00', '15:00:00', ?, 1)`,
      [classes[0].id, boothCode],
    );
    boothId = booth.insertId;
    await pool.execute(
      `INSERT INTO menus (booth_id, name, price, on_sale, sort_order)
       VALUES (?, '타코야끼 8알', 3000, TRUE, 1)`,
      [boothId],
    );
  });

  afterAll(async () => {
    const pool = getPool();
    await pool.execute('DELETE FROM board_devices WHERE booth_id = ?', [boothId]);
    await pool.execute('DELETE FROM booth_qr_codes WHERE booth_id = ?', [boothId]);
    await pool.execute('DELETE FROM menus WHERE booth_id = ?', [boothId]);
    await pool.execute('DELETE FROM booths WHERE id = ?', [boothId]);

    await disconnectRedis();
    await closePool();
  });

  it('부스 코드로 연결하고, 새 기기가 붙으면 이전 기기 토큰이 BOARD_REPLACED 로 막힌다', async () => {
    const first = await request(app).post('/boards/connect').send({ boothCode });
    expect(first.status).toBe(200);
    const firstBody = first.body as BoardConnectResult;
    expect(firstBody.boothId).toBe(boothId);
    expect(firstBody.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // 첫 기기로는 메뉴판 정보를 볼 수 있어요.
    const firstMe = await request(app)
      .get('/boards/me')
      .set('Authorization', `Board ${firstBody.token}`);
    expect(firstMe.status).toBe(200);
    expect((firstMe.body as BoardMe).booth.id).toBe(boothId);

    // 같은 부스에 두 번째 기기가 연결돼요.
    const second = await request(app).post('/boards/connect').send({ boothCode });
    expect(second.status).toBe(200);
    const secondBody = second.body as BoardConnectResult;
    expect(secondBody.token).not.toBe(firstBody.token);

    const oldToken = await request(app)
      .get('/boards/me')
      .set('Authorization', `Board ${firstBody.token}`);
    expect(oldToken.status).toBe(401);
    expect(oldToken.body).toMatchObject({ code: 'BOARD_REPLACED' });

    const newMe = await request(app)
      .get('/boards/me')
      .set('Authorization', `Board ${secondBody.token}`);
    expect(newMe.status).toBe(200);
    expect((newMe.body as BoardMe).menus).toHaveLength(1);

    // DB 에는 토큰 원문이 아니라 해시만 남고, 이전 기기는 폐기 시각이 찍혀요.
    const [rows] = await getPool().execute<RowDataPacket[]>(
      'SELECT token_hash, revoked_at FROM board_devices WHERE booth_id = ? ORDER BY id',
      [boothId],
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].token_hash).not.toBe(firstBody.token);
    expect(rows[0].revoked_at).not.toBeNull();
    expect(rows[1].revoked_at).toBeNull();
  });

  it('활성 QR 이 없으면 그 자리에서 하나 발급하고 orderQrValue 를 채운다', async () => {
    const connected = await request(app).post('/boards/connect').send({ boothCode });
    const token = (connected.body as BoardConnectResult).token;

    // 이 부스의 QR 을 모두 무효화해요. (실제 커밋 — 발급이 새 트랜잭션이라 잠금이 보여야 해요)
    await getPool().execute(
      'UPDATE booth_qr_codes SET deactivated_at = CURRENT_TIMESTAMP(3) WHERE booth_id = ?',
      [boothId],
    );

    const noQr = await request(app).get('/boards/me').set('Authorization', `Board ${token}`);
    expect(noQr.status).toBe(200);

    const me = noQr.body as BoardMe;
    // BoardMe.required — 200 응답의 주문 QR 값은 항상 문자열이에요.
    expect(me.orderQrValue).toMatch(/\/q\/[A-Z0-9]{10}\?src=board$/);

    const [rows] = await getPool().execute<RowDataPacket[]>(
      `SELECT code, issued_by_admin_id
       FROM booth_qr_codes
       WHERE booth_id = ? AND deactivated_at IS NULL AND deleted_at IS NULL`,
      [boothId],
    );
    expect(rows).toHaveLength(1);
    expect(me.orderQrValue).toContain(`/q/${String(rows[0].code)}?`);
    // 서버가 준비한 QR 이라 발급 관리자는 NULL 이에요.
    expect(rows[0].issued_by_admin_id).toBeNull();

    // 다시 조회해도 활성 QR 을 또 만들지 않아요. (요청마다 주소가 달라질 수 있어 QR 코드로 비교)
    const again = await request(app).get('/boards/me').set('Authorization', `Board ${token}`);
    const codeOf = (value: string): string =>
      /\/q\/([A-Z0-9]{10})\?src=board$/.exec(value)?.[1] ?? '';
    expect(codeOf((again.body as BoardMe).orderQrValue)).toBe(codeOf(me.orderQrValue));
  });

  it('없는 부스 코드는 404 NOT_FOUND', async () => {
    const res = await request(app).post('/boards/connect').send({ boothCode: '000000' });

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND' });
  });
});
