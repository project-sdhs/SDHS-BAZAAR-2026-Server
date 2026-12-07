import { Router } from 'express';

import { appVersionRouter } from './app-version.routes.js';
import { authRouter } from './auth.routes.js';
import { creditRouter } from './credit.routes.js';
import { healthRouter } from './health.routes.js';
import { publicSettingsRouter } from './public-settings.routes.js';
import { usersRouter } from './users.routes.js';

/** 모든 라우터를 여기서 연결해요. 새 라우터를 만들면 아래에 한 줄 추가! */
export const router = Router();

router.use('/health', healthRouter);
router.use('/auth', authRouter);
router.use('/app-versions', appVersionRouter);
router.use('/settings', publicSettingsRouter);
router.use('/users', usersRouter);

// 크레딧 잔액은 /me/credit, 거래 내역은 /transactions 라서 루트에 붙여요. (SRV-25)
router.use(creditRouter);
