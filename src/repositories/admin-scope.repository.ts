import type { RowDataPacket } from 'mysql2';

import { getPool } from '../db/pool.js';

interface BoothIdRow extends RowDataPacket {
  booth_id: number;
}

interface ClassIdRow extends RowDataPacket {
  class_id: number;
}

/**
 * 관리자 계정에 직접 지정한 담당 부스 id (admin_account_booths · DB-07).
 * 지정이 취소됐거나(deleted_at) 삭제된 부스는 빼요.
 */
export async function findBoothIdsByAdminId(adminId: number): Promise<number[]> {
  const [rows] = await getPool().execute<BoothIdRow[]>(
    `SELECT DISTINCT aab.booth_id
     FROM admin_account_booths aab
     JOIN booths b ON b.id = aab.booth_id
     WHERE aab.admin_id = ?
       AND aab.deleted_at IS NULL
       AND b.deleted_at IS NULL
     ORDER BY aab.booth_id`,
    [adminId],
  );

  return rows.map((row) => row.booth_id);
}

/**
 * 관리자 계정에 직접 지정한 담당 반 id (admin_account_classes · DB-08).
 * 담당이 끝났거나(deleted_at) 삭제된 반은 빼요.
 */
export async function findClassIdsByAdminId(adminId: number): Promise<number[]> {
  const [rows] = await getPool().execute<ClassIdRow[]>(
    `SELECT DISTINCT aac.class_id
     FROM admin_account_classes aac
     JOIN classes c ON c.id = aac.class_id
     WHERE aac.admin_id = ?
       AND aac.deleted_at IS NULL
       AND c.deleted_at IS NULL
     ORDER BY aac.class_id`,
    [adminId],
  );

  return rows.map((row) => row.class_id);
}
