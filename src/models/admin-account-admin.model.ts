import { z } from 'zod';

import type { AdminRole } from './admin-account.model.js';
import type { AdminScopePayload } from './admin-scope.model.js';

/**
 * SRV-43: 설정 — 관리자 계정 추가 · 수정 · 삭제.
 *
 * - GET    /admin/admins       : 관리자 계정 목록
 * - POST   /admin/admins       : 계정 추가
 * - PATCH  /admin/admins/{id}  : 계정 수정 (보낸 값만)
 * - DELETE /admin/admins/{id}  : 계정 삭제 (마지막 관리자 · 자기 계정은 막아요)
 *
 * API 문서(`디지텍 바자회 API` → 설정)의 응답 필드를 그대로 써요.
 * `scope` 는 `GET /admin/me` · `POST /admin/auth/google` 과 같은 모양(AdminScopePayload)이에요.
 */

/** 담당 부스 · 반 id 목록. 중복은 빼고 오름차순으로 정리해요. (응답의 boothIds 순서) */
const idList = z
  .array(z.number().int().positive(), { error: 'id 는 숫자 배열로 보내 주세요.' })
  .max(100, '한 번에 100개까지만 지정할 수 있어요.')
  .transform((ids) => [...new Set(ids)].sort((a, b) => a - b));

/**
 * 담당 범위 (AdminScope). 보낸 값만 바꿔요.
 *
 * - `all`: 전체 부스 · 반. 관리자(admin) · 선생님(teacher)이면 항상 true 예요. (SRV-10)
 * - `boothIds`: 담당 부스 id 집합. 보내면 **통째로 교체**해요. (빠진 부스는 범위에서 빼요)
 * - `canReviewPayments` · `canReviewCharges`: 결제 · 입금 검토 권한. 관리자 · 선생님이면 항상 true 예요.
 *
 * 이 API 는 관리자 · 선생님 계정만 다루므로, 전체 범위 · 검토 권한을 끄는 `false` 가 와도 저장 전에
 * 400 으로 막지 않고 역할에 맞게 `true` 로 정규화해요. (API 문서 POST 설명 · SRV-10 · 실제 권한 유지)
 * 반장(class_leader) 계정은 반장 지정(SRV-38)에서 만들어요. 범위는 그 사람의 반장 플래그에서
 * 계산되기 때문이에요. (ERD `admin_account_booths` 주석 · 서버 규칙 45)
 */
export const adminScopeBody = z.object({
  all: z.boolean({ error: 'all 은 true · false 로 보내 주세요.' }).optional(),
  boothIds: idList.optional(),
  canReviewPayments: z
    .boolean({ error: 'canReviewPayments 는 true · false 로 보내 주세요.' })
    .optional(),
  canReviewCharges: z
    .boolean({ error: 'canReviewCharges 는 true · false 로 보내 주세요.' })
    .optional(),
});

export type AdminScopeBody = z.output<typeof adminScopeBody>;

/** 관리자 계정 이메일 (로그인 키, 소문자로 저장). */
const adminEmail = z
  .string({ error: 'email 은 문자열로 보내 주세요.' })
  .trim()
  .toLowerCase()
  .pipe(z.email('email 주소 모양이 아니에요.'));

/** 표시 이름. 첫 로그인 전에는 비워 둘 수 있어요. (db 는 VARCHAR(20)) */
const adminName = z
  .string({ error: 'name 은 문자열로 보내 주세요.' })
  .trim()
  .min(1, 'name 은 1자 이상이어야 해요.')
  .max(20, 'name 은 20자까지 쓸 수 있어요.');

/**
 * 이 API 가 다루는 역할 — 관리자와 선생님이에요.
 *
 * 반장(class_leader) 계정은 반장 지정(SRV-38) 트랜잭션에서만 만들고 바꿔요.
 * (ERD 규칙 31 · 45, WEB-32 "반장 계정은 반장 지정으로") 그래서 여기서는 보내면 400 이에요.
 */
const adminAccountRole = z.enum(['admin', 'teacher'], {
  error: 'role 은 admin · teacher 중 하나예요. 반장 계정은 반장 지정에서 만들어요.',
});

/** POST /admin/admins 본문 */
export const createAdminAccountBody = z.object(
  {
    email: adminEmail,
    name: adminName.nullish(),
    role: adminAccountRole,
    scope: adminScopeBody.optional(),
    /**
     * 같은 사람의 앱 계정 id. 역할과 상관없이 살아 있는 회원이면서 다른 계정에 연결되지 않았어야 해요.
     * (사용자당 살아 있는 백오피스 계정 하나 — ERD 규칙 45)
     */
    userId: z.number().int().positive({ error: 'userId 는 1 이상의 정수예요.' }).nullish(),
  },
  { error: '요청 본문은 JSON 객체로 보내 주세요.' },
);

export type CreateAdminAccountBody = z.output<typeof createAdminAccountBody>;

/** PATCH /admin/admins/{id} 본문 — 보낸 값만 바꿔요. */
export const updateAdminAccountBody = z
  .object(
    {
      email: adminEmail.optional(),
      name: adminName.nullish(),
      role: adminAccountRole.optional(),
      scope: adminScopeBody.optional(),
      userId: z.number().int().positive({ error: 'userId 는 1 이상의 정수예요.' }).nullish(),
    },
    { error: '요청 본문은 JSON 객체로 보내 주세요.' },
  )
  .refine((body) => Object.keys(body).length > 0, {
    message: '바꿀 값을 하나 이상 보내 주세요.',
  });

export type UpdateAdminAccountBody = z.output<typeof updateAdminAccountBody>;

/** 경로의 `{id}` — 1 이상의 정수만 받아요. (다른 백오피스 경로와 같은 규칙) */
export const adminAdmintIdParams = z.object({
  id: z.coerce.number().int().positive(),
});

export type AdminAccountIdParams = z.output<typeof adminAdmintIdParams>;

/** GET /admin/admins · POST · PATCH 응답의 계정 한 건 (API 문서 Admin) */
export interface AdminAccountSummary {
  id: number;
  email: string;
  name: string | null;
  role: AdminRole;
  scope: AdminScopePayload;
  createdAt: string;
  lastLoginAt: string | null;
}

/** GET /admin/admins 응답 */
export interface AdminAccountList {
  items: AdminAccountSummary[];
}
