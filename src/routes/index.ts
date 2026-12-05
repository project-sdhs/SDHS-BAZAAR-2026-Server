import { Router } from 'express';

import { appVersionRouter } from './app-version.routes.js';
import { boothDetailRouter } from './booth-detail.routes.js';
import { healthRouter } from './health.routes.js';
import { publicSettingsRouter } from './public-settings.routes.js';

/** 모든 라우터를 여기서 연결해요. 새 라우터를 만들면 아래에 한 줄 추가! */
export const router = Router();

router.use('/health', healthRouter);
router.use('/app-versions', appVersionRouter);
router.use('/settings', publicSettingsRouter);

// 부스 상세 · 메뉴 (SRV-23)
// `/booths/map` 같은 고정 경로 라우터(SRV-21 목록 · SRV-24 지도)는 `/:id` 보다 먼저 붙여야 해요.
router.use('/booths', boothDetailRouter);
