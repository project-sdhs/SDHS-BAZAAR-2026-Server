import { Router } from 'express';

import { adminAccountRouter } from './admin-account.routes.js';
import { adminAuthRouter } from './admin-auth.routes.js';
// 부스 관리 (SRV-34)
import { adminBoothRouter } from './admin-booth.routes.js';
import { adminCreditRouter } from './admin-credit.routes.js';
import { adminMemberRouter } from './admin-member.routes.js';
import { adminPaymentRouter } from './admin-payment.routes.js';
import { adminSettingsRouter } from './admin-settings.routes.js';
import { appVersionRouter } from './app-version.routes.js';
import { authRouter } from './auth.routes.js';
import { boardRouter } from './board.routes.js';
import { boothDetailRouter } from './booth-detail.routes.js';
import { boothMapRouter } from './booth-map.routes.js';
import { adminMenuRouter, boothOpsRouter } from './booth-ops.routes.js';
import { boothPopularRouter } from './booth-popular.routes.js';
import { boothRouter } from './booth.routes.js';
import { chargeRouter } from './charge.routes.js';
import { classMemberRouter } from './class-member.routes.js';
import { creditRouter } from './credit.routes.js';
import { healthRouter } from './health.routes.js';
import { paymentRouter, qrPayRouter } from './payment.routes.js';
import { publicSettingsRouter } from './public-settings.routes.js';
import { usersRouter } from './users.routes.js';

/** 모든 라우터를 여기서 연결해요. 새 라우터를 만들면 아래에 한 줄 추가! */
export const router = Router();

router.use('/health', healthRouter);
router.use('/auth', authRouter);
router.use('/app-versions', appVersionRouter);
router.use('/settings', publicSettingsRouter);
router.use('/users', usersRouter);

// 백오피스 인증 (SRV-33)
// `/admin/auth/google` · `/admin/auth/logout` · `/admin/me` 는 앞에 `/admin` 이 붙어 있어서 루트에 붙여요.
router.use(adminAuthRouter);

// 관리자 계정 관리 (SRV-43) — `/admin/admins`
router.use('/admin', adminAccountRouter);

// 반 인원 · 캐셔 지정 · 학생 확인 (SRV-29)
router.use('/classes', classMemberRouter);

// 메뉴판(키오스크) 기기 연결 · 정보 · 실시간 스트림 (SRV-32)
router.use('/boards', boardRouter);

// 부스 목록 · 추천 (SRV-21)
router.use('/booths', boothRouter);

// 부스 (SRV-22 인기 부스)
// `/popular` 같은 고정 경로는 안전하게 부스 상세(SRV-23)의 `/:id` 보다 먼저 붙여요.
// (SRV-23 상세는 숫자가 아닌 id 를 `next('route')` 로 넘기니, 순서가 바뀌어도 404 로 가로채지 않아요)
router.use('/booths', boothPopularRouter);

// 지도 (SRV-24)
// `/map` · `/locations` 는 고정 경로예요. 상세(SRV-23)의 `/:id` 는 `requireAppAuth` 를 먼저
// 타서, 상세를 먼저 붙이면 토큰 없는 `/booths/map` 이 401 로 끝나 버려요. 그래서 먼저 붙여요.
router.use('/booths', boothMapRouter);

// 부스 운영 · 메뉴 관리 · 결제 내역 (SRV-30)
router.use('/booths', boothOpsRouter);

// 부스 관리 (웹) — 목록 · 만들기 · 상세 · 수정 · 사진 · 캐셔 · QR · QR PDF (SRV-34)
// 메뉴 관리(SRV-35)도 `/admin/booths` 를 쓰지만 경로가 `/:id/menus…` 라 겹치지 않아요.
router.use('/admin/booths', adminBoothRouter);
router.use('/admin/booths', adminMenuRouter);

// 부스 상세 · 메뉴 (SRV-23)
// `:id` 가 숫자가 아니면 상세 라우터가 `next('route')` 로 넘기므로, `/booths/map` 같은
// 고정 경로 라우터(SRV-21 목록 · SRV-24 지도)는 위에서 먼저 받아요.
router.use('/booths', boothDetailRouter);

// 충전 요청은 /credits/charge, 상태는 /credits/charge/{id} 라서 루트에 붙여요. (SRV-26)
router.use(chargeRouter);
// QR 결제 (SRV-28)
router.use('/pay', qrPayRouter);
router.use('/payments', paymentRouter);
// 크레딧 잔액은 /me/credit, 거래 내역은 /transactions 라서 루트에 붙여요. (SRV-25)
router.use(creditRouter);

// 회원 · 학교 명부 (SRV-36)
// `/admin/classes` · `/admin/members` 는 앞에 `/admin` 이 붙어 있어서 루트에 붙여요.
router.use(adminMemberRouter);

// 백오피스 크레딧 조정은 /admin/users/{userId}/credit-adjustments 라서 루트에 붙여요. (SRV-39)
router.use(adminCreditRouter);

// 설정 — 바자회 설정 · Google 그룹 연결 (SRV-42)
router.use('/admin', adminSettingsRouter);

// 결제 내역 · 집계 · 환불 · CSV (SRV-41)
// `/admin/payments` · `/admin/payments/{id}/refund` 는 앞에 `/admin` 이 붙어 있어서 루트에 붙여요.
router.use(adminPaymentRouter);
