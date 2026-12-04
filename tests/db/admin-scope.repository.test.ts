import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import {
  findBoothIdsByAdminId,
  findClassIdsByAdminId,
} from '../../src/repositories/admin-scope.repository.js';

interface IdRow extends RowDataPacket {
  id: number;
}

describe('admin-scope repository (DB)', () => {
  afterAll(async () => {
    await closePool();
  });

  it('담당 부스 · 담당 반을 찾고, 취소된 지정 · 삭제된 부스 · 반은 뺀다', async () => {
    const pool = getPool();
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const boothIds: number[] = [];
    const seededClassIds: number[] = [];
    const createdClassIds: number[] = [];
    let adminId: number | null = null;

    try {
      // 012 마이그레이션이 넣어 둔 반 2개 (부족하면 하나 더 만들어요)
      const [seeded] = await pool.query<IdRow[]>('SELECT id FROM classes ORDER BY id LIMIT 2');
      seededClassIds.push(...seeded.map((row) => row.id));
      while (seededClassIds.length + createdClassIds.length < 2) {
        const [created] = await pool.execute<ResultSetHeader>(
          'INSERT INTO classes (grade, class_no) VALUES (?, ?)',
          [1, 90 + createdClassIds.length],
        );
        createdClassIds.push(created.insertId);
      }
      const classIds = [...seededClassIds, ...createdClassIds];

      // 삭제된 반 하나 (담당 반 조회에서 빠져야 해요)
      const [deletedClass] = await pool.execute<ResultSetHeader>(
        'INSERT INTO classes (grade, class_no, deleted_at) VALUES (?, ?, ?)',
        [1, 99, new Date()],
      );
      createdClassIds.push(deletedClass.insertId);

      const [admin] = await pool.execute<ResultSetHeader>(
        'INSERT INTO admin_accounts (email, name, role) VALUES (?, ?, ?)',
        [`scope-${unique}@example.com`, '범위 테스트', 'class_leader'],
      );
      adminId = admin.insertId;

      // 부스 2개: 하나는 살아 있고, 하나는 삭제
      for (const deleted of [false, true]) {
        const [booth] = await pool.execute<ResultSetHeader>(
          `INSERT INTO booths (class_id, name, open_time, close_time, booth_code, deleted_at)
           VALUES (?, ?, '10:00:00', '15:00:00', ?, ?)`,
          [
            classIds[0],
            `관리 범위 테스트 ${deleted ? '삭제' : '운영'}`,
            String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0'),
            deleted ? new Date() : null,
          ],
        );
        boothIds.push(booth.insertId);
      }
      const [liveBoothId, deletedBoothId] = boothIds;

      // 담당 부스 지정: 유효 · 취소됨 · 삭제된 부스
      await pool.execute(
        `INSERT INTO admin_account_booths (admin_id, booth_id, deleted_at)
         VALUES (?, ?, NULL), (?, ?, CURRENT_TIMESTAMP(3)), (?, ?, NULL)`,
        [adminId, liveBoothId, adminId, liveBoothId, adminId, deletedBoothId],
      );

      // 담당 반 지정: 유효 · 취소됨 · 삭제된 반
      await pool.execute(
        `INSERT INTO admin_account_classes (admin_id, class_id, deleted_at)
         VALUES (?, ?, NULL), (?, ?, CURRENT_TIMESTAMP(3)), (?, ?, NULL)`,
        [adminId, classIds[1], adminId, classIds[1], adminId, deletedClass.insertId],
      );

      expect(await findBoothIdsByAdminId(adminId)).toEqual([liveBoothId]);
      expect(await findClassIdsByAdminId(adminId)).toEqual([classIds[1]]);
    } finally {
      if (adminId !== null) {
        await pool.execute('DELETE FROM admin_account_booths WHERE admin_id = ?', [adminId]);
        await pool.execute('DELETE FROM admin_account_classes WHERE admin_id = ?', [adminId]);
        await pool.execute('DELETE FROM admin_accounts WHERE id = ?', [adminId]);
      }
      for (const boothId of boothIds) {
        await pool.execute('DELETE FROM booths WHERE id = ?', [boothId]);
      }
      for (const classId of createdClassIds) {
        await pool.execute('DELETE FROM classes WHERE id = ?', [classId]);
      }
    }
  });

  it('담당 지정이 없으면 빈 배열을 돌려준다', async () => {
    expect(await findBoothIdsByAdminId(Number.MAX_SAFE_INTEGER)).toEqual([]);
    expect(await findClassIdsByAdminId(Number.MAX_SAFE_INTEGER)).toEqual([]);
  });
});
