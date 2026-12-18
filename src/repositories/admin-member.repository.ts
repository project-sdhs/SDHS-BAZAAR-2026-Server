import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type { AuthProvider } from '../models/user.model.js';
import type { SchoolMemberSource } from '../models/school-member.model.js';

/**
 * SRV-36: 회원 · 학교 명부 SQL
 *
 * 백오피스 회원 화면은 `users`(앱 회원) · `school_members`(학교 명부) · `classes`(반)를
 * 한 줄로 붙여 읽어요. 명부에 없는 방문객도 회원 목록에 나와야 해서 `users` 를 기준으로
 * LEFT JOIN 해요. (`sm.id IS NULL` = 명부에 연결되지 않은 회원)
 *
 * 범위(scope)가 있는 화면(반장)을 위해 `classIds` 로 반을 좁힐 수 있어요.
 * 반장은 자기 반 회원만 보고, 관리자 · 선생님은 `classIds: null`(전체)로 불러요.
 */

/* ─────────────────────────── 반 목록 ─────────────────────────── */

interface AdminClassRow extends RowDataPacket {
  id: number;
  grade: number;
  class_no: number;
  assigned_count: number | string;
  booth_id: number | null;
  booth_name: string | null;
  leader_user_id: number | null;
  leader_name: string | null;
}

export interface AdminClassRecord {
  id: number;
  grade: number;
  classNo: number;
  assignedCount: number;
  booth: { id: number; name: string } | null;
  leader: { userId: number; name: string | null } | null;
}

function toAdminClass(row: AdminClassRow): AdminClassRecord {
  return {
    id: row.id,
    grade: row.grade,
    classNo: row.class_no,
    assignedCount: Number(row.assigned_count),
    booth:
      row.booth_id === null || row.booth_name === null
        ? null
        : { id: row.booth_id, name: row.booth_name },
    // 반장 표시가 있어도 앱에 가입하지 않았으면 회원 id 가 없어서 leader 는 null 이에요.
    leader:
      row.leader_user_id === null ? null : { userId: row.leader_user_id, name: row.leader_name },
  };
}

/**
 * 반 목록 (학년 · 반 순)
 *
 * - `assignedCount`: 그 반에 배정된 학생 수 (명부의 학생만 — 선생님은 반에 들어가지 않아요)
 * - `booth`: 그 반의 부스. 정상적으로는 하나이고, 여럿이면 id 가 가장 작은 부스를 보여 줘요.
 * - `leader`: 그 반의 반장과 연결된 앱 회원. 반장이 앱에 가입하지 않았으면 `null` 이에요.
 * - `classIds` 를 주면 그 반만 (빈 배열이면 결과도 없어요)
 */
export async function findClasses({
  classIds,
  grade,
}: {
  classIds: readonly number[] | null;
  grade?: number | undefined;
}): Promise<AdminClassRecord[]> {
  if (classIds !== null && classIds.length === 0) {
    return [];
  }

  const conditions = ['c.deleted_at IS NULL'];
  const params: (number | string)[] = [];

  if (classIds !== null) {
    conditions.push(`c.id IN (${classIds.map(() => '?').join(', ')})`);
    params.push(...classIds);
  }
  if (grade !== undefined) {
    conditions.push('c.grade = ?');
    params.push(grade);
  }

  const [rows] = await getPool().execute<AdminClassRow[]>(
    `SELECT
       c.id,
       c.grade,
       c.class_no,
       (SELECT COUNT(*)
          FROM school_members sm
         WHERE sm.class_id = c.id
           AND sm.member_type = 'student'
           AND sm.deleted_at IS NULL) AS assigned_count,
       b.id AS booth_id,
       b.name AS booth_name,
       lu.id AS leader_user_id,
       lu.name AS leader_name
     FROM classes c
     LEFT JOIN booths b
       ON b.id = (SELECT MIN(b2.id)
                    FROM booths b2
                   WHERE b2.class_id = c.id
                     AND b2.deleted_at IS NULL)
     LEFT JOIN school_members lm
       ON lm.id = (SELECT MIN(sm2.id)
                     FROM school_members sm2
                    WHERE sm2.class_id = c.id
                      AND sm2.is_class_leader = TRUE
                      AND sm2.deleted_at IS NULL)
     LEFT JOIN users lu
       ON lu.school_member_id = lm.id
      AND lu.deleted_at IS NULL
     WHERE ${conditions.join(' AND ')}
     ORDER BY c.grade, c.class_no`,
    params,
  );

  return rows.map(toAdminClass);
}

/* ─────────────────────────── 회원 목록 ─────────────────────────── */

interface AdminMemberRow extends RowDataPacket {
  user_id: number;
  name: string | null;
  email: string | null;
  auth_provider: AuthProvider;
  google_hosted_domain: string | null;
  verified_at: Date | null;
  credit_balance: number | string;
  created_at: Date;
  member_id: number | null;
  member_name: string | null;
  member_type: 'student' | 'teacher' | null;
  class_id: number | null;
  student_no: string | null;
  is_class_leader: number | null;
  source: SchoolMemberSource | null;
  grade: number | null;
  class_no: number | null;
}

export interface AdminMemberRecord {
  userId: number;
  name: string | null;
  email: string | null;
  authProvider: AuthProvider;
  googleHostedDomain: string | null;
  verifiedAt: string | null;
  creditBalance: number;
  joinedAt: string;
  memberId: number | null;
  /** 명부의 이름 (회원 이름이 비어 있을 때 대신 써요) */
  memberName: string | null;
  memberType: 'student' | 'teacher' | null;
  classId: number | null;
  studentNo: string | null;
  isClassLeader: boolean;
  source: SchoolMemberSource | null;
  grade: number | null;
  classNo: number | null;
}

function toAdminMember(row: AdminMemberRow): AdminMemberRecord {
  const creditBalance = Number(row.credit_balance);
  if (!Number.isSafeInteger(creditBalance)) {
    throw new Error('credit_balance 값이 JavaScript 안전 정수 범위를 초과했습니다.');
  }

  return {
    userId: row.user_id,
    name: row.name,
    email: row.email,
    authProvider: row.auth_provider,
    googleHostedDomain: row.google_hosted_domain,
    verifiedAt: row.verified_at?.toISOString() ?? null,
    creditBalance,
    joinedAt: row.created_at.toISOString(),
    memberId: row.member_id,
    memberName: row.member_name,
    memberType: row.member_type,
    classId: row.class_id,
    studentNo: row.student_no,
    isClassLeader: row.is_class_leader === 1,
    source: row.source,
    grade: row.grade,
    classNo: row.class_no,
  };
}

/** 회원 목록 · CSV 가 함께 쓰는 조건 */
export interface AdminMemberFilter {
  userId?: number;
  /** 반 범위. null 이면 전체 (관리자 · 선생님) */
  classIds: readonly number[] | null;
  classId?: number | undefined;
  /** 학년(1~3). 반 정보가 없는 회원(방문객)은 학년 필터에서 빠져요. */
  grade?: number | undefined;
  q?: string | undefined;
  status?: 'verified' | 'pending_verification' | 'unlinked' | undefined;
  accountType?: 'student' | 'teacher' | 'visitor' | undefined;
}

/** LIKE 검색어에서 `%` · `_` · `\` 를 글자 그대로 찾게 해요. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * 회원 목록의 FROM · WHERE 를 만들어요. (목록 · 개수 · CSV 가 같은 조건을 써요)
 *
 * - `users` 기준이라 명부에 없는 방문객도 나와요. (`sm.id IS NULL`)
 * - 반 범위(`classIds`)는 명부의 반으로만 좁혀요. 그래서 방문객은 반 범위 화면에 나오지 않아요.
 */
function memberWhere(filter: AdminMemberFilter): {
  from: string;
  where: string;
  params: (string | number)[];
} {
  const conditions = ['u.deleted_at IS NULL'];
  const params: (string | number)[] = [];

  const from = `FROM users u
     LEFT JOIN school_members sm
       ON sm.id = u.school_member_id
      AND sm.deleted_at IS NULL
     LEFT JOIN classes c
       ON c.id = sm.class_id
      AND c.deleted_at IS NULL`;

  if (filter.userId !== undefined) {
    conditions.push('u.id = ?');
    params.push(filter.userId);
  }
  if (filter.classIds !== null) {
    if (filter.classIds.length === 0) {
      conditions.push('1 = 0');
    } else {
      conditions.push(`sm.class_id IN (${filter.classIds.map(() => '?').join(', ')})`);
      params.push(...filter.classIds);
    }
  }

  if (filter.classId !== undefined) {
    conditions.push('sm.class_id = ?');
    params.push(filter.classId);
  }

  if (filter.grade !== undefined) {
    conditions.push('c.grade = ?');
    params.push(filter.grade);
  }

  if (filter.accountType === 'visitor') {
    conditions.push('sm.id IS NULL');
  } else if (filter.accountType === 'student') {
    conditions.push(`sm.member_type = 'student'`);
  } else if (filter.accountType === 'teacher') {
    conditions.push(`sm.member_type = 'teacher'`);
  }

  if (filter.status === 'verified') {
    conditions.push('sm.id IS NOT NULL AND u.verified_at IS NOT NULL');
  } else if (filter.status === 'pending_verification') {
    conditions.push('sm.id IS NOT NULL AND u.verified_at IS NULL');
  } else if (filter.status === 'unlinked') {
    conditions.push('sm.id IS NULL');
  }

  const q = filter.q?.trim();
  if (q) {
    const like = `%${escapeLike(q)}%`;
    conditions.push('(u.name LIKE ? OR u.email LIKE ? OR sm.student_no LIKE ?)');
    params.push(like, like, like);
  }

  return { from, where: conditions.join(' AND '), params };
}

/** 회원 목록 한 페이지 (학년 · 반 · 학번 순, 명부에 없는 회원은 맨 뒤) */
export async function findMembers(
  filter: AdminMemberFilter,
  { limit, offset }: { limit: number; offset: number },
): Promise<AdminMemberRecord[]> {
  const { from, where, params } = memberWhere(filter);

  const [rows] = await getPool().execute<AdminMemberRow[]>(
    `SELECT
       u.id AS user_id,
       u.name,
       u.email,
       u.auth_provider,
       u.google_hosted_domain,
       u.verified_at,
       u.credit_balance,
       u.created_at,
       sm.id AS member_id,
       sm.name AS member_name,
       sm.member_type,
       sm.class_id,
       sm.student_no,
       sm.is_class_leader,
       sm.source,
       c.grade,
       c.class_no
     ${from}
     WHERE ${where}
     ORDER BY (sm.class_id IS NULL), c.grade, c.class_no, sm.student_no, u.id
     LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );

  return rows.map(toAdminMember);
}

/** CSV: 페이지 없이 같은 조건 전체 (학년 · 반 · 학번 순) */
export async function findMembersForExport(
  filter: AdminMemberFilter,
): Promise<AdminMemberRecord[]> {
  const { from, where, params } = memberWhere(filter);

  const [rows] = await getPool().execute<AdminMemberRow[]>(
    `SELECT
       u.id AS user_id,
       u.name,
       u.email,
       u.auth_provider,
       u.google_hosted_domain,
       u.verified_at,
       u.credit_balance,
       u.created_at,
       sm.id AS member_id,
       sm.name AS member_name,
       sm.member_type,
       sm.class_id,
       sm.student_no,
       sm.is_class_leader,
       sm.source,
       c.grade,
       c.class_no
     ${from}
     WHERE ${where}
     ORDER BY (sm.class_id IS NULL), c.grade, c.class_no, sm.student_no, u.id`,
    params,
  );

  return rows.map(toAdminMember);
}

/** 같은 조건의 전체 인원 (total) */
export async function countMembers(filter: AdminMemberFilter): Promise<number> {
  const { from, where, params } = memberWhere(filter);

  const [rows] = await getPool().execute<(RowDataPacket & { total: number | string })[]>(
    `SELECT COUNT(*) AS total ${from} WHERE ${where}`,
    params,
  );

  return Number(rows[0].total);
}

/** 회원 통계 (API 문서 stats) */
export interface AdminMemberStatRow {
  students: number;
  appJoined: number;
  unlinked: number;
  pendingVerification: number;
  teachers: number;
  schoolNoGroup: number;
}

/**
 * 회원 통계를 읽어요.
 *
 * 1) 명부 기준 — 학생수 · 앱 가입수 · 확인 전 · 선생님수 · 그룹 미연결
 * 2) 명부에 없는 회원(방문객) — 반 범위 화면에서는 0 (그 반과 상관없는 사람이에요)
 * 3) 선생님 — 반 범위 화면에서는 명부의 선생님이 그 반에 없어서 담당 반(`class_teachers`)으로 세요
 */
export async function findMemberStats({
  classIds,
}: {
  classIds: readonly number[] | null;
}): Promise<AdminMemberStatRow> {
  if (classIds !== null && classIds.length === 0) {
    return {
      students: 0,
      appJoined: 0,
      unlinked: 0,
      pendingVerification: 0,
      teachers: 0,
      schoolNoGroup: 0,
    };
  }

  const inScope =
    classIds === null ? '' : `AND sm.class_id IN (${classIds.map(() => '?').join(', ')})`;
  const scopeParams = classIds === null ? [] : [...classIds];

  const [rosterRows] = await getPool().execute<
    (RowDataPacket & {
      students: number | string;
      app_joined: number | string;
      pending_verification: number | string;
      teachers: number | string;
      school_no_group: number | string;
    })[]
  >(
    `SELECT
       COUNT(CASE WHEN sm.member_type = 'student' THEN 1 END) AS students,
       COUNT(CASE WHEN sm.member_type = 'student' AND u.id IS NOT NULL THEN 1 END) AS app_joined,
       COUNT(CASE WHEN u.id IS NOT NULL AND u.verified_at IS NULL THEN 1 END) AS pending_verification,
       COUNT(CASE WHEN sm.member_type = 'teacher' THEN 1 END) AS teachers,
       COUNT(CASE WHEN sm.google_group_id IS NULL THEN 1 END) AS school_no_group
     FROM school_members sm
     LEFT JOIN users u
       ON u.school_member_id = sm.id
      AND u.deleted_at IS NULL
     WHERE sm.deleted_at IS NULL
       ${inScope}`,
    scopeParams,
  );

  const roster = rosterRows[0];
  const stats: AdminMemberStatRow = {
    students: Number(roster.students),
    appJoined: Number(roster.app_joined),
    pendingVerification: Number(roster.pending_verification),
    teachers: Number(roster.teachers),
    schoolNoGroup: Number(roster.school_no_group),
    unlinked: 0,
  };

  if (classIds === null) {
    const [unlinkedRows] = await getPool().execute<(RowDataPacket & { total: number | string })[]>(
      `SELECT COUNT(*) AS total
         FROM users u
         LEFT JOIN school_members sm
           ON sm.id = u.school_member_id
          AND sm.deleted_at IS NULL
        WHERE u.deleted_at IS NULL
          AND sm.id IS NULL`,
    );
    stats.unlinked = Number(unlinkedRows[0].total);
    return stats;
  }

  // 반 범위: 학생은 그 반 학생만 세고, 선생님은 그 반을 맡은 선생님으로 세요.
  const [teacherRows] = await getPool().execute<(RowDataPacket & { total: number | string })[]>(
    `SELECT COUNT(DISTINCT ct.school_member_id) AS total
       FROM class_teachers ct
       JOIN school_members sm
         ON sm.id = ct.school_member_id
        AND sm.deleted_at IS NULL
      WHERE ct.deleted_at IS NULL
        AND ct.class_id IN (${classIds.map(() => '?').join(', ')})`,
    [...classIds],
  );
  stats.teachers = Number(teacherRows[0].total);

  return stats;
}

/* ──────────────── 목록 한 페이지에 필요한 부가 정보 ──────────────── */

/** 이 회원들이 캐셔로 지정된 부스가 있는지 (역할 계산에 써요 — SRV-08 과 같은 규칙) */
export async function findCashierUserIds(userIds: readonly number[]): Promise<number[]> {
  if (userIds.length === 0) {
    return [];
  }

  const [rows] = await getPool().execute<(RowDataPacket & { user_id: number })[]>(
    `SELECT DISTINCT bc.user_id
       FROM booth_cashiers bc
       JOIN booths b
         ON b.id = bc.booth_id
      WHERE bc.user_id IN (${userIds.map(() => '?').join(', ')})
        AND bc.deleted_at IS NULL
        AND b.deleted_at IS NULL
      ORDER BY bc.user_id`,
    [...userIds],
  );

  return rows.map((row) => row.user_id);
}

/** 선생님들의 담당 반 (목록의 teacherClasses) */
export interface TeacherClassRecord {
  schoolMemberId: number;
  classId: number;
  grade: number;
  classNo: number;
  homeroom: boolean;
}

export async function findTeacherClasses(
  schoolMemberIds: readonly number[],
): Promise<TeacherClassRecord[]> {
  if (schoolMemberIds.length === 0) {
    return [];
  }

  const [rows] = await getPool().execute<
    (RowDataPacket & {
      school_member_id: number;
      class_id: number;
      grade: number;
      class_no: number;
      is_homeroom: number;
    })[]
  >(
    `SELECT ct.school_member_id, ct.class_id, c.grade, c.class_no, ct.is_homeroom
       FROM class_teachers ct
       JOIN classes c
         ON c.id = ct.class_id
        AND c.deleted_at IS NULL
      WHERE ct.school_member_id IN (${schoolMemberIds.map(() => '?').join(', ')})
        AND ct.deleted_at IS NULL
      ORDER BY ct.school_member_id, c.grade, c.class_no`,
    [...schoolMemberIds],
  );

  return rows.map((row) => ({
    schoolMemberId: row.school_member_id,
    classId: row.class_id,
    grade: row.grade,
    classNo: row.class_no,
    homeroom: row.is_homeroom === 1,
  }));
}

/* ─────────────────────────── 학생 일괄 확인 ─────────────────────────── */

interface VerifyCandidateRow extends RowDataPacket {
  id: number;
  verified_at: Date | null;
  member_id: number | null;
  class_id: number | null;
}

export interface VerifyCandidate {
  userId: number;
  verifiedAt: string | null;
  /** 명부 id. null 이면 명부 미연결(방문객 · 탈퇴한 명부) */
  memberId: number | null;
  /** 명부의 반 id. 선생님처럼 반이 없는 명부면 null */
  classId: number | null;
}

/**
 * 일괄 확인 요청에 들어온 회원을 잠그고(`FOR UPDATE`) 지금 상태를 읽어요.
 *
 * 여기서는 아무것도 걸러내지 않아요. 명부 미연결 · 범위 밖 · 없는 회원이 섞였는지는
 * 호출한 쪽(SRV-36 서비스)이 전체를 보고 판단해요. (하나라도 잘못되면 전부 취소)
 * 탈퇴한 회원은 결과에 없어요.
 */
export async function findVerifyCandidates(
  connection: PoolConnection,
  userIds: readonly number[],
): Promise<VerifyCandidate[]> {
  if (userIds.length === 0) {
    return [];
  }

  const [rows] = await connection.execute<VerifyCandidateRow[]>(
    `SELECT u.id, u.verified_at, sm.id AS member_id, sm.class_id
       FROM users u
       LEFT JOIN school_members sm
         ON sm.id = u.school_member_id
        AND sm.deleted_at IS NULL
      WHERE u.id IN (${userIds.map(() => '?').join(', ')})
        AND u.deleted_at IS NULL
      ORDER BY u.id
      FOR UPDATE`,
    [...userIds],
  );

  return rows.map((row) => ({
    userId: row.id,
    verifiedAt: row.verified_at?.toISOString() ?? null,
    memberId: row.member_id,
    classId: row.class_id,
  }));
}

/**
 * 아직 확인 전인 회원을 확인 처리해요. (확인한 관리자 · 시각을 남겨요)
 * 이미 확인된 회원은 건드리지 않아 처음 확인한 시각 · 관리자가 그대로 남아요.
 * 돌려주는 값은 이번에 바꾼 행 수예요.
 */
export async function markVerified(
  connection: PoolConnection,
  userIds: readonly number[],
  adminId: number,
): Promise<number> {
  if (userIds.length === 0) {
    return 0;
  }

  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE users
        SET verified_at = CURRENT_TIMESTAMP(3),
            verified_by_admin_id = ?
      WHERE id IN (${userIds.map(() => '?').join(', ')})
        AND verified_at IS NULL
        AND deleted_at IS NULL`,
    [adminId, ...userIds],
  );

  return result.affectedRows;
}
