import { z } from 'zod';

import type { ChargeRequestStatus } from './charge-request.model.js';

/**
 * SRV-26: 크레딧 충전 요청 · 상태 조회의 요청/응답 모양
 *
 * - POST /credits/charge      : 충전 요청 (201 새로 만듦 · 200 이미 대기 중인 요청)
 * - GET  /credits/charge/{id} : 충전 요청 상태
 *
 * 응답 필드 이름은 API 문서 「충전 요청」 그대로예요.
 */

/** 입금 계좌 (요청 당시 계좌를 그대로 돌려줘요) */
export interface ChargeDepositAccount {
  bank: string;
  accountNo: string;
  holder: string;
}

/** 충전 요청 한 건 — POST · GET 응답에 같은 모양으로 내려요. */
export interface ChargeRequest {
  id: number;
  amount: number;
  status: ChargeRequestStatus;
  /** 입금할 때 써야 하는 입금자명 (서버가 설정 규칙으로 만든 값) */
  depositorName: string;
  /** 이 요청의 입금 계좌 (계좌가 지워졌어도 요청 당시 값을 보여 줘요) */
  depositAccount: ChargeDepositAccount;
  /** 확인 필요 · 반려 사유 */
  reason: string | null;
  requestedAt: string;
  approvedAt: string | null;
  rejectedAt: string | null;
}

/** POST /credits/charge 결과. created 가 false 면 이미 있던 대기 요청을 그대로 돌려줬어요(200). */
export interface CreateChargeResult {
  created: boolean;
  request: ChargeRequest;
}

/**
 * 한 번에 충전할 수 있는 금액의 경계 (bazaar_settings)
 *
 * - chargeMin: 최소 금액 (항상 있어요)
 * - chargeMax: 한 번에 충전할 수 있는 최대 금액 (없으면 null)
 * - balanceLimit: 잔액 + 확인 중인 충전 + 이번 충전의 상한 (없으면 null)
 */
export interface ChargeLimits {
  chargeMin: number;
  chargeMax: number | null;
  balanceLimit: number | null;
}

/** deposit_code_counters 가 발급하는 입금 코드 접두어 (V0001 ~ V9999) */
export const DEPOSIT_CODE_PREFIX = 'V';

/** 발급할 수 있는 입금 코드의 마지막 번호 (deposit_code_counters.last_no CHECK) */
export const DEPOSIT_CODE_MAX = 9999;

/** charge_requests.depositor_name 칸 길이 (migrations/034) */
export const DEPOSITOR_NAME_MAX_LENGTH = 40;

/**
 * POST /credits/charge 본문
 *
 * 앱은 `{ "amount": 10000 }` 과 `Idempotency-Key` 헤더(UUID v4)를 보내요.
 * 금액의 최소 · 최대 · 보유 한도는 설정(bazaar_settings)에 있어서 서비스에서 확인해요. (400 VALIDATION_FAILED · fields.amount)
 */
export const chargeBody = z.object(
  {
    amount: z
      .number({ error: 'amount 는 숫자로 보내 주세요.' })
      .int('amount 는 정수로 보내 주세요.')
      .positive('amount 는 1 이상이어야 해요.')
      .max(Number.MAX_SAFE_INTEGER, 'amount 가 너무 커요.'),
  },
  { error: '요청 본문은 JSON 객체로 보내 주세요.' },
);

/** GET /credits/charge/{id} 의 경로 값 — 숫자가 아니면 400 VALIDATION_FAILED */
export const chargeIdParams = z.object({
  id: z
    .string({ error: 'id 는 1 이상의 정수여야 해요.' })
    .regex(/^[1-9]\d*$/, 'id 는 1 이상의 정수여야 해요.')
    .refine((value) => Number.isSafeInteger(Number(value)), 'id 가 너무 커요.'),
});
