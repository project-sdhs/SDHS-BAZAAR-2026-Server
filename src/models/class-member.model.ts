import { z } from 'zod';

/**
 * SRV-29: 반 인원 (API 문서 「반 인원」)
 * - GET  /classes/{id}/members
 * - POST /classes/{id}/members/{userId}/role
 * - POST /classes/{id}/members/{userId}/verify
 */

/** 부스 하나에 지정할 수 있는 캐셔 수 */
export const CASHIERS_PER_BOOTH = 10;

/** 반 인원 목록의 역할 (반장 > 캐셔 > 학생) */
export type ClassMemberRole = 'class_leader' | 'cashier' | 'student';

/** 반 인원 한 명 (API 문서 members[] · role · verify 응답) */
export interface ClassMember {
  userId: number;
  name: string | null;
  studentNo: string | null;
  role: ClassMemberRole;
  verified: boolean;
  verifiedAt: string | null;
}

export interface ClassSummary {
  id: number;
  grade: number;
  classNo: number;
  /** 예: "2학년 3반" */
  name: string;
}

/** GET /classes/{id}/members 응답 */
export interface ClassMemberList {
  class: ClassSummary;
  summary: {
    /** 앱에 가입한 이 반 학생 수 */
    total: number;
    /** 그중 확인(인증)된 학생 수 */
    verified: number;
    /** 그중 이 반 부스의 캐셔 수 */
    cashiers: number;
  };
  members: ClassMember[];
}

const bodyError = { error: '요청 본문은 JSON 객체로 보내 주세요.' };

/**
 * POST /classes/{id}/members/{userId}/role 본문
 * - cashier: 이 반 부스의 캐셔로 지정
 * - student: 캐셔 지정 해제
 */
export const memberRoleBody = z.object(
  {
    role: z.enum(['cashier', 'student'], {
      error: "role 은 'cashier'(캐셔 지정) 또는 'student'(해제)예요.",
    }),
  },
  bodyError,
);
export type MemberRoleInput = z.infer<typeof memberRoleBody>;
