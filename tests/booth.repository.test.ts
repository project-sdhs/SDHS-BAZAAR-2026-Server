import { beforeEach, describe, expect, it, vi } from 'vitest';

import { findAll, findFeatured } from '../src/repositories/booth.repository.js';

const database = vi.hoisted(() => ({
  execute: vi.fn(
    (..._args: [string, unknown[]?]): Promise<[Record<string, unknown>[], unknown[]]> =>
      Promise.resolve([[], []]),
  ),
}));

vi.mock('../src/db/pool.js', () => ({
  getPool: () => database,
}));

describe('부스 저장소', () => {
  beforeEach(() => {
    database.execute.mockReset().mockResolvedValue([[], []]);
  });

  it('오늘의 완료 결제 인기도와 필터를 조회하고 DB 행을 API 형식으로 변환한다', async () => {
    const now = new Date('2026-03-02T01:00:00.000Z');

    database.execute.mockResolvedValue([
      [
        {
          id: 12,
          name: '디저트 부스',
          class_id: 4,
          class_grade: 2,
          class_no: 3,
          category: '간식',
          type: 'normal',
          manual_status: 'open',
          ordering_paused: 0,
          open_time_seconds: '09:00:00',
          close_time_seconds: '15:00:00',
          floor_id: 2,
          building_name: '본관',
          floor_level: 1,
          zone_name: '로비',
          floor_label: '본관 1층',
          location_x: 0.25,
          location_y: 0.5,
          open_time: '09:00',
          close_time: '15:00',
          min_price: '1000',
          menu_count: 3,
          image_url: '/uploads/booths/12.webp',
        },
      ],
      [],
    ]);

    const items = await findAll(
      {
        grade: 2,
        type: 'normal',
        status: 'open',
        sort: 'popular',
        q: '100%_!',
      },
      now,
    );

    expect(items[0]).toMatchObject({
      id: 12,
      class: { id: 4, grade: 2, classNo: 3, name: '2학년 3반' },
      location: {
        floorId: 2,
        building: '본관',
        floor: 1,
        zone: '로비',
        label: '본관 1층 로비',
        x: 0.25,
        y: 0.5,
      },
      openTime: '09:00',
      closeTime: '15:00',
      minPrice: 1000,
    });

    const [sql, params] = database.execute.mock.calls[0];
    expect(sql).toContain('b.deleted_at IS NULL');
    expect(sql).toContain('b.hidden = FALSE');
    expect(sql).toContain('m.on_sale = TRUE');
    expect(sql).toContain("status = 'completed'");
    expect(sql).toContain('COALESCE(popularity.payment_count, 0) DESC');
    expect(params).toEqual([
      '2026-03-02',
      2,
      'normal',
      '%100!%!_!!%',
      '%100!%!_!!%',
      '%100!%!_!!%',
      '%100!%!_!!%',
    ]);
    expect(await findAll({ sort: 'grade', status: 'closed' }, now)).toEqual([]);
    const later = new Date('2026-03-02T07:00:00.000Z');
    expect(await findAll({ sort: 'grade', status: 'closed' }, later)).toMatchObject([
      { id: 12, status: 'closed' },
    ]);
  });

  it('추천 목록은 숨김·삭제된 항목과 표시 순서가 없는 특별 부스를 제외한다', async () => {
    await findFeatured();

    const [sql, params] = database.execute.mock.calls[0];
    expect(sql).toContain('b.deleted_at IS NULL');
    expect(sql).toContain('b.hidden = FALSE');
    expect(sql).toContain("b.type = 'special'");
    expect(sql).toContain('b.featured_order IS NOT NULL');
    expect(sql).toContain('ORDER BY b.featured_order, b.id');
    expect(params).toBeUndefined();
  });
});
