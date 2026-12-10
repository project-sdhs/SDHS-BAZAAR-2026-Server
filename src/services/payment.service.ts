import type { PoolConnection } from 'mysql2/promise';

import { withTransaction } from '../db/transaction.js';
import { sseHub } from '../middlewares/sse.js';
import type { BoothMenu, BoothSummary } from '../models/booth-detail.model.js';
import type {
  CreatePaymentBody,
  PaymentDetail,
  PaymentLine,
  PaymentReceipt,
  PaymentSource,
  QrPayInfo,
} from '../models/payment.model.js';
import { findBoothOperation } from '../repositories/booth-operation.repository.js';
import { findSummaryById } from '../repositories/booth-detail.repository.js';
import { lockUserCredit } from '../repositories/credit.repository.js';
import * as paymentRepository from '../repositories/payment.repository.js';
import { ConflictError, HttpError, NotFoundError } from '../utils/http-error.js';
import { maskPersonName } from '../utils/person-name.js';

import { getSeoulDate } from './bazaar-operation.service.js';
import { assertBoothPaymentAllowed } from './booth-operation.service.js';
import { recordPaymentInTransaction } from './credit.service.js';

/**
 * SRV-28: QR 결제 (QR 조회 · 결제 · 결제 상세)
 *
 * - QR 조회는 주문을 받는 중일 때만 200 이에요. 주문 정지면 409 `ORDERING_PAUSED`,
 *   운영 시간 밖 · 준비 중 · 마감이면 409 `BOOTH_CLOSED`, 모르는 QR · 숨김 부스면 404 `QR_INVALID`.
 * - 결제는 서버가 메뉴 가격으로 다시 계산해요. 앱이 보여 준 합계(`clientTotal`)와 다르면 409 `MENU_CHANGED`.
 * - 결제 · 결제 메뉴 · 원장 · 잔액은 한 트랜잭션이고, 응답은 커밋이 끝난 뒤에 보내요.
 * - 같은 `Idempotency-Key` 로 다시 오면 DB 에 남은 결제를 그대로 돌려줘요. (Redis 응답이 사라져도 2차 방어)
 */

/** 채널 · 이벤트 이름은 SRV-17 문서(`middlewares/sse.ts`)의 부스 결제 스트림 규칙을 따라요. */
function paymentChannel(boothId: number): string {
  return `booth:${boothId}:payments`;
}

function qrNotFound(code: 'QR_INVALID' | 'NOT_FOUND'): NotFoundError {
  return new NotFoundError({
    code,
    message: '없는 QR 코드예요. 부스에 붙은 QR 을 다시 찍어 주세요.',
  });
}

/**
 * QR 코드 → 부스 id.
 *
 * - 없는 · 삭제된 QR: 404 (`QR_INVALID` 는 QR 조회, `NOT_FOUND` 는 결제 — API 문서의 표를 따라요)
 * - 재발급 전 QR: 설정 `block_old_qr` 이 켜져 있으면 409 `QR_INVALID`
 */
async function resolveQrBoothId(
  code: string,
  notFoundCode: 'QR_INVALID' | 'NOT_FOUND',
): Promise<number> {
  const qr = await paymentRepository.findQrCode(code);

  if (qr === null) {
    throw qrNotFound(notFoundCode);
  }

  if (qr.deactivatedAt !== null && (await paymentRepository.isOldQrBlocked())) {
    throw new ConflictError({
      code: 'QR_INVALID',
      message: '재발급 전의 이전 QR 코드예요. 새로 발급한 QR 을 찍어 주세요.',
    });
  }

  return qr.boothId;
}

/** 공개 부스 요약. 숨김 · 삭제 부스는 QR 이 있어도 없는 것으로 봐요. */
async function loadBoothSummary(
  boothId: number,
  notFoundCode: 'QR_INVALID' | 'NOT_FOUND' = 'QR_INVALID',
): Promise<BoothSummary> {
  const booth = await findSummaryById(boothId);

  if (booth === null) {
    throw qrNotFound(notFoundCode);
  }

  return booth;
}

/** `GET /pay/qr/{code}?src=` — QR 로 결제 화면 정보(부스 · 메뉴 · 내 잔액)를 읽어요. */
export async function getQrPayInfo(
  code: string,
  source: PaymentSource,
  balance: number,
): Promise<QrPayInfo> {
  const boothId = await resolveQrBoothId(code, 'QR_INVALID');
  const booth = await loadBoothSummary(boothId);

  const operation = await findBoothOperation(boothId);

  if (operation === null) {
    throw qrNotFound('QR_INVALID');
  }

  // 주문 정지 · 운영 시간 밖이면 409 로 알려 줘요. (앱은 QR 을 읽자마자 이 응답을 받아요)
  assertBoothPaymentAllowed(operation);

  return {
    code,
    source,
    booth,
    menus: await paymentRepository.findBoothMenus(boothId),
    balance,
  };
}

/**
 * 요청한 메뉴를 지금 가격으로 다시 계산해요.
 *
 * - 사라졌거나 품절된 메뉴가 있으면 409 `MENU_CHANGED` (`serverTotal: null` · 바뀐 메뉴 id)
 * - 앱이 보여 준 합계와 다르면 409 `MENU_CHANGED` (`serverTotal` · 바뀐 메뉴 id)
 *   앱은 메뉴 단가를 보내지 않아서 어느 메뉴 가격이 바뀌었는지는 알 수 없어요. 그래서 이때 목록은 비어 있어요.
 */
function priceItems(menus: readonly BoothMenu[], body: CreatePaymentBody): PaymentLine[] {
  const byId = new Map(menus.map((menu) => [menu.id, menu]));
  const changedMenuIds: number[] = [];
  const lines: PaymentLine[] = [];
  let serverTotal = 0;

  for (const item of body.items) {
    const menu = byId.get(item.menuId);

    if (menu === undefined || !menu.onSale) {
      changedMenuIds.push(item.menuId);
      continue;
    }

    const amount = menu.price * item.quantity;

    serverTotal += amount;
    lines.push({
      menuId: menu.id,
      name: menu.name,
      unitPrice: menu.price,
      quantity: item.quantity,
      amount,
    });
  }

  if (changedMenuIds.length > 0) {
    throw new ConflictError({
      code: 'MENU_CHANGED',
      message: '그사이 메뉴가 품절되거나 없어졌어요. QR 정보를 다시 읽어 주세요.',
      extra: { serverTotal: null, changedMenuIds },
    });
  }

  if (serverTotal !== body.clientTotal) {
    throw new ConflictError({
      code: 'MENU_CHANGED',
      message: '메뉴 가격이 바뀌었어요. QR 정보를 다시 읽어 주세요.',
      extra: { serverTotal, changedMenuIds: [] },
    });
  }

  return lines;
}

/** 내부 상세에서 POST 응답(영수증)에 있는 필드만 골라요. */
function toReceipt(detail: PaymentDetail): PaymentReceipt {
  return {
    id: detail.id,
    no: detail.no,
    booth: detail.booth,
    total: detail.total,
    balanceBefore: detail.balanceBefore,
    balanceAfter: detail.balanceAfter,
    items: detail.items,
    paidAt: detail.paidAt,
  };
}

/** 결제 한 건을 다시 읽어요. 트랜잭션 안에서 방금 만든 결제도 같은 방식으로 읽어요. */
async function readPaymentDetail(
  userId: number,
  paymentId: number,
  connection?: PoolConnection,
): Promise<PaymentDetail> {
  const detail = await paymentRepository.findPaymentDetail(userId, paymentId, connection);

  if (detail === null) {
    // 방금 같은 트랜잭션에서 만든 결제(또는 같은 키로 찾은 결제)라 정상 흐름에서는 없어요.
    throw new Error(`결제를 다시 읽지 못했습니다. (paymentId=${paymentId})`);
  }

  return detail;
}

export interface CreatePaymentInput {
  userId: number;
  /** 결제자 이름 (부스 화면에 가려서 보여 줄 때 써요) */
  buyerName: string;
  /** 앱이 보낸 Idempotency-Key (middleware 가 소문자로 맞춰요) */
  idempotencyKey: string;
  /** 요청 본문 SHA-256 (`requestHashOf`) — 같은 키로 다른 본문을 보냈는지 비교해요 */
  requestHash: string;
  body: CreatePaymentBody;
}

/**
 * `POST /payments` — QR 결제.
 *
 * 트랜잭션 안의 순서 (서버 규칙 2 · 15 · 20)
 * 1. 사용자 행 잠금 — 같은 회원의 결제 · 충전을 줄 세워 잔액을 한 번에 하나씩 바꿔요.
 * 2. 같은 `Idempotency-Key` 결제 확인 — 있으면 새로 만들지 않고 그 결제를 돌려줘요. (다른 본문이면 422)
 * 3. QR · 부스 확인 → 부스 행 잠금 → 주문 가능 상태 확인
 * 4. 메뉴 가격 재계산 → 잔액 확인
 * 5. 결제 번호 예약 → 결제 · 결제 메뉴 저장 → 원장 · 잔액 (SRV-44)
 */
export async function createPayment(input: CreatePaymentInput): Promise<PaymentReceipt> {
  const now = new Date();
  const businessDate = getSeoulDate(now);

  const { detail, created } = await withTransaction(async (connection) => {
    const user = await lockUserCredit(connection, input.userId);

    if (user === null) {
      throw new NotFoundError({ message: '회원을 찾을 수 없어요.' });
    }

    const existing = await paymentRepository.findPaymentByKey(
      connection,
      input.userId,
      input.idempotencyKey,
    );

    if (existing !== null) {
      if (existing.requestHash !== input.requestHash) {
        throw new HttpError(422, 'VALIDATION_FAILED', '이미 다른 결제에 쓴 Idempotency-Key 예요.', {
          fields: { 'Idempotency-Key': '요청마다 새 값을 만들어 주세요.' },
        });
      }

      // Redis 응답이 사라지고 다시 온 경우에도 결제를 한 번 더 하지 않아요.
      return {
        detail: await readPaymentDetail(input.userId, existing.id, connection),
        created: false,
      };
    }

    const boothId = await resolveQrBoothId(input.body.qrCode, 'NOT_FOUND');

    // 숨김 · 삭제 부스는 QR 이 있어도 결제할 수 없어요. (없는 QR 과 같은 404)
    await loadBoothSummary(boothId, 'NOT_FOUND');

    // 같은 부스의 결제 번호가 겹치지 않게 부스 행을 잠가요. (결제 번호 카운터보다 먼저)
    const operation = await findBoothOperation(boothId, connection);

    if (operation === null) {
      throw qrNotFound('NOT_FOUND');
    }

    assertBoothPaymentAllowed(operation, now);

    const lines = priceItems(
      await paymentRepository.findBoothMenus(boothId, connection),
      input.body,
    );
    const total = lines.reduce((sum, line) => sum + line.amount, 0);

    if (user.creditBalance < total) {
      throw new ConflictError({
        code: 'INSUFFICIENT_CREDIT',
        message: '크레딧이 부족해요.',
        extra: {
          balance: user.creditBalance,
          total,
          shortfall: total - user.creditBalance,
        },
      });
    }

    const paymentNo = await paymentRepository.reservePaymentNo(connection, boothId, businessDate);
    const paymentId = await paymentRepository.insertPayment(connection, {
      userId: input.userId,
      boothId,
      source: input.body.source,
      paymentNo,
      total,
      businessDate,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
    });

    await paymentRepository.insertPaymentItems(connection, paymentId, lines);

    // 원장 · 잔액 (SRV-44). 여기서 잔액이 모자라면 결제 행까지 함께 롤백돼요.
    await recordPaymentInTransaction(connection, { userId: input.userId, paymentId });

    return { detail: await readPaymentDetail(input.userId, paymentId, connection), created: true };
  });

  // 커밋이 끝난 뒤에만 알려요. (부스 화면 · 메뉴판의 결제 스트림 · SRV-30 · SRV-32)
  // 같은 키로 다시 온 요청(응답 재전송)은 새 결제가 아니라서 알리지 않아요.
  if (created) {
    sseHub.publish(paymentChannel(detail.booth.id), 'payment.created', {
      id: detail.id,
      no: detail.no,
      items: detail.items.map((line) => ({ name: line.name, quantity: line.quantity })),
      itemsSummary: detail.items
        .map((line) => (line.quantity > 1 ? `${line.name} × ${line.quantity}` : line.name))
        .join(' · '),
      total: detail.total,
      paidAt: detail.paidAt,
      buyerMasked: maskPersonName(input.buyerName),
    });
  }

  return toReceipt(detail);
}

/** `GET /payments/{id}` — 본인 결제 한 건의 상세. 다른 사람 · 없는 결제는 404 */
export async function getPayment(userId: number, paymentId: number): Promise<PaymentDetail> {
  const detail = await paymentRepository.findPaymentDetail(userId, paymentId);

  if (detail === null) {
    throw new NotFoundError({ message: '결제를 찾을 수 없어요.' });
  }

  return detail;
}
