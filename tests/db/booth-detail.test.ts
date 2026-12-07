import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import {
  findDetailById,
  findMenus,
  findVisibleBoothId,
} from '../../src/repositories/booth-detail.repository.js';

interface IdRow extends RowDataPacket {
  id: number;
}

interface ClassRow extends IdRow {
  grade: number;
  class_no: number;
}

/** 운영 시간(10:00~15:00) 안의 시각 — 한국 시간 12:00. 상태 계산을 실행 시각과 무관하게 확인해요. */
const NOON = new Date('2026-12-07T03:00:00.000Z');

describe('부스 상세 · 메뉴 저장소 (DB)', () => {
  afterAll(async () => {
    await closePool();
  });

  it('공개 부스의 상세 · 운영진 · 메뉴를 찾고, 숨김 · 삭제 부스는 빼고, 판매 중 필터를 적용한다', async () => {
    const pool = getPool();
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let boothId: number | null = null;
    let leaderUserId: number | null = null;
    let cashierUserId: number | null = null;
    let schoolMemberId: number | null = null;

    try {
      const [classes] = await pool.query<ClassRow[]>(
        'SELECT id, grade, class_no FROM classes ORDER BY id LIMIT 1',
      );
      const { id: classId, grade, class_no: classNo } = classes[0];

      // 반장: 반(school_members.is_class_leader) → 앱 회원(users)
      const [member] = await pool.execute<ResultSetHeader>(
        `INSERT INTO school_members (email, name, member_type, class_id, is_class_leader, source)
         VALUES (?, '상세 반장', 'student', ?, TRUE, 'manual')`,
        [`detail-leader-${unique}@sdh.hs.kr`, classId],
      );
      schoolMemberId = member.insertId;

      const [leader] = await pool.execute<ResultSetHeader>(
        `INSERT INTO users (auth_provider, auth_subject, name, school_member_id)
         VALUES ('google', ?, '상세 반장', ?)`,
        [`detail-leader-${unique}`, schoolMemberId],
      );
      leaderUserId = leader.insertId;

      const [cashier] = await pool.execute<ResultSetHeader>(
        `INSERT INTO users (auth_provider, auth_subject, name)
         VALUES ('google', ?, '상세 캐셔')`,
        [`detail-cashier-${unique}`],
      );
      cashierUserId = cashier.insertId;

      const [booth] = await pool.execute<ResultSetHeader>(
        `INSERT INTO booths
           (class_id, name, category, manual_status, hidden, open_time, close_time,
            description, booth_code, min_price, menu_count)
         VALUES (?, '상세 테스트 부스', '간식', 'open', FALSE, '10:00:00', '15:00:00',
                 '상세 테스트 소개', ?, 1800, 2)`,
        [classId, String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')],
      );
      boothId = booth.insertId;

      // 반장을 캐셔로도 지정해 둬요. (운영진에는 반장 하나만 남아야 해요)
      await pool.execute(
        `INSERT INTO booth_cashiers (booth_id, user_id)
         VALUES (?, ?), (?, ?)`,
        [boothId, cashierUserId, boothId, leaderUserId],
      );

      await pool.execute(
        `INSERT INTO menus (booth_id, name, description, price, on_sale, sort_order, deleted_at)
         VALUES (?, '상세 메뉴 8알', '소스 3종', 3000, TRUE, 1, NULL),
                (?, '상세 메뉴 품절', NULL, 1800, FALSE, 2, NULL),
                (?, '상세 메뉴 삭제', NULL, 1000, TRUE, 3, CURRENT_TIMESTAMP(3))`,
        [boothId, boothId, boothId],
      );

      const detail = await findDetailById(boothId, NOON);
      expect(detail).toMatchObject({
        id: boothId,
        name: '상세 테스트 부스',
        class: { id: classId, grade, classNo, name: `${grade}학년 ${classNo}반` },
        category: '간식',
        type: 'normal',
        // 운영 시간(10:00~15:00) 안이라 open 이에요.
        status: 'open',
        location: null,
        openTime: '10:00',
        closeTime: '15:00',
        minPrice: 1800,
        menuCount: 2,
        imageUrl: null,
        description: '상세 테스트 소개',
      });
      expect(detail?.staff).toEqual([
        // 반장은 부스의 반, 반이 없는 캐셔는 null 이에요.
        { name: '상세 반장', role: 'class_leader', className: `${grade}학년 ${classNo}반` },
        { name: '상세 캐셔', role: 'cashier', className: null },
      ]);

      // 운영 시작 전이면 manual_status 가 open 이어도 preparing 이에요. (기준 시각 12:00)
      await pool.execute("UPDATE booths SET open_time = '13:00:00' WHERE id = ?", [boothId]);
      expect((await findDetailById(boothId, NOON))?.status).toBe('preparing');

      // 손으로 마감하면 운영 시간과 관계없이 closed 예요.
      await pool.execute(
        "UPDATE booths SET manual_status = 'closed', open_time = '10:00:00' WHERE id = ?",
        [boothId],
      );
      expect((await findDetailById(boothId, NOON))?.status).toBe('closed');
      await pool.execute("UPDATE booths SET manual_status = 'open' WHERE id = ?", [boothId]);

      expect(await findVisibleBoothId(boothId)).toBe(boothId);

      const [menuRows] = await pool.query<IdRow[]>(
        `SELECT id
         FROM menus
         WHERE booth_id = ?
           AND deleted_at IS NULL
         ORDER BY sort_order`,
        [boothId],
      );
      const [firstMenuId, secondMenuId] = menuRows.map((row) => row.id);

      // 표시 순서(sort_order) 순서로, 삭제된 메뉴는 빼고 돌려줘요.
      expect(await findMenus(boothId)).toEqual([
        {
          id: firstMenuId,
          name: '상세 메뉴 8알',
          description: '소스 3종',
          price: 3000,
          onSale: true,
          sortOrder: 1,
          imageUrl: null,
        },
        {
          id: secondMenuId,
          name: '상세 메뉴 품절',
          description: null,
          price: 1800,
          onSale: false,
          sortOrder: 2,
          imageUrl: null,
        },
      ]);

      expect((await findMenus(boothId, true)).map((menu) => menu.name)).toEqual(['상세 메뉴 8알']);
      expect((await findMenus(boothId, false)).map((menu) => menu.name)).toEqual([
        '상세 메뉴 품절',
      ]);

      // 숨긴 부스는 상세 · 메뉴 모두 공개하지 않아요.
      await pool.execute('UPDATE booths SET hidden = TRUE WHERE id = ?', [boothId]);
      expect(await findDetailById(boothId, NOON)).toBeNull();
      expect(await findVisibleBoothId(boothId)).toBeNull();

      // 삭제한 부스도 마찬가지예요.
      await pool.execute(
        'UPDATE booths SET hidden = FALSE, deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?',
        [boothId],
      );
      expect(await findDetailById(boothId, NOON)).toBeNull();
      expect(await findVisibleBoothId(boothId)).toBeNull();

      // 없는 부스
      expect(await findDetailById(999999, NOON)).toBeNull();
      expect(await findMenus(999999)).toEqual([]);
    } finally {
      if (boothId !== null) {
        await pool.execute('DELETE FROM menus WHERE booth_id = ?', [boothId]);
        await pool.execute('DELETE FROM booth_cashiers WHERE booth_id = ?', [boothId]);
        await pool.execute('DELETE FROM booths WHERE id = ?', [boothId]);
      }
      if (leaderUserId !== null) {
        await pool.execute('DELETE FROM users WHERE id = ?', [leaderUserId]);
      }
      if (cashierUserId !== null) {
        await pool.execute('DELETE FROM users WHERE id = ?', [cashierUserId]);
      }
      if (schoolMemberId !== null) {
        await pool.execute('DELETE FROM school_members WHERE id = ?', [schoolMemberId]);
      }
    }
  });
});
