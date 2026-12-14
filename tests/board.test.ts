import { once } from 'node:events';
import { get, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { checkRateLimit } from '../src/db/rate-limit.js';
import { sseHub } from '../src/middlewares/sse.js';
import type { BoardMe } from '../src/models/board.model.js';
import type { BoothMenu, BoothSummary } from '../src/models/booth-detail.model.js';
import { hashBoardToken } from '../src/services/board-device.service.js';

// CI 에는 MySQL · Redis 가 없어서 저장소 · 트랜잭션 · 요청 횟수 제한을 가짜로 바꿔요.
const fakeBoard = vi.hoisted(() => ({
  findBoothIdByCode: vi.fn(),
  findBoothSummary: vi.fn(),
  findActiveQr: vi.fn(),
  findPopularMenus: vi.fn(),
}));
const fakeBoardDevice = vi.hoisted(() => ({
  findByTokenHash: vi.fn(),
  touchLastSeen: vi.fn(),
  lockBooth: vi.fn(),
  revokeActiveByBoothId: vi.fn(),
  insertDevice: vi.fn(),
}));
const fakeBoothDetail = vi.hoisted(() => ({ findMenus: vi.fn() }));
const fakeTransaction = vi.hoisted(() => ({ withTransaction: vi.fn() }));

vi.mock('../src/repositories/board.repository.js', () => fakeBoard);
vi.mock('../src/repositories/board-device.repository.js', () => fakeBoardDevice);
vi.mock('../src/repositories/booth-detail.repository.js', () => fakeBoothDetail);
vi.mock('../src/db/transaction.js', () => fakeTransaction);
vi.mock('../src/db/rate-limit.js', () => ({ checkRateLimit: vi.fn() }));

const mockedCheckRateLimit = vi.mocked(checkRateLimit);

const app = createApp();

/** 기기 토큰 (base64url 43자) 과 DB 에 저장하는 해시 */
const TOKEN = 'bD9xR2vK7qL0mN4pS8tU1wY5zA3cE6fH9jG2kM7nP0Q';
const TOKEN_HASH = hashBoardToken(TOKEN);

function boothSummary(overrides: Partial<BoothSummary> = {}): BoothSummary {
  return {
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
    menuCount: 2,
    imageUrl: '/files/booths/23/cover-8f3a1c.webp',
    ...overrides,
  };
}

function menu(overrides: Partial<BoothMenu> = {}): BoothMenu {
  return {
    id: 301,
    name: '타코야끼 8알',
    description: '소스 3종 중 선택',
    price: 3000,
    onSale: true,
    sortOrder: 1,
    imageUrl: '/files/menus/301-4c1d.webp',
    ...overrides,
  };
}

/** 응답 본문 (supertest body 는 any 라서 타입을 붙여 읽어요) */
function body<T>(res: request.Response): T {
  return res.body as T;
}

interface ErrorBody {
  code: string;
  fields?: Record<string, string>;
}

describe('POST /boards/connect — 메뉴판 기기 연결', () => {
  beforeEach(() => {
    vi.resetAllMocks();

    mockedCheckRateLimit.mockResolvedValue({
      allowed: true,
      count: 1,
      remaining: 4,
      retryAfterSeconds: 0,
    });
    fakeBoard.findBoothIdByCode.mockResolvedValue(23);
    fakeBoardDevice.lockBooth.mockResolvedValue(true);
    fakeBoardDevice.revokeActiveByBoothId.mockResolvedValue([]);
    fakeBoardDevice.insertDevice.mockResolvedValue(8);
    // 트랜잭션은 넘겨받은 함수를 그대로 실행해요. (실제 커밋 · 롤백 없이 연결 흐름만 확인)
    fakeTransaction.withTransaction.mockImplementation(
      (fn: (connection: unknown) => Promise<unknown>) => fn({}),
    );
  });

  it('부스 코드가 맞으면 기기 토큰(43자)과 부스 id 를 200 으로 돌려준다', async () => {
    const res = await request(app).post('/boards/connect').send({ boothCode: '483920' });

    expect(res.status).toBe(200);
    expect(body<{ token: string; boothId: number }>(res).boothId).toBe(23);
    expect(body<{ token: string }>(res).token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // DB 에는 해시만 저장해요. (SRV-07)
    expect(fakeBoard.findBoothIdByCode).toHaveBeenCalledWith('483920');
    expect(fakeBoardDevice.lockBooth).toHaveBeenCalledWith({}, 23);
    expect(fakeBoardDevice.insertDevice).toHaveBeenCalledWith(
      {},
      23,
      expect.stringMatching(/^[0-9a-f]{64}$/),
    );
  });

  it('같은 부스에 다시 연결하면 새 토큰을 주고 이전 기기를 폐기한다', async () => {
    fakeBoardDevice.revokeActiveByBoothId.mockResolvedValue([7]);

    const first = await request(app).post('/boards/connect').send({ boothCode: '483920' });
    const second = await request(app).post('/boards/connect').send({ boothCode: '483920' });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(body<{ token: string }>(first).token).not.toBe(body<{ token: string }>(second).token);
    expect(fakeBoardDevice.revokeActiveByBoothId).toHaveBeenCalledWith({}, 23);
    expect(fakeBoardDevice.insertDevice).toHaveBeenCalledTimes(2);
  });

  it('부스 코드가 없거나 숫자 6자리가 아니면 400 VALIDATION_FAILED (fields.boothCode)', async () => {
    for (const invalid of [
      {},
      { boothCode: '12345' },
      { boothCode: 'abcdef' },
      { boothCode: 123456 },
    ]) {
      const res = await request(app).post('/boards/connect').send(invalid);

      expect(res.status).toBe(400);
      expect(body<ErrorBody>(res).code).toBe('VALIDATION_FAILED');
      expect(body<ErrorBody>(res).fields).toHaveProperty('boothCode');
    }

    expect(fakeBoard.findBoothIdByCode).not.toHaveBeenCalled();
    expect(mockedCheckRateLimit).not.toHaveBeenCalled();
  });

  it('없는 부스 코드는 404 NOT_FOUND 이고 요청 횟수를 세지 않는다', async () => {
    fakeBoard.findBoothIdByCode.mockResolvedValue(null);

    const res = await request(app).post('/boards/connect').send({ boothCode: '000000' });

    expect(res.status).toBe(404);
    expect(body<ErrorBody>(res).code).toBe('NOT_FOUND');
    // 없는 코드를 마구 넣어도 횟수 제한을 피할 수 없게, 검증을 통과한 코드만 세요.
    expect(mockedCheckRateLimit).not.toHaveBeenCalled();
    expect(fakeBoardDevice.insertDevice).not.toHaveBeenCalled();
  });

  it('요청이 너무 많으면 429 RATE_LIMITED 이고 기기를 만들지 않는다', async () => {
    mockedCheckRateLimit.mockResolvedValue({
      allowed: false,
      count: 6,
      remaining: 0,
      retryAfterSeconds: 600,
    });

    const res = await request(app).post('/boards/connect').send({ boothCode: '483920' });

    expect(res.status).toBe(429);
    expect(body<ErrorBody>(res).code).toBe('RATE_LIMITED');
    expect(res.headers['retry-after']).toBe('600');
    expect(fakeBoardDevice.insertDevice).not.toHaveBeenCalled();
  });
});

describe('GET /boards/me — 메뉴판 정보', () => {
  beforeEach(() => {
    vi.resetAllMocks();

    fakeBoardDevice.findByTokenHash.mockResolvedValue({ id: 8, boothId: 23, revokedAt: null });
    fakeBoard.findBoothSummary.mockResolvedValue(boothSummary());
    fakeBoothDetail.findMenus.mockResolvedValue([menu(), menu({ id: 302, name: '타코야끼 4알' })]);
    fakeBoard.findActiveQr.mockResolvedValue({ code: 'K7Q2M9X4TB', value: 'K7Q2M9X4TB' });
    fakeBoard.findPopularMenus.mockResolvedValue([
      { id: 301, name: '타코야끼 8알', price: 3000, imageUrl: null, soldCount: 12 },
    ]);
  });

  it('기기 토큰이 없으면 401 UNAUTHORIZED', async () => {
    const res = await request(app).get('/boards/me');

    expect(res.status).toBe(401);
    expect(body<ErrorBody>(res).code).toBe('UNAUTHORIZED');
    expect(fakeBoardDevice.findByTokenHash).not.toHaveBeenCalled();
  });

  it('새 기기가 연결돼 폐기된 기기는 401 BOARD_REPLACED', async () => {
    fakeBoardDevice.findByTokenHash.mockResolvedValue({
      id: 8,
      boothId: 23,
      revokedAt: new Date(),
    });

    const res = await request(app).get('/boards/me').set('Authorization', `Board ${TOKEN}`);

    expect(res.status).toBe(401);
    expect(body<ErrorBody>(res).code).toBe('BOARD_REPLACED');
    expect(fakeBoard.findBoothSummary).not.toHaveBeenCalled();
  });

  it('부스 · 메뉴 · 주문 QR · 인기 메뉴를 한 번에 돌려준다', async () => {
    const res = await request(app).get('/boards/me').set('Authorization', `Board ${TOKEN}`);

    expect(res.status).toBe(200);
    // 토큰은 해시로 찾아요. (원문은 DB 에 없어요)
    expect(fakeBoardDevice.findByTokenHash).toHaveBeenCalledWith(TOKEN_HASH);

    const me = body<BoardMe>(res);
    expect(me.booth).toMatchObject({
      id: 23,
      name: '2-3 타코야끼',
      class: { id: 8, grade: 2, classNo: 3, name: '2학년 3반' },
      status: 'open',
      openTime: '10:00',
      closeTime: '15:00',
      menuCount: 2,
    });
    expect(me.menus).toHaveLength(2);
    expect(me.menus[1]).toMatchObject({ id: 302, name: '타코야끼 4알' });
    expect(me.qr).toEqual({ code: 'K7Q2M9X4TB', value: 'K7Q2M9X4TB' });
    expect(me.popularMenus).toEqual([
      { id: 301, name: '타코야끼 8알', price: 3000, imageUrl: null, soldCount: 12 },
    ]);
    expect(fakeBoothDetail.findMenus).toHaveBeenCalledWith(23);
    expect(fakeBoard.findPopularMenus).toHaveBeenCalledWith(
      23,
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      3,
    );
  });

  it('발급된 QR 이 없으면 qr 은 null 이다', async () => {
    fakeBoard.findActiveQr.mockResolvedValue(null);

    const res = await request(app).get('/boards/me').set('Authorization', `Board ${TOKEN}`);

    expect(res.status).toBe(200);
    expect(body<BoardMe>(res).qr).toBeNull();
  });

  it('연결한 부스가 지워졌으면 404 NOT_FOUND', async () => {
    fakeBoard.findBoothSummary.mockResolvedValue(null);

    const res = await request(app).get('/boards/me').set('Authorization', `Board ${TOKEN}`);

    expect(res.status).toBe(404);
    expect(body<ErrorBody>(res).code).toBe('NOT_FOUND');
  });
});

describe('GET /boards/me/stream — 메뉴판 실시간 스트림', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = app.listen(0);
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.close();
    await once(server, 'close');
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('기기 토큰이 없으면 401 UNAUTHORIZED', async () => {
    const res = await request(app).get('/boards/me/stream');

    expect(res.status).toBe(401);
    expect(body<ErrorBody>(res).code).toBe('UNAUTHORIZED');
  });

  it('기기 토큰이 맞으면 text/event-stream 을 열고 board:{부스 id} 채널에 붙는다', async () => {
    fakeBoardDevice.findByTokenHash.mockResolvedValue({ id: 8, boothId: 23, revokedAt: null });

    const req = get(`${baseUrl}/boards/me/stream`, {
      headers: { Authorization: `Board ${TOKEN}` },
    });
    const [res] = (await once(req, 'response')) as [IncomingMessage];

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    await once(res, 'data');
    expect(sseHub.connections('board:23')).toBe(1);

    res.destroy();
    await vi.waitFor(() => expect(sseHub.connections('board:23')).toBe(0));
  });
});
