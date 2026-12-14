import { withTransaction } from '../db/transaction.js';
import { IDEMPOTENCY_HEADER } from '../middlewares/idempotency.js';
import {
  DEPOSITOR_NAME_MAX_LENGTH,
  type ChargeLimits,
  type ChargeRequest,
  type CreateChargeResult,
} from '../models/charge.model.js';
import * as chargeRepository from '../repositories/charge.repository.js';
import * as schoolMemberRepository from '../repositories/school-member.repository.js';
import * as userRepository from '../repositories/user.repository.js';
import { fillDepositorNameRule, normalizeDepositorName } from '../utils/depositor-name.js';
import {
  BadRequestError,
  HttpError,
  InternalServerError,
  NotFoundError,
} from '../utils/http-error.js';

/**
 * SRV-26: 크레딧 충전 요청 · 상태 조회
 *
 * - POST /credits/charge      : 입금할 금액으로 충전 요청을 만들고, 입금자명 · 계좌를 돌려줘요.
 * - GET  /credits/charge/{id} : 그 요청이 아직 대기 중인지 · 승인됐는지 · 반려됐는지 봐요.
 *
 * 정한 것
 * - 같은 `(userId, Idempotency-Key)` 요청이 이미 있으면 상태와 상관없이 그 요청을 돌려줘요. (ERD 규칙 16)
 *   같은 키 · 같은 금액이면 그 요청을 200 으로, 같은 키 · 다른 금액이면 422 VALIDATION_FAILED 예요.
 *   (Redis 에 저장한 응답이 사라지고 재시도해도 DB 로 같은 판단을 해요)
 * - 대기 중(pending)인 요청이 이미 있으면 새로 만들지 않고 그 요청을 200 으로 돌려줘요.
 *   (앱은 200 이면 "이미 보낸 충전 요청이 있어요"를 보여 줘요. 한 사람의 pending 은 하나예요 — queries/08)
 *   확인 필요(needs_review)는 재사용하지 않고 새 요청을 받되, 보유 한도에는 함께 더해요.
 * - 회원 행을 먼저 잠그고(FOR UPDATE) 위 확인을 해서, 동시에 온 두 요청도 하나만 남아요.
 * - 금액은 설정(bazaar_settings)의 최소 · 최대 · 보유 한도로 확인하고, 어긋나면 400 VALIDATION_FAILED 의
 *   `fields.amount` 에 이유를 담아요. (앱은 그 문구를 입력칸 아래에 보여 줘요)
 * - 입금자명은 설정 규칙으로 만들어요. 재학생은 `{studentNo} {name}`, 그 밖(방문객 · 선생님)은
 *   `{depositCode} {name}` 이고, 입금 코드가 없으면 이때 처음 발급해요(V0001 ~ V9999). (규칙 17)
 * - 입금 계좌는 캐시 없이 지금 설정을 읽어서, 요청에 그 계좌 id 를 남겨요. (계좌가 바뀌어도 요청 당시 계좌를 보여 줘요)
 */

export interface CreateChargeInput {
  /** 로그인한 회원 (requireAppAuth) */
  userId: number;
  /** 충전할 금액 (본문 amount · 검증 통과한 정수) */
  amount: number;
  /** Idempotency-Key 헤더 (UUID v4 · 소문자로 저장) */
  idempotencyKey: string;
}

/** 1,000원 처럼 세 자리마다 쉼표를 넣어요. (앱이 보여 주는 금액과 같은 모양) */
function formatWon(amount: number): string {
  return `${amount.toLocaleString('ko-KR')}원`;
}

/**
 * 설정의 금액 한도와 지금 잔액 · 확인 중인 충전으로 이번 충전이 가능한지 확인해요.
 *
 * 어긋나면 400 VALIDATION_FAILED · fields.amount (앱은 이 문구를 그대로 보여 줘요)
 */
function assertAmountWithinLimits(
  amount: number,
  limits: ChargeLimits,
  balance: number,
  pendingChargeAmount: number,
): void {
  if (amount < limits.chargeMin) {
    throw new BadRequestError({
      message: `${formatWon(limits.chargeMin)}부터 충전할 수 있어요.`,
      fields: { amount: `${formatWon(limits.chargeMin)}부터 충전할 수 있어요.` },
    });
  }

  if (limits.chargeMax !== null && amount > limits.chargeMax) {
    throw new BadRequestError({
      message: `한 번에 ${formatWon(limits.chargeMax)}까지 충전할 수 있어요.`,
      fields: { amount: `한 번에 ${formatWon(limits.chargeMax)}까지 충전할 수 있어요.` },
    });
  }

  if (limits.balanceLimit !== null) {
    // 보유 한도: 잔액 + 확인 중인 충전 + 이번 충전 ≤ 한도
    const available = limits.balanceLimit - balance - pendingChargeAmount;

    if (amount > available) {
      const reason =
        available > 0
          ? `보유 한도 때문에 ${formatWon(available)}까지 충전할 수 있어요.`
          : '보유 한도가 다 차서 지금은 충전할 수 없어요.';

      throw new BadRequestError({ message: reason, fields: { amount: reason } });
    }
  }
}

/**
 * 충전 요청을 만들어요.
 *
 * 새로 만들면 created=true(201), 처리 중인 요청이 이미 있으면 그 요청을 created=false(200)로 돌려줘요.
 */
export async function createCharge({
  userId,
  amount,
  idempotencyKey,
}: CreateChargeInput): Promise<CreateChargeResult> {
  const rules = await chargeRepository.findChargeRules();

  if (rules === null) {
    throw new InternalServerError({ message: '바자회 설정을 읽지 못했어요.' });
  }

  const account = rules.depositAccount;

  if (account === null) {
    // 충전 요청은 입금 계좌가 있어야 만들 수 있어요. (설정 누락은 서버 · 운영 문제라 500)
    throw new InternalServerError({ message: '입금 계좌가 설정되어 있지 않아요.' });
  }

  const user = await userRepository.findById(userId);

  if (user === null) {
    throw new NotFoundError({ message: '회원을 찾을 수 없어요.' });
  }

  const member =
    user.schoolMemberId === null
      ? null
      : await schoolMemberRepository.findById(user.schoolMemberId);

  // 학생은 학번이 곧 입금 코드예요. (규칙 17) 선생님 · 방문객은 V 코드를 써요.
  const studentNo = member !== null && member.memberType === 'student' ? member.studentNo : null;
  const name = user.name ?? member?.name ?? '';

  return withTransaction(async (connection) => {
    // 1) 회원 행을 잠가요 — 같은 회원의 충전 요청이 동시에 와도 아래 확인이 겹치지 않아요.
    const locked = await userRepository.findByIdIncludingDeletedForUpdate(userId, connection);

    if (locked === null || locked.deletedAt !== null) {
      throw new NotFoundError({ message: '회원을 찾을 수 없어요.' });
    }

    // 2) 같은 (userId, Idempotency-Key) 요청을 상태와 상관없이 먼저 찾아요. (ERD 규칙 16)
    //    Redis 에 저장한 응답이 사라진 뒤 재시도해도 DB 로 같은 판단을 하려고 여기서 봐요.
    const sameKey = await chargeRepository.findChargeRequestByIdempotencyKeyForUpdate(
      connection,
      userId,
      idempotencyKey,
    );

    if (sameKey !== null) {
      if (sameKey.amount !== amount) {
        // 같은 번호표로 다른 금액을 요청했어요. 앱은 새 Idempotency-Key 로 다시 보내야 해요.
        throw new HttpError(
          422,
          'VALIDATION_FAILED',
          '이미 다른 금액의 요청에 쓴 Idempotency-Key 예요.',
          {
            fields: { [IDEMPOTENCY_HEADER]: '새 요청에는 새 Idempotency-Key 를 만들어 주세요.' },
          },
        );
      }

      // 같은 키 · 같은 금액이면 처리 결과가 같아요. 이미 승인 · 반려됐어도 그 요청을 그대로 돌려줘요.
      return { created: false, request: sameKey };
    }

    // 3) 대기 중(pending) 요청이 있으면 새로 만들지 않고 그 요청을 그대로 돌려줘요. (200)
    //    확인 필요(needs_review)는 재사용하지 않아요. 새 요청을 받고, 보유 한도에만 더해요.
    const pendingCharge = await chargeRepository.findPendingChargeForUpdate(connection, userId);

    if (pendingCharge !== null) {
      return { created: false, request: pendingCharge };
    }

    // 4) 금액 한도 확인 (보유 한도는 확인 중인 충전 금액까지 더해요)
    const pendingChargeAmount = await chargeRepository.sumOpenChargeAmount(connection, userId);
    assertAmountWithinLimits(amount, rules.limits, locked.creditBalance, pendingChargeAmount);

    // 5) 입금자명 — 방문객은 처음 충전할 때 V 코드를 발급해 회원에 남겨요.
    let depositCode = locked.depositCode;
    const rule = studentNo !== null ? rules.depositorNameRule : rules.depositorNameRuleWithCode;

    if (studentNo === null && depositCode === null) {
      depositCode = await chargeRepository.allocateDepositCode(connection);
      await chargeRepository.setUserDepositCode(connection, userId, depositCode);
    }

    const depositorName = fillDepositorNameRule(rule, { studentNo, name, depositCode });

    if (depositorName.length === 0) {
      throw new BadRequestError({ message: '입금자명을 만들 수 없어요. 이름을 확인해 주세요.' });
    }

    if (depositorName.length > DEPOSITOR_NAME_MAX_LENGTH) {
      throw new BadRequestError({
        message: `입금자명은 ${DEPOSITOR_NAME_MAX_LENGTH}자까지 만들 수 있어요. 이름을 확인해 주세요.`,
      });
    }

    // 6) 요청을 넣고, 같은 트랜잭션에서 그 행을 다시 읽어 요청 시각을 그대로 돌려줘요.
    const chargeRequestId = await chargeRepository.insertChargeRequest(connection, {
      userId,
      depositAccountId: account.id,
      idempotencyKey,
      amount,
      depositorName,
      depositorNameNormalized: normalizeDepositorName(depositorName),
    });

    const request = await chargeRepository.findChargeRequestForUser(
      userId,
      chargeRequestId,
      connection,
    );

    if (request === null) {
      // 방금 같은 트랜잭션에서 넣은 행이라 나올 수 없어요. (DB 가 이상한 경우)
      throw new InternalServerError();
    }

    return { created: true, request };
  });
}

/** 충전 요청 상태를 읽어요. 내 요청이 아니거나 없으면 404 NOT_FOUND. */
export async function getCharge(userId: number, chargeRequestId: number): Promise<ChargeRequest> {
  const request = await chargeRepository.findChargeRequestForUser(userId, chargeRequestId);

  if (request === null) {
    throw new NotFoundError({ message: '충전 요청을 찾을 수 없어요.' });
  }

  return request;
}
