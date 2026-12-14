import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { findAll, findFeatured } from '../../src/repositories/booth.repository.js';

interface ClassRow extends RowDataPacket {
  id: number;
  grade: number;
  class_no: number;
}

afterAll(closePool);

it('특별 부스를 필터링하고, 공백 없이 검색하며, 추천 순서가 없으면 맨 뒤에 표시한다', async () => {
  const pool = getPool();
  const boothIds: number[] = [];
  const marker = `목록${Date.now()}`;
  const [classes] = await pool.query<ClassRow[]>(
    'SELECT id, grade, class_no FROM classes WHERE deleted_at IS NULL ORDER BY id LIMIT 1',
  );
  const { id: classId, grade, class_no: classNo } = classes[0];

  async function insertBooth(
    suffix: string,
    type: 'normal' | 'special',
    order: number | null,
    hidden = false,
    deletedAt: Date | null = null,
  ): Promise<number> {
    const [result] = await pool.execute<ResultSetHeader>(
      `INSERT INTO booths
         (class_id, name, type, featured_order, hidden, deleted_at, open_time, close_time, booth_code)
       VALUES (?, ?, ?, ?, ?, ?, '10:00:00', '15:00:00', ?)`,
      [
        type === 'normal' ? classId : null,
        `${marker} ${suffix}`,
        type,
        order,
        hidden,
        deletedAt,
        '902121',
      ],
    );
    boothIds.push(result.insertId);
    return result.insertId;
  }

  try {
    const unordered = await insertBooth('순서 없음', 'special', null);
    const normal = await insertBooth('타코야끼', 'normal', null);
    const ordered = await insertBooth('순서 있음', 'special', 1);
    await insertBooth('숨김', 'special', 2, true);
    await insertBooth('삭제', 'special', 3, false, new Date());
    await pool.execute(
      'INSERT INTO menus (booth_id, name, price, on_sale, sort_order) VALUES (?, ?, 500, TRUE, 1)',
      [normal, `${marker}크림빵%_!`],
    );

    const query = { sort: 'grade', q: marker } as const;
    expect((await findAll(query)).map(({ id }) => id)).toEqual([normal, ordered, unordered]);
    expect((await findAll({ ...query, special: true })).map(({ id }) => id)).toEqual([
      ordered,
      unordered,
    ]);
    expect((await findAll({ ...query, special: false })).map(({ id }) => id)).toEqual([normal]);

    for (const q of [`${marker}타코야끼`, `${grade}학년${classNo}반`, `${marker}\t크림 빵%_!`]) {
      const matches = await findAll({ sort: 'grade', q });
      expect(matches.filter(({ id }) => boothIds.includes(id)).map(({ id }) => id)).toEqual([
        normal,
      ]);
    }
    const featured = await findFeatured();
    expect(featured.filter(({ id }) => boothIds.includes(id)).map(({ id }) => id)).toEqual([
      ordered,
      unordered,
    ]);
  } finally {
    for (const id of boothIds) {
      await pool.execute('DELETE FROM menus WHERE booth_id = ?', [id]);
      await pool.execute('DELETE FROM booths WHERE id = ?', [id]);
    }
  }
});
