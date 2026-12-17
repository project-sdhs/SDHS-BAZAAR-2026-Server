import { withTransaction } from '../db/transaction.js';
import type { AdminRole } from '../models/admin-account.model.js';
import type { AdminScope } from '../models/admin-scope.model.js';
import type {
  AdminPaymentItem,
  AdminPaymentPage,
  AdminPaymentRanking,
  AdminPaymentRefundResult,
  AdminPaymentsExportQuery,
  AdminPaymentsQuery,
  AdminPaymentsRankingQuery,
} from '../models/admin-payment.model.js';
import { itemsSummary, PAYMENTS_CSV_HEADER } from '../models/admin-payment.model.js';
import * as adminPaymentRepository from '../repositories/admin-payment.repository.js';
import type {
  AdminPaymentFilter,
  AdminPaymentRecord,
} from '../repositories/admin-payment.repository.js';
import * as auditLogRepository from '../repositories/audit-log.repository.js';
import { lockUserCredit } from '../repositories/credit.repository.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../utils/http-error.js';
import { canAccessAdminBooth } from './admin-scope.service.js';
import { getSeoulDate } from './bazaar-operation.service.js';
import { recordRefundInTransaction } from './credit.service.js';

/**
 * SRV-41: 결제 내역 · 집계 (백오피스)
 *
 * - GET  /admin/payments             : 결제 내역 한 페이지 + 통계
 * - GET  /admin/payments/ranking     : 그날 부스별 순위
 * - POST /admin/payments/{id}/refund : 환불 — 상태 변경 · 환불 이력 · 원장 · 관리 기록을 한 트랜잭션으로
 * - GET  /admin/payments/export      : 같은 조건의 CSV
 *
 * 담당 범위(SRV-09)는 요청마다 다시 계산한 `AdminScope` 를 그대로 써요.
 * 관리자 · 선생님은 전체, 반장은 자기 반 부스 결제만 볼 수 있어요. 다른 부스를 콕 집어 물으면 403 FORBIDDEN.
 */

/** 반 범위를 결제 쿼리의 부스 범위로 바꿔요. (전체면 null) */
function scopeBoothIds(scope: AdminScope): readonly number[] | null {
  return scope.all ? null : scope.boothIds;
}

/** 담당하지 않는 부스를 콕 집어 물으면 403 FORBIDDEN (API 문서 「결제 내역 · 집계」의 403) */
function assertBoothInScope(scope: AdminScope, boothId: number): void {
  if (canAccessAdminBooth(scope, boothId)) {
    return;
  }

  throw new ForbiddenError({ message: '이 부스의 결제를 볼 권한이 없어요.' });
}

/** 등록되지 않은 반 이름을 만들어요. (classes 에 이름 칸이 없어서 로그인 응답과 같은 규칙) */
function classNameOf(grade: number | null, classNo: number | null): string | null {
  return grade === null || classNo === null ? null : `${grade}학년 ${classNo}반`;
}

/** DB 한 건을 API 모양으로 바꿔요. (목록 · CSV · 환불 응답이 같은 모양을 써요) */
function toPaymentItem(record: AdminPaymentRecord): AdminPaymentItem {
  return {
    id: record.id,
    no: record.no,
    booth: record.booth,
    buyer: {
      userId: record.userId,
      // 회원 이름이 비어 있는 행이 있어도 응답은 문자열이에요. (관리 기록 · 크레딧 조정과 같은 규칙)
      name: record.buyerName ?? '',
      studentNo: record.studentNo,
      className: classNameOf(record.grade, record.classNo),
    },
    items: record.items,
    total: record.total,
    paidAt: record.paidAt,
    status: record.status,
    source: record.source,
    refundedAt: record.refundedAt,
  };
}

/** 쿼리의 날짜 또는 오늘(한국 날짜) */
function businessDateOf(date: string | undefined): string {
  return date ?? getSeoulDate(new Date());
}

/** 목록 · CSV 가 함께 쓰는 조건 */
function filterOf(
  scope: AdminScope,
  query: AdminPaymentsQuery | AdminPaymentsExportQuery,
): AdminPaymentFilter {
  if (query.boothId !== undefined) {
    assertBoothInScope(scope, query.boothId);
  }

  return {
    businessDate: businessDateOf(query.date),
    boothId: query.boothId,
    boothIds: scopeBoothIds(scope),
    status: query.status,
    q: query.q,
  };
}

/* ─────────────────────────── 목록 ─────────────────────────── */

/** GET /admin/payments — 결제 내역 한 페이지 + 통계 */
export async function listPayments(
  scope: AdminScope,
  query: AdminPaymentsQuery,
): Promise<AdminPaymentPage> {
  const filter = filterOf(scope, query);

  const [total, stats, ids] = await Promise.all([
    adminPaymentRepository.countPayments(filter),
    adminPaymentRepository.findPaymentStats(filter),
    adminPaymentRepository.findPaymentIds(filter, {
      limit: query.size,
      offset: (query.page - 1) * query.size,
    }),
  ]);

  const records = await adminPaymentRepository.findPaymentsByIds(ids);

  return {
    page: query.page,
    size: query.size,
    total,
    stats,
    items: records.map(toPaymentItem),
  };
}

/* ─────────────────────────── 순위 ─────────────────────────── */

/**
 * GET /admin/payments/ranking — 그날 부스별 순위
 *
 * 완료 결제만 세고(환불은 빼요), 금액 큰 순 → 결제 많은 순으로 줄을 세워 `rank` 를 1부터 붙여요.
 * 라우터가 관리자 · 선생님만 통과시키지만, 범위를 한 번 더 봐서 반장 범위가 생기면 그 부스만 나가게 해요.
 */
export async function getPaymentRanking(
  scope: AdminScope,
  query: AdminPaymentsRankingQuery,
): Promise<AdminPaymentRanking> {
  const date = businessDateOf(query.date);
  const rows = await adminPaymentRepository.findRanking(date, scopeBoothIds(scope));

  return {
    date,
    items: rows.map((row, index) => ({ rank: index + 1, ...row })),
  };
}

/* ─────────────────────────── 환불 ─────────────────────────── */

export interface RefundPaymentInput {
  /** 세션으로 확인한 관리자 계정 (res.locals.admin.account) */
  admin: { id: number; email: string; name: string | null; role: AdminRole };
  /** 담당 범위 (라우터가 결제 검토 권한까지 확인했어요) */
  scope: AdminScope;
  paymentId: number;
  /** 환불 사유 (선택 · 앞뒤 공백은 서비스가 지워요) */
  reason?: string | undefined;
  /** 요청 ID (req.id) — 관리 기록과 서버 로그를 연결해요 */
  requestId?: string | undefined;
}

/**
 * POST /admin/payments/{id}/refund — 결제를 환불하고 크레딧으로 돌려줘요.
 *
 * 한 번의 호출이 트랜잭션 하나로 끝나요. (서버 규칙 1 · 15)
 *
 * 1. 결제를 잠그지 않고 읽어 주인(`userId`) · 부스 · 상태를 확인해요 — 404 NOT_FOUND · 403 FORBIDDEN
 * 2. 결제 주인(`users`) 행을 잠가요. (잠금 순서: 사용자 → 결제)
 * 3. 결제를 잠그고(`FOR UPDATE`) 상태 · 결제 시각을 다시 확인해요.
 *    - 이미 환불된 결제면 409 CONFLICT
 *    - 설정의 환불 가능 기간(`refund_window_hours`)이 지났으면 409 CONFLICT
 * 4. `payments.status = 'refunded'` → `payment_refunds` 한 줄 → 원장 `refund` 한 줄 · 잔액 복원
 *    (원장은 SRV-44 `recordRefundInTransaction` 이 잔액 부족 · 중복 환불을 확인해요)
 * 5. 관리 기록 `payment.refund` — 바꾼 상태와 잔액, 사유를 같은 트랜잭션으로 남겨요. (SRV-14)
 *
 * 기록이나 원장이 실패하면 상태 변경도 함께 롤백돼요. (환불됐는데 크레딧이 안 돌아오는 상태를 만들지 않아요)
 */
export async function refundPayment(input: RefundPaymentInput): Promise<AdminPaymentRefundResult> {
  const reason = input.reason?.trim();
  const reasonValue = reason !== undefined && reason.length > 0 ? reason : null;

  return withTransaction(async (connection) => {
    // 1) 잠그기 전 확인 — 결제 주인 id 를 알아야 사용자 행을 먼저 잠글 수 있어요.
    const target = await adminPaymentRepository.findRefundTarget(input.paymentId);

    if (!target) {
      throw new NotFoundError({ message: '결제를 찾을 수 없어요.' });
    }

    if (!canAccessAdminBooth(input.scope, target.boothId)) {
      throw new ForbiddenError({ message: '이 부스의 결제를 환불할 권한이 없어요.' });
    }

    // 2) 사용자 행 잠금 (규칙 15: 사용자 → 결제 순서)
    const user = await lockUserCredit(connection, target.userId);

    if (!user) {
      throw new NotFoundError({ message: '결제한 회원을 찾을 수 없어요.' });
    }

    // 3) 결제 잠금 · 상태 · 환불 가능 기간 확인
    const locked = await adminPaymentRepository.lockPaymentForRefund(connection, input.paymentId);

    if (!locked) {
      throw new NotFoundError({ message: '결제를 찾을 수 없어요.' });
    }

    if (locked.status === 'refunded') {
      throw new ConflictError({ message: '이미 환불한 결제예요.' });
    }

    const windowHours = await adminPaymentRepository.findRefundWindowHours();
    const deadline = new Date(locked.paidAt.getTime() + windowHours * 60 * 60 * 1000);

    if (windowHours > 0 && deadline.getTime() < locked.dbNow.getTime()) {
      throw new ConflictError({
        message: `환불할 수 있는 기간(${windowHours}시간)이 지났어요.`,
        extra: {
          paidAt: locked.paidAt.toISOString(),
          refundableUntil: deadline.toISOString(),
        },
      });
    }

    // 4) 상태 변경 → 환불 이력 → 원장 (규칙 15 순서)
    await adminPaymentRepository.markPaymentRefunded(connection, locked.id);

    const refundId = await adminPaymentRepository.insertPaymentRefund(connection, {
      paymentId: locked.id,
      adminId: input.admin.id,
      reason: reasonValue,
    });

    const entry = await recordRefundInTransaction(connection, {
      userId: locked.userId,
      paymentRefundId: refundId,
    });

    // 5) 관리 기록 — 같은 트랜잭션이라 함께 커밋 · 롤백돼요.
    await auditLogRepository.insertAuditLog(connection, {
      actor: { type: 'admin_account', adminId: input.admin.id, role: input.admin.role },
      action: 'payment.refund',
      target: { type: 'payments', id: locked.id },
      boothId: locked.boothId,
      before: { status: 'completed', creditBalance: entry.balanceAfter - entry.amount },
      after: {
        status: 'refunded',
        creditBalance: entry.balanceAfter,
        refundedAmount: entry.amount,
      },
      reason: reasonValue ?? undefined,
      requestId: input.requestId,
    });

    const records = await adminPaymentRepository.findPaymentsByIds([locked.id], connection);
    const record = records[0];

    if (record === undefined) {
      throw new Error('방금 환불한 결제를 찾지 못했습니다.');
    }

    const refundedAt = await adminPaymentRepository.findRefundCreatedAt(connection, refundId);

    if (refundedAt === null) {
      throw new Error('방금 넣은 환불 이력을 찾지 못했습니다.');
    }

    const adminName = input.admin.name?.trim();

    return {
      ...toPaymentItem({
        ...record,
        status: 'refunded',
        refundedAt: refundedAt.toISOString(),
      }),
      refund: {
        id: refundId,
        adminId: input.admin.id,
        // 관리자 이름이 없으면 세션으로 확인한 이메일을 써요. (AdminRef.name 계약과 같은 규칙)
        name: adminName && adminName.length > 0 ? adminName : input.admin.email,
        reason: reasonValue,
        refundedAt: refundedAt.toISOString(),
        balanceAfter: entry.balanceAfter,
      },
    };
  });
}

/* ─────────────────────────── CSV ─────────────────────────── */

/** 수식으로 해석되는 시작 문자 (`=`, `+`, `-`, `@` 는 앞 공백 뒤에도, 탭 · CR · LF 는 바로 앞에) */
const FORMULA_LEADING = /^\s*[=+\-@]|^[\t\r\n]/;

/**
 * CSV 한 칸을 감싸요. 쉼표 · 따옴표 · 줄바꿈이 있으면 큰따옴표로 감싸고, 안의 `"` 는 `""` 로 바꿔요.
 * 이름처럼 외부에서 들어온 값이 수식 시작 문자로 시작하면 `'` 를 붙여 글자로 만들어요. (CSV 인젝션)
 */
function csvCell(value: string | number | null): string {
  if (value === null) {
    return '';
  }

  let text = String(value);

  if (FORMULA_LEADING.test(text)) {
    text = `'${text}`;
  }

  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }

  return text;
}

/** 결제일 (YYYY-MM-DD) — `paid_at` 을 한국 날짜로 */
function seoulDateOf(iso: string): string {
  return getSeoulDate(new Date(iso));
}

/**
 * 결제 내역 CSV 를 만들어요.
 *
 * - 맨 앞에 BOM(`\uFEFF`)을 붙여요. 엑셀이 UTF-8 로 알아보고 한글이 깨지지 않아요.
 * - 줄바꿈은 CRLF(`\r\n`) 예요. (회원 CSV · 시드 CSV 와 같은 규칙)
 * - 한 결제의 메뉴는 `타코야끼 8알 × 2 · 라무네` 처럼 한 칸에 모아요.
 */
export function buildPaymentsCsv(items: readonly AdminPaymentItem[]): string {
  const lines = [PAYMENTS_CSV_HEADER.join(',')];

  for (const item of items) {
    lines.push(
      [
        item.id,
        item.no,
        seoulDateOf(item.paidAt),
        item.booth.name,
        item.buyer.name,
        item.buyer.studentNo,
        item.buyer.className,
        itemsSummary(item.items),
        item.total,
        item.source,
        item.status,
        item.paidAt,
        item.refundedAt,
      ]
        .map(csvCell)
        .join(','),
    );
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** GET /admin/payments/export — 같은 조건 전체를 CSV 로 */
export async function exportPaymentsCsv(
  scope: AdminScope,
  query: AdminPaymentsExportQuery,
): Promise<string> {
  const records = await adminPaymentRepository.findPaymentsForExport(filterOf(scope, query));

  return buildPaymentsCsv(records.map(toPaymentItem));
}

/** 통계 모양은 모델에서 그대로 가져다 써요. (테스트 · 화면이 같은 타입을 봐요) */
