import { SignJWT, type KeyInput } from 'jose';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { ADMIN_SESSION_COOKIE } from '../src/middlewares/admin-auth.js';
import type { AdminAccount } from '../src/models/admin-account.model.js';
import type { AdminProfile } from '../src/models/admin-auth.model.js';
import type { AdminScope } from '../src/models/admin-scope.model.js';
import * as socialTokenService from '../src/services/social-token.service.js';

/**
 * SRV-33 리뷰 2번: 관리자 로그인은 **웹 클라이언트 audience** 토큰만 받아야 해요.
 *
 * 여기서는 토큰 검증기를 가짜로 바꾸지 않고, 실제 `social-token.service` 의 검증(jose 로 서명 · issuer ·
 * audience 확인)을 그대로 씁니다. Google 공개키만 테스트용 키로 바꿔서 `POST /admin/auth/google` 에
 * 진짜로 서명한 ID 토큰을 보내요. (저장소 · 세션 · 담당 범위 · 요청 횟수만 가짜)
 */

/** 테스트용 RSA 키로 Google 공개키를 바꿔 끼운 진짜 검증기 */
vi.mock('../src/services/social-token.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/social-token.service.js')>();
  const { createLocalJWKSet, exportJWK, generateKeyPair } = await import('jose');

  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const googleJwks = createLocalJWKSet({
    keys: [{ ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }],
  });

  return {
    ...actual,
    verifySocialToken: actual.createSocialTokenVerifier({ googleJwks }),
    /** 이 파일에서 토큰을 서명할 키 (테스트 전용) */
    __signingKey: privateKey,
  };
});

const fakeAccounts = vi.hoisted(() => ({
  findById: vi.fn(),
  findByEmail: vi.fn(),
  updateLastLogin: vi.fn(),
}));
const fakeScope = vi.hoisted(() => ({ computeAdminScope: vi.fn() }));
const fakeRateLimit = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));
const fakeSessions = vi.hoisted(() => {
  interface StoredSession {
    adminAccountId: number;
    csrfToken: string;
    createdAt: string;
  }

  return {
    ADMIN_SESSION_TTL_SECONDS: 12 * 60 * 60,
    store: new Map<string, StoredSession>(),
    createAdminSession: vi.fn(),
    getAdminSession: vi.fn(),
    deleteAdminSession: vi.fn(),
    deleteAllAdminSessions: vi.fn(),
  };
});

vi.mock('../src/repositories/admin-account.repository.js', () => fakeAccounts);
vi.mock('../src/services/admin-scope.service.js', () => fakeScope);
vi.mock('../src/db/rate-limit.js', () => fakeRateLimit);
vi.mock('../src/db/admin-session.js', () => fakeSessions);

const app = createApp();

/** 테스트용 서명 키 (vi.mock 안에서 만든 키) */
const signingKey = (socialTokenService as unknown as { __signingKey: KeyInput }).__signingKey;

const ADMIN_WEB = 'http://localhost:5173';
const WEB_CLIENT_ID = '1234-web.apps.googleusercontent.com';
const ANDROID_CLIENT_ID = '5678-android.apps.googleusercontent.com';
const IOS_CLIENT_ID = '9012-ios.apps.googleusercontent.com';
const OTHER_CLIENT_ID = '3456-other.apps.googleusercontent.com';

const SESSION_ID = 'a'.repeat(43);
const CSRF_TOKEN = 'csrf-token-audience-test';

function setCookies(res: Response): string[] {
  const value: unknown = res.headers['set-cookie'];
  return Array.isArray(value) ? value.map(String) : [];
}

/** provider(Google) 가 서명한 것처럼 ID 토큰을 만들어요. */
function signIdToken(
  audience: string | string[],
  {
    claims = {},
    expiresIn = '5m',
  }: { claims?: Record<string, unknown>; expiresIn?: string | number } = {},
): Promise<string> {
  return new SignJWT({
    sub: 'google-sub-7',
    email: 'jaewon@example.com',
    email_verified: true,
    name: '이재원',
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer('https://accounts.google.com')
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(signingKey);
}

function login(idToken: string) {
  return request(app).post('/admin/auth/google').set('Origin', ADMIN_WEB).send({ idToken });
}

function adminAccount(overrides: Partial<AdminAccount> = {}): AdminAccount {
  return {
    id: 7,
    email: 'jaewon@example.com',
    name: '이재원',
    role: 'class_leader',
    scopeAll: false,
    canReviewPayments: false,
    canReviewCharges: false,
    userId: 1042,
    disabledAt: null,
    lastLoginAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function adminScope(): AdminScope {
  return {
    role: 'class_leader',
    all: false,
    boothIds: [23],
    classIds: [8],
    canReviewPayments: false,
    canReviewCharges: false,
  };
}

beforeEach(() => {
  // 앱(GOOGLE_CLIENT_IDS)은 웹 · Android · iOS 를 모두 받지만, 백오피스는 웹만 받아야 해요.
  vi.stubEnv('GOOGLE_CLIENT_IDS', [WEB_CLIENT_ID, ANDROID_CLIENT_ID, IOS_CLIENT_ID].join(','));
  vi.stubEnv('GOOGLE_WEB_CLIENT_IDS', WEB_CLIENT_ID);
  vi.stubEnv('ADMIN_WEB_ORIGINS', ADMIN_WEB);

  fakeSessions.store.clear();
  fakeSessions.createAdminSession.mockImplementation((adminAccountId: number) => {
    const session = {
      adminAccountId,
      csrfToken: CSRF_TOKEN,
      createdAt: '2026-12-14T00:00:00.000Z',
    };
    fakeSessions.store.set(SESSION_ID, session);
    return Promise.resolve({ sessionId: SESSION_ID, session });
  });
  fakeSessions.getAdminSession.mockImplementation((sessionId: string) =>
    Promise.resolve(fakeSessions.store.get(sessionId) ?? null),
  );
  fakeSessions.deleteAdminSession.mockResolvedValue(false);
  fakeSessions.deleteAllAdminSessions.mockResolvedValue(0);

  fakeAccounts.findByEmail.mockResolvedValue(adminAccount());
  fakeAccounts.findById.mockResolvedValue(adminAccount());
  fakeAccounts.updateLastLogin.mockResolvedValue(undefined);
  fakeScope.computeAdminScope.mockResolvedValue(adminScope());
  fakeRateLimit.checkRateLimit.mockResolvedValue({
    allowed: true,
    count: 1,
    remaining: 299,
    retryAfterSeconds: 0,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('관리자 로그인의 audience (실제 JWT 검증)', () => {
  it('웹 클라이언트 audience 토큰이면 200 과 sid 쿠키 · CSRF 토큰을 준다', async () => {
    const res = await login(await signIdToken(WEB_CLIENT_ID));

    expect(res.status).toBe(200);
    const body = res.body as AdminProfile;
    expect(body).toMatchObject({
      id: 7,
      name: '이재원',
      email: 'jaewon@example.com',
      csrfToken: CSRF_TOKEN,
    });
    expect(fakeSessions.createAdminSession).toHaveBeenCalledWith(7);

    const cookie = setCookies(res).find((value) => value.startsWith(`${ADMIN_SESSION_COOKIE}=`));
    expect(cookie).toContain(SESSION_ID);
  });

  it('앱의 Android · iOS 클라이언트 audience 토큰이면 401 이고 세션을 만들지 않는다', async () => {
    for (const audience of [ANDROID_CLIENT_ID, IOS_CLIENT_ID, OTHER_CLIENT_ID]) {
      const res = await login(await signIdToken(audience));

      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
      expect(setCookies(res)).toHaveLength(0);
    }

    expect(fakeAccounts.findByEmail).not.toHaveBeenCalled();
    expect(fakeSessions.createAdminSession).not.toHaveBeenCalled();
  });

  it('Google 이 아닌 issuer 의 토큰이면 401 이다', async () => {
    const token = await new SignJWT({ sub: 'x', email: 'jaewon@example.com', email_verified: true })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer('https://evil.example.com')
      .setAudience(WEB_CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(signingKey);

    const res = await login(token);

    expect(res.status).toBe(401);
    expect(fakeSessions.createAdminSession).not.toHaveBeenCalled();
  });

  it('만료된 웹 audience 토큰이면 401 이다', async () => {
    // 서명 · audience 는 맞지만 만료 시각(exp)이 지난 토큰이에요.
    const expired = Math.floor(Date.now() / 1000) - 60;
    const res = await login(await signIdToken(WEB_CLIENT_ID, { expiresIn: expired }));

    expect(res.status).toBe(401);
    expect(fakeSessions.createAdminSession).not.toHaveBeenCalled();
  });

  it('GOOGLE_WEB_CLIENT_IDS 가 설정되지 않으면 관리자 로그인은 500 INTERNAL 로 막힌다', async () => {
    vi.stubEnv('GOOGLE_WEB_CLIENT_IDS', '');

    const res = await login(await signIdToken(WEB_CLIENT_ID));

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'INTERNAL' });
    expect(fakeSessions.createAdminSession).not.toHaveBeenCalled();
  });
});
