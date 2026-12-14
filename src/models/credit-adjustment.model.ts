import { z } from 'zod';

/**
 * SRV-39: 크레딧 조정 (백오피스 · 관리자만)
 *
 * `POST /admin/users/{userId}/credit-adjustments`
 *
 * 관리자가 회원의 크레딧을 지급하거나 차감해요. 원장(`credit_ledger_entries`)에 `adjustment` 한 줄이
 * 남고, 같은 트랜잭션에서 `users.credit_balance` 와 관리 기록(`credit.adjust`)이 함께 바뀌어요. (SRV-44 · SRV-14)
 */

/** 조정 사유 칼럼 길이 (migrations/035 의 reason VARCHAR(200)) */
export const ADJUSTMENT_REASON_MAX_LENGTH = 200;

/**
 * 요청 본문
 *
 * - `amount`: 0 이 아닌 정수. 양수면 지급, 음수면 차감이에요. (0 이면 원장에 남길 변동이 없어 거절)
 * - `reason`: 필수. 앞뒤 공백은 지우고, 1~200자예요. (나중에 왜 바꿨는지 이 값으로 찾아요)
 */
export const creditAdjustmentBody = z.object(
  {
    amount: z
      .number({ error: 'amount 는 숫자로 보내 주세요.' })
      .refine((value) => Number.isSafeInteger(value), 'amount 는 안전한 범위의 정수로 보내 주세요.')
      .refine((value) => value !== 0, 'amount 는 0 이 아니어야 해요.'),
    reason: z
      .string({ error: 'reason 은 문자열로 보내 주세요.' })
      .trim()
      .min(1, 'reason 은 1자 이상이어야 해요.')
      .max(
        ADJUSTMENT_REASON_MAX_LENGTH,
        `reason 은 ${ADJUSTMENT_REASON_MAX_LENGTH}자까지 적을 수 있어요.`,
      ),
  },
  { error: '요청 본문은 JSON 객체로 보내 주세요.' },
);

/** 경로 값 `/admin/users/{userId}/credit-adjustments` — 숫자가 아니면 400 VALIDATION_FAILED */
export const creditAdjustmentParams = z.object({
  userId: z
    .string({ error: 'userId 는 1 이상의 정수여야 해요.' })
    .regex(/^[1-9]\d*$/, 'userId 는 1 이상의 정수여야 해요.')
    .refine((value) => Number.isSafeInteger(Number(value)), 'userId 가 너무 커요.'),
});

/** 조정을 한 관리자 (관리자 계정 id · 이름) */
export interface AdjustmentActor {
  adminId: number;
  /**
   * 관리자 표시 이름 — 항상 문자열이에요.
   *
   * `admin_accounts.name` 은 DB 에서 NULL 을 허용하지만(이름 없는 관리자 계정), API 응답은 이름을
   * 문자열로 보여 줘요. 이름이 없는 계정이면 세션으로 확인한 관리자 이메일을 대신 넣어요.
   * (`resolveAdjustmentActorName`)
   */
  name: string;
}

/** 응답의 관리자 이름을 정할 때 필요한 관리자 계정 값 (res.locals.admin.account 에서) */
export interface AdjustmentActorSource {
  email: string;
  name: string | null;
}

/**
 * 응답 `adjustedBy.name` 에 넣을 값.
 *
 * DB 컬럼(`admin_accounts.name`)이 nullable 인 것과 응답 타입(`string`)은 별개예요. 이름이 없으면
 * (NULL · 공백뿐) 세션으로 확인한 관리자 이메일로 채워서 항상 문자열이 나가게 해요.
 */
export function resolveAdjustmentActorName(admin: AdjustmentActorSource): string {
  const name = admin.name?.trim();
  return name ? name : admin.email;
}

/** `POST /admin/users/{userId}/credit-adjustments` 응답 (201) */
export interface CreditAdjustment {
  /** 새로 남은 원장 항목 id */
  id: number;
  userId: number;
  /** 조정 금액: 양수면 지급, 음수면 차감 */
  amount: number;
  /** 다듬은 조정 사유 (앞뒤 공백 제거) */
  reason: string;
  /** 조정 전 잔액 */
  balanceBefore: number;
  /** 조정 후 잔액 */
  balanceAfter: number;
  adjustedBy: AdjustmentActor;
  /** 조정한 시각 (UTC ISO 8601 — 원장 항목의 created_at) */
  adjustedAt: string;
}
