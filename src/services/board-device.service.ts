import { createHash, randomBytes } from 'node:crypto';

import { withTransaction } from '../db/transaction.js';
import * as boardDeviceRepository from '../repositories/board-device.repository.js';
import { NotFoundError } from '../utils/http-error.js';

/**
 * SRV-07: 메뉴판 기기 토큰 (공통 규칙 4)
 *
 * - 토큰은 랜덤 32바이트(base64url 43자)이고, DB 에는 SHA-256 해시만 저장해요.
 * - 같은 부스에 새 기기가 연결되면 이전 기기 토큰을 폐기해요. 이전 기기는 다음 요청부터
 *   401 `BOARD_REPLACED` 를 받고, 이미 열려 있는 스트림도 바로 끊겨요.
 */

/** 토큰 원문 → DB 에 저장 · 조회하는 해시 */
export function hashBoardToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface ConnectedBoardDevice {
  /** 메뉴판에 한 번만 돌려주는 토큰 원문. DB 에는 남지 않아요. */
  token: string;
  deviceId: number;
  boothId: number;
  /** 이번 연결로 폐기된 이전 기기 id */
  revokedDeviceIds: number[];
}

/**
 * 부스에 새 메뉴판 기기를 연결해요. (`POST /boards/connect` 2 · 3번)
 *
 * 한 트랜잭션에서 부스 행을 잠그고 → 그 부스의 살아 있는 기기를 폐기하고 → 새 기기를 넣어요.
 * 부스 행을 먼저 잠가서, 같은 부스에 두 기기가 동시에 연결돼도 살아 있는 기기는 하나만 남아요.
 * 커밋한 뒤에 폐기된 기기의 열린 스트림을 끊어요.
 *
 * 부스 코드로 부스를 찾는 일 · 횟수 제한은 연결 API 가 하고, 여기에는 부스 id 를 넘겨요.
 * 없거나 삭제된 부스면 404 `NOT_FOUND` 예요.
 */
export async function connectBoardDevice(boothId: number): Promise<ConnectedBoardDevice> {
  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashBoardToken(token);

  const { deviceId, revokedDeviceIds } = await withTransaction(async (connection) => {
    const boothExists = await boardDeviceRepository.lockBooth(connection, boothId);
    if (!boothExists) {
      throw new NotFoundError({ message: '부스를 찾을 수 없어요.' });
    }

    const revoked = await boardDeviceRepository.revokeActiveByBoothId(connection, boothId);
    const created = await boardDeviceRepository.insertDevice(connection, boothId, tokenHash);

    return { deviceId: created, revokedDeviceIds: revoked };
  });

  // 커밋이 끝난 뒤에 알려요. (트랜잭션이 다시 실행돼도 스트림은 한 번만 끊겨요)
  notifyBoardDevicesRevoked(revokedDeviceIds);

  return { token, deviceId, boothId, revokedDeviceIds };
}

// ---------------------------------------------------------------------------
// 폐기된 기기의 열린 연결 끊기
//
// 서버가 한 프로세스(pm2 1개)라 메모리에 기기 id → 리스너를 들고 있어요.
// boardDeviceAuth 가 통과한 요청마다 리스너를 달고, 응답이 닫히면 떼요.

type RevokedListener = () => void;

const revokedListeners = new Map<number, Set<RevokedListener>>();

/** 이 기기가 폐기되면 listener 를 불러요. 돌려준 함수를 부르면 떼요. */
export function onBoardDeviceRevoked(deviceId: number, listener: RevokedListener): () => void {
  let listeners = revokedListeners.get(deviceId);
  if (!listeners) {
    listeners = new Set();
    revokedListeners.set(deviceId, listeners);
  }
  listeners.add(listener);

  return () => {
    const current = revokedListeners.get(deviceId);
    if (!current) {
      return;
    }
    current.delete(listener);
    if (current.size === 0) {
      revokedListeners.delete(deviceId);
    }
  };
}

/** 폐기된 기기들의 리스너를 불러요. 한 리스너가 실패해도 나머지는 계속 불러요. */
export function notifyBoardDevicesRevoked(deviceIds: readonly number[]): void {
  for (const deviceId of deviceIds) {
    const listeners = revokedListeners.get(deviceId);
    if (!listeners) {
      continue;
    }
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.error('메뉴판 기기 폐기 알림 처리 실패', error);
      }
    }
  }
}

/** 테스트용: 이 기기에 달린 리스너 수 */
export function countBoardDeviceListeners(deviceId: number): number {
  return revokedListeners.get(deviceId)?.size ?? 0;
}
