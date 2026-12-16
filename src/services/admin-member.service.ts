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
  VerifyCandidate,
} from '../repositories/admin-member.repository.js';
import * as auditLogRepository from '../repositories/audit-log.repository.js';
import { BadRequestError, ForbiddenError, NotFoundError } from '../utils/http-error.js';

/**
 * SRV-36: 회원 · 학교 명부 (백오피스)
 *
 * - GET  /admin/classes        : 반 목록 (배정 인원 · 부스 · 반장)
 * - GET  /admin/members        : 회원 목록 · 통계
 * - POST /admin/members/verify : 학생 일괄 확인 (한 트랜잭션 + 관리 기록 SRV-14)
 * - GET  /admin/members/export : 같은 조건의 CSV
 *
 * 담당 범위(SRV-09)는 요청마다 다시 계산한 `AdminScope` 를 그대로 써요.
 * 관리자 · 선생님은 전체(`all`), 반장은 자기 반만 볼 수 있어요.
 * (반 목록은 관리자 · 선생님만, 회원 목록 · CSV · 일괄 확인은 반장도 자기 반에 한해 가능)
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

  return { items: records.map(toClassItem) };
}
function toClassItem(record: adminMemberRepository.AdminClassRecord): AdminClassItem {
  return {
    id: record.id,
    grade: record.grade,
    classNo: record.classNo,
    name: classNameOf(record.grade, record.classNo),
    assignedCount: record.assignedCount,
    booth: record.booth,
    leader: record.leader,
  };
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
    grade: query.grade,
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
    grade: query.grade,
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

/** 수식으로 해석되는 시작 문자 (`=`, `+`, `-`, `@` 는 앞 공백 뒤에도, 탭 · CR · LF 는 바로 앞에) */
const FORMULA_LEADING = /^\s*[=+\-@]|^[\t\r\n]/;

/**
 * CSV 한 칸을 감싸요. 쉼표 · 따옴표 · 줄바꿈이 있으면 큰따옴표로 감싸고, 안의 `"` 는 `""` 로 바꿔요.
 * (엑셀에서 이름에 쉼표가 있어도 한 칸으로 보여요)
 */
function csvCell(value: string | number | null): string {
  if (value === null) {
    return '';
  }
  let text = String(value);
  // 이름 · 이메일처럼 외부에서 들어온 문자열이 수식 시작 문자로 시작하면
  // 스프레드시트가 수식으로 실행해요(CSV 인젝션 · OWASP). 앞에 `'` 를 붙여 글자로 만들어요.
  if (FORMULA_LEADING.test(text)) {
    text = `'${text}`;
  }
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
 * 확인할 수 없는 대상을 사람이 읽을 수 있게 줄여 써요. (많으면 앞 10개 + 나머지 수)
 */
function idsText(ids: readonly number[]): string {
  const shown = ids.slice(0, 10).join(', ');
  return ids.length > 10 ? `${shown} 외 ${ids.length - 10}명` : shown;
}

/**
 * 요청한 회원이 **전부** 확인할 수 있는 대상인지 보고, 아니면 아무것도 바꾸지 않고 에러를 던져요.
 *
 * - 담당 범위 밖 회원이 섞여 있으면 403 FORBIDDEN
 * - 명부에 연결되지 않은 회원(방문객) · 없는 · 탈퇴한 회원이 섞여 있으면 400 VALIDATION_FAILED
 *
 * (API 문서 POST /admin/members/verify: 부적격 대상이 섞이면 전체를 취소해요. 404 는 없어요)
 */
function assertVerifiable(
  candidates: readonly VerifyCandidate[],
  requestedIds: readonly number[],
  classIds: readonly number[] | null,
): void {
  const foundIds = new Set(candidates.map((candidate) => candidate.userId));
  const missingIds = requestedIds.filter((id) => !foundIds.has(id));
  const unlinkedIds = candidates
    .filter((candidate) => candidate.memberId === null)
    .map((candidate) => candidate.userId);
  const outOfScopeIds =
    classIds === null
      ? []
      : candidates
          .filter(
            (candidate) =>
              candidate.memberId !== null &&
              (candidate.classId === null || !classIds.includes(candidate.classId)),
          )
          .map((candidate) => candidate.userId);

  if (outOfScopeIds.length > 0) {
    throw new ForbiddenError({
      message: `담당 범위 밖 회원이 섞여 있어 확인하지 않았어요: ${idsText(outOfScopeIds)}`,
    });
  }

  const invalidIds = [...new Set([...missingIds, ...unlinkedIds])].sort((a, b) => a - b);
  if (invalidIds.length > 0) {
    throw new BadRequestError({
      message: `명부에 연결되지 않았거나 없는 회원이 섞여 있어 확인하지 않았어요: ${idsText(invalidIds)}`,
      fields: { userIds: '명부에 연결된 회원만 확인할 수 있어요.' },
    });
  }
}

/**
 * POST /admin/members/verify — 학생 일괄 확인
 *
 * 한 트랜잭션에서
 * 1. 요청한 회원 행을 모두 잠그고 (`FOR UPDATE` — 같은 회원을 두 관리자가 동시에 확인해도 한 번만)
 * 2. **전체**가 확인할 수 있는 대상인지 본 뒤 (하나라도 아니면 403 · 400 으로 전체 취소)
 * 3. 아직 확인 전인 회원만 `verified_at` · `verified_by_admin_id` 를 채우고
 * 4. 회원마다 관리 기록(`member.verify`)을 같은 트랜잭션에 남겨요. (SRV-14)
 *
 * 이미 확인된 회원은 처음 확인 시각 · 관리자를 그대로 두고 `alreadyVerified` 로 세요.
 */
export async function verifyMembers({
  scope,
  account,
  userIds,
  requestId,
}: VerifyMembersOptions): Promise<VerifyMembersResult> {
  const uniqueIds = [...new Set(userIds)];

  return withTransaction(async (connection) => {
    const candidates = await adminMemberRepository.findVerifyCandidates(connection, uniqueIds);

    // 부적격 대상이 하나라도 섞여 있으면 여기서 던져요. 확인 상태 · 관리 기록 모두 그대로예요.
    assertVerifiable(candidates, uniqueIds, scopeClassIds(scope));

    const alreadyVerified = candidates.filter((candidate) => candidate.verifiedAt !== null);
    const pendingIds = candidates
      .filter((candidate) => candidate.verifiedAt === null)
      .map((candidate) => candidate.userId);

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

export async function getClassItem(classId: number) {
  const [record] = await adminMemberRepository.findClasses({ classIds: [classId] });
  if (!record) throw new NotFoundError();
  return toClassItem(record);
}
export async function getMemberItem(userId: number) {
  const [record] = await adminMemberRepository.findMembers(
    { classIds: null, userId },
    { limit: 1, offset: 0 },
  );
  if (!record) throw new NotFoundError();
  const [cashiers, teacherClasses] = await Promise.all([
    adminMemberRepository.findCashierUserIds([userId]),
    teacherClassesByUserId([record]),
  ]);
  return toMemberItem(record, { cashierUserIds: new Set(cashiers), teacherClasses });
}
