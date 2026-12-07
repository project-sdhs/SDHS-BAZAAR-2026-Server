import { beforeEach, describe, expect, it, vi } from 'vitest';

import { findPopularBooths } from '../src/repositories/booth-popular.repository.js';

const fakePool = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../src/db/pool.js', () => ({ getPool: () => fakePool }));

/** 운영 시간(10:00~15:00) 안의 시각 — 한국 시간 12:00. 상태 계산을 실행 시각과 무관하게 확인해요. */
const NOON = new Date('2026-12-07T03:00:00.000Z');

function row(overrides: Record<string, unknown> = {}) {
  return {
    booth_id: 7,
    name: '3-1 로제떡볶이',
    manual_status: 'open',
    ordering_paused: 0,
    open_time_seconds: '10:00:00',
    close_time_seconds: '15:00:00',
    min_price: '1500',
    image_url: null,
    payment_count: 12,
    floor_label: '본관 1층',
    zone_name: '로비',
    ...overrides,
  };
}

describe('인기 부스 저장소 (운영 상태 계산)', () => {
  beforeEach(() => {
    fakePool.execute.mockReset();
  });

  it('manual_status 가 open 이어도 운영 시작 전이면 preparing 이다', async () => {
    // 한국 시간 09:00 — 10:00 에 여는 부스
    fakePool.execute.mockResolvedValueOnce([
      [row({ open_time_seconds: '10:00:00', close_time_seconds: '15:00:00' })],
      [],
    ]);

    const items = await findPopularBooths('2026-12-07', 10, new Date('2026-12-07T00:00:00.000Z'));

    expect(items[0]?.status).toBe('preparing');
  });

  it('manual_status 가 open 이어도 운영 종료 후면 closed 이다', async () => {
    // 한국 시간 16:00 — 15:00 에 닫는 부스
    fakePool.execute.mockResolvedValueOnce([[row()], []]);

    const items = await findPopularBooths('2026-12-07', 10, new Date('2026-12-07T07:00:00.000Z'));

    expect(items[0]?.status).toBe('closed');
  });

  it('운영 시간 안이고 손으로 마감하지 않았으면 open 이다 (주문 일시 정지 포함)', async () => {
    fakePool.execute.mockResolvedValueOnce([[row({ ordering_paused: 1 })], []]);

    const items = await findPopularBooths('2026-12-07', 10, NOON);

    expect(items[0]?.status).toBe('open');
  });

  it('손으로 준비 중 · 마감한 부스는 운영 시간과 관계없이 그 상태다', async () => {
    fakePool.execute.mockResolvedValueOnce([[row({ manual_status: 'preparing' })], []]);
    expect((await findPopularBooths('2026-12-07', 10, NOON))[0]?.status).toBe('preparing');

    fakePool.execute.mockResolvedValueOnce([[row({ manual_status: 'closed' })], []]);
    expect((await findPopularBooths('2026-12-07', 10, NOON))[0]?.status).toBe('closed');
  });

  it('응답 필드를 그대로 담고 위치 이름은 층 + 구역으로 만든다', async () => {
    fakePool.execute.mockResolvedValueOnce([[row()], []]);

    const items = await findPopularBooths('2026-12-07', 10, NOON);

    expect(items).toEqual([
      {
        boothId: 7,
        name: '3-1 로제떡볶이',
        locationLabel: '본관 1층 로비',
        minPrice: 1500,
        paymentCount: 12,
        status: 'open',
        imageUrl: null,
      },
    ]);
  });
});
