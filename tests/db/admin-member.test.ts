import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import type { AdminAccount } from '../../src/models/admin-account.model.js';
import type { AdminScope } from '../../src/models/admin-scope.model.js';
import * as adminMemberRepository from '../../src/repositories/admin-member.repository.js';
import {
  exportMembersCsv,
  listClasses,
  listMembers,
  verifyMembers,
} from '../../src/services/admin-member.service.js';

/**
 * SRV-36 회원 · 학교 명부 — 실제 MySQL 에서.
 *
 * SQL(LEFT JOIN · 통계 집계 · FOR UPDATE · CSV)이 맞아야 해서 DB 테스트로 확인해요.
 * 다른 테스트와 겹치지 않게 반(3학년 9 · 10반)과 회원을 직접 만들고, 끝나면 지워요.
 */

const seed = `pr36-${process.pid}-${Date.now()}`;

const ids = {
  classes: [] as number[],
  adminIds: [] as number[],
  memberIds: [] as number[],
  userIds: [] as number[],
  boothIds: [] as number[],
};

let classA: number;
let classB: number;
let adminId: number;
let memberLeader: number;
let member1: number;
let member2: number;
let memberTeacher: number;
let uLeader: number;
let u1: number;
let u2: number;
let uVisitor: number;
let uTeacher: number;
let boothA: number;

/** 명부 · 회원을 넣기 전의 전체 통계 (테스트는 이 값과의 차이를 봐요) */
let baselineStats: Awaited<ReturnType<typeof adminMemberRepository.findMemberStats>>;

/** 관리자 · 선생님처럼 모든 반을 보는 범위 (SRV-09) */
const allScope: AdminScope = {
  role: 'admin',
  all: true,
  boothIds: [],
  classIds: [],
  canReviewPayments: true,
  canReviewCharges: true,
};

const adminAccount: AdminAccount = {
  id: 0, // beforeAll 에서 진짜 id 로 바꿔요
  email: `admin-${seed}@example.test`,
  name: '정하늘',
  role: 'admin',
  scopeAll: true,
  canReviewPayments: true,
  canReviewCharges: true,
  userId: null,
  disabledAt: null,
  lastLoginAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  deletedAt: null,
};

async function insert(table: string, row: Record<string, unknown>): Promise<number> {
  const columns = Object.keys(row);
  const [result] = await getPool().query<ResultSetHeader>(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    Object.values(row),
  );
  return result.insertId;
}

async function createMember({
  name,
  memberType,
  classId,
  studentNo,
  isClassLeader = false,
}: {
  name: string;
  memberType: 'student' | 'teacher';
  classId: number | null;
  studentNo: string | null;
  isClassLeader?: boolean;
}): Promise<number> {
  const id = await insert('school_members', {
    email: `${name}-${seed}@sdh.hs.kr`,
    name,
    member_type: memberType,
    class_id: classId,
    student_no: studentNo,
    is_class_leader: isClassLeader,
    source: 'manual',
  });
  ids.memberIds.push(id);
  return id;
}

async function createUser({
  name,
  memberId,
  verifiedAt = null,
  hostedDomain = 'sdh.hs.kr',
}: {
  name: string;
  memberId: number | null;
  verifiedAt?: Date | null;
  hostedDomain?: string | null;
}): Promise<number> {
  const id = await insert('users', {
    auth_provider: 'google',
    auth_subject: `${name}-${seed}`,
    email: memberId === null ? `${name}-${seed}@gmail.com` : `${name}-${seed}@sdh.hs.kr`,
    google_hosted_domain: hostedDomain,
    name,
    school_member_id: memberId,
    verified_at: verifiedAt,
    verified_by_admin_id: verifiedAt === null ? null : adminId,
    credit_balance: 1000,
  });
  ids.userIds.push(id);
  return id;
}

beforeAll(async () => {
  // 1) 지금 전체 통계 (테스트가 넣은 만큼만 늘어야 해요)
  baselineStats = await adminMemberRepository.findMemberStats({ classIds: null });

  // 2) 반 · 관리자 계정
  classA = await insert('classes', { grade: 3, class_no: 9 });
  classB = await insert('classes', { grade: 3, class_no: 10 });
  ids.classes.push(classA, classB);

  adminId = await insert('admin_accounts', {
    email: `admin-${seed}@example.test`,
    name: '정하늘',
    role: 'admin',
    scope_all: true,
    can_review_payments: true,
    can_review_charges: true,
  });
  ids.adminIds.push(adminId);
  adminAccount.id = adminId;

  // 3) 명부 (A반 학생 2명 + 반장, B반 학생 1명, 선생님 1명)
  memberLeader = await createMember({
    name: '반장학생',
    memberType: 'student',
    classId: classA,
    studentNo: '3901',
    isClassLeader: true,
  });
  member1 = await createMember({
    name: '일번학생',
    memberType: 'student',
    classId: classA,
    studentNo: '3902',
  });
  member2 = await createMember({
    name: '이번학생',
    memberType: 'student',
    classId: classB,
    studentNo: '3910',
  });
  memberTeacher = await createMember({
    name: '담임선생님',
    memberType: 'teacher',
    classId: null,
    studentNo: null,
  });

  await insert('class_teachers', {
    class_id: classA,
    school_member_id: memberTeacher,
    is_homeroom: true,
  });

  // 4) 앱 회원 (반장 · 확인 전 학생 · 다른 반 학생 · 방문객 · 선생님)
  uLeader = await createUser({
    name: '반장학생',
    memberId: memberLeader,
    verifiedAt: new Date('2026-10-20T01:30:00.000Z'),
  });
  u1 = await createUser({ name: '일번학생', memberId: member1 });
  u2 = await createUser({ name: '이번학생', memberId: member2 });
  uVisitor = await createUser({
    name: '방문객',
    memberId: null,
    hostedDomain: null,
  });
  uTeacher = await createUser({
    name: '담임선생님',
    memberId: memberTeacher,
    verifiedAt: new Date('2026-10-20T02:00:00.000Z'),
  });

  // 5) A반 부스 · 캐셔 지정 (일번학생 → role cashier)
  boothA = await insert('booths', {
    class_id: classA,
    name: '3-9 테스트부스',
    category: '간식',
    type: 'normal',
    manual_status: 'open',
    hidden: false,
    open_time: '10:00:00',
    close_time: '15:00:00',
    booth_code: '393939',
  });
  ids.boothIds.push(boothA);

  await insert('booth_cashiers', {
    booth_id: boothA,
    user_id: u1,
  });
});

afterAll(async () => {
  try {
    const pool = getPool();

    if (ids.userIds.length > 0) {
      const placeholders = ids.userIds.map(() => '?').join(', ');
      await pool.execute(
        `DELETE FROM audit_logs WHERE target_type = 'users' AND target_id IN (${placeholders})`,
        ids.userIds,
      );
      // 확인한 관리자 · 캐셔 지정이 남아 있으면 관리자 계정 · 부스를 지울 수 없어요.
      await pool.execute(
        `UPDATE users SET verified_by_admin_id = NULL, verified_by_user_id = NULL
          WHERE id IN (${placeholders})`,
        ids.userIds,
      );
      await pool.execute(
        `DELETE FROM booth_cashiers WHERE user_id IN (${placeholders})`,
        ids.userIds,
      );
    }

    if (ids.memberIds.length > 0) {
      await pool.execute(
        `DELETE FROM class_teachers WHERE school_member_id IN (${ids.memberIds.map(() => '?').join(', ')})`,
        ids.memberIds,
      );
    }

    if (ids.userIds.length > 0) {
      await pool.execute(
        `DELETE FROM users WHERE id IN (${ids.userIds.map(() => '?').join(', ')})`,
        ids.userIds,
      );
    }
    if (ids.boothIds.length > 0) {
      await pool.execute(
        `DELETE FROM booths WHERE id IN (${ids.boothIds.map(() => '?').join(', ')})`,
        ids.boothIds,
      );
    }
    if (ids.memberIds.length > 0) {
      await pool.execute(
        `DELETE FROM school_members WHERE id IN (${ids.memberIds.map(() => '?').join(', ')})`,
        ids.memberIds,
      );
    }
    if (ids.classes.length > 0) {
      await pool.execute(
        `DELETE FROM classes WHERE id IN (${ids.classes.map(() => '?').join(', ')})`,
        ids.classes,
      );
    }
    if (ids.adminIds.length > 0) {
      await pool.execute(
        `DELETE FROM admin_accounts WHERE id IN (${ids.adminIds.map(() => '?').join(', ')})`,
        ids.adminIds,
      );
    }
  } finally {
    await closePool();
  }
});

describe('GET /admin/classes (DB)', () => {
  it('배정 인원 · 부스 · 반장을 한 번에 읽는다', async () => {
    const { items } = await listClasses(allScope, { grade: 3 });

    const a = items.find((item) => item.id === classA);
    const b = items.find((item) => item.id === classB);

    expect(a).toEqual({
      id: classA,
      grade: 3,
      classNo: 9,
      name: '3학년 9반',
      assignedCount: 2,
      booth: { id: boothA, name: '3-9 테스트부스' },
      leader: { userId: uLeader, name: '반장학생' },
    });
    // B반은 부스도 반장도 없어요.
    expect(b).toEqual({
      id: classB,
      grade: 3,
      classNo: 10,
      name: '3학년 10반',
      assignedCount: 1,
      booth: null,
      leader: null,
    });
  });

  it('학년으로 거르고, 범위를 넘기면 그 반만 읽는다', async () => {
    const grade2 = await listClasses(allScope, { grade: 2 });
    expect(grade2.items.some((item) => item.id === classA)).toBe(false);

    const scoped = await listClasses({ ...allScope, all: false, classIds: [classB] }, {});
    expect(scoped.items.map((item) => item.id)).toEqual([classB]);
  });
});

describe('GET /admin/members (DB)', () => {
  it('A반 회원 2명을 역할 · 상태까지 채워 돌려준다', async () => {
    const page = await listMembers(allScope, {
      page: 1,
      size: 50,
      classId: classA,
      q: undefined,
      status: undefined,
      accountType: undefined,
    });

    expect(page.total).toBe(2);
    expect(page.items.map((item) => item.userId)).toEqual([uLeader, u1]);

    const leader = page.items[0];
    expect(leader).toMatchObject({
      userId: uLeader,
      name: '반장학생',
      accountType: 'student',
      schoolAccount: true,
      studentNo: '3901',
      role: 'class_leader',
      status: 'verified',
      assignmentSource: 'manual',
      class: { id: classA, grade: 3, classNo: 9, name: '3학년 9반' },
      creditBalance: 1000,
    });

    // 캐셔로 지정된 학생 (SRV-08 과 같은 규칙)
    expect(page.items[1]).toMatchObject({
      userId: u1,
      role: 'cashier',
      status: 'pending_verification',
      studentNo: '3902',
    });
  });

  it('선생님은 role teacher · 담당 반(teacherClasses)이 붙는다', async () => {
    const page = await listMembers(allScope, {
      page: 1,
      size: 50,
      classId: undefined,
      q: '담임선생님',
      status: undefined,
      accountType: undefined,
    });

    const teacher = page.items.find((item) => item.userId === uTeacher);
    expect(teacher).toMatchObject({
      accountType: 'teacher',
      role: 'teacher',
      status: 'verified',
      class: null,
    });
    expect(teacher?.teacherClasses).toEqual([
      { id: classA, grade: 3, classNo: 9, name: '3학년 9반', homeroom: true },
    ]);
  });

  it('상태 · 계정 종류 · 검색으로 거른다', async () => {
    const pending = await listMembers(allScope, {
      page: 1,
      size: 50,
      classId: classA,
      q: undefined,
      status: 'pending_verification',
      accountType: undefined,
    });
    expect(pending.items.map((item) => item.userId)).toEqual([u1]);

    const visitors = await listMembers(allScope, {
      page: 1,
      size: 50,
      classId: undefined,
      q: '방문객',
      status: undefined,
      accountType: 'visitor',
    });
    expect(visitors.items.map((item) => item.userId)).toEqual([uVisitor]);
    expect(visitors.items[0]).toMatchObject({
      accountType: 'visitor',
      role: 'student',
      status: 'unlinked',
      assignmentSource: 'none',
      class: null,
      schoolAccount: false,
    });

    // 학번으로 찾기 (이름 · 이메일도 같은 검색어로 찾아요)
    const byStudentNo = await listMembers(allScope, {
      page: 1,
      size: 50,
      classId: undefined,
      q: '3910',
      status: undefined,
      accountType: undefined,
    });
    expect(byStudentNo.items.map((item) => item.userId)).toEqual([u2]);
  });

  it('페이지를 나눠도 total 은 같다', async () => {
    const first = await listMembers(allScope, {
      page: 1,
      size: 1,
      classId: classA,
      q: undefined,
      status: undefined,
      accountType: undefined,
    });
    const second = await listMembers(allScope, {
      page: 2,
      size: 1,
      classId: classA,
      q: undefined,
      status: undefined,
      accountType: undefined,
    });

    expect(first.total).toBe(2);
    expect(second.total).toBe(2);
    expect(first.items).toHaveLength(1);
    expect(second.items).toHaveLength(1);
    expect(second.items[0].userId).not.toBe(first.items[0].userId);
  });

  it('학년(grade)으로 거르고 total · CSV 에도 같은 조건을 쓴다 (stats 는 그대로)', async () => {
    const grade3 = await listMembers(allScope, {
      page: 1,
      size: 50,
      classId: classA,
      grade: 3,
      q: undefined,
      status: undefined,
      accountType: undefined,
    });
    expect(grade3.total).toBe(2);
    expect(grade3.items.map((item) => item.userId)).toEqual([uLeader, u1]);

    const grade1 = await listMembers(allScope, {
      page: 1,
      size: 50,
      classId: classA,
      grade: 1,
      q: undefined,
      status: undefined,
      accountType: undefined,
    });
    expect(grade1.total).toBe(0);
    expect(grade1.items).toEqual([]);
    // stats 는 검색 · 학년 · 반 필터와 무관한 담당 범위 전체예요.
    expect(grade1.stats).toEqual(grade3.stats);
    expect(grade3.stats).toEqual(await adminMemberRepository.findMemberStats({ classIds: null }));

    const csv = await exportMembersCsv(allScope, {
      classId: classA,
      grade: 1,
      q: undefined,
      status: undefined,
      accountType: undefined,
    });
    expect(csv.replace('\uFEFF', '')).toBe(
      '회원 ID,이름,이메일,계정 종류,학번,반,역할,배정 출처,상태,크레딧,가입일\r\n',
    );
  });
});

describe('회원 통계 (DB)', () => {
  it('전체 통계는 넣은 만큼만 늘어난다', async () => {
    const stats = await adminMemberRepository.findMemberStats({ classIds: null });

    // 학생 3명(반장 · 일번 · 이번) · 선생님 1명
    expect(stats.students - baselineStats.students).toBe(3);
    // 그중 앱에 가입한 학생 3명 (appJoined 는 학생만 세요)
    expect(stats.appJoined - baselineStats.appJoined).toBe(3);
    // 명부에 없는 방문객 1명
    expect(stats.unlinked - baselineStats.unlinked).toBe(1);
    // 확인 전은 2명 (일번학생 · 이번학생 — 반장 · 선생님은 확인됨)
    expect(stats.pendingVerification - baselineStats.pendingVerification).toBe(2);
    expect(stats.teachers - baselineStats.teachers).toBe(1);
    // Google 그룹이 연결되지 않은 명부 4명
    expect(stats.schoolNoGroup - baselineStats.schoolNoGroup).toBe(4);
  });

  it('반 범위 통계는 그 반만 센다', async () => {
    const stats = await adminMemberRepository.findMemberStats({ classIds: [classA] });

    expect(stats.students).toBe(2);
    expect(stats.appJoined).toBe(2);
    expect(stats.pendingVerification).toBe(1);
    expect(stats.teachers).toBe(1);
    expect(stats.schoolNoGroup).toBe(2);
    // 반 범위에서는 방문객(그 반과 상관없는 사람)을 세지 않아요.
    expect(stats.unlinked).toBe(0);
  });
});

describe('POST /admin/members/verify (DB)', () => {
  it('담당 범위 밖 회원이 섞이면 403 이고 아무것도 바꾸지 않는다', async () => {
    await expect(
      verifyMembers({
        scope: { ...allScope, all: false, classIds: [classB] },
        account: adminAccount,
        userIds: [u1, u2],
      }),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    const [userRows] = await getPool().execute<(RowDataPacket & { verified_at: Date | null })[]>(
      'SELECT verified_at FROM users WHERE id IN (?, ?)',
      [u1, u2],
    );
    expect(userRows.map((row) => row.verified_at)).toEqual([null, null]);

    const [auditRows] = await getPool().execute<(RowDataPacket & { id: number })[]>(
      `SELECT id FROM audit_logs WHERE target_type = 'users' AND target_id IN (?, ?)`,
      [u1, u2],
    );
    expect(auditRows).toHaveLength(0);
  });

  it('명부 미연결 · 없는 회원이 섞이면 400 이고 아무것도 바꾸지 않는다', async () => {
    await expect(
      verifyMembers({
        scope: allScope,
        account: adminAccount,
        userIds: [u2, uVisitor],
      }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });

    await expect(
      verifyMembers({
        scope: allScope,
        account: adminAccount,
        userIds: [u2, 999_999_999],
      }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });

    const [userRows] = await getPool().execute<(RowDataPacket & { verified_at: Date | null })[]>(
      'SELECT verified_at FROM users WHERE id IN (?, ?)',
      [u2, uVisitor],
    );
    expect(userRows.map((row) => row.verified_at)).toEqual([null, null]);

    const [auditRows] = await getPool().execute<(RowDataPacket & { id: number })[]>(
      `SELECT id FROM audit_logs WHERE target_type = 'users' AND target_id IN (?, ?)`,
      [u2, uVisitor],
    );
    expect(auditRows).toHaveLength(0);
  });

  it('확인 전 회원만 확인하고 관리 기록을 남긴다', async () => {
    const result = await verifyMembers({
      scope: allScope,
      account: adminAccount,
      userIds: [u1, uLeader],
      requestId: 'req-pr36-verify',
    });

    // u1 만 확인 전이고 uLeader 는 이미 확인됐어요.
    expect(result).toEqual({ verified: 1, alreadyVerified: 1 });

    const [userRows] = await getPool().execute<
      (RowDataPacket & { verified_at: Date | null; verified_by_admin_id: number | null })[]
    >('SELECT verified_by_admin_id, verified_at FROM users WHERE id = ?', [u1]);
    expect(userRows[0].verified_at).not.toBeNull();
    expect(userRows[0].verified_by_admin_id).toBe(adminId);

    // 이미 확인된 회원의 처음 확인 시각은 그대로예요.
    const [leaderRows] = await getPool().execute<(RowDataPacket & { verified_at: Date })[]>(
      'SELECT verified_at FROM users WHERE id = ?',
      [uLeader],
    );
    expect(leaderRows[0].verified_at.toISOString()).toBe('2026-10-20T01:30:00.000Z');

    const [auditRows] = await getPool().execute<
      (RowDataPacket & { action: string; target_id: number; request_id: string | null })[]
    >(
      `SELECT action, target_id, request_id
         FROM audit_logs
        WHERE target_type = 'users' AND target_id IN (?, ?)`,
      [u1, uLeader],
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action: 'member.verify',
      target_id: u1,
      request_id: 'req-pr36-verify',
    });
  });

  it('반장은 자기 반 학생만 확인한다', async () => {
    const result = await verifyMembers({
      scope: {
        role: 'class_leader',
        all: false,
        boothIds: [boothA],
        classIds: [classB],
        canReviewPayments: false,
        canReviewCharges: false,
      },
      account: { ...adminAccount, role: 'class_leader' },
      userIds: [u2],
    });

    expect(result).toEqual({ verified: 1, alreadyVerified: 0 });
  });
});

describe('GET /admin/members/export (DB)', () => {
  it('A반 회원 2명을 BOM · 한국어 헤더 CSV 로 만든다', async () => {
    const csv = await exportMembersCsv(allScope, {
      classId: classA,
      q: undefined,
      status: undefined,
      accountType: undefined,
    });

    expect(
      csv.startsWith(
        '\uFEFF회원 ID,이름,이메일,계정 종류,학번,반,역할,배정 출처,상태,크레딧,가입일',
      ),
    ).toBe(true);

    const lines = csv.replace('\uFEFF', '').trimEnd().split('\r\n');
    expect(lines).toHaveLength(3); // 헤더 + 2명
    expect(lines[1]).toContain('반장학생');
    expect(lines[1]).toContain('3학년 9반');
    expect(lines[1]).toContain('class_leader');
    expect(lines[2]).toContain('cashier');
    // 이 파일의 앞 테스트에서 일번학생을 확인 처리해서 상태는 verified 예요. (상태 칸이 코드로 들어가는지만 봐요)
    expect(lines[2]).toMatch(/,(verified|pending_verification),/);
  });
});
