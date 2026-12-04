import type { AdminAccount } from '../models/admin-account.model.js';
import type { AdminCapability, AdminScope } from '../models/admin-scope.model.js';
import type { SchoolMember } from '../models/school-member.model.js';
import * as adminScopeRepository from '../repositories/admin-scope.repository.js';
import * as appScopeRepository from '../repositories/app-scope.repository.js';
import * as classTeacherRepository from '../repositories/class-teacher.repository.js';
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
 * - 관리자(admin) · scope_all 이 켜진 계정: 모든 부스 · 반 (all: true)
 * - 선생님: 담당 반(class_teachers) 과 백오피스 담당 반(admin_account_classes) 의 합집합.
 *   직접 지정한 담당 부스(admin_account_booths)도 함께 가져요. 부스는 운영하지 않아요.
 * - 반장: 담당 범위는 **반장 플래그**(school_members.is_class_leader)에서 나와요.
 *   연결된 앱 회원이 반장이면 그 반의 부스를 담당해요. 플래그가 꺼지면 그 반 부스도 빠져요.
 * - 결제 · 입금 검토 권한(can_review_payments · can_review_charges)은 관리자 역할이면 항상 켜지고,
 *   그 밖에는 계정에 지정된 값을 그대로 써요.
 *
 * 역할별로 할 수 있는 동작(읽기 · 쓰기, 담임 외 반 등)은 이 범위 위에서 라우터가 정해요. (예: SRV-10)
 */
export async function computeAdminScope(account: AdminAccount): Promise<AdminScope> {
  const canReviewPayments = account.role === 'admin' || account.canReviewPayments;
  const canReviewCharges = account.role === 'admin' || account.canReviewCharges;

  if (account.role === 'admin' || account.scopeAll) {
    return {
      role: account.role,
      all: true,
      boothIds: [],
      classIds: [],
      canReviewPayments,
      canReviewCharges,
    };
  }

  const assignedBoothIds = await adminScopeRepository.findBoothIdsByAdminId(account.id);
  const assignedClassIds = await adminScopeRepository.findClassIdsByAdminId(account.id);
  const member = await findLinkedMember(account.userId);

  if (account.role === 'teacher') {
    const teacherClassIds =
      member === null
        ? []
        : (await classTeacherRepository.findBySchoolMemberId(member.id)).map((row) => row.classId);

    return {
      role: account.role,
      all: false,
      boothIds: sortedUnique(assignedBoothIds),
      classIds: sortedUnique([...teacherClassIds, ...assignedClassIds]),
      canReviewPayments,
      canReviewCharges,
    };
  }

  // 반장 플래그에서 담당 반 · 부스를 계산해요. 플래그가 꺼져 있으면 리더 범위는 비어 있어요.
  const leaderClassId = member !== null && member.isClassLeader ? member.classId : null;
  const leaderBoothIds =
    leaderClassId === null
      ? []
      : (await appScopeRepository.findBoothsByClassIds([leaderClassId])).map((row) => row.boothId);

  return {
    role: account.role,
    all: false,
    boothIds: sortedUnique([...leaderBoothIds, ...assignedBoothIds]),
    classIds: sortedUnique([
      ...(leaderClassId === null ? [] : [leaderClassId]),
      ...assignedClassIds,
    ]),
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
