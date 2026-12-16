import { z } from 'zod';

import type { AccountType, AppRole } from './app-scope.model.js';
import type { AppClass, AppTeacherClass } from './app-user.model.js';
import type { AuthProvider } from './user.model.js';

/**
 * SRV-36: 회원 · 학교 명부 (백오피스)
 *
 * API 문서 「회원 · 학교 명부」의 네 API 에요.
 * - GET  /admin/classes        : 반 목록 (배정 인원 · 부스 · 반장)
 * - GET  /admin/members        : 회원 목록 · 통계
 * - POST /admin/members/verify : 학생 일괄 확인
 * - GET  /admin/members/export : 회원 목록 CSV
 *
 * 세션(`sid` 쿠키)과 CSRF 토큰은 공통 미들웨어(SRV-06)가 확인해요.
 * 반 목록은 관리자 · 선생님만, 회원 목록 · CSV · 일괄 확인은 반장도 자기 반에 한해 볼 수 있어요.
 */

/* ─────────────────────────── 반 목록 ─────────────────────────── */

/** 반의 부스 (API 문서 booth) */
export interface AdminClassBoothRef {
  id: number;
  name: string;
}

/**
 * 반장 (API 문서 leader)
 * 명부에 반장 표시가 있어도 앱에 가입하지 않았으면 `userId` 가 없어서 `leader` 는 `null` 이에요.
 * (웹이 반장을 지정 · 변경할 때 회원 id 가 필요해요 — SRV-38)
 */
export interface AdminClassLeader {
  userId: number;
  name: string | null;
}

/** 한 반 (API 문서 GET /admin/classes 의 items[]) */
export interface AdminClassItem {
  id: number;
  grade: number;
  classNo: number;
  /** "2학년 3반" 처럼 서버가 만들어 주는 이름 */
  name: string;
  /** 그 반에 배정된 학생 수 (school_members 중 학생) */
  assignedCount: number;
  booth: AdminClassBoothRef | null;
  leader: AdminClassLeader | null;
}

export interface AdminClassList {
  items: AdminClassItem[];
}

/** `?grade=` (학년 1~3) — 반 목록 · 회원 목록 · CSV 가 같이 써요. */
const gradeQuery = z.coerce
  .number({ error: 'grade 는 1~3 사이의 정수로 보내 주세요.' })
  .int('grade 는 1~3 사이의 정수로 보내 주세요.')
  .min(1, 'grade 는 1~3 사이의 정수로 보내 주세요.')
  .max(3, 'grade 는 1~3 사이의 정수로 보내 주세요.');

/** GET /admin/classes 쿼리 — 학년으로 거를 수 있어요. (선택) */
export const classesQuery = z.object({
  grade: gradeQuery.optional(),
});

export type ClassesQuery = z.infer<typeof classesQuery>;

/* ─────────────────────────── 회원 목록 ─────────────────────────── */

/** 회원 상태 (API 문서 status) */
export const MEMBER_STATUSES = ['verified', 'pending_verification', 'unlinked'] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

/** 계정 종류 필터 (SRV-08 의 accountType) */
export const MEMBER_ACCOUNT_TYPES = ['student', 'teacher', 'visitor'] as const;

/** 명부 배정 출처 (school_members.source, 명부에 없으면 none) */
export type MemberAssignmentSource = 'google_sync' | 'manual' | 'none';

/** 목록의 한 줄 (API 문서 GET /admin/members 의 items[]) */
export interface AdminMemberItem {
  userId: number;
  name: string | null;
  email: string | null;
  provider: AuthProvider;
  accountType: AccountType;
  /** 학교 계정(@sdh.hs.kr · 학교 Workspace)으로 로그인했는지 */
  schoolAccount: boolean;
  /** 명부의 학번. 선생님 · 방문객은 null */
  studentNo: string | null;
  class: AppClass | null;
  role: AppRole;
  /** 선생님이 담당하는 반. 선생님이 아니면 빈 배열 */
  teacherClasses: AppTeacherClass[];
  assignmentSource: MemberAssignmentSource;
  status: MemberStatus;
  creditBalance: number;
  /** 앱에 처음 가입한 시각 (UTC ISO 8601) */
  joinedAt: string;
}

/**
 * 회원 통계 (API 문서 stats)
 *
 * | 값 | 뜻 |
 * | --- | --- |
 * | `students` | 명부의 학생 수 (반 범위면 그 반 학생) |
 * | `appJoined` | 그중 앱에 가입한 수 |
 * | `unlinked` | 명부에 연결되지 않은 앱 회원(방문객) 수 — 반 범위에서는 0 |
 * | `pendingVerification` | 명부에 연결됐지만 아직 확인 전인 수 |
 * | `teachers` | 선생님 수 (반 범위면 그 반을 맡은 선생님) |
 * | `schoolNoGroup` | Google 그룹이 연결되지 않은 명부 인원 |
 */
export interface AdminMemberStats {
  students: number;
  appJoined: number;
  unlinked: number;
  pendingVerification: number;
  teachers: number;
  schoolNoGroup: number;
}

export interface AdminMemberPage {
  page: number;
  size: number;
  total: number;
  stats: AdminMemberStats;
  items: AdminMemberItem[];
}

/** 한 페이지 기본 개수 · 최대 개수 */
export const MEMBERS_DEFAULT_SIZE = 20;
export const MEMBERS_MAX_SIZE = 100;

/**
 * GET /admin/members 쿼리
 *
 * - `page` · `size`: 페이지 (기본 1 페이지 · 20명, size 는 1~100)
 * - `classId`: 반으로 거르기
 * - `grade`: 학년(1~3)으로 거르기
 * - `q`: 이름 · 이메일 · 학번 검색 (50자까지)
 * - `status`: `verified`(확인됨) · `pending_verification`(확인 전) · `unlinked`(명부에 없음)
 * - `accountType`: `student` · `teacher` · `visitor`
 */
export const membersQuery = z.object({
  page: z.coerce
    .number({ error: 'page 는 1 이상의 정수로 보내 주세요.' })
    .int('page 는 1 이상의 정수로 보내 주세요.')
    .min(1, 'page 는 1 이상의 정수로 보내 주세요.')
    .default(1),
  size: z.coerce
    .number({ error: `size 는 1~${MEMBERS_MAX_SIZE} 사이의 정수로 보내 주세요.` })
    .int(`size 는 1~${MEMBERS_MAX_SIZE} 사이의 정수로 보내 주세요.`)
    .min(1, `size 는 1~${MEMBERS_MAX_SIZE} 사이의 정수로 보내 주세요.`)
    .max(MEMBERS_MAX_SIZE, `size 는 1~${MEMBERS_MAX_SIZE} 사이의 정수로 보내 주세요.`)
    .default(MEMBERS_DEFAULT_SIZE),
  classId: z.coerce
    .number({ error: 'classId 는 1 이상의 정수로 보내 주세요.' })
    .int('classId 는 1 이상의 정수로 보내 주세요.')
    .min(1, 'classId 는 1 이상의 정수로 보내 주세요.')
    .optional(),
  grade: gradeQuery.optional(),
  q: z.string().trim().max(50, 'q 는 50자까지 보낼 수 있어요.').optional(),
  status: z
    .enum(MEMBER_STATUSES, {
      error: 'status 는 verified · pending_verification · unlinked 중 하나로 보내 주세요.',
    })
    .optional(),
  accountType: z
    .enum(MEMBER_ACCOUNT_TYPES, {
      error: 'accountType 은 student · teacher · visitor 중 하나로 보내 주세요.',
    })
    .optional(),
});

export type MembersQuery = z.infer<typeof membersQuery>;

/** GET /admin/members/export 쿼리 — 목록과 같은 필터, 페이지는 없어요. */
export const membersExportQuery = membersQuery.omit({ page: true, size: true });

export type MembersExportQuery = z.infer<typeof membersExportQuery>;

/* ─────────────────────────── 학생 일괄 확인 ─────────────────────────── */

/** 한 번에 확인할 수 있는 최대 인원 (API 문서 MemberVerifyRequest.maxItems) */
export const VERIFY_MEMBERS_MAX = 200;

/**
 * POST /admin/members/verify 본문
 *
 * `{ "userIds": [1051, 1052] }` — 앱 회원 id 목록 (1~200개)
 * 하나라도 확인할 수 없는 대상(명부 미연결 · 범위 밖)이 섞이면 아무것도 바꾸지 않아요.
 * 이미 확인된 회원은 다시 바꾸지 않고 `alreadyVerified` 로 세요.
 */
export const verifyMembersBody = z.object(
  {
    userIds: z
      .array(
        z
          .number({ error: 'userIds 는 회원 id(1 이상의 정수) 배열로 보내 주세요.' })
          .int('userIds 는 회원 id(1 이상의 정수) 배열로 보내 주세요.')
          .positive('userIds 는 회원 id(1 이상의 정수) 배열로 보내 주세요.'),
        { error: 'userIds 는 회원 id 배열로 보내 주세요.' },
      )
      .min(1, 'userIds 는 1개 이상이어야 해요.')
      .max(VERIFY_MEMBERS_MAX, `userIds 는 한 번에 ${VERIFY_MEMBERS_MAX}개까지 보낼 수 있어요.`),
  },
  { error: '요청 본문은 JSON 객체로 보내 주세요.' },
);

export type VerifyMembersInput = z.infer<typeof verifyMembersBody>;

/** POST /admin/members/verify 응답 (API 문서 `{ verified, alreadyVerified }`) */
export interface VerifyMembersResult {
  /** 이번에 확인 처리한 수 */
  verified: number;
  /** 이미 확인돼 있어서 그대로 둔 수 */
  alreadyVerified: number;
}

/* ─────────────────────────── CSV 내보내기 ─────────────────────────── */

/**
 * CSV 열 이름 (엑셀에서 바로 열 수 있게 한국어)
 *
 * 시드 CSV(입금자명 · 금액)와 같은 방식으로 한국어 헤더를 써요.
 * 상태 · 역할 같은 코드 값은 API 응답과 같은 영문 코드를 그대로 넣어요. (웹 · 스크립트가 그대로 읽어요)
 */
export const MEMBERS_CSV_HEADER = [
  '회원 ID',
  '이름',
  '이메일',
  '계정 종류',
  '학번',
  '반',
  '역할',
  '배정 출처',
  '상태',
  '크레딧',
  '가입일',
] as const;
