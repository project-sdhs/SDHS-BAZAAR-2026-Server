import { z } from 'zod';

import type { AccountType, AppRole, BoothRole } from './app-scope.model.js';
import type { AuthProvider } from './user.model.js';

/**
 * 앱이 받는 회원 정보 (API 명세 GET /users/me · POST /auth/social 의 user)
 *
 * 로그인 직후에도 같은 모양을 돌려줘서, 앱이 /users/me 를 따로 부르지 않고
 * 로그인 응답만으로 홈 화면을 그릴 수 있게 해요.
 */

/** 회원의 반 (API 문서 class) */
export interface AppClass {
  id: number;
  grade: number;
  classNo: number;
  /** "2학년 3반" 처럼 서버가 만들어 주는 이름 */
  name: string;
}

/** 선생님이 담당하는 반 (API 문서 teacherClasses[]) — 내 반(class)과 달리 담임 여부가 붙어요 */
export interface AppTeacherClass extends AppClass {
  homeroom: boolean;
}

/** 회원이 운영하는 부스 (API 문서 operatingBooths[]) */
export interface AppOperatingBooth {
  boothId: number;
  name: string;
  role: BoothRole;
}

export interface AppUser {
  id: number;
  name: string | null;
  email: string | null;
  provider: AuthProvider;
  accountType: AccountType;
  /** 학교 계정(@sdh.hs.kr · 학교 Workspace)으로 로그인했는지. 명부 연결과는 별개예요. */
  schoolAccount: boolean;
  /** 명부(school_members)의 학번. 선생님 · 방문객은 null */
  studentNo: string | null;
  /** 입금자명에 쓰는 코드. 명부에 연결되지 않은 방문객에게도 발급돼요. */
  depositCode: string | null;
  /** 학생 · 반장의 반. 선생님 · 방문객은 null */
  class: AppClass | null;
  role: AppRole;
  /** 선생님이 담당하는 반. 선생님이 아니면 빈 배열 */
  teacherClasses: AppTeacherClass[];
  /** 학교 명부에 배정됐는지 (배정만 되고 아직 확인 전일 수 있어요) */
  assigned: boolean;
  /** 계정이 확인됐는지 (반장 · 관리자 확인 또는 학교 계정 자동 연결) */
  verified: boolean;
  verifiedAt: string | null;
  /** 운영할 수 있는 부스와 그 부스에서의 역할 (부스당 하나) */
  operatingBooths: AppOperatingBooth[];
}

/**
 * SRV-19: 내 정보 · 계정 삭제
 *
 * DELETE /users/me 는 본문 없이 보내도 돼요. 앱이 탈퇴 사유를 함께 보내면 관리 기록에 남겨요.
 * (사유는 200자까지이고, 넘으면 400 VALIDATION_FAILED 예요)
 */
const bodyError = { error: '요청 본문은 JSON 객체로 보내 주세요.' };

/** DELETE /users/me 본문 (선택) — 없거나 null 이면 { } 로 봐요. */
export const deleteMeBody = z.preprocess(
  (value) => value ?? {},
  z.object(
    {
      /** 탈퇴 사유 (선택). 관리 기록(audit_logs.reason)에 200자까지 남겨요. */
      reason: z
        .string({ error: 'reason 은 문자열로 보내 주세요.' })
        .trim()
        .max(200, 'reason 은 200자까지 보낼 수 있어요.')
        .optional(),
    },
    bodyError,
  ),
);

export type DeleteMeInput = z.infer<typeof deleteMeBody>;

/** DELETE /users/me 응답 (API 명세 `{ deletedAt, forfeitedCredit }`) */
export interface DeleteMeResult {
  /** 탈퇴 처리된 시각 (ISO 8601) */
  deletedAt: string;
  /** 계정과 함께 소멸된 남은 크레딧 (탈퇴 전 users.credit_balance) */
  forfeitedCredit: number;
}
