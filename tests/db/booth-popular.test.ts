import type { ResultSetHeader } from 'mysql2';
import type { Pool, PoolConnection } from 'mysql2/promise';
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

import { deleteCache } from '../../src/db/cache.js';
import { closePool, getPool } from '../../src/db/pool.js';
import { connectRedis, disconnectRedis } from '../../src/db/redis.js';
import { findPopularBooths } from '../../src/repositories/booth-popular.repository.js';
import { getSeoulDate } from '../../src/services/bazaar-operation.service.js';
import {
  getPopularBooths,
  popularBoothCacheKey,
} from '../../src/services/booth-popular.service.js';

/**
 * SRV-22: 인기 부스 상위 10 집계 (실제 MySQL · Redis)
 *
 * 모든 행을 트랜잭션 안에서 넣고, 저장소의 실제 SQL을 같은 트랜잭션 연결로 실행한 뒤
 * ROLLBACK 해요. (테스트 DB에 아무것도 남지 않아요)
 * 집계는 캐시를 거치므로 테스트가 끝날 때 오늘 날짜의 인기 부스 캐시도 지워요.
 */

const anyString = expect.any(String) as string;

/** 운영 시간(10:00~15:00) 안의 시각 — 한국 시간 12:00. 상태 계산을 실행 시각과 무관하게 확인해요. */
const NOON = new Date('2026-12-07T03:00:00.000Z');

/** 오늘(한국 날짜) · 어제 */
function addDays(date: string, days: number): string {
  const base = new Date(`${date}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

let sequence = 0;

function unique(prefix: string): string {
  sequence += 1;
  return `${prefix}-${process.pid}-${Date.now()}-${sequence}`;
}

describe('booth-popular.repository (실제 DB)', () => {
  let connection: PoolConnection;
  let executeSpy: MockInstance<Pool['execute']>;
  let businessDate: string;
  let todayKey: string;

  let userId: number;
  let openBoothId: number;
  let preparingBoothId: number;
  let hiddenBoothId: number;
  let deletedBoothId: number;

  beforeAll(async () => {
    await connectRedis();
  });

  beforeEach(async () => {
    businessDate = getSeoulDate(new Date());
    todayKey = popularBoothCacheKey(businessDate);
    await deleteCache(todayKey);

    const pool = getPool();
    connection = await pool.getConnection();
    await connection.beginTransaction();

    // 저장소 · 서비스의 DB 조회를 같은 트랜잭션 연결로 보내요.
    executeSpy = vi.spyOn(pool, 'execute').mockImplementation(connection.execute.bind(connection));

    async function insert(table: string, row: Record<string, unknown>): Promise<number> {
      const columns = Object.keys(row);
      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        Object.values(row),
      );
      return result.insertId;
    }

    const [building] = await connection.query<ResultSetHeader>(
      'INSERT INTO buildings (name) VALUES (?)',
      ['본관'],
    );
    const [floor] = await connection.query<ResultSetHeader>(
      `INSERT INTO floors (building_id, level, label, map_image_url, width_m, height_m)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [building.insertId, 1, '본관 1층', '/files/maps/main-1f.webp', 80, 24],
    );
    const [zone] = await connection.query<ResultSetHeader>(
      'INSERT INTO zones (floor_id, name) VALUES (?, ?)',
      [floor.insertId, '로비'],
    );

    const [user] = await connection.query<ResultSetHeader>(
      'INSERT INTO users (auth_provider, auth_subject, name) VALUES (?, ?, ?)',
      ['google', unique('sub'), '이재원'],
    );
    userId = user.insertId;

    function boothRow(
      name: string,
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> {
      return {
        name,
        open_time: '10:00:00',
        close_time: '15:00:00',
        booth_code: '123456',
        hidden: 0,
        manual_status: 'open',
        min_price: 1000,
        menu_count: 1,
        ...overrides,
      };
    }

    openBoothId = await insert('booths', boothRow('2-3 타코야끼', { min_price: 200 }));
    preparingBoothId = await insert(
      'booths',
      boothRow('3-1 로제떡볶이', { manual_status: 'preparing', min_price: null, image_url: null }),
    );
    hiddenBoothId = await insert('booths', boothRow('숨긴 부스', { hidden: 1 }));
    deletedBoothId = await insert('booths', boothRow('삭제된 부스', { deleted_at: new Date() }));

    // 공개 부스에만 위치를 등록해요. (준비 중 부스는 위치 없음 → locationLabel null)
    await connection.query(
      `INSERT INTO booth_locations (booth_id, floor_id, zone_id, x, y) VALUES (?, ?, ?, ?, ?)`,
      [openBoothId, floor.insertId, zone.insertId, 0.42, 0.31],
    );

    let paymentNo = 0;
    async function payment(
      boothId: number,
      overrides: Record<string, unknown> = {},
    ): Promise<number> {
      paymentNo += 1;
      return insert('payments', {
        user_id: userId,
        booth_id: boothId,
        payment_no: paymentNo,
        total_amount: 1000,
        business_date: businessDate,
        idempotency_key: unique('k').padEnd(36, '0').slice(0, 36),
        request_hash: 'a'.repeat(64),
        status: 'completed',
        ...overrides,
      });
    }

    // 공개 부스 1: 오늘 완료 결제 3건
    await payment(openBoothId);
    await payment(openBoothId);
    await payment(openBoothId);
    // 공개 부스 2: 오늘 완료 결제 1건
    await payment(preparingBoothId);
    // 숨김 · 삭제 부스는 결제가 더 많아도 순위에 없어야 해요.
    for (let i = 0; i < 5; i += 1) {
      await payment(hiddenBoothId);
    }
    for (let i = 0; i < 3; i += 1) {
      await payment(deletedBoothId);
    }
    // 빠져야 하는 결제: 환불 · 어제 · 삭제된 결제
    await payment(openBoothId, { status: 'refunded' });
    await payment(openBoothId, { business_date: addDays(businessDate, -1) });
    await payment(openBoothId, { deleted_at: new Date() });
  });

  afterEach(async () => {
    executeSpy.mockRestore();
    try {
      await connection.rollback();
    } finally {
      connection.release();
      await deleteCache(todayKey);
    }
  });

  afterAll(async () => {
    await disconnectRedis();
    await closePool();
  });

  it('오늘 완료 결제 수가 많은 공개 부스부터 돌려준다', async () => {
    const items = await findPopularBooths(businessDate, 10, NOON);

    expect(items).toEqual([
      {
        boothId: openBoothId,
        name: '2-3 타코야끼',
        locationLabel: '본관 1층 로비',
        minPrice: 200,
        paymentCount: 3,
        status: 'open',
        imageUrl: null,
      },
      {
        boothId: preparingBoothId,
        name: '3-1 로제떡볶이',
        locationLabel: null,
        minPrice: null,
        paymentCount: 1,
        status: 'preparing',
        imageUrl: null,
      },
    ]);
  });

  it('숨김 · 삭제된 부스는 결제가 많아도 순위에서 뺀다', async () => {
    const items = await findPopularBooths(businessDate, 10, NOON);

    const boothIds = items.map((item) => item.boothId);

    expect(boothIds).not.toContain(hiddenBoothId);
    expect(boothIds).not.toContain(deletedBoothId);
    expect(boothIds).toHaveLength(2);
  });

  it('운영 시간 밖이면 manual_status 가 open 이어도 preparing 이다', async () => {
    // 기준 시각은 12:00 — 13:00 에 여는 부스로 바꿔요. (손으로 준비 중이 아니어도 운영 전이면 preparing)
    await connection.query(
      "UPDATE booths SET open_time = '13:00:00', close_time = '15:00:00' WHERE id = ?",
      [openBoothId],
    );

    const items = await findPopularBooths(businessDate, 10, NOON);

    expect(items.find((item) => item.boothId === openBoothId)?.status).toBe('preparing');
  });

  it('운영이 끝났으면 manual_status 가 open 이어도 closed 이다', async () => {
    // 기준 시각은 12:00 — 11:00 에 닫는 부스로 바꿔요.
    await connection.query(
      "UPDATE booths SET open_time = '09:00:00', close_time = '11:00:00' WHERE id = ?",
      [openBoothId],
    );

    const items = await findPopularBooths(businessDate, 10, NOON);

    expect(items.find((item) => item.boothId === openBoothId)?.status).toBe('closed');
  });

  it('환불 · 어제 · 삭제된 결제는 세지 않는다', async () => {
    const items = await findPopularBooths(businessDate, 10, NOON);

    expect(items.find((item) => item.boothId === openBoothId)?.paymentCount).toBe(3);
  });

  it('그날 완료 결제가 있는 부스가 없으면 빈 배열이다', async () => {
    const items = await findPopularBooths(addDays(businessDate, -7), 10, NOON);

    expect(items).toEqual([]);
  });

  it('개수만큼만 돌려주고 결제 수가 같으면 부스 id 가 작은 쪽이 앞이다', async () => {
    const extraBoothIds: number[] = [];
    for (let index = 1; index <= 12; index += 1) {
      const [row] = await connection.query<ResultSetHeader>(
        `INSERT INTO booths (name, open_time, close_time, booth_code, hidden)
         VALUES (?, '10:00:00', '15:00:00', '123456', 0)`,
        [`추가 부스 ${index}`],
      );
      extraBoothIds.push(row.insertId);
      await connection.query(
        `INSERT INTO payments
         (user_id, booth_id, payment_no, total_amount, business_date, idempotency_key, request_hash)
         VALUES (?, ?, ?, 1000, ?, ?, ?)`,
        [
          userId,
          row.insertId,
          index,
          businessDate,
          unique('k').padEnd(36, '0').slice(0, 36),
          'a'.repeat(64),
        ],
      );
    }

    const items = await findPopularBooths(businessDate, 10, NOON);

    // 3건인 공개 부스 → 1건인 준비 중 부스 → 결제 1건짜리 추가 부스 8개
    expect(items.map((item) => item.boothId)).toEqual([
      openBoothId,
      preparingBoothId,
      ...extraBoothIds.slice(0, 8),
    ]);
  });
});

describe('getPopularBooths (실제 DB · 60초 캐시)', () => {
  let connection: PoolConnection;
  let executeSpy: MockInstance<Pool['execute']>;
  let businessDate: string;
  let todayKey: string;
  let boothId: number;
  let userId: number;
  let paymentNo: number;

  beforeAll(async () => {
    await connectRedis();
  });

  beforeEach(async () => {
    businessDate = getSeoulDate(new Date());
    todayKey = popularBoothCacheKey(businessDate);
    await deleteCache(todayKey);

    const pool = getPool();
    connection = await pool.getConnection();
    await connection.beginTransaction();
    executeSpy = vi.spyOn(pool, 'execute').mockImplementation(connection.execute.bind(connection));

    const [user] = await connection.query<ResultSetHeader>(
      'INSERT INTO users (auth_provider, auth_subject, name) VALUES (?, ?, ?)',
      ['google', unique('sub'), '테스트 학생'],
    );
    userId = user.insertId;

    const [booth] = await connection.query<ResultSetHeader>(
      `INSERT INTO booths (name, open_time, close_time, booth_code, hidden, min_price)
       VALUES (?, '10:00:00', '15:00:00', '123456', 0, 1500)`,
      ['인기 테스트 부스'],
    );
    boothId = booth.insertId;
    paymentNo = 0;

    await addPayment();
  });

  async function addPayment(): Promise<void> {
    paymentNo += 1;
    await connection.query(
      `INSERT INTO payments
       (user_id, booth_id, payment_no, total_amount, business_date, idempotency_key, request_hash)
       VALUES (?, ?, ?, 1000, ?, ?, ?)`,
      [
        userId,
        boothId,
        paymentNo,
        businessDate,
        unique('k').padEnd(36, '0').slice(0, 36),
        'a'.repeat(64),
      ],
    );
  }

  afterEach(async () => {
    executeSpy.mockRestore();
    try {
      await connection.rollback();
    } finally {
      connection.release();
      await deleteCache(todayKey);
    }
  });

  afterAll(async () => {
    await disconnectRedis();
    await closePool();
  });

  it('1위부터 순위를 매기고 기준 시각을 함께 돌려준다', async () => {
    const result = await getPopularBooths();

    expect(result.baseTime).toEqual(anyString);
    expect(Date.parse(result.baseTime)).not.toBeNaN();
    expect(result.items).toEqual([
      {
        rank: 1,
        boothId,
        name: '인기 테스트 부스',
        locationLabel: null,
        minPrice: 1500,
        paymentCount: 1,
        status: 'preparing',
        imageUrl: null,
      },
    ]);
  });

  it('60초 캐시 동안은 결제가 늘어도 같은 집계와 기준 시각을 돌려준다', async () => {
    const first = await getPopularBooths();
    await addPayment();
    const second = await getPopularBooths();

    expect(second).toEqual(first);
    expect(second.items[0]?.paymentCount).toBe(1);

    // 캐시를 지우면 새로 집계해서 늘어난 결제를 반영해요.
    await deleteCache(todayKey);
    const third = await getPopularBooths();

    expect(third.items[0]?.paymentCount).toBe(2);
    expect(third.items[0]?.rank).toBe(1);
  });
});
