import { withTransaction } from '../db/transaction.js';
import type { AppUser, DeleteMeResult } from '../models/app-user.model.js';
import type { User } from '../models/user.model.js';
import * as adminAccountRepository from '../repositories/admin-account.repository.js';
import * as auditLogRepository from '../repositories/audit-log.repository.js';
import * as chargeRequestRepository from '../repositories/charge-request.repository.js';
import * as pushTokenRepository from '../repositories/push-token.repository.js';
import * as refreshTokenRepository from '../repositories/refresh-token.repository.js';
import * as userRepository from '../repositories/user.repository.js';
import { ConflictError } from '../utils/http-error.js';
import { computeAppScope } from './app-scope.service.js';
import { buildAppUser } from './app-user.service.js';

/**
 * SRV-19: 내 정보 · 계정 삭제
 *
 * - GET /users/me    : 로그인 응답(POST /auth/social)과 같은 모양의 회원 정보를 돌려줘요.
 * - DELETE /users/me : 회원을 탈퇴 처리하고, 개인 정보를 지우고, 남은 로그인 수단을 모두 끊어요.
 */

/** GET /users/me — 로그인 응답과 같은 모양이라 buildAppUser 를 그대로 써요. */
export async function getMe(user: User): Promise<AppUser> {
  return buildAppUser(user);
}

export interface DeleteMeOptions {
  /** app-auth 미들웨어가 읽은 회원 (deleted_at 이 없는 회원) */
  user: User;
  /** 앱이 함께 보낸 탈퇴 사유 (선택). 관리 기록에 남겨요. */
  reason?: string | undefined;
  /** 요청 ID (req.id). 관리 기록에서 서버 로그와 연결할 때 써요. */
  requestId?: string | undefined;
}

/**
 * 내 계정을 삭제(탈퇴)해요.
 *
 * 한 트랜잭션에서
 * 1. 회원 행을 잠그고 (탈퇴 요청이 겹쳐도 한 번만)
 * 2. 지금 상태에서 지울 수 없는지 확인하고 (처리 중인 충전 · 운영 중인 부스 · 연결된 백오피스 계정)
 * 3. 탈퇴 처리 + 개인 정보 익명화 (users.deleted_at)
 * 4. 살아 있는 Refresh 토큰 폐기 (account_deleted) · 푸시 기기 등록 삭제
 * 5. 관리 기록(user.delete) 남기기
 *
 * 남은 크레딧은 소멸돼요. (forfeitedCredit 으로 돌려주고, credit_balance 는 대사 규칙대로 그대로 둬요)
 */
export async function deleteMe({
  user,
  reason,
  requestId,
}: DeleteMeOptions): Promise<DeleteMeResult> {
  // 역할 · 운영 부스는 앱이 보는 것과 같은 계산(computeAppScope)을 써요.
  // 트랜잭션 밖에서 읽어요. (withTransaction 규칙: fn 안의 쿼리는 넘겨받은 connection 으로)
  const scope = await computeAppScope(user);

  return withTransaction(async (connection) => {
    // 1) 회원 행 잠금 — 같은 계정의 탈퇴 요청이 동시에 와도 하나만 처리돼요.
    const locked = await userRepository.findByIdIncludingDeletedForUpdate(user.id, connection);
    if (locked === null || locked.deletedAt !== null) {
      throw new ConflictError({ message: '이미 탈퇴한 계정이에요.' });
    }

    // 2) 처리 중인 충전 요청 — 승인되면 지운 계정에 크레딧이 들어가요. (행을 잠가 승인과 겹치지 않게)
    const openCharge = await chargeRequestRepository.findOpenByUserId(user.id, connection);
    if (openCharge !== null) {
      throw new ConflictError({
        message: '처리 중인 충전 요청이 있어요. 승인 · 반려가 끝난 뒤에 탈퇴할 수 있어요.',
      });
    }

    // 3) 운영 중인 부스 — 반장 · 캐셔를 먼저 바꿔야 해요.
    if (scope.operatingBooths.length > 0) {
      throw new ConflictError({
        message: '운영 중인 부스가 있어요. 반장 · 캐셔를 먼저 바꾼 뒤에 탈퇴할 수 있어요.',
      });
    }

    // 4) 연결된 백오피스 계정 — 웹 로그인이 가리킬 회원이 없어져요.
    const adminAccount = await adminAccountRepository.findActiveByUserId(user.id, connection);
    if (adminAccount !== null) {
      throw new ConflictError({
        message: '백오피스 계정이 연결돼 있어요. 관리자가 계정을 정리한 뒤에 탈퇴할 수 있어요.',
      });
    }

    // 5) 탈퇴 처리 + 개인 정보 익명화
    const forfeitedCredit = locked.creditBalance;
    const deletedAt = await userRepository.anonymizeAndDelete(user.id, connection);
    if (deletedAt === null) {
      // 위에서 잠근 행이라 나올 수 없어요. (DB 가 이상한 경우)
      throw new ConflictError({ message: '이미 탈퇴한 계정이에요.' });
    }

    // 6) 남은 로그인 수단을 모두 끊어요. (Access 토큰은 만료 전까지 서명이 유효해도 app-auth 가 탈퇴 회원을 막아요)
    await refreshTokenRepository.revokeActiveByUserId(user.id, 'account_deleted', connection);

    // 7) 탈퇴한 계정으로 주문 알림이 가지 않게 기기 등록도 지워요.
    await pushTokenRepository.deleteByUserId(user.id, connection);

    // 8) 관리 기록 (SRV-14) — 원래 작업과 같은 트랜잭션이라 함께 커밋 · 롤백돼요.
    await auditLogRepository.insertAuditLog(connection, {
      actor: { type: 'user', userId: user.id, role: scope.role },
      action: 'user.delete',
      target: { type: 'users', id: user.id },
      before: {
        name: locked.name,
        email: locked.email,
        depositCode: locked.depositCode,
        schoolMemberId: locked.schoolMemberId,
        verifiedAt: locked.verifiedAt,
        creditBalance: forfeitedCredit,
      },
      after: { deletedAt, forfeitedCredit, anonymized: true },
      // 사유는 앞뒤 공백을 지우고, 비어 있으면 남기지 않아요. (앱이 보낸 값은 HTTP 검증에서도 다듬어요)
      reason: reason?.trim() || undefined,
      requestId,
    });

    return { deletedAt, forfeitedCredit };
  });
}
