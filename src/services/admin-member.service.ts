import { SCHOOL_EMAIL_DOMAIN } from '../config/social.js';
import { withTransaction } from '../db/transaction.js';
import type {
  AdminClassItem,
  AdminClassList,
  AdminMemberItem,
  AdminMemberPage,
  ClassesQuery,
  MembersExportQuery,
  MembersQuery,
  VerifyMembersResult,
} from '../models/admin-member.model.js';
import { MEMBERS_CSV_HEADER } from '../models/admin-member.model.js';
import type { AdminScope } from '../models/admin-scope.model.js';
import type { AdminAccount } from '../models/admin-account.model.js';
import type { AccountType, AppRole } from '../models/app-scope.model.js';
import type { AppClass, AppTeacherClass } from '../models/app-user.model.js';
import * as adminMemberRepository from '../repositories/admin-member.repository.js';
import type {
  AdminMemberFilter,
  AdminMemberRecord,
} from '../repositories/admin-member.repository.js';
import * as auditLogRepository from '../repositories/audit-log.repository.js';
import { ForbiddenError } from '../utils/http-error.js';

/**
 * SRV-36: 회원 · 학교 명부 (백오피스)
 *
 * - GET  /admin/classes        : 반 목록 (배정 인원 · 부스 · 반장)
 * - GET  /admin/members        : 회원 목록 · 통계
 * - POST /admin/members/verify : 학생 일괄 확인 (한 트랜잭션 + 관리 기록 SRV-14)
 * - GET  /admin/members/export : 같은 조건의 CSV
 *
 * 담당 범위(SRV-09)는 요청마다 다시 계산한 `AdminScope` 를 그대로 써요.
 * 관리자 · 선생님은 전체(`all`), 반장은 자기 반만 볼 수 있어요. (지금은 라우터가 관리자 · 선생님만 허용)
 */

/** classes 테이블에는 이름 칸이 없어서 "2학년 3반" 처럼 만들어요. (로그인 응답과 같은 규칙) */
function classNameOf(grade: number, classNo: number): string {
  return `${grade}학년 ${classNo}반`;
}

/** 범위 밖 반을 콕 집어 물으면 403 FORBIDDEN (API 문서 「회원 · 학교 명부」의 403) */
function assertClassInScope(scope: AdminScope, classId: number): void {
  if (scope.all || scope.classIds.includes(classId)) {
    return;
  }

  throw new ForbiddenError({ message: '이 반의 회원을 볼 권한이 없어요.' });
}

/** 목록 · CSV · 통계가 함께 쓰는 범위 (반장은 자기 반으로 좁혀요) */
function scopeClassIds(scope: AdminScope): readonly number[] | null {
  return scope.all ? null : scope.classIds;
}

/** GET /admin/classes — 반 목록 (학년 · 반 순) */
export async function listClasses(scope: AdminScope, query: ClassesQuery): Promise<AdminClassList> {
  const records = await adminMemberRepository.findClasses({
    classIds: scopeClassIds(scope),
    grade: query.grade,
  });

  const items: AdminClassItem[] = records.map((record) => ({
    id: record.id,
    grade: record.grade,
    classNo: record.classNo,
    name: classNameOf(record.grade, record.classNo),
    assignedCount: record.assignedCount,
    booth: record.booth,
    leader: record.leader,
  }));

  return { items };
}

/**
 * 회원 한 줄을 API 모양으로 바꿔요.
 *
 * 역할(`role`)은 ERD · SRV-08 과 같은 순서로 정해요. (선생님 > 반장 > 캐셔 > 학생)
 * 캐셔 지정은 목록 한 페이지 분을 한 번에 읽어서(`cashierUserIds`) 회원마다 조회하지 않아요.
 */
function toMemberItem(
  record: AdminMemberRecord,
  {
    cashierUserIds,
    teacherClasses,
  }: {
    cashierUserIds: ReadonlySet<number>;
    teacherClasses: ReadonlyMap<number, AppTeacherClass[]>;
  },
): AdminMemberItem {
  const isTeacher = record.memberId !== null && record.memberType === 'teacher';
  const accountType: AccountType =
    record.memberId === null ? 'visitor' : isTeacher ? 'teacher' : 'student';

  const role: AppRole = isTeacher
    ? 'teacher'
    : record.memberId !== null && record.isClassLeader && record.classId !== null
      ? 'class_leader'
      : cashierUserIds.has(record.userId)
        ? 'cashier'
        : 'student';

  const schoolClass: AppClass | null =
    record.classId === null || record.grade === null || record.classNo === null
      ? null
      : {
          id: record.classId,
          grade: record.grade,
          classNo: record.classNo,
          name: classNameOf(record.grade, record.classNo),
        };

  const status: AdminMemberItem['status'] =
    record.memberId === null
      ? 'unlinked'
      : record.verifiedAt === null
        ? 'pending_verification'
        : 'verified';

  return {
    userId: record.userId,
    // 앱 회원 이름이 비어 있으면 명부의 이름을 써요. (둘 다 없으면 null)
    name: record.name ?? record.memberName,
    email: record.email,
    provider: record.authProvider,
    accountType,
    schoolAccount:
      record.authProvider === 'google' && record.googleHostedDomain === SCHOOL_EMAIL_DOMAIN,
    studentNo: record.studentNo,
    class: schoolClass,
    role,
    teacherClasses: role === 'teacher' ? (teacherClasses.get(record.userId) ?? []) : [],
    assignmentSource: record.source ?? 'none',
    status,
    creditBalance: record.creditBalance,
    joinedAt: record.joinedAt,
  };
}

/** 선생님의 담당 반을 회원 id 별로 모아요. (명부 id 로 읽어서 회원 id 로 바꿔요) */
async function teacherClassesByUserId(
  records: readonly AdminMemberRecord[],
): Promise<Map<number, AppTeacherClass[]>> {
  const memberIdByUserId = new Map<number, number>();
  for (const record of records) {
    if (record.memberId !== null && record.memberType === 'teacher') {
      memberIdByUserId.set(record.userId, record.memberId);
    }
  }

  const rows = await adminMemberRepository.findTeacherClasses([...memberIdByUserId.values()]);

  const classesByMemberId = new Map<number, AppTeacherClass[]>();
  for (const row of rows) {
    const list = classesByMemberId.get(row.schoolMemberId) ?? [];
    list.push({
      id: row.classId,
      grade: row.grade,
      classNo: row.classNo,
      name: classNameOf(row.grade, row.classNo),
      homeroom: row.homeroom,
    });
    classesByMemberId.set(row.schoolMemberId, list);
  }

  const result = new Map<number, AppTeacherClass[]>();
  for (const [userId, memberId] of memberIdByUserId) {
    const classes = classesByMemberId.get(memberId);
    if (classes !== undefined) {
      result.set(userId, classes);
    }
  }
  return result;
}

/** GET /admin/members — 회원 목록 한 페이지 + 통계 */
export async function listMembers(
  scope: AdminScope,
  query: MembersQuery,
): Promise<AdminMemberPage> {
  if (query.classId !== undefined) {
    assertClassInScope(scope, query.classId);
  }

  const filter: AdminMemberFilter = {
    classIds: scopeClassIds(scope),
    classId: query.classId,
    q: query.q,
    status: query.status,
    accountType: query.accountType,
  };

  const [total, stats, records] = await Promise.all([
    adminMemberRepository.countMembers(filter),
    adminMemberRepository.findMemberStats({ classIds: scopeClassIds(scope) }),
    adminMemberRepository.findMembers(filter, {
      limit: query.size,
      offset: (query.page - 1) * query.size,
    }),
  ]);

  const [cashierUserIds, teacherClasses] = await Promise.all([
    adminMemberRepository.findCashierUserIds(records.map((record) => record.userId)),
    teacherClassesByUserId(records),
  ]);

  const items = records.map((record) =>
    toMemberItem(record, { cashierUserIds: new Set(cashierUserIds), teacherClasses }),
  );

  return {
    page: query.page,
    size: query.size,
    total,
    stats,
    items,
  };
}

/** GET /admin/members/export — 같은 조건 전체를 CSV 로 */
export async function exportMembersCsv(
  scope: AdminScope,
  query: MembersExportQuery,
): Promise<string> {
  if (query.classId !== undefined) {
    assertClassInScope(scope, query.classId);
  }

  const records = await adminMemberRepository.findMembersForExport({
    classIds: scopeClassIds(scope),
    classId: query.classId,
    q: query.q,
    status: query.status,
    accountType: query.accountType,
  });

  const [cashierUserIds, teacherClasses] = await Promise.all([
    adminMemberRepository.findCashierUserIds(records.map((record) => record.userId)),
    teacherClassesByUserId(records),
  ]);

  const items = records.map((record) =>
    toMemberItem(record, { cashierUserIds: new Set(cashierUserIds), teacherClasses }),
  );

  return buildMembersCsv(items);
}

/**
 * CSV 한 칸을 감싸요. 쉼표 · 따옴표 · 줄바꿈이 있으면 큰따옴표로 감싸고, 안의 `"` 는 `""` 로 바꿔요.
 * (엑셀에서 이름에 쉼표가 있어도 한 칸으로 보여요)
 */
function csvCell(value: string | number | null): string {
  if (value === null) {
    return '';
  }
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

/**
 * 회원 목록 CSV 를 만들어요.
 *
 * - 맨 앞에 BOM(`\uFEFF`)을 붙여요. 엑셀이 UTF-8 로 알아보고 한글이 깨지지 않아요.
 * - 줄바꿈은 CRLF(`\r\n`) 예요. (엑셀 · 구글 스프레드시트가 가장 잘 읽어요)
 */
export function buildMembersCsv(items: readonly AdminMemberItem[]): string {
  const lines = [MEMBERS_CSV_HEADER.join(',')];

  for (const item of items) {
    lines.push(
      [
        item.userId,
        item.name,
        item.email,
        item.accountType,
        item.studentNo,
        item.class?.name ?? null,
        item.role,
        item.assignmentSource,
        item.status,
        item.creditBalance,
        item.joinedAt,
      ]
        .map(csvCell)
        .join(','),
    );
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export interface VerifyMembersOptions {
  scope: AdminScope;
  /** 백오피스 관리자 계정 (확인한 사람 — 관리 기록에 남겨요) */
  account: AdminAccount;
  userIds: readonly number[];
  /** 요청 ID (req.id) — 서버 로그와 연결할 때 써요 */
  requestId?: string | undefined;
}

/**
 * POST /admin/members/verify — 학생 일괄 확인
 *
 * 한 트랜잭션에서
 * 1. 확인할 회원 행을 잠그고 (`FOR UPDATE` — 같은 회원을 두 관리자가 동시에 확인해도 한 번만)
 * 2. 아직 확인 전인 회원만 `verified_at` · `verified_by_admin_id` 를 채우고
 * 3. 회원마다 관리 기록(`member.verify`)을 같은 트랜잭션에 남겨요. (SRV-14)
 *
 * 명부에 없는 회원(방문객) · 없는 · 탈퇴한 회원 · 담당 범위 밖 회원은 조용히 건너뛰어요.
 * (API 문서에 404 가 없고, 한 번에 여러 명을 보내다 일부만 틀렸다고 전체를 막지 않으려고요)
 */
export async function verifyMembers({
  scope,
  account,
  userIds,
  requestId,
}: VerifyMembersOptions): Promise<VerifyMembersResult> {
  const uniqueIds = [...new Set(userIds)];

  return withTransaction(async (connection) => {
    const targets = await adminMemberRepository.findVerifyTargets(
      connection,
      uniqueIds,
      scopeClassIds(scope),
    );

    const alreadyVerified = targets.filter((target) => target.verifiedAt !== null);
    const pendingIds = targets
      .filter((target) => target.verifiedAt === null)
      .map((target) => target.userId);

    await adminMemberRepository.markVerified(connection, pendingIds, account.id);

    for (const userId of pendingIds) {
      await auditLogRepository.insertAuditLog(connection, {
        actor: {
          type: 'admin_account',
          adminId: account.id,
          role: scope.role,
        },
        action: 'member.verify',
        target: { type: 'users', id: userId },
        before: { verifiedAt: null },
        after: { verifiedAt: new Date().toISOString(), verifiedByAdminId: account.id },
        requestId,
      });
    }

    return { verified: pendingIds.length, alreadyVerified: alreadyVerified.length };
  });
}
