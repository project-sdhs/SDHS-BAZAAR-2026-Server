import { rm } from 'node:fs/promises';
import path from 'node:path';

import type { Request, Response } from 'express';

import type { AdminAuthLocals } from '../middlewares/admin-auth.js';
import type { AdminScopeLocals } from '../middlewares/admin-scope.js';
import { uploadedFile } from '../middlewares/upload-file.js';
import type {
  AdminBoothCashiers,
  AdminBoothDetail,
  AdminBoothImage,
  AdminBoothList,
  AdminBoothListQuery,
  AdminBoothQrIssue,
  CreateBoothBody,
  ReplaceCashiersBody,
  UpdateBoothBody,
} from '../models/admin-booth.model.js';
import * as adminBoothService from '../services/admin-booth.service.js';
import type { AdminActor } from '../services/admin-booth.service.js';
import { saveImage } from '../services/image.service.js';

/**
 * SRV-34: 부스 관리 (웹) — 8개 API 의 컨트롤러
 *
 * 인증 · 역할 · 담당 범위 · 본문 검증은 라우터의 미들웨어가 먼저 해요.
 * (401 UNAUTHORIZED · 403 FORBIDDEN · 403 NOT_ADMIN · 400 VALIDATION_FAILED)
 * 컨트롤러는 검증을 지난 값(`res.locals.validated`) · 요청한 관리자(`res.locals.admin.account`) ·
 * 담당 범위(`res.locals.adminScope`)를 서비스에 넘기고 응답만 만들어요.
 *
 * QR 값은 배포한 웹 주소(`ORDER_QR_WEB_ORIGIN`)로 만들어요. 설정이 없으면 요청이 들어온 주소를 써요.
 * (SRV-32 메뉴판과 같은 규칙)
 */

/** 경로의 부스 id (라우터가 채워요) */
interface BoothLocals {
  boothId: number;
}

/** validateRequest 를 지난 요청의 res.locals */
interface ValidatedLocals<T> {
  validated: T;
}

/** 요청한 관리자 (requireAdminSession 을 지났으니 늘 있어요) */
function actorOf(res: { locals: Partial<AdminAuthLocals> }): AdminActor {
  const account = res.locals.admin?.account;

  if (!account) {
    // requireAdminSession 을 지나지 않은 요청 — 라우터 구성 실수예요.
    throw new Error('관리자 세션 없이 부스 관리 컨트롤러에 들어왔어요.');
  }

  return { adminId: account.id, role: account.role };
}

/** 요청 id (관리 기록에 남겨요). pino-http 가 붙여 둔 값이에요. */
function requestIdOf(req: Request): string | undefined {
  return typeof req.id === 'string' ? req.id : undefined;
}

/** QR 값으로 쓸 요청 주소 (http(s)://호스트). 없으면 null */
function requestOriginOf(req: Request): string | null {
  const host = req.get('host');
  return host ? `${req.protocol}://${host}` : null;
}

/** GET /admin/booths — 반장은 담당 부스만 봐요. (서비스가 담당 범위로 걸러요) */
export async function listBooths(
  _req: Request,
  res: Response<AdminBoothList, AdminScopeLocals & ValidatedLocals<{ query: AdminBoothListQuery }>>,
): Promise<void> {
  res.json(await adminBoothService.listBooths(res.locals.validated.query, res.locals.adminScope));
}

/** GET /admin/booths/{id} */
export async function getBooth(
  req: Request,
  res: Response<AdminBoothDetail, AdminScopeLocals & BoothLocals>,
): Promise<void> {
  res.json(await adminBoothService.getBooth(res.locals.boothId, requestOriginOf(req)));
}

/** POST /admin/booths — 관리자 · 선생님만 (반장은 라우터에서 403 NOT_ADMIN) */
export async function createBooth(
  req: Request,
  res: Response<AdminBoothDetail, AdminScopeLocals & ValidatedLocals<{ body: CreateBoothBody }>>,
): Promise<void> {
  const actor = { ...actorOf(res), requestId: requestIdOf(req) };

  const created = await adminBoothService.createBooth(
    res.locals.validated.body,
    actor,
    requestOriginOf(req),
  );
  res.status(201).json(created);
}

/** PATCH /admin/booths/{id} — 보낸 칸만 바꿔요. */
export async function updateBooth(
  req: Request,
  res: Response<
    AdminBoothDetail,
    AdminScopeLocals & BoothLocals & ValidatedLocals<{ body: UpdateBoothBody }>
  >,
): Promise<void> {
  const actor = { ...actorOf(res), requestId: requestIdOf(req) };

  res.json(
    await adminBoothService.updateBooth(
      res.locals.boothId,
      res.locals.validated.body,
      actor,
      requestOriginOf(req),
    ),
  );
}

/**
 * POST /admin/booths/{id}/image — 파일은 먼저 저장하고, DB 저장이 실패하면 방금 올린 파일을 지워요.
 * (고아 파일 방지 · 덮어쓰기 없이 새 이름으로 저장 — SRV-35 메뉴 사진과 같은 방식)
 */
export async function uploadBoothImage(
  req: Request,
  res: Response<AdminBoothImage, AdminScopeLocals & BoothLocals>,
): Promise<void> {
  const uploadDir = req.app.locals.uploadDir as string;
  const saved = await saveImage(uploadedFile(req).buffer, { uploadDir, folder: 'booths' });
  const imageUrl = `/files/${saved.path}`;
  const actor = { ...actorOf(res), requestId: requestIdOf(req) };

  try {
    res.json(await adminBoothService.updateBoothImage(res.locals.boothId, imageUrl, actor));
  } catch (error) {
    await rm(path.join(uploadDir, saved.path), { force: true }).catch(() => undefined);
    throw error;
  }
}

/** PUT /admin/booths/{id}/cashiers — 목록을 통째로 교체해요. */
export async function replaceCashiers(
  req: Request,
  res: Response<
    AdminBoothCashiers,
    AdminScopeLocals & BoothLocals & ValidatedLocals<{ body: ReplaceCashiersBody }>
  >,
): Promise<void> {
  const actor = { ...actorOf(res), requestId: requestIdOf(req) };

  res.json(
    await adminBoothService.replaceCashiers(
      res.locals.boothId,
      res.locals.validated.body.userIds,
      actor,
    ),
  );
}

/** POST /admin/booths/{id}/qr — 이전 QR 을 막고 새로 발급해요. (201) */
export async function reissueQr(
  req: Request,
  res: Response<AdminBoothQrIssue, AdminScopeLocals & BoothLocals>,
): Promise<void> {
  const actor = { ...actorOf(res), requestId: requestIdOf(req) };

  res
    .status(201)
    .json(await adminBoothService.reissueQr(res.locals.boothId, actor, requestOriginOf(req)));
}

/** GET /admin/booths/{id}/qr.pdf — A5 한 장 인쇄용 PDF (내려받기) */
export async function downloadQrPdf(
  req: Request,
  res: Response<Buffer, AdminScopeLocals & BoothLocals>,
): Promise<void> {
  const { filename, pdf } = await adminBoothService.getQrPdf(
    res.locals.boothId,
    requestOriginOf(req),
  );

  res.setHeader('Content-Type', 'application/pdf');
  // 첨부 규격은 다운로드예요. (브라우저 미리보기가 아니라 파일로 저장)
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', String(pdf.byteLength));
  res.status(200).send(pdf);
}
