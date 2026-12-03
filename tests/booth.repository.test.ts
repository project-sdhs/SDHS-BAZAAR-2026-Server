import { beforeEach, describe, expect, it, vi } from 'vitest';

import { findAll, findFeatured, findPopularToday } from '../src/repositories/booth.repository.js';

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
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T15:00:00.000Z'));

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

    try {
      const items = await findAll({
        grade: 2,
        type: 'normal',
        status: 'open',
        sort: 'popular',
        q: '100%_!',
      });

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
      expect(sql).toContain('b.manual_status = ?');
      expect(sql).toContain('m.on_sale = TRUE');
      expect(sql).toContain("status = 'completed'");
      expect(sql).toContain('COALESCE(popularity.payment_count, 0) DESC');
      expect(params).toEqual([
        '2026-03-02',
        2,
        'normal',
        'open',
        '%100!%!_!!%',
        '%100!%!_!!%',
        '%100!%!_!!%',
        '%100!%!_!!%',
      ]);
    } finally {
      vi.useRealTimers();
    }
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

  it('오늘 완료된 결제 건수 기준 상위 10개 부스만 조회한다', async () => {
    database.execute.mockResolvedValue([
      [
        {
          booth_id: 23,
          name: '타코야끼',
          location_label: '신관 2층 복도',
          min_price: '200',
          payment_count: '97',
          manual_status: 'open',
          image_url: '/files/booths/23/cover.webp',
        },
      ],
      [],
    ]);

    const popular = await findPopularToday('2026-11-29');

    expect(popular).toEqual([
      {
        boothId: 23,
        name: '타코야끼',
        locationLabel: '신관 2층 복도',
        minPrice: 200,
        paymentCount: 97,
        status: 'open',
        imageUrl: '/files/booths/23/cover.webp',
      },
    ]);

    const [sql, params] = database.execute.mock.calls[0];
    expect(sql).toContain('business_date = ?');
    expect(sql).toContain("status = 'completed'");
    expect(sql).toContain('deleted_at IS NULL');
    expect(sql).toContain('b.hidden = FALSE');
    expect(sql).toContain('ORDER BY popularity.payment_count DESC, b.id');
    expect(sql).toContain('LIMIT 10');
    expect(params).toEqual(['2026-11-29']);
  });
});
