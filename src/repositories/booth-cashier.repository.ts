import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';

/**
 * 부스 캐셔 지정(booth_cashiers) 저장소. (DB-05)
 *
 * 이번 함수는 계정 삭제 때 캐셔 지정을 끄는 데만 써요. (SRV-19)
 */

/**
 * 회원의 캐셔 지정을 모두 지워요(소프트 삭제). (SRV-19 계정 삭제)
 * 탈퇴한 계정이 부스 계산 화면에 남지 않게 해요.
 *
 * connection 을 넘기면 그 트랜잭션에서 실행해요.
 */
export async function deleteByUserId(userId: number, connection?: PoolConnection): Promise<void> {
  const executor = connection ?? getPool();

  await executor.execute(
    `UPDATE booth_cashiers
     SET deleted_at = CURRENT_TIMESTAMP(3)
     WHERE user_id = ?
       AND deleted_at IS NULL`,
    [userId],
  );
}
