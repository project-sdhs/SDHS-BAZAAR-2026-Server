import { Router, type NextFunction, type Request, type Response } from 'express';

import {
  createBooth,
  downloadQrPdf,
  getBooth,
  listBooths,
  replaceCashiers,
  reissueQr,
  updateBooth,
  uploadBoothImage,
} from '../controllers/admin-booth.controller.js';
import { requireAdminSession } from '../middlewares/admin-auth.js';
import { loadAdminScope, requireAdminBooth, requireAdminRole } from '../middlewares/admin-scope.js';
import { IMAGE_MAX_BYTES, uploadSingleFile } from '../middlewares/upload-file.js';
import { validateRequest } from '../middlewares/validate-request.js';
import {
  adminBoothListQuery,
  createBoothBody,
  replaceCashiersBody,
  updateBoothBody,
} from '../models/admin-booth.model.js';
import { idParam } from '../utils/id-param.js';

/**
 * SRV-34: 부스 관리 (웹) — 백오피스 부스 8개 API
 *
 * 1. 백오피스 세션 — 없으면 401 UNAUTHORIZED. POST · PUT · PATCH 는 Origin · X-CSRF-Token 도 확인해요. (SRV-06)
 * 2. 역할 · 담당 범위 — 요청마다 계산해요. (loadAdminScope)
 *    - 목록 · 상세 · 수정 · 사진 · 캐셔 · QR 은 반장도 **담당 부스**에 한해 써요. (다른 부스는 403 FORBIDDEN)
 *    - 부스 만들기 · 지도 위치의 반 이동 같은 구조 변경은 관리자 · 선생님만 해요. (403 NOT_ADMIN · 403 FORBIDDEN)
 * 3. 본문 검증 — 틀린 값은 400 VALIDATION_FAILED(fields)
 *
 * 목록(`GET /admin/booths`)만 부스 id 가 없어서 담당 범위를 **거르는 조건**으로 써요.
 * 그래서 `/:id` 라우트보다 먼저 붙여요. ( `/admin/booths` 와 `/admin/booths/23` 은 경로가 달라 겹치지 않지만,
 * 순서를 눈으로 읽기 쉽게 고정 경로를 위에 둬요 )
 *
 * `index.ts` 에서 `/admin/booths` 에 붙여요. 같은 접두어를 쓰는 메뉴 관리(SRV-35 `/:id/menus`)와
 * 경로가 겹치지 않아요. ( 메뉴 경로는 `/:id/menus…` 라 두 칸 이상이에요 )
 */
export const adminBoothRouter = Router();

adminBoothRouter.use(requireAdminSession, loadAdminScope);

/** 경로의 :id 를 1 이상의 정수로 바꿔 담당 부스인지 확인해요. (400 VALIDATION_FAILED · 403 FORBIDDEN) */
const boothGuard = [
  (req: Request, res: Response, next: NextFunction) => {
    // :id 를 1 이상의 정수로 바꿔 담아 둬요. (아니면 400 VALIDATION_FAILED)
    res.locals.boothId = idParam(req.params, 'id');
    next();
  },
  requireAdminBooth(),
] as const;

adminBoothRouter.get(
  '/',
  requireAdminRole(['admin', 'teacher', 'class_leader']),
  validateRequest({ query: adminBoothListQuery }),
  listBooths,
);

// 부스 만들기는 반을 정하는 일이라 관리자 · 선생님만 해요. (반장은 403 NOT_ADMIN)
adminBoothRouter.post(
  '/',
  requireAdminRole(['admin', 'teacher']),
  validateRequest({ body: createBoothBody }),
  createBooth,
);

adminBoothRouter.get('/:id', ...boothGuard, getBooth);

adminBoothRouter.patch(
  '/:id',
  ...boothGuard,
  validateRequest({ body: updateBoothBody }),
  updateBooth,
);

adminBoothRouter.post(
  '/:id/image',
  ...boothGuard,
  ...uploadSingleFile(IMAGE_MAX_BYTES),
  uploadBoothImage,
);

adminBoothRouter.put(
  '/:id/cashiers',
  ...boothGuard,
  validateRequest({ body: replaceCashiersBody }),
  replaceCashiers,
);

adminBoothRouter.post('/:id/qr', ...boothGuard, reissueQr);

adminBoothRouter.get('/:id/qr.pdf', ...boothGuard, downloadQrPdf);
