import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/transaction.js';
import {
  findByTokenHash,
  revokeActiveByBoothId,
  touchLastSeen,
} from '../../src/repositories/board-device.repository.js';
import {
  connectBoardDevice,
  hashBoardToken,
  onBoardDeviceRevoked,
} from '../../src/services/board-device.service.js';

interface DeviceRow extends RowDataPacket {
  id: number;
  booth_id: number;
  token_hash: string;
  revoked_at: Date | null;
  last_seen_at: Date;
}

/** 테스트마다 새로 만드는 특별 부스(반 없음) 두 개 */
let boothA: number;
let boothB: number;

async function createBooth(name: string): Promise<number> {
  const code = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
  const [result] = await getPool().execute<ResultSetHeader>(
    `INSERT INTO booths (class_id, name, type, open_time, close_time, booth_code)
     VALUES (NULL, ?, 'special', '10:00:00', '15:00:00', ?)`,
    [name, code],
  );
  return result.insertId;
}

async function insertDevice(
  boothId: number,
  tokenHash: string,
  { revoked = false, deleted = false } = {},
): Promise<number> {
  const [result] = await getPool().execute<ResultSetHeader>(
    `INSERT INTO board_devices (booth_id, token_hash, revoked_at, deleted_at)
     VALUES (?, ?, ${revoked ? 'CURRENT_TIMESTAMP(3)' : 'NULL'}, ${deleted ? 'CURRENT_TIMESTAMP(3)' : 'NULL'})`,
    [boothId, tokenHash],
  );
  return result.insertId;
}

async function devicesOf(boothId: number): Promise<DeviceRow[]> {
  const [rows] = await getPool().execute<DeviceRow[]>(
    `SELECT id, booth_id, token_hash, revoked_at, last_seen_at
     FROM board_devices
     WHERE booth_id = ?
     ORDER BY id`,
    [boothId],
  );
  return rows;
}

describe('board-device repository · 기기 연결 (DB)', () => {
  beforeEach(async () => {
    boothA = await createBooth('메뉴판 테스트 A');
    boothB = await createBooth('메뉴판 테스트 B');
  });

  afterEach(async () => {
    await getPool().execute('DELETE FROM board_devices WHERE booth_id IN (?, ?)', [boothA, boothB]);
    await getPool().execute('DELETE FROM booths WHERE id IN (?, ?)', [boothA, boothB]);
  });

  afterAll(async () => {
    await closePool();
  });

  it('해시로 기기를 찾고, 폐기된 기기는 폐기 시각과 함께 찾고, 지운 기기는 못 찾는다', async () => {
    const active = await insertDevice(boothA, hashBoardToken('active-token'));
    const revoked = await insertDevice(boothA, hashBoardToken('revoked-token'), { revoked: true });
    await insertDevice(boothA, hashBoardToken('deleted-token'), { deleted: true });

    expect(await findByTokenHash(hashBoardToken('active-token'))).toEqual({
      id: active,
      boothId: boothA,
      revokedAt: null,
    });

    const found = await findByTokenHash(hashBoardToken('revoked-token'));
    expect(found?.id).toBe(revoked);
    expect(found?.revokedAt).toBeInstanceOf(Date);

    expect(await findByTokenHash(hashBoardToken('deleted-token'))).toBeNull();
    expect(await findByTokenHash(hashBoardToken('unknown-token'))).toBeNull();
  });

  it('마지막 확인 시각은 60초 안에는 그대로이고, 60초가 지나면 갱신한다', async () => {
    const id = await insertDevice(boothA, hashBoardToken('seen-token'));
    const [before] = await devicesOf(boothA);

    await touchLastSeen(id);
    const [unchanged] = await devicesOf(boothA);
    expect(unchanged.last_seen_at.getTime()).toBe(before.last_seen_at.getTime());

    await getPool().execute(
      'UPDATE board_devices SET last_seen_at = CURRENT_TIMESTAMP(3) - INTERVAL 2 MINUTE WHERE id = ?',
      [id],
    );
    const [old] = await devicesOf(boothA);

    await touchLastSeen(id);
    const [updated] = await devicesOf(boothA);
    expect(updated.last_seen_at.getTime()).toBeGreaterThan(old.last_seen_at.getTime());
  });

  it('부스의 살아 있는 기기만 폐기하고 그 id 를 돌려준다 (다른 부스 · 이미 폐기된 기기는 그대로)', async () => {
    const first = await insertDevice(boothA, hashBoardToken('a1'));
    const second = await insertDevice(boothA, hashBoardToken('a2'));
    const alreadyRevoked = await insertDevice(boothA, hashBoardToken('a3'), { revoked: true });
    const otherBooth = await insertDevice(boothB, hashBoardToken('b1'));

    const [alreadyBefore] = (await devicesOf(boothA)).filter((row) => row.id === alreadyRevoked);

    const revoked = await withTransaction((connection) =>
      revokeActiveByBoothId(connection, boothA),
    );

    expect(revoked.sort((a, b) => a - b)).toEqual([first, second]);

    const rowsA = await devicesOf(boothA);
    expect(rowsA.every((row) => row.revoked_at !== null)).toBe(true);
    const alreadyAfter = rowsA.find((row) => row.id === alreadyRevoked);
    expect(alreadyAfter?.revoked_at?.getTime()).toBe(alreadyBefore.revoked_at?.getTime());

    const [rowB] = await devicesOf(boothB);
    expect(rowB.id).toBe(otherBooth);
    expect(rowB.revoked_at).toBeNull();
  });

  it('새 기기를 연결하면 이전 기기를 폐기하고, 폐기 알림을 커밋 뒤에 보낸다', async () => {
    const first = await connectBoardDevice(boothA);
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.revokedDeviceIds).toEqual([]);

    const [stored] = await devicesOf(boothA);
    expect(stored.id).toBe(first.deviceId);
    expect(stored.token_hash).toBe(hashBoardToken(first.token));
    expect(stored.token_hash).not.toBe(first.token);

    const notified: number[] = [];
    const stop = onBoardDeviceRevoked(first.deviceId, () => {
      notified.push(first.deviceId);
    });

    const second = await connectBoardDevice(boothA);
    stop();

    expect(second.revokedDeviceIds).toEqual([first.deviceId]);
    expect(notified).toEqual([first.deviceId]);
    expect((await findByTokenHash(hashBoardToken(first.token)))?.revokedAt).toBeInstanceOf(Date);
    expect((await findByTokenHash(hashBoardToken(second.token)))?.revokedAt).toBeNull();
  });

  it('연결은 부스 행 쓰기 잠금을 기다린다 (같은 부스에 동시에 연결돼도 살아 있는 기기는 하나)', async () => {
    // 다른 연결이 부스 행에 읽기 잠금(FOR SHARE)을 걸고 있으면, 연결은 끝나지 않아야 해요.
    // 기기 INSERT 의 FK 확인은 읽기 잠금이라 통과하니까, 기다린다면 lockBooth 의 FOR UPDATE 때문이에요.
    const holder = await getPool().getConnection();
    let connected = false;
    let pending: Promise<unknown> | undefined;

    try {
      await holder.beginTransaction();
      await holder.execute('SELECT id FROM booths WHERE id = ? FOR SHARE', [boothA]);

      pending = connectBoardDevice(boothA).then((result) => {
        connected = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(connected).toBe(false);

      await holder.commit();
      await pending;
      expect(connected).toBe(true);
    } finally {
      if (!connected) {
        await holder.rollback().catch(() => undefined);
        await pending?.catch(() => undefined);
      }
      holder.release();
    }

    // 한꺼번에 두 번 연결해도 살아 있는 기기는 하나만 남아요.
    const [one, two] = await Promise.all([connectBoardDevice(boothA), connectBoardDevice(boothA)]);
    const active = (await devicesOf(boothA)).filter((row) => row.revoked_at === null);
    expect(active).toHaveLength(1);
    expect([one.deviceId, two.deviceId]).toContain(active[0].id);
  });

  it('없거나 삭제된 부스면 404 NOT_FOUND 이고 기기를 만들지 않는다', async () => {
    await getPool().execute('UPDATE booths SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [
      boothB,
    ]);

    await expect(connectBoardDevice(boothB)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
    expect(await devicesOf(boothB)).toHaveLength(0);
  });
});
