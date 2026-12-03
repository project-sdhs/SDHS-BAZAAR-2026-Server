import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type { ChargeRequestStatus } from '../models/charge-request.model.js';

interface ChargeRequestRow extends RowDataPacket {
  id: number;
  status: ChargeRequestStatus;
}

/** 처리 중(대기 · 확인 필요)으로 보는 상태 (034 마이그레이션의 status) */
const OPEN_STATUSES: readonly ChargeRequestStatus[] = ['pending', 'needs_review'];

/**
 * 회원의 처리 중인 충전 요청 하나를 찾아요. (SRV-19 계정 삭제 확인)
 *
 * connection 을 넘기면 그 트랜잭션에서 실행하고, 찾은 행을 잠가요. (FOR UPDATE)
 * → 계정 삭제와 충전 승인이 겹쳐서, 지운 계정에 크레딧이 들어가는 일을 막아요.
 */
export async function findOpenByUserId(
  userId: number,
  connection?: PoolConnection,
): Promise<{ id: number; status: ChargeRequestStatus } | null> {
  const executor = connection ?? getPool();
  const placeholders = OPEN_STATUSES.map(() => '?').join(', ');

  const [rows] = await executor.execute<ChargeRequestRow[]>(
    `SELECT id, status
     FROM charge_requests
     WHERE user_id = ?
       AND status IN (${placeholders})
       AND deleted_at IS NULL
     ORDER BY id
     LIMIT 1
     ${connection ? 'FOR UPDATE' : ''}`,
    [userId, ...OPEN_STATUSES],
  );

  return rows.length > 0 ? { id: rows[0].id, status: rows[0].status } : null;
}
