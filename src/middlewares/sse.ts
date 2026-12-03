import type { Request, RequestHandler, Response } from 'express';

/**
 * 실시간 연결 (SSE, SRV-17). 메뉴판 · 부스 화면에 결제 · 주문 정지 같은 일을 바로 보내요.
 *
 * - 채널: 받을 사람 묶음 (예: 'board:23' = 23번 부스 메뉴판)
 * - 이벤트마다 id 를 붙여요. 연결이 끊겼다 다시 붙으면 브라우저 · 앱이 Last-Event-ID 헤더로
 *   마지막으로 받은 id 를 보내고, 서버는 그 뒤에 놓친 이벤트를 다시 보내요.
 * - 놓친 이벤트를 다 갖고 있지 않으면(너무 오래됨 · 서버 재시작) 'resync' 를 보내요.
 *   → 앱은 화면 데이터를 API 로 처음부터 다시 읽어요.
 * - 25초마다 ping(주석 줄)을 보내서 프록시 · 공유기가 연결을 끊지 않게 해요.
 *
 * 서버 한 대 기준이에요. (메모리에 연결 · 최근 이벤트를 둬요)
 */

export const PING_INTERVAL_MS = 25_000;
/** 끊겼을 때 다시 붙기 전에 기다리는 시간 (브라우저 EventSource 가 이 값을 써요) */
export const RETRY_MS = 3_000;
/** 채널마다 다시 보내 줄 최근 이벤트 개수 · 보관 시간 */
export const HISTORY_SIZE = 200;
export const HISTORY_TTL_MS = 10 * 60 * 1000;

export interface SseEvent {
  /** `${bootId}-${seq}`: 서버가 켜질 때마다 bootId 가 바뀌어요. */
  id: string;
  event: string;
  data: unknown;
  at: number;
}

/** SSE 형식 한 덩어리: id · event · data 줄 + 빈 줄 */
function format({ id, event, data }: SseEvent): string {
  const lines = JSON.stringify(data ?? null)
    .split('\n')
    .map((line) => `data: ${line}`);
  return `id: ${id}\nevent: ${event}\n${lines.join('\n')}\n\n`;
}

/** `${bootId}-${seq}` 에서 seq 만 꺼내요. */
function seqOf(id: string): number {
  return Number(id.slice(id.lastIndexOf('-') + 1));
}

export class SseHub {
  private readonly bootId: string;
  private seq = 0;
  private readonly clients = new Map<string, Set<Response>>();
  private readonly history = new Map<string, SseEvent[]>();
  /** 채널마다 최근 목록에서 지워진 이벤트 중 가장 큰 seq. 이것보다 전에 끊긴 연결은 놓친 걸 다 못 보내요. */
  private readonly dropped = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    bootId?: string,
  ) {
    this.bootId = bootId ?? now().toString(36);
  }

  /** 채널을 듣는 모두에게 이벤트를 보내고, 다시 보낼 수 있게 최근 목록에 넣어요. */
  publish(channel: string, event: string, data: unknown): SseEvent {
    this.seq += 1;
    const item: SseEvent = { id: `${this.bootId}-${this.seq}`, event, data, at: this.now() };

    const list = this.prune(channel);
    list.push(item);
    if (list.length > HISTORY_SIZE) {
      this.drop(channel, list.splice(0, list.length - HISTORY_SIZE));
    }

    const chunk = format(item);
    for (const res of this.clients.get(channel) ?? []) {
      res.write(chunk);
    }
    return item;
  }

  /**
   * lastEventId 뒤에 놓친 이벤트를 돌려줘요.
   * - lastEventId 가 없으면 처음 연결이라 놓친 게 없어요. → []
   * - 다른 서버 실행의 id · 잘못된 id · 이미 지워진 이벤트가 있으면 다 보낼 수 없어요. → null (resync)
   */
  missedSince(channel: string, lastEventId: string | undefined): SseEvent[] | null {
    if (!lastEventId) {
      return [];
    }
    const boot = lastEventId.slice(0, lastEventId.lastIndexOf('-'));
    const lastSeq = seqOf(lastEventId);
    if (
      boot !== this.bootId ||
      !Number.isSafeInteger(lastSeq) ||
      lastSeq < 0 ||
      lastSeq > this.seq
    ) {
      return null;
    }

    const list = this.prune(channel);
    if ((this.dropped.get(channel) ?? 0) > lastSeq) {
      return null;
    }
    return list.filter((item) => seqOf(item.id) > lastSeq);
  }

  /** 응답(res)을 채널에 연결해요. 돌려준 함수를 부르면 연결을 빼요. */
  subscribe(channel: string, res: Response): () => void {
    const set = this.clients.get(channel) ?? new Set<Response>();
    set.add(res);
    this.clients.set(channel, set);
    return () => {
      set.delete(res);
      if (set.size === 0 && this.clients.get(channel) === set) {
        this.clients.delete(channel);
      }
    };
  }

  /** 채널의 연결을 모두 끊어요. (예: 메뉴판 기기가 바뀌어 이전 토큰을 막을 때) */
  close(channel: string): void {
    const set = this.clients.get(channel);
    this.clients.delete(channel);
    for (const res of set ?? []) {
      res.end();
    }
  }

  /** 채널에 연결된 수 (테스트 · 모니터링용) */
  connections(channel: string): number {
    return this.clients.get(channel)?.size ?? 0;
  }

  /** 보관 시간이 지난 이벤트를 지우고 남은 목록을 돌려줘요. */
  private prune(channel: string): SseEvent[] {
    const list = this.history.get(channel) ?? [];
    const limit = this.now() - HISTORY_TTL_MS;
    const expired = list.findIndex((item) => item.at >= limit);
    const removed = list.splice(0, expired === -1 ? list.length : expired);
    this.drop(channel, removed);
    this.history.set(channel, list);
    return list;
  }

  private drop(channel: string, removed: SseEvent[]): void {
    const last = removed.at(-1);
    if (last) {
      this.dropped.set(channel, seqOf(last.id));
    }
  }
}

/** 서버 전체에서 함께 쓰는 허브 */
export const sseHub = new SseHub();

/**
 * 스트림을 여는 핸들러. 인증 미들웨어 다음에 붙여요. channelOf 로 받을 채널을 정해요.
 *
 * API 문서의 스트림 두 개:
 * - GET /boards/me/stream (메뉴판 기기): boardDeviceAuth → 채널 'board:{부스 id}'
 * - GET /booths/{id}/payments/stream (반장 · 캐셔): requireAppAuth → loadAppScope → requireBoothRole() → 채널 'booth:{id}:payments'
 *
 * @example
 * boardRouter.get('/me/stream', boardDeviceAuth, openSseStream((_req, res) => `board:${res.locals.boardDevice.boothId}`));
 * boothRouter.get('/:id/payments/stream', requireAppAuth, loadAppScope, requireBoothRole(), openSseStream((req) => `booth:${req.params.id}:payments`));
 * // 결제가 끝나면 (커밋 뒤): sseHub.publish('booth:23:payments', 'payment.created', { id: 5821, no: 31 });
 */
export function openSseStream(
  channelOf: (req: Request, res: Response) => string,
  hub: SseHub = sseHub,
): RequestHandler {
  return (req, res) => {
    const channel = channelOf(req, res);
    const lastEventId = req.get('Last-Event-ID') ?? undefined;

    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // nginx 같은 프록시가 모아 두지 않고 바로 보내게
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(`retry: ${RETRY_MS}\n\n`);

    const missed = hub.missedSince(channel, lastEventId);
    if (missed === null) {
      res.write(`event: resync\ndata: {}\n\n`);
    } else {
      for (const item of missed) {
        res.write(format(item));
      }
    }

    const unsubscribe = hub.subscribe(channel, res);
    const ping = setInterval(() => {
      res.write(': ping\n\n');
    }, PING_INTERVAL_MS);

    res.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  };
}
