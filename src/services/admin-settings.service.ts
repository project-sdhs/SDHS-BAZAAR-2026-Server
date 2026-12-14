import type { PoolConnection } from 'mysql2/promise';

import { withTransaction } from '../db/transaction.js';
import type { AdminRole } from '../models/admin-account.model.js';
import type {
  AdminSettings,
  GroupMapping,
  GroupMappingBody,
  UpdateSettingsBody,
} from '../models/admin-settings.model.js';
import { insertAuditLog } from '../repositories/audit-log.repository.js';
import * as classRepository from '../repositories/class.repository.js';
import * as adminSettingsRepository from '../repositories/admin-settings.repository.js';
import type { SettingsPatch } from '../repositories/admin-settings.repository.js';
import { invalidatePublicSettingsCache } from './public-settings.service.js';
import { BadRequestError, InternalServerError } from '../utils/http-error.js';

/**
 * SRV-42 설정 서비스
 *
 * - 설정 저장은 관리 기록(settings.update)과 같은 트랜잭션에서 해요. (SRV-14)
 * - 저장이 끝나면 공개 설정 캐시를 지워요. (`GET /settings/public` 이 바뀐 값을 바로 내려주게)
 * - 그룹 연결은 바뀐 것마다 관리 기록(google_group.create · update · delete)을 남겨요.
 */

/** 요청을 보낸 관리자 (requireAdminSession · loadAdminScope 를 지난 값) */
export interface AdminActor {
  adminId: number;
  role: AdminRole;
}

/** 관리 기록에 남길 설정 모양 (updatedAt · updatedBy 는 매번 바뀌니 빼요) */
function auditSettings(settings: AdminSettings): Record<string, unknown> {
  return {
    eventName: settings.eventName,
    eventStartDate: settings.eventStartDate,
    eventEndDate: settings.eventEndDate,
    defaultOpenTime: settings.defaultOpenTime,
    defaultCloseTime: settings.defaultCloseTime,
    appOpen: settings.appOpen,
    depositAccount: settings.depositAccount,
    depositorNameRule: settings.depositorNameRule,
    depositorNameRuleWithCode: settings.depositorNameRuleWithCode,
    chargeMin: settings.chargeMin,
    chargeMax: settings.chargeMax,
    balanceLimit: settings.balanceLimit,
    refundWindowHours: settings.refundWindowHours,
    dailyPaymentNoReset: settings.dailyPaymentNoReset,
    blockOldQr: settings.blockOldQr,
  };
}

/** 지금 설정 (GET /admin/settings) */
export async function getSettings(): Promise<AdminSettings> {
  const settings = await adminSettingsRepository.findSettings();
  if (!settings) {
    // 마이그레이션이 보장하는 설정 1행이 없으면 배포/데이터 오류예요.
    throw new InternalServerError();
  }
  return settings;
}

/**
 * 설정 일부를 저장해요. (PATCH /admin/settings)
 *
 * 응답 필드 사이의 약속(400 VALIDATION_FAILED · fields)을 서비스에서 확인해요.
 * - 행사 시작일은 종료일보다 늦을 수 없어요.
 * - chargeMax · balanceLimit 은 chargeMin 보다 작을 수 없어요.
 */
export async function updateSettings(
  actor: AdminActor,
  body: UpdateSettingsBody,
  requestId?: string,
): Promise<AdminSettings> {
  const saved = await withTransaction(async (connection) => {
    // 같은 설정을 두 관리자가 동시에 저장하지 않게 1행을 잠가요.
    const settingsId = await adminSettingsRepository.lockSettingsRow(connection);

    const before = await adminSettingsRepository.findSettings(connection);
    if (!before) {
      throw new InternalServerError();
    }

    // 보낸 값만 골라 저장할 값(patch)을 만들어요.
    const patch: SettingsPatch = {};
    if (body.eventName !== undefined) patch.eventName = body.eventName;
    if (body.eventStartDate !== undefined) patch.eventStartDate = body.eventStartDate;
    if (body.eventEndDate !== undefined) patch.eventEndDate = body.eventEndDate;
    if (body.defaultOpenTime !== undefined) patch.defaultOpenTime = body.defaultOpenTime;
    if (body.defaultCloseTime !== undefined) patch.defaultCloseTime = body.defaultCloseTime;
    if (body.appOpen !== undefined) patch.appOpen = body.appOpen;
    if (body.depositorNameRule !== undefined) patch.depositorNameRule = body.depositorNameRule;
    if (body.depositorNameRuleWithCode !== undefined) {
      patch.depositorNameRuleWithCode = body.depositorNameRuleWithCode;
    }
    if (body.chargeMin !== undefined) patch.chargeMin = body.chargeMin;
    if (body.chargeMax !== undefined) patch.chargeMax = body.chargeMax;
    if (body.balanceLimit !== undefined) patch.balanceLimit = body.balanceLimit;
    if (body.refundWindowHours !== undefined) patch.refundWindowHours = body.refundWindowHours;
    if (body.dailyPaymentNoReset !== undefined)
      patch.dailyPaymentNoReset = body.dailyPaymentNoReset;
    if (body.blockOldQr !== undefined) patch.blockOldQr = body.blockOldQr;

    // 바꾼 뒤 값으로 필드 사이의 약속을 확인해요.
    assertSettings(body, {
      eventStartDate: patch.eventStartDate ?? before.eventStartDate,
      eventEndDate: patch.eventEndDate ?? before.eventEndDate,
      chargeMin: patch.chargeMin ?? before.chargeMin,
      chargeMax: patch.chargeMax === undefined ? before.chargeMax : patch.chargeMax,
      balanceLimit: patch.balanceLimit === undefined ? before.balanceLimit : patch.balanceLimit,
    });

    // 입금 계좌: 고르거나 새로 등록하거나 비워요.
    const depositAccountId = await resolveDepositAccount(connection, actor.adminId, body, before);
    if (depositAccountId !== undefined) {
      patch.depositAccountId = depositAccountId;
    }

    await adminSettingsRepository.updateSettingsRow(settingsId, patch, actor.adminId, connection);

    const after = await adminSettingsRepository.findSettings(connection);
    if (!after) {
      throw new InternalServerError();
    }

    // 설정 저장은 관리 기록과 같은 트랜잭션이에요. (SRV-14)
    await insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: actor.adminId, role: actor.role },
      action: 'settings.update',
      target: { type: 'bazaar_settings', id: settingsId },
      before: auditSettings(before),
      after: auditSettings(after),
      requestId,
    });

    return after;
  });

  // 커밋이 끝난 뒤 캐시를 지워요. (캐시 장애가 저장 응답을 막지 않게)
  try {
    await invalidatePublicSettingsCache();
  } catch {
    // Redis 를 쓸 수 없으면 캐시는 10초 뒤 스스로 만료돼요.
  }

  return saved;
}

/**
 * 입금 계좌를 정해요. 바꾸지 않으면 undefined (patch 에 넣지 않아요).
 *
 * - `depositAccountId` 를 보내면 그 계좌로 바꿔요. (null 이면 계좌 없음 · 없는 계좌는 400)
 * - `depositAccount` 를 보내면 새 계좌를 등록해 그 계좌로 바꿔요. 지금 값과 같으면 새로 만들지 않아요.
 */
async function resolveDepositAccount(
  connection: PoolConnection,
  adminId: number,
  body: UpdateSettingsBody,
  before: AdminSettings,
): Promise<number | null | undefined> {
  if (body.depositAccountId !== undefined) {
    if (body.depositAccountId === null) {
      return null;
    }
    const account = await adminSettingsRepository.findDepositAccountById(
      body.depositAccountId,
      connection,
    );
    if (!account) {
      throw new BadRequestError({
        fields: { depositAccountId: '등록된 입금 계좌 중에 없는 id 예요.' },
      });
    }
    return account.id;
  }

  if (body.depositAccount !== undefined) {
    if (body.depositAccount === null) {
      return null;
    }
    const current = before.depositAccount;
    if (
      current &&
      current.bank === body.depositAccount.bank &&
      current.accountNo === body.depositAccount.accountNo &&
      current.holder === body.depositAccount.holder
    ) {
      return current.id;
    }
    return adminSettingsRepository.insertDepositAccount(body.depositAccount, adminId, connection);
  }

  return undefined;
}

/** 저장할 값 사이의 약속을 확인해요. (400 VALIDATION_FAILED · fields) */
function assertSettings(
  body: UpdateSettingsBody,
  merged: Pick<
    AdminSettings,
    'eventStartDate' | 'eventEndDate' | 'chargeMin' | 'chargeMax' | 'balanceLimit'
  >,
): void {
  if (merged.eventStartDate > merged.eventEndDate) {
    // 보낸 쪽 칸에 이유를 붙여요. (둘 다 보냈으면 시작일에)
    const field = body.eventStartDate !== undefined ? 'eventStartDate' : 'eventEndDate';
    throw new BadRequestError({
      fields: {
        [field]:
          field === 'eventStartDate'
            ? '행사 시작일은 종료일보다 늦을 수 없어요.'
            : '행사 종료일은 시작일보다 빠를 수 없어요.',
      },
    });
  }

  if (merged.chargeMax !== null && merged.chargeMax < merged.chargeMin) {
    throw new BadRequestError({
      fields: { chargeMax: 'chargeMax 는 chargeMin 보다 작을 수 없어요.' },
    });
  }

  if (merged.balanceLimit !== null && merged.balanceLimit < merged.chargeMin) {
    throw new BadRequestError({
      fields: { balanceLimit: 'balanceLimit 은 chargeMin 보다 작을 수 없어요.' },
    });
  }
}

/** 지금 그룹 연결 (GET /admin/group-mapping) */
export async function getGroupMapping(): Promise<GroupMapping> {
  return adminSettingsRepository.findGroupMappings();
}

interface GroupChange {
  action: 'google_group.create' | 'google_group.update' | 'google_group.delete';
  id: number;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/**
 * 반 · 선생님 그룹 연결을 한 번에 바꿔요. (PUT /admin/group-mapping)
 *
 * 보낸 배열만 통째로 바꿔요. 배열을 빼면 그 종류는 지금 연결을 그대로 둬요.
 * 바뀐 연결마다 관리 기록을 남기고, 저장한 뒤의 연결을 돌려줘요.
 */
export async function replaceGroupMapping(
  actor: AdminActor,
  body: GroupMappingBody,
  requestId?: string,
): Promise<GroupMapping> {
  const classes = await classRepository.findAll();
  const classById = new Map(classes.map((schoolClass) => [schoolClass.id, schoolClass]));

  // 없는 반을 연결하려 하면 400 (API 문서에 404 가 없어요)
  body.classGroups?.forEach((group, index) => {
    if (!classById.has(group.classId)) {
      throw new BadRequestError({
        fields: { [`classGroups.${index}.classId`]: '없는 반이에요.' },
      });
    }
  });

  return withTransaction(async (connection) => {
    const current = await adminSettingsRepository.lockGroupMappingEntries(connection);

    // 건드리지 않는 종류(배열을 빼서 보낸 쪽)와 이메일이 겹치면 안 돼요.
    const untouched = current.filter((entry) =>
      entry.groupType === 'class'
        ? body.classGroups === undefined
        : body.teacherGroups === undefined,
    );
    const untouchedEmails = new Set(untouched.map((entry) => entry.groupEmail));
    body.classGroups?.forEach((group, index) => {
      if (untouchedEmails.has(group.groupEmail)) {
        throw new BadRequestError({
          fields: {
            [`classGroups.${index}.groupEmail`]: '이미 다른 그룹 연결에 쓰는 이메일이에요.',
          },
        });
      }
    });
    body.teacherGroups?.forEach((group, index) => {
      if (untouchedEmails.has(group.groupEmail)) {
        throw new BadRequestError({
          fields: {
            [`teacherGroups.${index}.groupEmail`]: '이미 다른 그룹 연결에 쓰는 이메일이에요.',
          },
        });
      }
    });

    const changes: GroupChange[] = [];

    if (body.classGroups !== undefined) {
      const existingByClassId = new Map(
        current
          .filter((entry) => entry.groupType === 'class' && entry.classId !== null)
          .map((entry) => [entry.classId as number, entry]),
      );

      for (const group of body.classGroups) {
        const existing = existingByClassId.get(group.classId);
        existingByClassId.delete(group.classId);

        if (existing === undefined) {
          const id = await adminSettingsRepository.insertClassGroup(
            group,
            actor.adminId,
            connection,
          );
          changes.push({
            action: 'google_group.create',
            id,
            before: null,
            after: { groupEmail: group.groupEmail, groupType: 'class', classId: group.classId },
          });
          continue;
        }

        if (existing.groupEmail !== group.groupEmail) {
          await adminSettingsRepository.updateGroupEntry(
            existing.id,
            { groupEmail: group.groupEmail, classId: group.classId, displayName: null },
            connection,
          );
          changes.push({
            action: 'google_group.update',
            id: existing.id,
            before: {
              groupEmail: existing.groupEmail,
              groupType: 'class',
              classId: existing.classId,
            },
            after: { groupEmail: group.groupEmail, groupType: 'class', classId: group.classId },
          });
        }
      }

      // 목록에서 빠진 반 그룹 연결은 지워요.
      for (const leftover of existingByClassId.values()) {
        await adminSettingsRepository.deleteGroupEntry(leftover.id, connection);
        changes.push({
          action: 'google_group.delete',
          id: leftover.id,
          before: {
            groupEmail: leftover.groupEmail,
            groupType: 'class',
            classId: leftover.classId,
          },
          after: null,
        });
      }
    }

    if (body.teacherGroups !== undefined) {
      const existingByEmail = new Map(
        current
          .filter((entry) => entry.groupType === 'teacher')
          .map((entry) => [entry.groupEmail, entry]),
      );

      for (const group of body.teacherGroups) {
        const displayName = group.displayName ?? null;
        const existing = existingByEmail.get(group.groupEmail);
        existingByEmail.delete(group.groupEmail);

        if (existing === undefined) {
          const id = await adminSettingsRepository.insertTeacherGroup(
            { groupEmail: group.groupEmail, displayName },
            actor.adminId,
            connection,
          );
          changes.push({
            action: 'google_group.create',
            id,
            before: null,
            after: { groupEmail: group.groupEmail, groupType: 'teacher', displayName },
          });
          continue;
        }

        if (existing.displayName !== displayName) {
          await adminSettingsRepository.updateGroupEntry(
            existing.id,
            { groupEmail: existing.groupEmail, classId: null, displayName },
            connection,
          );
          changes.push({
            action: 'google_group.update',
            id: existing.id,
            before: {
              groupEmail: existing.groupEmail,
              groupType: 'teacher',
              displayName: existing.displayName,
            },
            after: { groupEmail: group.groupEmail, groupType: 'teacher', displayName },
          });
        }
      }

      for (const leftover of existingByEmail.values()) {
        await adminSettingsRepository.deleteGroupEntry(leftover.id, connection);
        changes.push({
          action: 'google_group.delete',
          id: leftover.id,
          before: {
            groupEmail: leftover.groupEmail,
            groupType: 'teacher',
            displayName: leftover.displayName,
          },
          after: null,
        });
      }
    }

    for (const change of changes) {
      await insertAuditLog(connection, {
        actor: { type: 'admin_account', adminId: actor.adminId, role: actor.role },
        action: change.action,
        target: { type: 'google_groups', id: change.id },
        before: change.before,
        after: change.after,
        requestId,
      });
    }

    return adminSettingsRepository.findGroupMappings(connection);
  });
}
