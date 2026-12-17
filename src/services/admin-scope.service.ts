import type { AdminScopeSource } from '../models/admin-account.model.js';
import type { AdminCapability, AdminScope } from '../models/admin-scope.model.js';
import type { SchoolMember } from '../models/school-member.model.js';
import * as appScopeRepository from '../repositories/app-scope.repository.js';
import * as schoolMemberRepository from '../repositories/school-member.repository.js';
import * as userRepository from '../repositories/user.repository.js';

/** 중복을 빼고 오름차순으로 정리해요. (응답의 boothIds · classIds 순서) */
function sortedUnique(ids: readonly number[]): number[] {
  return [...new Set(ids)].sort((a, b) => a - b);
}

/** 관리자 계정에 연결된 앱 회원의 학교 명부. 계정에 회원이 연결돼 있지 않으면 null */
async function findLinkedMember(userId: number | null): Promise<SchoolMember | null> {
  if (userId === null) {
    return null;
  }

  const user = await userRepository.findById(userId);
  if (user === null || user.schoolMemberId === null) {
    return null;
  }

  return schoolMemberRepository.findById(user.schoolMemberId);
}

/**
 * 관리자 계정의 역할 · 담당 범위를 DB 에서 계산해요. (요청마다)
 *
 * - 관리자(admin) · 선생님: 모든 부스 · 반 (all: true). 결제 · 입금 검토 권한도 항상 켜져요.
 *   (SRV-10 결정: 선생님은 모든 권한을 가져요. 그래서 담당 반 · 부스를 따로 계산하지 않아요)
 * - 반장: 담당 범위는 **반장 플래그**(school_members.is_class_leader)에서만 나와요.
 *   연결된 앱 회원이 반장이면 그 반과 그 반의 부스를 담당하고, 플래그가 꺼지면 범위가 바로 비어요.
 *   반장 계정에는 담당 지정(admin_account_booths · admin_account_classes)을 쓰지 않아요. (ERD)
 *   scope_all 도 반장 범위에는 적용하지 않아요.
 *
 * 역할별로 할 수 있는 동작(읽기 · 쓰기, 담임 외 반 등)은 이 범위 위에서 라우터가 정해요. (예: SRV-10)
 */
export async function computeAdminScope(account: AdminScopeSource): Promise<AdminScope> {
  const hasFullScope = account.role === 'admin' || account.role === 'teacher';
  const canReviewPayments = hasFullScope || account.canReviewPayments;
  const canReviewCharges = hasFullScope || account.canReviewCharges;

  if (hasFullScope) {
    return {
      role: account.role,
      all: true,
      boothIds: [],
      classIds: [],
      canReviewPayments,
      canReviewCharges,
    };
  }

  // 반장 플래그에서 담당 반 · 부스를 계산해요. 플래그가 꺼져 있으면 범위가 비어 있어요.
  const member = await findLinkedMember(account.userId);
  const leaderClassId = member !== null && member.isClassLeader ? member.classId : null;
  const leaderBoothIds =
    leaderClassId === null
      ? []
      : (await appScopeRepository.findBoothsByClassIds([leaderClassId])).map((row) => row.boothId);

  return {
    role: account.role,
    all: false,
    boothIds: sortedUnique(leaderBoothIds),
    classIds: leaderClassId === null ? [] : [leaderClassId],
    canReviewPayments,
    canReviewCharges,
  };
}

/** 이 부스를 담당하는지 (all 이면 모든 부스) */
export function canAccessAdminBooth(scope: AdminScope, boothId: number): boolean {
  return scope.all || scope.boothIds.includes(boothId);
}

/** 이 반을 담당하는지 (all 이면 모든 반) */
export function canAccessAdminClass(scope: AdminScope, classId: number): boolean {
  return scope.all || scope.classIds.includes(classId);
}

/** 결제 · 입금 검토 권한이 있는지 */
export function hasAdminCapability(scope: AdminScope, capability: AdminCapability): boolean {
  return capability === 'payments' ? scope.canReviewPayments : scope.canReviewCharges;
}
