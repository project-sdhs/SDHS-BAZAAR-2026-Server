export type AdminRole = 'admin' | 'teacher' | 'class_leader';

/**
 * 범위 계산에 필요한 관리자 계정 값만 봐요.
 * (`computeAdminScope` 는 역할 · 검토 권한 · 연결 회원만 쓰고, 시각 · 이름 같은 칼럼은 보지 않아요)
 */
export type AdminScopeSource = Pick<
  AdminAccount,
  'role' | 'canReviewPayments' | 'canReviewCharges' | 'userId'
>;

export interface AdminAccount {
  id: number;
  email: string;
  name: string | null;
  role: AdminRole;
  scopeAll: boolean;
  canReviewPayments: boolean;
  canReviewCharges: boolean;
  userId: number | null;
  disabledAt: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}
