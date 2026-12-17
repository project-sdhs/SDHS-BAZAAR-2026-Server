import type { RequestHandler } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { ParsedQs } from 'qs';

import type { AdminRole } from '../models/admin-account.model.js';
import type { AdminCapability, AdminScope } from '../models/admin-scope.model.js';
import {
  canAccessAdminBooth,
  canAccessAdminClass,
  computeAdminScope,
  hasAdminCapability,
} from '../services/admin-scope.service.js';
import { ForbiddenError } from '../utils/http-error.js';
import { idParam } from '../utils/id-param.js';
import type { AdminAuthLocals } from './admin-auth.js';

/** requireAdminSession → loadAdminScope 를 지난 요청의 res.locals */
export interface AdminScopeLocals extends AdminAuthLocals {
  adminScope: AdminScope;
}

type ScopeHandler = RequestHandler<ParamsDictionary, unknown, unknown, ParsedQs, AdminScopeLocals>;

/** 역할이 맞지 않을 때 (API 문서 403 NOT_ADMIN) */
const NOT_ADMIN_MESSAGE = '관리자만 할 수 있어요.';

/**
 * requireAdminSession 다음에 붙여서 역할 · 담당 범위를 계산해 res.locals.adminScope 에 담아요. (요청마다)
 * 그래서 담당 부스 · 반, 반장 플래그가 바뀌면 다음 요청부터 바로 반영돼요.
 *
 * @example
 * adminRouter.get('/me', requireAdminSession, loadAdminScope, getMe);
 * adminBoothRouter.patch('/:id', requireAdminSession, loadAdminScope, requireAdminBooth(), updateBooth);
 */
export const loadAdminScope: ScopeHandler = async (_req, res, next) => {
  res.locals.adminScope = await computeAdminScope(res.locals.admin.account);
  next();
};

/**
 * 관리자 계정의 역할이 roles 중 하나여야 통과해요. 아니면 403 NOT_ADMIN
 * 관리자만 할 수 있는 API(관리자 계정 관리 · 크레딧 조정 등) 앞에 붙여요.
 *
 * @example
 * adminRouter.delete('/admins/:id', requireAdminSession, loadAdminScope, requireAdminRole(['admin']), removeAdmin);
 */
export function requireAdminRole(roles: readonly AdminRole[]): ScopeHandler {
  return (_req, res, next) => {
    if (!roles.includes(res.locals.adminScope.role)) {
      throw new ForbiddenError({ code: 'NOT_ADMIN', message: NOT_ADMIN_MESSAGE });
    }
    next();
  };
}

/**
 * 경로의 부스(:param, 기본 :id)를 담당해야 통과해요. 아니면 403 FORBIDDEN
 * 관리자(all) 는 모든 부스를 통과해요.
 *
 * @example
 * adminBoothRouter.put('/:id/cashiers', requireAdminSession, loadAdminScope, requireAdminBooth(), setCashiers);
 */
export function requireAdminBooth(param = 'id'): ScopeHandler {
  return (req, res, next) => {
    if (!canAccessAdminBooth(res.locals.adminScope, idParam(req.params, param))) {
      throw new ForbiddenError({ message: '이 부스를 관리할 권한이 없어요.' });
    }
    next();
  };
}

/**
 * 경로의 반(:param, 기본 :id)을 담당해야 통과해요. 아니면 403 FORBIDDEN
 * 관리자(all) 는 모든 반을 통과해요.
 *
 * @example
 * adminClassRouter.put('/:id/leader', requireAdminSession, loadAdminScope, requireAdminClass(), setLeader);
 */
export function requireAdminClass(param = 'id'): ScopeHandler {
  return (req, res, next) => {
    if (!canAccessAdminClass(res.locals.adminScope, idParam(req.params, param))) {
      throw new ForbiddenError({ message: '이 반을 관리할 권한이 없어요.' });
    }
    next();
  };
}

/**
 * 결제(payments) · 입금(charges) 검토 권한이 있어야 통과해요. 아니면 403 FORBIDDEN
 * 관리자 역할이면 항상 통과해요.
 *
 * @example
 * adminPaymentRouter.post('/:id/refund', requireAdminSession, loadAdminScope, requireAdminCapability('payments'), refundPayment);
 */
export function requireAdminCapability(capability: AdminCapability): ScopeHandler {
  return (_req, res, next) => {
    if (!hasAdminCapability(res.locals.adminScope, capability)) {
      throw new ForbiddenError({
        message:
          capability === 'payments'
            ? '결제 취소 · 환불을 할 권한이 없어요.'
            : '입금 · 충전을 확인할 권한이 없어요.',
      });
    }
    next();
  };
}

/**
 * 환불 요청을 받을 수 있는 계정인지 확인해요. (ERD `payment_refunds` 처리자 설명)
 *
 * - 관리자 · 결제 검토 권한자(`canReviewPayments`): 모든 부스
 * - 담당 부스가 있는 계정(반장 플래그가 켜진 계정): 그 부스만 — 다른 부스는 서비스가 403 으로 막아요
 *
 * 결제 하나의 부스는 결제를 읽은 뒤에 알 수 있어서, 여기서는 위 둘 중 하나인지만 보고
 * "이 결제의 부스"까지는 서비스(`refundPayment`)가 `canAccessAdminBooth` 로 확인해요.
 */
export function requireAdminRefundPermission(): ScopeHandler {
  return (_req, res, next) => {
    const scope = res.locals.adminScope;

    if (hasAdminCapability(scope, 'payments') || scope.boothIds.length > 0) {
      next();
      return;
    }

    throw new ForbiddenError({ message: '결제 취소 · 환불을 할 권한이 없어요.' });
  };
}
