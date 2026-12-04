import type { AdminRole } from './admin-account.model.js';

/**
 * 백오피스 관리자 계정의 역할 · 담당 범위 (SRV-09).
 *
 * 앱의 역할 · 범위(SRV-08)와 같이 토큰 · 세션에 넣지 않고 요청마다 DB 에서 다시 계산해요.
 * 그래서 담당 부스 · 반을 바꾸거나 반장 플래그가 바뀌면 다음 요청부터 바로 반영돼요.
 * (API 문서 「백오피스 인증」 GET /admin/me · POST /admin/auth/google 의 role · scope)
 */
export interface AdminScope {
  /** 관리자 계정의 역할 (admin_accounts.role) */
  role: AdminRole;

  /** 모든 부스 · 반을 담당해요. (관리자 역할이거나 scope_all 이 켜진 계정) */
  all: boolean;

  /** 담당 부스 id (오름차순). all 이면 빈 배열이에요. */
  boothIds: number[];

  /**
   * 담당 반 id (오름차순). all 이면 빈 배열이에요.
   * - 선생님: 담당 반(class_teachers) · 백오피스 담당 반(admin_account_classes)
   * - 반장: 반장 플래그가 켜진 자기 반
   * API 응답의 scope 에는 없는 값이라 toAdminScopePayload 로 빼고 내보내요.
   */
  classIds: number[];

  /** 결제 취소 · 환불을 검토할 수 있어요. (admin_accounts.can_review_payments) */
  canReviewPayments: boolean;

  /** 입금 · 충전을 검토할 수 있어요. (admin_accounts.can_review_charges) */
  canReviewCharges: boolean;
}

/** API 응답의 scope 객체. 모델의 classIds 처럼 API 에 없는 값은 넣지 않아요. */
export interface AdminScopePayload {
  all: boolean;
  boothIds: number[];
  canReviewPayments: boolean;
  canReviewCharges: boolean;
}

/** 결제 · 입금 검토 권한 (admin_accounts.can_review_payments · can_review_charges) */
export type AdminCapability = 'payments' | 'charges';

/**
 * 응답에 넣을 scope 객체로 바꿔요. (GET /admin/me · POST /admin/auth/google)
 *
 * @example
 * res.json({ ...adminMePayload, role: scope.role, scope: toAdminScopePayload(scope) });
 */
export function toAdminScopePayload(scope: AdminScope): AdminScopePayload {
  return {
    all: scope.all,
    boothIds: scope.boothIds,
    canReviewPayments: scope.canReviewPayments,
    canReviewCharges: scope.canReviewCharges,
  };
}
