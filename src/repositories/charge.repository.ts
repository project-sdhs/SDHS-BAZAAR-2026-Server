import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';

import { getPool } from '../db/pool.js';
import {
  DEPOSIT_CODE_MAX,
  DEPOSIT_CODE_PREFIX,
  type ChargeRequest,
} from '../models/charge.model.js';
import type { ChargeRequestStatus } from '../models/charge-request.model.js';

/**
 * SRV-26: 충전 요청 · 상태 조회 저장소
 *
 * - charge_requests (DB-12): 요청 한 건 · 처리 중(pending · needs_review) 요청
 * - bazaar_settings · deposit_accounts (DB-10): 충전 한도 · 입금자명 규칙 · 지금 입금 계좌
 * - deposit_code_counters (DB-04): 방문객에게 처음 발급하는 V 코드 번호
 */

/** 현재 설정과 지금 입금 계좌 (한 번에 읽어요) */
export interface ChargeRules {
  /** 최소 · 최대 · 보유 한도 */
  limits: {
    chargeMin: number;
    chargeMax: number | null;
    balanceLimit: number | null;
  };
  /** 재학생 입금자명 규칙 (예: `{studentNo} {name}`) */
  depositorNameRule: string;
  /** 방문객 입금자명 규칙 (예: `{depositCode} {name}`) */
  depositorNameRuleWithCode: string;
  /** 지금 충전 안내에 쓰는 입금 계좌. 설정에 계좌가 없으면 null */
  depositAccount: {
    id: number;
    bank: string;
    accountNo: string;
    holder: string;
  } | null;
}

/** 새 충전 요청으로 넣을 값 */
export interface NewChargeRequest {
  userId: number;
  depositAccountId: number;
  /** 앱이 요청마다 새로 만든 UUID v4 (소문자로 저장해요) */
  idempotencyKey: string;
  amount: number;
  depositorName: string;
  depositorNameNormalized: string;
}

/** 처리 중(대기 · 확인 필요)으로 보는 상태 (034 마이그레이션의 status)
 *
 * 보유 한도 합산에 쓰는 범위예요. 200 으로 재사용하는 대상은 pending 하나뿐이에요. (ERD 규칙 16)
 */
const OPEN_STATUSES: readonly ChargeRequestStatus[] = ['pending', 'needs_review'];

interface ChargeRulesRow extends RowDataPacket {
  charge_min: string;
  charge_max: string | null;
  balance_limit: string | null;
  depositor_name_rule: string;
  depositor_name_rule_with_code: string;
  account_id: number | null;
  bank_name: string | null;
  account_no: string | null;
  holder_name: string | null;
}

interface ChargeRequestRow extends RowDataPacket {
  id: number;
  amount: string;
  status: ChargeRequestStatus;
  depositor_name: string;
  reason: string | null;
  requested_at: Date;
  approved_at: Date | null;
  rejected_at: Date | null;
  bank_name: string;
  account_no: string;
  holder_name: string;
}

interface OpenChargeRow extends RowDataPacket {
  id: number;
  amount: string;
}

interface DepositCodeCounterRow extends RowDataPacket {
  id: number;
  last_no: number;
}

/** BIGINT 는 드라이버가 반올림하기 전에 문자열로 받아서, 안전 정수인지 확인하고 바꿔요. */
function toSafeAmount(value: string): number {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount)) {
    throw new Error('충전 금액이 JavaScript 안전 정수 범위를 넘었습니다.');
  }
  return amount;
}

function toChargeRequest(row: ChargeRequestRow): ChargeRequest {
  return {
    id: row.id,
    amount: toSafeAmount(row.amount),
    status: row.status,
    depositorName: row.depositor_name,
    depositAccount: {
      bank: row.bank_name,
      accountNo: row.account_no,
      holder: row.holder_name,
    },
    reason: row.reason,
    requestedAt: row.requested_at.toISOString(),
    approvedAt: row.approved_at?.toISOString() ?? null,
    rejectedAt: row.rejected_at?.toISOString() ?? null,
  };
}

/** 충전 요청 한 줄 + 요청 당시 입금 계좌 (계좌가 소프트 삭제돼도 그대로 보여 줘요) */
const CHARGE_SELECT = `
  SELECT cr.id,
         CAST(cr.amount AS CHAR) AS amount,
         cr.status,
         cr.depositor_name,
         cr.reason,
         cr.created_at AS requested_at,
         cr.approved_at,
         cr.rejected_at,
         d.bank_name,
         d.account_no,
         d.holder_name
  FROM charge_requests cr
  JOIN deposit_accounts d ON d.id = cr.deposit_account_id`;

/**
 * 살아 있는 설정 1행과 지금 입금 계좌를 읽어요.
 *
 * 공개 설정(10초 캐시)과 달리 돈이 걸린 금액 한도 · 입금 계좌는 캐시 없이 지금 값을 봐요.
 * 설정 행이 없으면 null (마이그레이션 037 이 만든 1행이 있어야 해요).
 */
export async function findChargeRules(): Promise<ChargeRules | null> {
  const [rows] = await getPool().execute<ChargeRulesRow[]>(
    `SELECT CAST(s.charge_min AS CHAR) AS charge_min,
            CAST(s.charge_max AS CHAR) AS charge_max,
            CAST(s.balance_limit AS CHAR) AS balance_limit,
            s.depositor_name_rule,
            s.depositor_name_rule_with_code,
            d.id AS account_id,
            d.bank_name,
            d.account_no,
            d.holder_name
     FROM bazaar_settings s
     LEFT JOIN deposit_accounts d
       ON d.id = s.deposit_account_id
      AND d.deleted_at IS NULL
     WHERE s.deleted_at IS NULL
     ORDER BY s.id DESC
     LIMIT 1`,
  );

  const row = rows[0];
  if (!row) {
    return null;
  }

  return {
    limits: {
      chargeMin: toSafeAmount(row.charge_min),
      chargeMax: row.charge_max === null ? null : toSafeAmount(row.charge_max),
      balanceLimit: row.balance_limit === null ? null : toSafeAmount(row.balance_limit),
    },
    depositorNameRule: row.depositor_name_rule,
    depositorNameRuleWithCode: row.depositor_name_rule_with_code,
    depositAccount:
      row.account_id !== null &&
      row.bank_name !== null &&
      row.account_no !== null &&
      row.holder_name !== null
        ? {
            id: row.account_id,
            bank: row.bank_name,
            accountNo: row.account_no,
            holder: row.holder_name,
          }
        : null,
  };
}

/**
 * 요청 id 로 충전 요청 한 건. 다른 사람 것 · 지운 요청이면 null. (GET /credits/charge/{id})
 *
 * connection 을 넘기면 그 트랜잭션에서 실행해요. (요청을 막 넣고 같은 트랜잭션에서 다시 읽을 때)
 */
export async function findChargeRequestForUser(
  userId: number,
  chargeRequestId: number,
  connection?: PoolConnection,
): Promise<ChargeRequest | null> {
  const executor = connection ?? getPool();
  const [rows] = await executor.execute<ChargeRequestRow[]>(
    `${CHARGE_SELECT}
     WHERE cr.id = ?
       AND cr.user_id = ?
       AND cr.deleted_at IS NULL
     LIMIT 1`,
    [chargeRequestId, userId],
  );

  return rows[0] ? toChargeRequest(rows[0]) : null;
}

/**
 * 같은 회원이 같은 Idempotency-Key 로 보낸 요청을 잠그고 찾아요. (없으면 null)
 *
 * 상태와 상관없이 먼저 찾아요. ERD 규칙 16: 같은 키 · 같은 금액이면 그 요청을 그대로 돌려주고,
 * 같은 키에 다른 금액이면 422 예요. Redis 에 저장한 응답이 사라진 뒤 재시도해도
 * 같은 판단이 나오도록 DB 를 기준으로 봐요.
 *
 * 회원 행을 먼저 잠근 뒤 이 함수를 불러요.
 */
export async function findChargeRequestByIdempotencyKeyForUpdate(
  connection: PoolConnection,
  userId: number,
  idempotencyKey: string,
): Promise<ChargeRequest | null> {
  const [rows] = await connection.execute<ChargeRequestRow[]>(
    `${CHARGE_SELECT}
     WHERE cr.user_id = ?
       AND cr.idempotency_key = ?
       AND cr.deleted_at IS NULL
     ORDER BY cr.id
     LIMIT 1
     FOR UPDATE`,
    [userId, idempotencyKey],
  );

  return rows[0] ? toChargeRequest(rows[0]) : null;
}

/**
 * 회원의 대기 중(pending) 충전 요청을 잠그고 찾아요. (없으면 null)
 *
 * ERD 규칙 16: 살아 있는 pending 한 건만 200 으로 재사용해요.
 * needs_review(확인 필요)는 재사용하지 않아요. 새 요청을 받되 보유 한도에는 더해요.
 *
 * 회원 행을 먼저 잠근 뒤 이 함수를 불러요. 그래야 같은 회원의 충전 요청이 동시에 와도
 * pending 이 둘 생기지 않아요. (queries/08 의 MULTIPLE_PENDING_CHARGES 검사)
 */
export async function findPendingChargeForUpdate(
  connection: PoolConnection,
  userId: number,
): Promise<ChargeRequest | null> {
  const [rows] = await connection.execute<ChargeRequestRow[]>(
    `${CHARGE_SELECT}
     WHERE cr.user_id = ?
       AND cr.status = 'pending'
       AND cr.deleted_at IS NULL
     ORDER BY cr.id
     LIMIT 1
     FOR UPDATE`,
    [userId],
  );

  return rows[0] ? toChargeRequest(rows[0]) : null;
}

/**
 * 처리 중인 충전 요청 금액의 합계 (pending · needs_review).
 *
 * 보유 한도(balanceLimit)는 `잔액 + 이 합계 + 이번 충전`으로 확인해요.
 * 재사용 대상은 pending 뿐이지만, 관리자가 확인 중인 needs_review 도 들어올 돈이라 함께 더해요.
 * 회원 행을 잠근 트랜잭션에서 읽으니, 그 사이에 같은 회원의 요청이 끼어들지 않아요.
 */
export async function sumOpenChargeAmount(
  connection: PoolConnection,
  userId: number,
): Promise<number> {
  const placeholders = OPEN_STATUSES.map(() => '?').join(', ');
  const [rows] = await connection.execute<OpenChargeRow[]>(
    `SELECT CAST(COALESCE(SUM(amount), 0) AS CHAR) AS amount
     FROM charge_requests
     WHERE user_id = ?
       AND status IN (${placeholders})
       AND deleted_at IS NULL`,
    [userId, ...OPEN_STATUSES],
  );

  return toSafeAmount(rows[0]?.amount ?? '0');
}

/** 충전 요청 한 건을 넣고 그 id 를 돌려줘요. (호출자의 트랜잭션 안에서) */
export async function insertChargeRequest(
  connection: PoolConnection,
  values: NewChargeRequest,
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO charge_requests
       (user_id, deposit_account_id, idempotency_key, amount,
        status, depositor_name, depositor_name_normalized)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    [
      values.userId,
      values.depositAccountId,
      values.idempotencyKey,
      values.amount,
      values.depositorName,
      values.depositorNameNormalized,
    ],
  );

  return result.insertId;
}

/**
 * 방문객에게 줄 입금 코드(V0001 ~ V9999)를 하나 발급해요. (호출자의 트랜잭션 안에서)
 *
 * 카운터 1행을 잠그고(FOR UPDATE) 번호를 올려서, 동시에 온 두 요청이 같은 코드를 받지 않아요.
 * 번호를 다 쓰면 더 발급할 수 없어서 에러를 던져요. (설정 · 운영 문제)
 */
export async function allocateDepositCode(connection: PoolConnection): Promise<string> {
  const [rows] = await connection.execute<DepositCodeCounterRow[]>(
    `SELECT id, last_no
     FROM deposit_code_counters
     WHERE deleted_at IS NULL
     ORDER BY id
     LIMIT 1
     FOR UPDATE`,
  );

  const counter = rows[0];
  if (!counter) {
    throw new Error('입금 코드 카운터(deposit_code_counters) 1행이 없습니다.');
  }

  const nextNo = counter.last_no + 1;
  if (nextNo > DEPOSIT_CODE_MAX) {
    throw new Error('입금 코드(V0001 ~ V9999)를 모두 썼습니다.');
  }

  await connection.execute('UPDATE deposit_code_counters SET last_no = ? WHERE id = ?', [
    nextNo,
    counter.id,
  ]);

  return `${DEPOSIT_CODE_PREFIX}${String(nextNo).padStart(4, '0')}`;
}

/** 회원에게 발급한 입금 코드를 남겨요. (다음 충전부터 같은 코드를 써요) */
export async function setUserDepositCode(
  connection: PoolConnection,
  userId: number,
  depositCode: string,
): Promise<void> {
  await connection.execute(
    `UPDATE users
     SET deposit_code = ?
     WHERE id = ?
       AND deleted_at IS NULL`,
    [depositCode, userId],
  );
}
