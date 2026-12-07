import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  findDetailById,
  findMenus,
  findVisibleBoothId,
} from '../src/repositories/booth-detail.repository.js';

const fakePool = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../src/db/pool.js', () => ({ getPool: () => fakePool }));

const detailRow = {
  id: 23,
  name: '2-3 타코야끼',
  class_id: 8,
  class_grade: 2,
  class_no: 3,
  category: '간식',
  type: 'normal',
  manual_status: 'open',
  ordering_paused: 0,
  description: '신관 2층 복도에서 갓 구운 타코야끼를 팔아요.',
  image_url: '/files/booths/23/cover-8f3a1c.webp',
  open_time: '10:00',
  close_time: '15:00',
  open_time_seconds: '10:00:00',
  close_time_seconds: '15:00:00',
  min_price: '200',
  menu_count: 5,
  floor_id: 12,
  building_name: '신관',
  floor_level: 2,
  zone_name: '복도',
  floor_label: '신관 2층',
  location_x: 0.42,
  location_y: 0.31,
};

const leaderRow = {
  user_id: 1042,
  name: '이재원',
  role: 'class_leader',
  class_name: '2학년 3반',
};
const cashierRow = { user_id: 1045, name: '박도현', role: 'cashier', class_name: null };

/** 운영 시간(10:00~15:00) 안의 시각 (한국 시간 12:00) */
const NOON = new Date('2026-12-07T03:00:00.000Z');

describe('부스 상세 저장소 변환', () => {
  beforeEach(() => {
    fakePool.execute.mockReset();
  });

  it('DB 필드를 응답 모양(camelCase)으로 바꾸고 반 · 위치 · 운영진을 함께 담는다', async () => {
    fakePool.execute
      .mockResolvedValueOnce([[{ ...detailRow }], []])
      .mockResolvedValueOnce([[leaderRow, cashierRow], []]);

    expect(await findDetailById(23, NOON)).toEqual({
      id: 23,
      name: '2-3 타코야끼',
      class: { id: 8, grade: 2, classNo: 3, name: '2학년 3반' },
      category: '간식',
      type: 'normal',
      status: 'open',
      location: {
        floorId: 12,
        building: '신관',
        floor: 2,
        zone: '복도',
        label: '신관 2층 복도',
        x: 0.42,
        y: 0.31,
      },
      openTime: '10:00',
      closeTime: '15:00',
      minPrice: 200,
      menuCount: 5,
      imageUrl: '/files/booths/23/cover-8f3a1c.webp',
      description: '신관 2층 복도에서 갓 구운 타코야끼를 팔아요.',
      staff: [
        { name: '이재원', role: 'class_leader', className: '2학년 3반' },
        { name: '박도현', role: 'cashier', className: null },
      ],
    });
  });

  it('운영 시간 밖이면 manual_status 가 open 이어도 preparing · closed 로 계산한다', async () => {
    // 한국 시간 09:00 — 10:00 에 여는 부스
    fakePool.execute
      .mockResolvedValueOnce([[{ ...detailRow }], []])
      .mockResolvedValueOnce([[], []]);
    expect((await findDetailById(23, new Date('2026-12-07T00:00:00.000Z')))?.status).toBe(
      'preparing',
    );

    // 한국 시간 15:00 이후 — 15:00 에 닫는 부스
    fakePool.execute
      .mockResolvedValueOnce([[{ ...detailRow }], []])
      .mockResolvedValueOnce([[], []]);
    expect((await findDetailById(23, new Date('2026-12-07T07:00:00.000Z')))?.status).toBe('closed');
  });

  it('손으로 준비 중 · 마감한 부스는 운영 시간과 관계없이 그 상태다', async () => {
    fakePool.execute
      .mockResolvedValueOnce([[{ ...detailRow, manual_status: 'preparing' }], []])
      .mockResolvedValueOnce([[], []]);
    expect((await findDetailById(23, NOON))?.status).toBe('preparing');

    fakePool.execute
      .mockResolvedValueOnce([[{ ...detailRow, manual_status: 'closed' }], []])
      .mockResolvedValueOnce([[], []]);
    expect((await findDetailById(23, NOON))?.status).toBe('closed');
  });

  it('주문 일시 정지여도 운영 시간 안이면 open 이다', async () => {
    fakePool.execute
      .mockResolvedValueOnce([[{ ...detailRow, ordering_paused: 1 }], []])
      .mockResolvedValueOnce([[], []]);

    expect((await findDetailById(23, NOON))?.status).toBe('open');
  });

  it('반이 없는 특별 부스는 class 를 null 로 두고, 캐셔만 운영진으로 담는다', async () => {
    fakePool.execute
      .mockResolvedValueOnce([
        [
          {
            ...detailRow,
            class_id: null,
            class_grade: null,
            class_no: null,
            type: 'special',
            floor_id: null,
            building_name: null,
            floor_level: null,
            zone_name: null,
            floor_label: null,
            location_x: null,
            location_y: null,
            min_price: null,
          },
        ],
        [],
      ])
      .mockResolvedValueOnce([[cashierRow], []]);

    const booth = await findDetailById(41, NOON);

    expect(booth).toMatchObject({ class: null, location: null, type: 'special', minPrice: null });
    expect(booth?.staff).toEqual([{ name: '박도현', role: 'cashier', className: null }]);
  });

  it('구역(zone)이 없으면 위치 이름은 층 이름만 쓴다', async () => {
    fakePool.execute
      .mockResolvedValueOnce([[{ ...detailRow, zone_name: null }], []])
      .mockResolvedValueOnce([[], []]);

    const booth = await findDetailById(23, NOON);

    expect(booth?.location).toMatchObject({ zone: null, label: '신관 2층' });
  });

  it('반장이 캐셔로도 지정돼 있으면 반장 하나만 남긴다', async () => {
    fakePool.execute
      .mockResolvedValueOnce([[{ ...detailRow }], []])
      .mockResolvedValueOnce([
        [cashierRow, leaderRow, { ...leaderRow, role: 'cashier', class_name: null }],
        [],
      ]);

    const booth = await findDetailById(23, NOON);

    expect(booth?.staff).toEqual([
      { name: '이재원', role: 'class_leader', className: '2학년 3반' },
      { name: '박도현', role: 'cashier', className: null },
    ]);
  });

  it('없는 부스면 null 이고 운영진은 조회하지 않는다', async () => {
    fakePool.execute.mockResolvedValueOnce([[], []]);

    expect(await findDetailById(999, NOON)).toBeNull();
    expect(fakePool.execute).toHaveBeenCalledTimes(1);
  });

  it('앱에 공개하는 부스인지 id 로 확인한다', async () => {
    fakePool.execute.mockResolvedValueOnce([[{ id: 23 }], []]);
    expect(await findVisibleBoothId(23)).toBe(23);

    fakePool.execute.mockResolvedValueOnce([[], []]);
    expect(await findVisibleBoothId(999)).toBeNull();
  });
});

describe('부스 메뉴 저장소', () => {
  beforeEach(() => {
    fakePool.execute.mockReset();
  });

  it('메뉴를 응답 모양으로 바꾼다 (가격 숫자 · 판매 상태 boolean)', async () => {
    fakePool.execute.mockResolvedValueOnce([
      [
        {
          id: 301,
          name: '타코야끼 8알',
          description: '소스 3종 중 선택',
          price: '3000',
          on_sale: 1,
          sort_order: 1,
          image_url: '/files/menus/301-4c1d.webp',
        },
        {
          id: 304,
          name: '라무네',
          description: null,
          price: 2000,
          on_sale: 0,
          sort_order: 4,
          image_url: null,
        },
      ],
      [],
    ]);

    expect(await findMenus(23)).toEqual([
      {
        id: 301,
        name: '타코야끼 8알',
        description: '소스 3종 중 선택',
        price: 3000,
        onSale: true,
        sortOrder: 1,
        imageUrl: '/files/menus/301-4c1d.webp',
      },
      {
        id: 304,
        name: '라무네',
        description: null,
        price: 2000,
        onSale: false,
        sortOrder: 4,
        imageUrl: null,
      },
    ]);

    // 필터가 없으면 판매 상태 조건 없이 부스 메뉴만 골라요.
    const [sql, params] = fakePool.execute.mock.calls[0] as [string, number[]];
    expect(sql).not.toContain('on_sale = ?');
    expect(params).toEqual([23]);
  });

  it.each([
    [true, [23, 1]],
    [false, [23, 0]],
  ])('onSale=%s 이면 판매 상태 조건을 넣는다', async (onSale, expectedParams) => {
    fakePool.execute.mockResolvedValueOnce([[], []]);

    await findMenus(23, onSale);

    const [sql, params] = fakePool.execute.mock.calls[0] as [string, number[]];
    expect(sql).toContain('on_sale = ?');
    expect(params).toEqual(expectedParams);
  });
});
