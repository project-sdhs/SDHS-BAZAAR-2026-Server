import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import type {
  AdminDepositAccount,
  AdminSettings,
  GroupMapping,
  GroupMappingClassGroup,
  GroupMappingTeacherGroup,
} from '../models/admin-settings.model.js';

/**
 * SRV-42 설정 저장소
 *
 * - bazaar_settings · deposit_accounts: 관리자 설정 조회 · 저장
 * - google_groups · classes · school_members: 반 · 선생님 그룹 연결
 *
 * SQL 은 여기에만 둬요. 트랜잭션이 필요한 함수는 connection 을 넘겨받아 그 안에서 실행해요.
 */

/** 설정 1행이 없으면 마이그레이션(037)이 빠진 배포/데이터 오류예요. */
const SETTINGS_SINGLETON_MISSING =
  'bazaar_settings 행이 없어요. 마이그레이션(037)이 만든 설정 1행이 있어야 해요.';

interface SettingsRow extends RowDataPacket {
  id: number;
  event_name: string;
  event_start_date: string;
  event_end_date: string;
  default_open_time: string;
  default_close_time: string;
  app_open: number;
  deposit_account_id: number | null;
  depositor_name_rule: string;
  depositor_name_rule_with_code: string;
  charge_min: string;
  charge_max: string | null;
  balance_limit: string | null;
  refund_window_hours: number;
  daily_payment_no_reset: number;
  block_old_qr: number;
  updated_at: Date;
  updated_by_admin_id: number | null;
  updated_by_name: string | null;
  updated_by_email: string | null;
  deposit_bank: string | null;
  deposit_account_no: string | null;
  deposit_holder: string | null;
}

/** BIGINT 를 문자열로 받아 안전 정수 범위인지 확인해요. */
function toSafeAmount(value: string): number {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount)) {
    // 설정 값은 에러 메시지에 넣지 않아요.
    throw new Error('설정의 금액이 JavaScript 안전 정수 범위를 벗어났습니다.');
  }
  return amount;
}

function toAdminSettings(row: SettingsRow): AdminSettings {
  const depositAccount: AdminDepositAccount | null =
    row.deposit_account_id !== null &&
    row.deposit_bank !== null &&
    row.deposit_account_no !== null &&
    row.deposit_holder !== null
      ? {
          id: row.deposit_account_id,
          bank: row.deposit_bank,
          accountNo: row.deposit_account_no,
          holder: row.deposit_holder,
        }
      : null;

  return {
    eventName: row.event_name,
    eventStartDate: row.event_start_date,
    eventEndDate: row.event_end_date,
    defaultOpenTime: row.default_open_time,
    defaultCloseTime: row.default_close_time,
    appOpen: row.app_open === 1,
    depositAccount,
    depositorNameRule: row.depositor_name_rule,
    depositorNameRuleWithCode: row.depositor_name_rule_with_code,
    chargeMin: toSafeAmount(row.charge_min),
    chargeMax: row.charge_max === null ? null : toSafeAmount(row.charge_max),
    balanceLimit: row.balance_limit === null ? null : toSafeAmount(row.balance_limit),
    refundWindowHours: row.refund_window_hours,
    dailyPaymentNoReset: row.daily_payment_no_reset === 1,
    blockOldQr: row.block_old_qr === 1,
    updatedAt: row.updated_at.toISOString(),
    // API 계약(AdminRef.name)은 문자열이에요. 이름 없는 관리자 계정은 이메일로 채워요.
    updatedBy:
      row.updated_by_admin_id === null
        ? null
        : {
            adminId: row.updated_by_admin_id,
            name: row.updated_by_name ?? row.updated_by_email ?? '',
          },
  };
}

const SETTINGS_SELECT = `SELECT s.id, s.event_name,
       DATE_FORMAT(s.event_start_date, '%Y-%m-%d') AS event_start_date,
       DATE_FORMAT(s.event_end_date, '%Y-%m-%d') AS event_end_date,
       TIME_FORMAT(s.default_open_time, '%H:%i') AS default_open_time,
       TIME_FORMAT(s.default_close_time, '%H:%i') AS default_close_time,
       s.app_open, s.deposit_account_id,
       s.depositor_name_rule, s.depositor_name_rule_with_code,
       CAST(s.charge_min AS CHAR) AS charge_min,
       CAST(s.charge_max AS CHAR) AS charge_max,
       CAST(s.balance_limit AS CHAR) AS balance_limit,
       s.refund_window_hours, s.daily_payment_no_reset, s.block_old_qr,
       s.updated_at, s.updated_by_admin_id, a.name AS updated_by_name,
       a.email AS updated_by_email,
       d.bank_name AS deposit_bank,
       d.account_no AS deposit_account_no,
       d.holder_name AS deposit_holder
FROM bazaar_settings s
LEFT JOIN admin_accounts a ON a.id = s.updated_by_admin_id
LEFT JOIN deposit_accounts d ON d.id = s.deposit_account_id AND d.deleted_at IS NULL
WHERE s.deleted_at IS NULL
ORDER BY s.id DESC
LIMIT 1`;

/** 지금 설정 1행. connection 을 넘기면 그 트랜잭션에서 읽어요. */
export async function findSettings(connection?: PoolConnection): Promise<AdminSettings | null> {
  const executor = connection ?? getPool();
  const [rows] = await executor.execute<SettingsRow[]>(SETTINGS_SELECT);

  return rows[0] ? toAdminSettings(rows[0]) : null;
}

/**
 * 설정 1행을 FOR UPDATE 로 잠그고 행 id 를 돌려줘요. (SRV-42 저장 · 동시 저장 방어)
 * 꼭 withTransaction 안에서 불러요. 잠금은 커밋 · 롤백할 때 풀려요.
 */
export async function lockSettingsRow(connection: PoolConnection): Promise<number> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id
     FROM bazaar_settings
     WHERE deleted_at IS NULL
     ORDER BY id DESC
     LIMIT 1
     FOR UPDATE`,
  );

  const row = rows[0];
  if (!row) {
    throw new Error(SETTINGS_SINGLETON_MISSING);
  }

  return Number(row.id);
}

/** 저장할 설정 값. 보내지 않은 칸은 없어요. */
export interface SettingsPatch {
  eventName?: string;
  eventStartDate?: string;
  eventEndDate?: string;
  defaultOpenTime?: string;
  defaultCloseTime?: string;
  appOpen?: boolean;
  depositorNameRule?: string;
  depositorNameRuleWithCode?: string;
  chargeMin?: number;
  chargeMax?: number | null;
  balanceLimit?: number | null;
  refundWindowHours?: number;
  dailyPaymentNoReset?: boolean;
  blockOldQr?: boolean;
  depositAccountId?: number | null;
}

/** 설정 칸 이름 → DB 칼럼 */
const SETTINGS_COLUMNS: Record<Exclude<keyof SettingsPatch, 'depositAccountId'>, string> = {
  eventName: 'event_name',
  eventStartDate: 'event_start_date',
  eventEndDate: 'event_end_date',
  defaultOpenTime: 'default_open_time',
  defaultCloseTime: 'default_close_time',
  appOpen: 'app_open',
  depositorNameRule: 'depositor_name_rule',
  depositorNameRuleWithCode: 'depositor_name_rule_with_code',
  chargeMin: 'charge_min',
  chargeMax: 'charge_max',
  balanceLimit: 'balance_limit',
  refundWindowHours: 'refund_window_hours',
  dailyPaymentNoReset: 'daily_payment_no_reset',
  blockOldQr: 'block_old_qr',
};

/**
 * 설정 1행을 저장하고 마지막 수정자를 남겨요.
 * connection 을 넘기면 그 트랜잭션에서 실행해요.
 */
export async function updateSettingsRow(
  id: number,
  patch: SettingsPatch,
  adminId: number,
  connection?: PoolConnection,
): Promise<void> {
  const executor = connection ?? getPool();
  const assignments: string[] = [];
  const params: (string | number | boolean | null)[] = [];

  for (const key of Object.keys(SETTINGS_COLUMNS) as Exclude<
    keyof SettingsPatch,
    'depositAccountId'
  >[]) {
    if (patch[key] === undefined) {
      continue;
    }
    assignments.push(`${SETTINGS_COLUMNS[key]} = ?`);
    params.push(patch[key]);
  }

  if (patch.depositAccountId !== undefined) {
    assignments.push('deposit_account_id = ?');
    params.push(patch.depositAccountId);
  }

  // 저장한 관리자를 남겨요. (응답의 updatedBy)
  assignments.push('updated_by_admin_id = ?');
  params.push(adminId);

  params.push(id);

  await executor.execute(
    `UPDATE bazaar_settings
     SET ${assignments.join(', ')}
     WHERE id = ? AND deleted_at IS NULL`,
    params,
  );
}

// ── 입금 계좌 ─────────────────────────────────────────────────────────────

interface DepositAccountRow extends RowDataPacket {
  id: number;
  bank_name: string;
  account_no: string;
  holder_name: string;
}

function toDepositAccount(row: DepositAccountRow): AdminDepositAccount {
  return { id: row.id, bank: row.bank_name, accountNo: row.account_no, holder: row.holder_name };
}

/** 지워지지 않은 입금 계좌 하나. connection 을 넘기면 그 트랜잭션에서 읽어요. */
export async function findDepositAccountById(
  id: number,
  connection?: PoolConnection,
): Promise<AdminDepositAccount | null> {
  const executor = connection ?? getPool();
  const [rows] = await executor.execute<DepositAccountRow[]>(
    `SELECT id, bank_name, account_no, holder_name
     FROM deposit_accounts
     WHERE id = ? AND deleted_at IS NULL
     LIMIT 1`,
    [id],
  );

  return rows[0] ? toDepositAccount(rows[0]) : null;
}

/**
 * 살아 있는 입금 계좌 중 같은 (은행, 계좌번호) 하나. (ERD 서버 규칙 46)
 *
 * 설정 1행을 잠근 뒤 불러요. 새 계좌를 등록하기 전에 이 조회로 같은 계좌가 있는지 보고,
 * 있으면 새 행을 만들지 않고 그 계좌를 골라요.
 */
export async function findDepositAccountByBankAccountNo(
  bank: string,
  accountNo: string,
  connection?: PoolConnection,
): Promise<AdminDepositAccount | null> {
  const executor = connection ?? getPool();
  const [rows] = await executor.execute<DepositAccountRow[]>(
    `SELECT id, bank_name, account_no, holder_name
     FROM deposit_accounts
     WHERE bank_name = ? AND account_no = ? AND deleted_at IS NULL
     ORDER BY id
     LIMIT 1`,
    [bank, accountNo],
  );

  return rows[0] ? toDepositAccount(rows[0]) : null;
}

/** 새 입금 계좌를 등록하고 id 를 돌려줘요. (설정에 새 계좌를 지정할 때) */
export async function insertDepositAccount(
  account: { bank: string; accountNo: string; holder: string },
  adminId: number,
  connection?: PoolConnection,
): Promise<number> {
  const executor = connection ?? getPool();
  const [result] = await executor.execute<ResultSetHeader>(
    `INSERT INTO deposit_accounts (bank_name, account_no, holder_name, created_by_admin_id)
     VALUES (?, ?, ?, ?)`,
    [account.bank, account.accountNo, account.holder, adminId],
  );

  return result.insertId;
}

// ── Google 그룹 연결 ──────────────────────────────────────────────────────

interface GroupMappingRow extends RowDataPacket {
  id: number;
  group_email: string;
  group_type: 'class' | 'teacher';
  class_id: number | null;
  display_name: string | null;
  grade: number | null;
  class_no: number | null;
  member_count: number;
}

/**
 * 지금 그룹 연결 전체. 지워지지 않은 그룹만 읽어요.
 *
 * `lastMemberCount` 는 그 그룹으로 연결된 학교 명부 인원이에요.
 * (school_members.google_group_id — 마지막 동기화에서 이 그룹으로 들어온 인원)
 */
export async function findGroupMappings(connection?: PoolConnection): Promise<GroupMapping> {
  const executor = connection ?? getPool();
  const [rows] = await executor.execute<GroupMappingRow[]>(
    `SELECT g.id, g.group_email, g.group_type, g.class_id, g.display_name,
            c.grade, c.class_no,
            (SELECT COUNT(*)
             FROM school_members m
             WHERE m.google_group_id = g.id
               AND m.deleted_at IS NULL) AS member_count
     FROM google_groups g
     LEFT JOIN classes c ON c.id = g.class_id AND c.deleted_at IS NULL
     WHERE g.deleted_at IS NULL
     ORDER BY g.group_type ASC, c.grade ASC, c.class_no ASC, g.id ASC`,
  );

  const classGroups: GroupMappingClassGroup[] = [];
  const teacherGroups: GroupMappingTeacherGroup[] = [];

  for (const row of rows) {
    if (row.group_type === 'class') {
      // 연결된 반이 지워졌으면 반 정보를 보여 줄 수 없어서 응답에서 빼요.
      if (row.class_id === null || row.grade === null || row.class_no === null) {
        continue;
      }
      classGroups.push({
        class: {
          id: row.class_id,
          grade: row.grade,
          classNo: row.class_no,
          name: `${row.grade}학년 ${row.class_no}반`,
        },
        groupEmail: row.group_email,
        lastMemberCount: Number(row.member_count),
      });
      continue;
    }

    teacherGroups.push({
      groupEmail: row.group_email,
      displayName: row.display_name,
      lastMemberCount: Number(row.member_count),
    });
  }

  return { classGroups, teacherGroups };
}

/** 지금 살아 있는 그룹 연결 (id · 종류 · 반 · 이메일). 전체 교체할 때 비교용이에요. */
export interface GroupMappingEntry {
  id: number;
  groupEmail: string;
  groupType: 'class' | 'teacher';
  classId: number | null;
  displayName: string | null;
}

interface GroupEntryRow extends RowDataPacket {
  id: number;
  group_email: string;
  group_type: 'class' | 'teacher';
  class_id: number | null;
  display_name: string | null;
}

/** 지금 그룹 연결을 잠그고 읽어요. (PUT /admin/group-mapping 동시 저장 방어) */
export async function lockGroupMappingEntries(
  connection: PoolConnection,
): Promise<GroupMappingEntry[]> {
  const [rows] = await connection.execute<GroupEntryRow[]>(
    `SELECT id, group_email, group_type, class_id, display_name
     FROM google_groups
     WHERE deleted_at IS NULL
     ORDER BY id
     FOR UPDATE`,
  );

  return rows.map((row) => ({
    id: row.id,
    groupEmail: row.group_email,
    groupType: row.group_type,
    classId: row.class_id,
    displayName: row.display_name,
  }));
}

/** 반 그룹을 새로 연결해요. */
export async function insertClassGroup(
  input: { classId: number; groupEmail: string },
  adminId: number,
  connection?: PoolConnection,
): Promise<number> {
  const executor = connection ?? getPool();
  const [result] = await executor.execute<ResultSetHeader>(
    `INSERT INTO google_groups (group_email, group_type, class_id, created_by_admin_id)
     VALUES (?, 'class', ?, ?)`,
    [input.groupEmail, input.classId, adminId],
  );

  return result.insertId;
}

/** 선생님 그룹을 새로 연결해요. */
export async function insertTeacherGroup(
  input: { groupEmail: string; displayName: string | null },
  adminId: number,
  connection?: PoolConnection,
): Promise<number> {
  const executor = connection ?? getPool();
  const [result] = await executor.execute<ResultSetHeader>(
    `INSERT INTO google_groups (group_email, group_type, class_id, display_name, created_by_admin_id)
     VALUES (?, 'teacher', NULL, ?, ?)`,
    [input.groupEmail, input.displayName, adminId],
  );

  return result.insertId;
}

/** 그룹 연결의 이메일 · 이름을 바꿔요. (반 연결은 class_id 를 유지해요) */
export async function updateGroupEntry(
  id: number,
  input: { groupEmail: string; classId: number | null; displayName: string | null },
  connection?: PoolConnection,
): Promise<void> {
  const executor = connection ?? getPool();
  await executor.execute(
    `UPDATE google_groups
     SET group_email = ?, class_id = ?, display_name = ?
     WHERE id = ? AND deleted_at IS NULL`,
    [input.groupEmail, input.classId, input.displayName, id],
  );
}

/** 그룹 연결을 지워요. (지우기만 하고 행은 남겨요 — 동기화 기록이 이 행을 가리켜요) */
export async function deleteGroupEntry(id: number, connection?: PoolConnection): Promise<void> {
  const executor = connection ?? getPool();
  await executor.execute(
    `UPDATE google_groups
     SET deleted_at = CURRENT_TIMESTAMP(3)
     WHERE id = ? AND deleted_at IS NULL`,
    [id],
  );
}
