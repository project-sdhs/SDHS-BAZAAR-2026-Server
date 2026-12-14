import type { PoolConnection } from 'mysql2/promise';

import { withTransaction } from '../db/transaction.js';
import type { AppRole } from '../models/app-scope.model.js';
import {
  CASHIERS_PER_BOOTH,
  type ClassMember,
  type ClassMemberList,
  type MemberRoleInput,
} from '../models/class-member.model.js';
import * as auditLogRepository from '../repositories/audit-log.repository.js';
import * as classMemberRepository from '../repositories/class-member.repository.js';
import type { ClassMemberRecord } from '../repositories/class-member.repository.js';
import * as classRepository from '../repositories/class.repository.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../utils/http-error.js';

/**
 * SRV-29: 반 인원 목록 · 캐셔 지정 · 해제 · 학생 확인
 *
 * 권한은 라우터에서 먼저 확인해요. (requireClassRole: 그 반 반장 · 담당 선생님, 캐셔 지정은 반장만)
 * 바꾸는 작업은 한 트랜잭션에서 하고, 같은 트랜잭션에 관리 기록을 남겨요. (SRV-14)
 */

/** 반 인원 한 명의 역할: 반장 > 캐셔 > 학생 */
function toClassMember(record: ClassMemberRecord): ClassMember {
  return {
    userId: record.userId,
    name: record.name,
    studentNo: record.studentNo,
    role: record.isClassLeader ? 'class_leader' : record.isCashier ? 'cashier' : 'student',
    verified: record.verifiedAt !== null,
    verifiedAt: record.verifiedAt,
  };
}

/** 작업한 사람 (앱 회원) */
export interface ClassMemberActor {
  userId: number;
  role: AppRole;
}

/** GET /classes/{id}/members — 반 정보 · 요약 · 인원 (학번 순) */
export async function listClassMembers(classId: number): Promise<ClassMemberList> {
  const schoolClass = await classRepository.findById(classId);
  if (schoolClass === null) {
    throw new NotFoundError({ message: '반을 찾을 수 없어요.' });
  }

  const members = (await classMemberRepository.findMembersByClassId(classId)).map(toClassMember);

  return {
    class: {
      id: schoolClass.id,
      grade: schoolClass.grade,
      classNo: schoolClass.classNo,
      name: `${schoolClass.grade}학년 ${schoolClass.classNo}반`,
    },
    summary: {
      total: members.length,
      verified: members.filter((member) => member.verified).length,
      cashiers: members.filter((member) => member.role === 'cashier').length,
    },
    members,
  };
}

/**
 * 대상 회원 행을 잠그고(FOR UPDATE) 이 반 학생인지 확인해요. 아니면 404.
 * 사용자 행을 가장 먼저 잠가서, 결제(사용자 → 부스)와 잠금 순서를 맞춰요.
 */
async function lockAndFindMember(
  classId: number,
  userId: number,
  connection: PoolConnection,
): Promise<ClassMemberRecord> {
  const locked = await classMemberRepository.lockUser(userId, connection);
  const member = locked
    ? await classMemberRepository.findMember(classId, userId, connection)
    : null;
  if (member === null) {
    throw new NotFoundError({ message: '이 반 학생이 아니에요.' });
  }
  return member;
}

export interface SetMemberRoleOptions {
  classId: number;
  userId: number;
  role: MemberRoleInput['role'];
  actor: ClassMemberActor;
  requestId?: string | undefined;
}

/**
 * POST /classes/{id}/members/{userId}/role — 캐셔 지정(cashier) · 해제(student)
 *
 * 한 트랜잭션에서 (잠금 순서는 결제와 같게 사용자 → 부스, ERD 규칙 2 · 33)
 * 1. 대상 회원 행을 먼저 잠그고, 이 반 학생인지 확인하고 (아니면 404)
 * 2. 대상이 반장이면 403 (반장의 역할은 이 API 로 바꾸지 않아요)
 * 3. 이 반의 부스 행을 잠그고 (부스가 없으면 409)
 * 4. 지정: 이미 캐셔면 그대로 · 부스당 10명이 차면 409 → 지정
 *    해제: 캐셔가 아니면 그대로 → 해제
 * 5. 관리 기록(booth.cashier_update)
 * 같은 요청을 다시 보내도 결과가 같아요. (이미 그 상태면 바꾸지 않고 기록도 남기지 않음)
 */
export async function setMemberRole({
  classId,
  userId,
  role,
  actor,
  requestId,
}: SetMemberRoleOptions): Promise<ClassMember> {
  return withTransaction(async (connection) => {
    // 결제가 사용자 → 부스 순서로 잠그니까, 여기서도 사용자를 먼저 잠가요. (반대면 교착)
    const member = await lockAndFindMember(classId, userId, connection);
    if (member.isClassLeader) {
      throw new ForbiddenError({ message: '반장의 역할은 바꿀 수 없어요.' });
    }

    const [boothId] = await classMemberRepository.lockClassBoothIds(classId, connection);
    if (boothId === undefined) {
      throw new ConflictError({ message: '이 반의 부스가 아직 없어서 캐셔를 지정할 수 없어요.' });
    }

    const cashierId = await classMemberRepository.findActiveCashierId(boothId, userId, connection);

    if (role === 'cashier') {
      if (cashierId !== null) {
        return toClassMember(member);
      }
      const count = await classMemberRepository.countActiveCashiers(boothId, connection);
      if (count >= CASHIERS_PER_BOOTH) {
        throw new ConflictError({
          message: `캐셔는 부스당 ${CASHIERS_PER_BOOTH}명까지 지정할 수 있어요.`,
        });
      }

      const newId = await classMemberRepository.insertCashier(
        boothId,
        userId,
        actor.userId,
        connection,
      );
      await auditLogRepository.insertAuditLog(connection, {
        actor: { type: 'user', userId: actor.userId, role: actor.role },
        action: 'booth.cashier_update',
        target: { type: 'booth_cashiers', id: newId },
        boothId,
        before: { userId, role: 'student' },
        after: { userId, role: 'cashier' },
        requestId,
      });
      return toClassMember({ ...member, isCashier: true });
    }

    // role === 'student': 캐셔 해제
    if (cashierId === null) {
      return toClassMember(member);
    }
    await classMemberRepository.deleteCashier(cashierId, connection);
    await auditLogRepository.insertAuditLog(connection, {
      actor: { type: 'user', userId: actor.userId, role: actor.role },
      action: 'booth.cashier_update',
      target: { type: 'booth_cashiers', id: cashierId },
      boothId,
      before: { userId, role: 'cashier' },
      after: { userId, role: 'student' },
      requestId,
    });
    return toClassMember({ ...member, isCashier: false });
  });
}

export interface VerifyMemberOptions {
  classId: number;
  userId: number;
  actor: ClassMemberActor;
  requestId?: string | undefined;
}

/**
 * POST /classes/{id}/members/{userId}/verify — 학생 확인(인증)
 * 이 반 학생이 아니면 404. 이미 확인된 학생이면 바꾸지 않고 그대로 돌려줘요.
 */
export async function verifyMember({
  classId,
  userId,
  actor,
  requestId,
}: VerifyMemberOptions): Promise<ClassMember> {
  return withTransaction(async (connection) => {
    const member = await lockAndFindMember(classId, userId, connection);
    if (member.verifiedAt !== null) {
      return toClassMember(member);
    }

    await classMemberRepository.markVerified(userId, actor.userId, connection);
    const verified = await classMemberRepository.findMember(classId, userId, connection);
    if (verified === null || verified.verifiedAt === null) {
      // 위에서 잠근 회원이라 나올 수 없어요. (DB 가 이상한 경우)
      throw new ConflictError({ message: '학생 확인을 처리하지 못했어요.' });
    }

    await auditLogRepository.insertAuditLog(connection, {
      actor: { type: 'user', userId: actor.userId, role: actor.role },
      action: 'member.verify',
      target: { type: 'users', id: userId },
      before: { verifiedAt: null },
      after: { verifiedAt: verified.verifiedAt, verifiedByUserId: actor.userId },
      requestId,
    });
    return toClassMember(verified);
  });
}
