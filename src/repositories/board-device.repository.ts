import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';

export interface BoardDevice {
  id: number;
  boothId: number;
  revokedAt: Date | null;
}

interface BoardDeviceRow extends RowDataPacket {
  id: number;
  booth_id: number;
  revoked_at: Date | null;
}

interface IdRow extends RowDataPacket {
  id: number;
}

/** 해시로 메뉴판 기기를 찾아요. 폐기된 기기도 BOARD_REPLACED 응답을 위해 조회해요. */
export async function findByTokenHash(tokenHash: string): Promise<BoardDevice | null> {
  const [rows] = await getPool().execute<BoardDeviceRow[]>(
    'SELECT id, booth_id, revoked_at FROM board_devices WHERE token_hash = ? AND deleted_at IS NULL LIMIT 1',
    [tokenHash],
  );
  const row = rows[0];

  return row ? { id: row.id, boothId: row.booth_id, revokedAt: row.revoked_at } : null;
}

/** 메뉴판의 마지막 확인 시각을 최대 60초에 한 번만 갱신해요. */
export async function touchLastSeen(id: number): Promise<void> {
  await getPool().execute(
    `UPDATE board_devices
     SET last_seen_at = CURRENT_TIMESTAMP(3)
     WHERE id = ?
       AND revoked_at IS NULL
       AND deleted_at IS NULL
       AND last_seen_at <= CURRENT_TIMESTAMP(3) - INTERVAL 60 SECOND`,
    [id],
  );
}

/**
 * 기기를 연결할 부스 행을 잠가요. (트랜잭션 안에서)
 * 같은 부스에 기기 연결이 동시에 오면 여기서 줄을 서요. 없거나 삭제된 부스면 false 예요.
 */
export async function lockBooth(connection: PoolConnection, boothId: number): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    'SELECT id FROM booths WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
    [boothId],
  );

  return rows.length > 0;
}

/**
 * 같은 부스의 살아 있는(폐기 · 삭제 안 된) 기기를 모두 폐기하고, 폐기한 기기 id 를 돌려줘요.
 * 새 기기를 연결할 때 `lockBooth` 다음에 같은 트랜잭션에서 불러요. 이미 폐기된 기기는 그대로 둬요.
 */
export async function revokeActiveByBoothId(
  connection: PoolConnection,
  boothId: number,
): Promise<number[]> {
  const [rows] = await connection.execute<IdRow[]>(
    `SELECT id
     FROM board_devices
     WHERE booth_id = ?
       AND revoked_at IS NULL
       AND deleted_at IS NULL
     FOR UPDATE`,
    [boothId],
  );
  const ids = rows.map((row) => row.id);

  if (ids.length > 0) {
    await connection.execute(
      `UPDATE board_devices
       SET revoked_at = CURRENT_TIMESTAMP(3)
       WHERE id IN (${ids.map(() => '?').join(', ')})`,
      ids,
    );
  }

  return ids;
}

/** 새 메뉴판 기기를 넣고 id 를 돌려줘요. 토큰은 해시만 저장해요. */
export async function insertDevice(
  connection: PoolConnection,
  boothId: number,
  tokenHash: string,
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    'INSERT INTO board_devices (booth_id, token_hash) VALUES (?, ?)',
    [boothId, tokenHash],
  );

  return result.insertId;
}
