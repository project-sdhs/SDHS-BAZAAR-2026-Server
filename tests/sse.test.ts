import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import express, { type Request, type Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  HISTORY_SIZE,
  HISTORY_TTL_MS,
  PING_INTERVAL_MS,
  SseHub,
  openSseStream,
} from '../src/middlewares/sse.js';

/** 응답 흉내: write 한 내용을 모아 두고, close 이벤트를 낼 수 있어요. */
function fakeResponse() {
  const emitter = new EventEmitter();
  const chunks: string[] = [];
  const headers: Record<string, string> = {};
  const res = Object.assign(emitter, {
    chunks,
    text: () => chunks.join(''),
    headers,
    statusCode: 0,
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
      chunks.push(chunk);
      return true;
    }),
    end: vi.fn(() => {
      emitter.emit('close');
    }),
  });
  return res;
}

function fakeRequest(lastEventId?: string) {
  return { get: (name: string) => (name === 'Last-Event-ID' ? lastEventId : undefined) };
}

/** openSseStream 을 가짜 요청 · 응답으로 실행해요. */
function open(hub: SseHub, channel: string, lastEventId?: string) {
  const res = fakeResponse();
  const handler = openSseStream(() => channel, hub);
  void handler(fakeRequest(lastEventId) as unknown as Request, res as unknown as Response, vi.fn());
  return res;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SseHub', () => {
  it('채널을 듣는 연결에만 id · event · data 형식으로 보낸다', () => {
    const hub = new SseHub(Date.now, 'boot');
    const board23 = open(hub, 'board:23');
    const board31 = open(hub, 'board:31');

    hub.publish('board:23', 'payment.created', { id: 5821, no: 31 });

    expect(board23.text()).toContain(
      'id: boot-1\nevent: payment.created\ndata: {"id":5821,"no":31}\n\n',
    );
    expect(board31.text()).not.toContain('payment.created');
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

  it('서버가 다시 켜졌거나 · 잘못된 id · 이미 지워진 이벤트면 resync 를 보낸다', () => {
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

    expect(open(hub, 'board:23', 'before-restart-9').text()).toContain('event: resync\n');
  });

  it(`채널마다 최근 ${HISTORY_SIZE}개만 보관한다`, () => {
    const hub = new SseHub(Date.now, 'boot');
    for (let i = 1; i <= HISTORY_SIZE + 5; i++) {
      hub.publish('board:23', 'tick', i);
    }

    expect(hub.missedSince('board:23', 'boot-4')).toBeNull();
    expect(hub.missedSince('board:23', 'boot-5')).toHaveLength(HISTORY_SIZE);
  });

  it('close 는 채널의 연결을 모두 끊고, 끊긴 연결에는 더 보내지 않는다', () => {
    const hub = new SseHub(Date.now, 'boot');
    const res = open(hub, 'board:23');
    expect(hub.connections('board:23')).toBe(1);

    hub.close('board:23');
    hub.publish('board:23', 'after', 1);

    expect(res.end).toHaveBeenCalled();
    expect(hub.connections('board:23')).toBe(0);
    expect(res.text()).not.toContain('after');
  });
});

describe('openSseStream', () => {
  it('SSE 헤더 · retry 를 보내고 25초마다 ping, 연결이 끊기면 멈춘다', () => {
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
    expect(res.chunks[0]).toBe('retry: 3000\n\n');

    vi.advanceTimersByTime(PING_INTERVAL_MS * 2);
    expect(res.chunks.filter((c) => c === ': ping\n\n')).toHaveLength(2);

    res.emit('close');
    vi.advanceTimersByTime(PING_INTERVAL_MS * 2);
    expect(res.chunks.filter((c) => c === ': ping\n\n')).toHaveLength(2);
    expect(hub.connections('board:23')).toBe(0);
  });

  it('실제 HTTP 로 연결해서 이벤트를 받는다', async () => {
    const hub = new SseHub(Date.now, 'boot');
    const app = express();
    app.get(
      '/stream',
      openSseStream(() => 'board:23', hub),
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
              hub.publish('board:23', 'payment.created', { id: 5821 });
            })
            .on('error', reject);
        },
      );

      expect(body.type).toBe('text/event-stream; charset=utf-8');
      expect(body.text).toContain('data: {"id":5821}');
    } finally {
      hub.close('board:23');
      server.close();
    }
  });
});
