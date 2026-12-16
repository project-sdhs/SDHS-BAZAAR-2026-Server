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
  findActiveQrCode: vi.fn(),
  existsQrCodeInHistory: vi.fn(),
  findPopularMenuIds: vi.fn(),
  lockBoothForQr: vi.fn(),
  insertActiveQrCode: vi.fn(),
}));
const fakeBoothOperation = vi.hoisted(() => ({ findBoothOperation: vi.fn() }));
const fakeBoardDevice = vi.hoisted(() => ({
  findByTokenHash: vi.fn(),
  touchLastSeen: vi.fn(),
  lockBooth: vi.fn(),
  revokeActiveByBoothId: vi.fn(),
  insertDevice: vi.fn(),
}));
const fakeBoothDetail = vi.hoisted(() => ({ findMenus: vi.fn() }));
const fakeTransaction = vi.hoisted(() => ({ withTransaction: vi.fn() }));
const fakeSettings = vi.hoisted(() => ({ lockSingleton: vi.fn() }));

vi.mock('../src/repositories/board.repository.js', () => fakeBoard);
vi.mock('../src/repositories/board-device.repository.js', () => fakeBoardDevice);
vi.mock('../src/repositories/booth-detail.repository.js', () => fakeBoothDetail);
vi.mock('../src/repositories/booth-operation.repository.js', () => fakeBoothOperation);
vi.mock('../src/repositories/bazaar-settings.repository.js', () => fakeSettings);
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
  /** 부스 운영 상태 (SRV-13) — 정지 · 마감 시각은 이 값에서 가져와요. */
  function boothOperation(overrides: Record<string, unknown> = {}) {
    return {
      id: 23,
      name: '2-3 타코야끼',
      manualStatus: 'open',
      orderingPaused: false,
      pausedAt: null,
      openTime: '10:00:00',
      closeTime: '15:00:00',
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.resetAllMocks();

    fakeBoardDevice.findByTokenHash.mockResolvedValue({ id: 8, boothId: 23, revokedAt: null });
    fakeBoard.findBoothSummary.mockResolvedValue(boothSummary());
    fakeBoothDetail.findMenus.mockResolvedValue([menu(), menu({ id: 302, name: '타코야끼 4알' })]);
    fakeBoothOperation.findBoothOperation.mockResolvedValue(boothOperation());
    fakeBoard.findActiveQrCode.mockResolvedValue('K7Q2M9X4TB');
    fakeBoard.findPopularMenuIds.mockResolvedValue([301, 302]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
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

  it('부스 · 메뉴 · 운영 상태 · 인기 메뉴 id · 주문 QR 값을 한 번에 돌려준다', async () => {
    vi.stubEnv('ORDER_QR_WEB_ORIGIN', 'https://bazaar.sdh.hs.kr');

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

    // 운영 상태 — 주문 정지 · 정지 시각 · 오늘(한국 날짜) 마감 시각
    expect(me.orderingPaused).toBe(false);
    expect(me.pausedAt).toBeNull();
    // 오늘 마감 시각은 한국 15:00 을 UTC 로 직렬화한 값이에요. (API 4855~4858행)
    expect(me.closesAt).toMatch(/^\d{4}-\d{2}-\d{2}T06:00:00\.000Z$/);
    expect(new Date(me.closesAt).toISOString()).toBe(me.closesAt);

    // 인기 메뉴는 id 배열 (최대 2개) — 이름 · 가격 같은 객체는 내려주지 않아요.
    expect(me.popularMenuIds).toEqual([301, 302]);
    expect(me).not.toHaveProperty('popularMenus');

    // 주문 QR 값은 활성 코드 + 메뉴판 출처(src=board) + 배포한 웹 주소
    expect(me.orderQrValue).toBe('https://bazaar.sdh.hs.kr/q/K7Q2M9X4TB?src=board');
    expect(me).not.toHaveProperty('qr');

    expect(fakeBoothDetail.findMenus).toHaveBeenCalledWith(23);
    expect(fakeBoothOperation.findBoothOperation).toHaveBeenCalledWith(23);
    expect(fakeBoard.findPopularMenuIds).toHaveBeenCalledWith(
      23,
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      2,
    );
  });

  it('주문을 정지한 부스는 orderingPaused 와 pausedAt 을 함께 돌려준다', async () => {
    vi.stubEnv('ORDER_QR_WEB_ORIGIN', 'https://bazaar.sdh.hs.kr');
    fakeBoothOperation.findBoothOperation.mockResolvedValue(
      boothOperation({ orderingPaused: true, pausedAt: '2026-12-07T03:10:00.000Z' }),
    );

    const res = await request(app).get('/boards/me').set('Authorization', `Board ${TOKEN}`);

    expect(res.status).toBe(200);
    expect(body<BoardMe>(res)).toMatchObject({
      orderingPaused: true,
      pausedAt: '2026-12-07T03:10:00.000Z',
    });
  });

  it('배포 웹 주소(ORDER_QR_WEB_ORIGIN)가 없으면 요청이 들어온 주소로 주문 QR 값을 만든다', async () => {
    vi.stubEnv('ORDER_QR_WEB_ORIGIN', '');

    const res = await request(app).get('/boards/me').set('Authorization', `Board ${TOKEN}`);

    expect(res.status).toBe(200);
    // 예시 도메인을 코드에 박지 않고, 들어온 요청의 프로토콜 · 호스트를 써요.
    expect(body<BoardMe>(res).orderQrValue).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/q\/K7Q2M9X4TB\?src=board$/,
    );
  });

  it('활성 QR 이 없으면 그 자리에서 발급해 orderQrValue 를 채운다', async () => {
    vi.stubEnv('ORDER_QR_WEB_ORIGIN', 'https://bazaar.sdh.hs.kr');
    // 첫 조회에는 활성 QR 이 없고, 발급한 뒤 다시 읽으면 새 코드가 있어요.
    fakeBoard.findActiveQrCode.mockResolvedValue(null);
    fakeBoard.lockBoothForQr.mockResolvedValue(true);
    fakeBoard.existsQrCodeInHistory.mockResolvedValue(false);
    fakeBoard.insertActiveQrCode.mockResolvedValue(undefined);
    fakeSettings.lockSingleton.mockResolvedValue(undefined);
    // 발급은 한 트랜잭션 안에서 해요. (가짜 트랜잭션은 넘겨받은 함수를 그대로 실행)
    fakeTransaction.withTransaction.mockImplementation(
      (fn: (connection: unknown) => Promise<unknown>) => fn({}),
    );

    const res = await request(app).get('/boards/me').set('Authorization', `Board ${TOKEN}`);

    expect(res.status).toBe(200);
    // BoardMe.required — 200 응답의 주문 QR 값은 항상 문자열이에요.
    // ERD 규칙 28 — 설정 행 → 부스 행 순서로 잠그고, 발급 이력과 대조한 뒤 저장해요.
    expect(fakeSettings.lockSingleton).toHaveBeenCalledWith({});
    expect(fakeBoard.lockBoothForQr).toHaveBeenCalledWith({}, 23);
    expect(fakeBoard.existsQrCodeInHistory).toHaveBeenCalledTimes(1);
    expect(fakeBoard.insertActiveQrCode).toHaveBeenCalledTimes(1);

    const issued = fakeBoard.insertActiveQrCode.mock.calls[0][2] as string;
    expect(issued).toMatch(/^[A-Z0-9]{10}$/);
    expect(body<BoardMe>(res).orderQrValue).toBe(`https://bazaar.sdh.hs.kr/q/${issued}?src=board`);
  });

  it('새 QR 코드가 발급 이력과 겹치면 다시 뽑아서 겹치지 않는 코드만 저장한다', async () => {
    vi.stubEnv('ORDER_QR_WEB_ORIGIN', 'https://bazaar.sdh.hs.kr');
    fakeBoard.findActiveQrCode.mockResolvedValue(null);
    fakeBoard.lockBoothForQr.mockResolvedValue(true);
    // 첫 번째로 뽑은 코드는 이미 다른 부스에 발급된 이력이 있고, 두 번째는 쓰지 않은 코드예요.
    fakeBoard.existsQrCodeInHistory.mockResolvedValueOnce(true).mockResolvedValue(false);
    fakeBoard.insertActiveQrCode.mockResolvedValue(undefined);
    fakeSettings.lockSingleton.mockResolvedValue(undefined);
    fakeTransaction.withTransaction.mockImplementation(
      (fn: (connection: unknown) => Promise<unknown>) => fn({}),
    );

    const res = await request(app).get('/boards/me').set('Authorization', `Board ${TOKEN}`);

    expect(res.status).toBe(200);
    expect(fakeBoard.existsQrCodeInHistory).toHaveBeenCalledTimes(2);
    expect(fakeBoard.insertActiveQrCode).toHaveBeenCalledTimes(1);
  });

  it('쓰지 않은 QR 코드를 만들지 못하면 500 QR_CODE_GENERATION_FAILED 로 끝난다', async () => {
    vi.stubEnv('ORDER_QR_WEB_ORIGIN', 'https://bazaar.sdh.hs.kr');
    fakeBoard.findActiveQrCode.mockResolvedValue(null);
    fakeBoard.lockBoothForQr.mockResolvedValue(true);
    // 뽑는 코드마다 모두 이력과 겹치는 상황이에요.
    fakeBoard.existsQrCodeInHistory.mockResolvedValue(true);
    fakeSettings.lockSingleton.mockResolvedValue(undefined);
    fakeTransaction.withTransaction.mockImplementation(
      (fn: (connection: unknown) => Promise<unknown>) => fn({}),
    );

    const res = await request(app).get('/boards/me').set('Authorization', `Board ${TOKEN}`);

    expect(res.status).toBe(500);
    expect(body<{ code: string }>(res).code).toBe('QR_CODE_GENERATION_FAILED');
    expect(fakeBoard.insertActiveQrCode).not.toHaveBeenCalled();
  });

  it('오늘 마감 시각은 한국 날짜 경계를 따라 UTC 로 내려간다', async () => {
    const service = await import('../src/services/board.service.js');

    // 한국 2026-12-08 00:30 (UTC 2026-12-07 15:30) — 마감은 그날(12-08) 15:00 이에요.
    const afterMidnight = await service.getBoardMe(23, {
      now: new Date('2026-12-07T15:30:00.000Z'),
      requestOrigin: 'https://bazaar.sdh.hs.kr',
    });
    expect(afterMidnight.closesAt).toBe('2026-12-08T06:00:00.000Z');

    // 같은 날 한국 14:00 (UTC 05:00) — 마감은 그날 15:00, 즉 UTC 06:00 이에요.
    const beforeClose = await service.getBoardMe(23, {
      now: new Date('2026-11-20T05:00:00.000Z'),
      requestOrigin: 'https://bazaar.sdh.hs.kr',
    });
    expect(beforeClose.closesAt).toBe('2026-11-20T06:00:00.000Z');
  });

  it('주문 QR 주소 설정도 요청 주소도 없으면 500 으로 알린다', async () => {
    vi.stubEnv('ORDER_QR_WEB_ORIGIN', '');

    const service = await import('../src/services/board.service.js');
    await expect(
      service.getBoardMe(23, { now: new Date('2026-12-07T03:00:00.000Z') }),
    ).rejects.toMatchObject({
      status: 500,
      code: 'ORDER_QR_ORIGIN_MISSING',
    });
  });

  it('오늘 결제가 없으면 인기 메뉴 id 는 빈 배열이다', async () => {
    fakeBoard.findPopularMenuIds.mockResolvedValue([]);

    const res = await request(app).get('/boards/me').set('Authorization', `Board ${TOKEN}`);

    expect(res.status).toBe(200);
    expect(body<BoardMe>(res).popularMenuIds).toEqual([]);
  });

  it('연결한 부스가 지워졌으면 404 NOT_FOUND', async () => {
    fakeBoard.findBoothSummary.mockResolvedValue(null);
    fakeBoothOperation.findBoothOperation.mockResolvedValue(null);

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
