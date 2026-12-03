import { Router } from 'express';

import { deleteMe, getMe } from '../controllers/users.controller.js';
import { requireAppAuth } from '../middlewares/app-auth.js';
import { validateRequest } from '../middlewares/validate-request.js';
import { deleteMeBody } from '../models/app-user.model.js';

export const usersRouter = Router();

// 내 정보 · 계정 삭제는 앱 로그인(Access 토큰)이 필요해요. (401 UNAUTHORIZED · TOKEN_EXPIRED)
usersRouter.get('/me', requireAppAuth, getMe);

// 본문은 선택이에요. 탈퇴 사유를 보내면 관리 기록에 남겨요. (틀리면 400 VALIDATION_FAILED)
usersRouter.delete('/me', requireAppAuth, validateRequest({ body: deleteMeBody }), deleteMe);
