import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';

/**
 * 반 인원 저장소 (SRV-29).
 * 반 인원 = 이 반 학교 명부(school_members, 학생)와 연결된 앱 회원(users). 탈퇴 · 명부 삭제는 빼요.
 */

/** 반 인원 한 줄 (역할 계산 전) */
export interface ClassMemberRecord {
  userId: number;
  name: string | null;
  studentNo: string | null;
  isClassLeader: boolean;
  /** 이 반 부스의 캐셔로 지정돼 있는지 */
  isCashier: boolean;
  verifiedAt: string | null;
}

interface MemberRow extends RowDataPacket {
  user_id: number;
  name: string | null;
  student_no: string | null;
  is_class_leader: number;
  is_cashier: number;
  verified_at: Date | null;
}

interface IdRow extends RowDataPacket {
  id: number;
}

interface CountRow extends RowDataPacket {
  count: number;
}

function toRecord(row: MemberRow): ClassMemberRecord {
  return {
    userId: row.user_id,
    name: row.name,
    studentNo: row.student_no,
    isClassLeader: row.is_class_leader === 1,
    isCashier: Number(row.is_cashier) === 1,
    verifiedAt: row.verified_at?.toISOString() ?? null,
  };
}

const MEMBER_SELECT = `
  SELECT
    u.id AS user_id,
    COALESCE(u.name, sm.name) AS name,
    sm.student_no,
    sm.is_class_leader,
    u.verified_at,
    EXISTS (
      SELECT 1
      FROM booth_cashiers bc
      JOIN booths b ON b.id = bc.booth_id AND b.deleted_at IS NULL
      WHERE bc.user_id = u.id
        AND bc.deleted_at IS NULL
        AND b.class_id = sm.class_id
    ) AS is_cashier
  FROM users u
  JOIN school_members sm
    ON sm.id = u.school_member_id AND sm.deleted_at IS NULL
  WHERE sm.class_id = ?
    AND sm.member_type = 'student'
    AND u.deleted_at IS NULL
`;

/** 반 인원 전체 (학번 순, 학번 없으면 뒤로) */
export async function findMembersByClassId(classId: number): Promise<ClassMemberRecord[]> {
  const [rows] = await getPool().execute<MemberRow[]>(
    `${MEMBER_SELECT}
     ORDER BY sm.student_no IS NULL, sm.student_no, u.id`,
    [classId],
  );
  return rows.map(toRecord);
}

/**
 * 회원 행을 잠가요. (FOR UPDATE, 없거나 탈퇴했으면 false)
 * 결제처럼 사용자 → 부스 순서로 잠그려고, 트랜잭션에서 가장 먼저 불러요. (ERD 규칙 2 · 33)
 */
export async function lockUser(userId: number, connection: PoolConnection): Promise<boolean> {
  const [rows] = await connection.execute<IdRow[]>(
    `SELECT id
     FROM users
     WHERE id = ?
       AND deleted_at IS NULL
     FOR UPDATE`,
    [userId],
  );
  return rows.length > 0;
}

/**
 * 이 반 인원 한 명. 이 반 학생이 아니면(다른 반 · 선생님 · 방문객 · 탈퇴) null.
 * connection 을 넘기면 그 트랜잭션에서 읽어요. (잠금은 lockUser 로 먼저 잡아요)
 */
export async function findMember(
  classId: number,
  userId: number,
  connection?: PoolConnection,
): Promise<ClassMemberRecord | null> {
  const executor = connection ?? getPool();
  const [rows] = await executor.execute<MemberRow[]>(
    `${MEMBER_SELECT}
       AND u.id = ?
     LIMIT 1`,
    [classId, userId],
  );
  return rows.length > 0 ? toRecord(rows[0]) : null;
}

/**
 * 이 반의 부스 id (삭제된 부스 제외, id 순). 트랜잭션 안에서 부스 행을 잠가요.
 * 같은 부스에 캐셔 지정이 동시에 와도 10명을 넘지 않게 해요.
 */
export async function lockClassBoothIds(
  classId: number,
  connection: PoolConnection,
): Promise<number[]> {
  const [rows] = await connection.execute<IdRow[]>(
    `SELECT id
     FROM booths
     WHERE class_id = ?
       AND deleted_at IS NULL
     ORDER BY id
     FOR UPDATE`,
    [classId],
  );
  return rows.map((row) => row.id);
}

/** 부스의 살아 있는 캐셔 수 */
export async function countActiveCashiers(
  boothId: number,
  connection: PoolConnection,
): Promise<number> {
  const [rows] = await connection.execute<CountRow[]>(
    `SELECT COUNT(*) AS count
     FROM booth_cashiers
     WHERE booth_id = ?
       AND deleted_at IS NULL`,
    [boothId],
  );
  return Number(rows[0]?.count ?? 0);
}

/** 이 회원의 살아 있는 캐셔 지정 id (없으면 null) */
export async function findActiveCashierId(
  boothId: number,
  userId: number,
  connection: PoolConnection,
): Promise<number | null> {
  const [rows] = await connection.execute<IdRow[]>(
    `SELECT id
     FROM booth_cashiers
     WHERE booth_id = ?
       AND user_id = ?
       AND deleted_at IS NULL
     ORDER BY id
     LIMIT 1`,
    [boothId, userId],
  );
  return rows.length > 0 ? rows[0].id : null;
}

/** 캐셔로 지정해요. (앱에서 반장이 지정 → assigned_by_user_id) */
export async function insertCashier(
  boothId: number,
  userId: number,
  assignedByUserId: number,
  connection: PoolConnection,
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO booth_cashiers (booth_id, user_id, assigned_by_user_id)
     VALUES (?, ?, ?)`,
    [boothId, userId, assignedByUserId],
  );
  return result.insertId;
}

/** 캐셔 지정을 해제해요. (소프트 삭제) */
export async function deleteCashier(id: number, connection: PoolConnection): Promise<void> {
  await connection.execute(
    `UPDATE booth_cashiers
     SET deleted_at = CURRENT_TIMESTAMP(3)
     WHERE id = ?
       AND deleted_at IS NULL`,
    [id],
  );
}

/** 학생 확인(인증) 처리. 이미 확인된 회원은 바꾸지 않아요. */
export async function markVerified(
  userId: number,
  verifiedByUserId: number,
  connection: PoolConnection,
): Promise<void> {
  await connection.execute(
    `UPDATE users
     SET verified_at = CURRENT_TIMESTAMP(3),
         verified_by_user_id = ?
     WHERE id = ?
       AND verified_at IS NULL
       AND deleted_at IS NULL`,
    [verifiedByUserId, userId],
  );
}
