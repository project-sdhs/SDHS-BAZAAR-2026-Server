import type { Request, Response } from 'express';

import type { AdminScopeLocals } from '../middlewares/admin-scope.js';
import type {
  AdminClassList,
  AdminMemberPage,
  ClassesQuery,
  MembersExportQuery,
  MembersQuery,
  VerifyMembersInput,
  VerifyMembersResult,
} from '../models/admin-member.model.js';
import * as adminMemberService from '../services/admin-member.service.js';

/**
 * SRV-36: 회원 · 학교 명부 (백오피스)
 *
 * 세션 · CSRF 확인은 `requireAdminSession`(SRV-06)이, 담당 범위는 `loadAdminScope`(SRV-09)가 해요.
 * 컨트롤러는 검증된 쿼리 · 본문(`res.locals.validated`)과 범위(`res.locals.adminScope`)만 써요.
 */

/** 검증을 통과한 요청의 res.locals (validateRequest 가 채워요) */
interface ValidatedLocals<T> {
  validated: T;
}

/** GET /admin/classes — 반 목록 (200) */
export async function getClasses(
  _req: Request,
  res: Response<AdminClassList, AdminScopeLocals & ValidatedLocals<{ query: ClassesQuery }>>,
): Promise<void> {
  const { query } = res.locals.validated;

  res.status(200).json(await adminMemberService.listClasses(res.locals.adminScope, query));
}

/** GET /admin/members — 회원 목록 · 통계 (200) */
export async function getMembers(
  _req: Request,
  res: Response<AdminMemberPage, AdminScopeLocals & ValidatedLocals<{ query: MembersQuery }>>,
): Promise<void> {
  const { query } = res.locals.validated;

  res.status(200).json(await adminMemberService.listMembers(res.locals.adminScope, query));
}

/** POST /admin/members/verify — 학생 일괄 확인 (200: verified · alreadyVerified) */
export async function verifyMembers(
  req: Request,
  res: Response<
    VerifyMembersResult,
    AdminScopeLocals & ValidatedLocals<{ body: VerifyMembersInput }>
  >,
): Promise<void> {
  const { userIds } = res.locals.validated.body;

  res.status(200).json(
    await adminMemberService.verifyMembers({
      scope: res.locals.adminScope,
      account: res.locals.admin.account,
      userIds,
      requestId: typeof req.id === 'string' ? req.id : undefined,
    }),
  );
}

/**
 * GET /admin/members/export — 회원 목록 CSV (200 `text/csv`)
 *
 * 파일 이름에 오늘(한국 날짜)을 넣어요. 브라우저가 바로 내려받아요.
 */
export async function exportMembers(
  _req: Request,
  res: Response<string, AdminScopeLocals & ValidatedLocals<{ query: MembersExportQuery }>>,
): Promise<void> {
  const { query } = res.locals.validated;
  const csv = await adminMemberService.exportMembersCsv(res.locals.adminScope, query);

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${membersCsvFileName()}"`);
  res.status(200).send(csv);
}

/** 오늘(Asia/Seoul) 날짜의 CSV 파일 이름 — members-2026-10-23.csv */
export function membersCsvFileName(now: Date = new Date()): string {
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

  return `members-${date}.csv`;
}
