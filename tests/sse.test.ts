import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import express, { type Request, type RequestHandler, type Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  HISTORY_SIZE,
  HISTORY_TTL_MS,
  MAX_CONNECTION_MS,
  PING_INTERVAL_MS,
  SseHub,
  openSseStream,
} from '../src/middlewares/sse.js';

/**
 * 응답 흉내: write 한 내용을 모아 둬요.
 * 진짜 Node 처럼 end() 를 불러도 close 는 바로 오지 않아요. (남은 데이터가 빠진 뒤에 와요)
 * 테스트에서 emit('close') 로 직접 내요.
 */
function fakeResponse() {
  const emitter = new EventEmitter();
  const chunks: string[] = [];
  const headers: Record<string, string> = {};
  const res = Object.assign(emitter, {
    chunks,
    text: () => chunks.join(''),
    headers,
    statusCode: 0,
    writableEnded: false,
    destroyed: false,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    set(headers: Record<string, string>) {
      Object.assign(res.headers, headers);
      return res;
    },
    flushHeaders: vi.fn(),
    write: vi.fn((chunk: string) => {
      if (res.writableEnded) {
        throw new Error('write after end');
      }
      chunks.push(chunk);
      return true;
    }),
    end: vi.fn(() => {
      res.writableEnded = true;
    }),
  });
  return res;
}

function fakeRequest(lastEventId?: string) {
  return {
    socket: { destroyed: false },
    get: (name: string) => (name === 'Last-Event-ID' ? lastEventId : undefined),
  };
}

/** openSseStream 을 가짜 요청 · 응답으로 실행해요. */
function open(hub: SseHub, channel: string, lastEventId?: string, res = fakeResponse()) {
  const handler = openSseStream(() => channel, hub);
  void handler(fakeRequest(lastEventId) as unknown as Request, res as unknown as Response, vi.fn());
  return res;
}

const pings = (res: ReturnType<typeof fakeResponse>) =>
  res.chunks.filter((chunk) => chunk === ': ping\n\n').length;

afterEach(() => {
  vi.useRealTimers();
});

describe('SseHub', () => {
  it('채널을 듣는 연결에만 id · event · data 형식으로 보낸다', () => {
    const hub = new SseHub(Date.now, 'boot');
    const board23 = open(hub, 'board:23');
    const board31 = open(hub, 'board:31');

    hub.publish('board:23', 'menu.updated', { id: 5821, no: 31 });

    expect(board23.text()).toContain(
      'id: boot-1\nevent: menu.updated\ndata: {"id":5821,"no":31}\n\n',
    );
    expect(board31.text()).not.toContain('menu.updated');
  });

  it('Last-Event-ID 뒤에 놓친 이벤트만 다시 보낸다', () => {
    const hub = new SseHub(Date.now, 'boot');
    hub.publish('board:23', 'a', 1);
    hub.publish('board:31', 'other', 0);
    hub.publish('board:23', 'b', 2);
    hub.publish('board:23', 'c', 3);

    expect(hub.missedSince('board:23', 'boot-1')?.map((e) => e.event)).toEqual(['b', 'c']);
    expect(hub.missedSince('board:23', 'boot-4')).toEqual([]);
    expect(hub.missedSince('board:23', undefined)).toEqual([]);

    const res = open(hub, 'board:23', 'boot-1');
    expect(res.text()).toContain('event: b');
    expect(res.text()).toContain('event: c');
    expect(res.text()).not.toContain('event: a');
  });

  it('서버가 다시 켜졌거나 · 잘못된 id · 이미 지워진 이벤트면 지금 위치 id 를 붙여 resync 를 보낸다', () => {
    let now = 1_000_000;
    const hub = new SseHub(() => now, 'boot');
    hub.publish('board:23', 'old', 1);
    now += HISTORY_TTL_MS + 1;
    hub.publish('board:23', 'new', 2);

    expect(hub.missedSince('board:23', 'before-restart-9')).toBeNull();
    expect(hub.missedSince('board:23', 'boot-abc')).toBeNull();
    expect(hub.missedSince('board:23', 'boot-99')).toBeNull();
    // 'old'(1) 이 보관 시간이 지나 지워져서, 0번 뒤부터는 다 보낼 수 없어요.
    expect(hub.missedSince('board:23', 'boot-0')).toBeNull();
    expect(hub.missedSince('board:23', 'boot-1')?.map((e) => e.event)).toEqual(['new']);

    // resync 에 id 가 있어서, 그 id 로 다시 붙으면 resync 가 반복되지 않아요.
    expect(open(hub, 'board:23', 'before-restart-9').text()).toContain(
      'id: boot-2\nevent: resync\n',
    );
    expect(open(hub, 'board:23', 'boot-2').text()).not.toContain('resync');
  });

  it(`채널마다 최근 ${HISTORY_SIZE}개만 보관한다`, () => {
    const hub = new SseHub(Date.now, 'boot');
    for (let i = 1; i <= HISTORY_SIZE + 5; i++) {
      hub.publish('board:23', 'tick', i);
    }

    expect(hub.missedSince('board:23', 'boot-4')).toBeNull();
    expect(hub.missedSince('board:23', 'boot-5')).toHaveLength(HISTORY_SIZE);
  });

  it('close 는 close 이벤트를 기다리지 않고 바로 ping 을 멈추고, 끝난 응답에는 쓰지 않는다', () => {
    vi.useFakeTimers();
    const hub = new SseHub(Date.now, 'boot');
    const res = open(hub, 'board:23');
    expect(hub.connections('board:23')).toBe(1);

    hub.close('board:23');
    // 아직 close 이벤트가 오지 않은 사이에 ping 시간 · 새 이벤트가 와도
    vi.advanceTimersByTime(PING_INTERVAL_MS * 3);
    hub.publish('board:23', 'after', 1);

    expect(res.end).toHaveBeenCalledTimes(1);
    expect(hub.connections('board:23')).toBe(0);
    expect(pings(res)).toBe(0);
    expect(res.text()).not.toContain('after');

    // 나중에 close 이벤트가 와도 두 번 정리하지 않아요.
    res.emit('close');
    expect(res.end).toHaveBeenCalledTimes(1);
  });
});

describe('openSseStream', () => {
  it('SSE 헤더 · retry · 지금 위치 id 를 보내고 25초마다 ping, 연결이 끊기면 멈춘다', () => {
    vi.useFakeTimers();
    const hub = new SseHub(Date.now, 'boot');
    const res = open(hub, 'board:23');

    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    expect(res.flushHeaders).toHaveBeenCalled();
    expect(res.chunks.slice(0, 2)).toEqual(['retry: 3000\n\n', 'id: boot-0\n\n']);

    vi.advanceTimersByTime(PING_INTERVAL_MS * 2);
    expect(pings(res)).toBe(2);

    res.emit('close');
    vi.advanceTimersByTime(PING_INTERVAL_MS * 2);
    expect(pings(res)).toBe(2);
    expect(hub.connections('board:23')).toBe(0);
  });

  it('30분이 지나면 서버가 끊고 ping · 구독을 정리한다 (다시 연결하며 다시 인증)', () => {
    vi.useFakeTimers();
    const hub = new SseHub(Date.now, 'boot');
    const res = open(hub, 'board:23');

    vi.advanceTimersByTime(MAX_CONNECTION_MS - 1);
    expect(res.end).not.toHaveBeenCalled();
    expect(hub.connections('board:23')).toBe(1);

    vi.advanceTimersByTime(1);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(hub.connections('board:23')).toBe(0);

    const before = pings(res);
    vi.advanceTimersByTime(PING_INTERVAL_MS * 3);
    expect(pings(res)).toBe(before);
  });

  it('이벤트 없이 끊겨도, 연결할 때 받은 id 로 다시 붙으면 그 사이 이벤트를 받는다', () => {
    const hub = new SseHub(Date.now, 'boot');
    hub.publish('board:31', 'other', 0);

    const first = open(hub, 'board:23');
    const id = /id: (\S+)\n\n/.exec(first.text())?.[1];
    expect(id).toBe('boot-1');
    first.emit('close');

    hub.publish('board:23', 'menu.updated', { menuId: 301 });

    const second = open(hub, 'board:23', id);
    expect(second.text()).toContain('event: menu.updated');
    expect(second.text()).not.toContain('resync');
  });

  it('이미 끊긴 응답이면 구독 · 타이머 없이 바로 끝낸다', () => {
    vi.useFakeTimers();
    const hub = new SseHub(Date.now, 'boot');
    const res = fakeResponse();
    res.destroyed = true;

    open(hub, 'board:23', undefined, res);
    vi.advanceTimersByTime(PING_INTERVAL_MS * 2);

    expect(hub.connections('board:23')).toBe(0);
    expect(res.write).not.toHaveBeenCalled();
  });

  it('실제 HTTP: 인증(느린 DB 조회) 도중에 끊으면 연결이 남지 않는다', async () => {
    const hub = new SseHub(Date.now, 'boot');
    let authStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      authStarted = resolve;
    });
    let reachedHandler!: () => void;
    const reached = new Promise<void>((resolve) => {
      reachedHandler = resolve;
    });

    // 클라이언트가 끊을 때까지 기다렸다가 통과시키는 느린 인증
    const slowAuth: RequestHandler = (_req, res, next) => {
      authStarted();
      res.on('close', () => {
        next();
        reachedHandler();
      });
    };

    const app = express();
    app.get(
      '/stream',
      slowAuth,
      openSseStream(() => 'board:23', hub),
    );
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;

    try {
      const req = http.get(`http://127.0.0.1:${port}/stream`);
      req.on('error', () => undefined);
      await started;
      req.destroy();
      await reached;
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(hub.connections('board:23')).toBe(0);
    } finally {
      hub.close('board:23');
      server.close();
    }
  });

  it('실제 HTTP 로 연결해서 이벤트를 받는다', async () => {
    const hub = new SseHub(Date.now, 'boot');
    const app = express();
    app.get(
      '/stream',
      openSseStream(() => 'booth:23:payments', hub),
    );
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;

    try {
      const body = await new Promise<{ type: string | undefined; text: string }>(
        (resolve, reject) => {
          http
            .get(`http://127.0.0.1:${port}/stream`, (res) => {
              let text = '';
              res.setEncoding('utf8');
              res.on('data', (chunk: string) => {
                text += chunk;
                if (text.includes('event: payment.created')) {
                  res.destroy();
                  resolve({ type: res.headers['content-type'], text });
                }
              });
              // 헤더를 받았으면 연결된 거예요. 그때 이벤트를 보내요.
              hub.publish('booth:23:payments', 'payment.created', { id: 5821 });
            })
            .on('error', reject);
        },
      );

      expect(body.type).toBe('text/event-stream; charset=utf-8');
      expect(body.text).toContain('data: {"id":5821}');
    } finally {
      hub.close('booth:23:payments');
      server.close();
    }
  });
});
