import { once } from 'node:events';
import { get, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boardDeviceAuth } from '../src/middlewares/board-device-auth.js';
import { errorHandler } from '../src/middlewares/error-handler.js';
import {
  countBoardDeviceListeners,
  notifyBoardDevicesRevoked,
} from '../src/services/board-device.service.js';

const repository = vi.hoisted(() => ({
  findByTokenHash: vi.fn(),
  touchLastSeen: vi.fn(),
}));

vi.mock('../src/repositories/board-device.repository.js', () => repository);

const token = 'bD9xR2vK7qL0mN4pS8tU1wY5zA3cE6fH9jG2kM7nP0Q';
const tokenHash = '65c09ba2e77a6d131847bf3b8b55e3caa0b45209c02c1c38781a3a42998bd64f';

function createTestApp() {
  const app = express();
  app.get('/boards/me', boardDeviceAuth, (_req, res) => {
    res.json(res.locals.boardDevice);
  });
  // 실시간 스트림 흉내: 헤더를 보내고 응답을 열어 둬요.
  app.get('/boards/me/stream', boardDeviceAuth, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': connected\n\n');
  });
  app.use(errorHandler);
  return app;
}

describe('boardDeviceAuth', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('토큰이 없거나 형식이 잘못되면 저장소를 조회하지 않고 401 UNAUTHORIZED', async () => {
    const app = createTestApp();

    const missing = await request(app).get('/boards/me');
    const malformed = await request(app).get('/boards/me').set('Authorization', 'Board invalid');

    expect(missing.status).toBe(401);
    expect(missing.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(malformed.status).toBe(401);
    expect(malformed.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(repository.findByTokenHash).not.toHaveBeenCalled();
  });

  it('Bearer 로 보낸 기기 토큰은 받지 않는다 (Bearer 는 앱 Access 토큰 자리)', async () => {
    const res = await request(createTestApp())
      .get('/boards/me')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(repository.findByTokenHash).not.toHaveBeenCalled();
  });

  it('저장된 기기가 없는 토큰을 거부한다', async () => {
    repository.findByTokenHash.mockResolvedValue(null);

    const res = await request(createTestApp())
      .get('/boards/me')
      .set('Authorization', `Board ${token}`);

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(repository.findByTokenHash).toHaveBeenCalledWith(tokenHash);
    expect(repository.touchLastSeen).not.toHaveBeenCalled();
  });

  it('폐기된 기기는 BOARD_REPLACED로 거부한다', async () => {
    repository.findByTokenHash.mockResolvedValue({
      id: 8,
      boothId: 23,
      revokedAt: new Date(),
    });

    const res = await request(createTestApp())
      .get('/boards/me')
      .set('Authorization', `Board ${token}`);

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'BOARD_REPLACED' });
    expect(repository.touchLastSeen).not.toHaveBeenCalled();
  });

  it('유효한 기기 정보를 연결하고 마지막 확인 시각을 갱신한다 (Board 는 대소문자 무관)', async () => {
    repository.findByTokenHash.mockResolvedValue({ id: 8, boothId: 23, revokedAt: null });
    repository.touchLastSeen.mockResolvedValue(undefined);

    const res = await request(createTestApp())
      .get('/boards/me')
      .set('Authorization', `board ${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 8, boothId: 23 });
    expect(repository.touchLastSeen).toHaveBeenCalledWith(8);
  });

  it('응답이 끝나면 폐기 리스너를 뗀다', async () => {
    repository.findByTokenHash.mockResolvedValue({ id: 8, boothId: 23, revokedAt: null });
    repository.touchLastSeen.mockResolvedValue(undefined);

    await request(createTestApp()).get('/boards/me').set('Authorization', `Board ${token}`);

    await vi.waitFor(() => expect(countBoardDeviceListeners(8)).toBe(0));
  });

  it('저장소 오류는 공통 500 응답으로 전달한다', async () => {
    repository.findByTokenHash.mockRejectedValue(new Error('database unavailable'));

    const res = await request(createTestApp())
      .get('/boards/me')
      .set('Authorization', `Board ${token}`);

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'INTERNAL' });
  });
});

describe('boardDeviceAuth: 열린 스트림', () => {
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    vi.resetAllMocks();
    repository.findByTokenHash.mockResolvedValue({ id: 8, boothId: 23, revokedAt: null });
    repository.touchLastSeen.mockResolvedValue(undefined);

    server = createTestApp().listen(0);
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });

  /** 스트림을 열고 첫 데이터를 받을 때까지 기다려요. */
  async function openStream(): Promise<IncomingMessage> {
    const req = get(`${baseUrl}/boards/me/stream`, {
      headers: { Authorization: `Board ${token}` },
    });
    const [res] = (await once(req, 'response')) as [IncomingMessage];
    expect(res.statusCode).toBe(200);
    await once(res, 'data');
    return res;
  }

  it('같은 기기가 폐기되면 열린 스트림이 바로 끝나고 리스너도 떨어진다', async () => {
    const res = await openStream();
    expect(countBoardDeviceListeners(8)).toBe(1);

    const ended = once(res, 'end');
    res.resume();
    notifyBoardDevicesRevoked([8]);
    await ended;

    await vi.waitFor(() => expect(countBoardDeviceListeners(8)).toBe(0));
  });

  it('다른 기기가 폐기돼도 이 스트림은 그대로 열려 있다', async () => {
    const res = await openStream();
    res.resume();

    notifyBoardDevicesRevoked([9]);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(res.complete).toBe(false);
    expect(countBoardDeviceListeners(8)).toBe(1);

    res.destroy();
    await vi.waitFor(() => expect(countBoardDeviceListeners(8)).toBe(0));
  });
});
