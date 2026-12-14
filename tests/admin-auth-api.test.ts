import request from 'supertest';
import type { Response } from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { ADMIN_SESSION_COOKIE, CSRF_HEADER } from '../src/middlewares/admin-auth.js';
import type { AdminAccount } from '../src/models/admin-account.model.js';
import type { AdminProfile } from '../src/models/admin-auth.model.js';
import type { AdminScope } from '../src/models/admin-scope.model.js';
import type { SocialIdentity } from '../src/models/auth.model.js';
import { UnauthorizedError } from '../src/utils/http-error.js';

// CI 에는 MySQL · Redis 가 없어서 저장소 · 세션 · 토큰 검증 · 담당 범위를 가짜로 바꿔서 테스트해요.
const fakeVerifier = vi.hoisted(() => ({ verifySocialToken: vi.fn() }));
const fakeAccounts = vi.hoisted(() => ({
  findById: vi.fn(),
  findByEmail: vi.fn(),
  updateLastLogin: vi.fn(),
}));
const fakeScope = vi.hoisted(() => ({
  computeAdminScope: vi.fn(),
  canAccessAdminBooth: vi.fn(() => true),
  canAccessAdminClass: vi.fn(() => true),
  hasAdminCapability: vi.fn(() => true),
}));
const fakeRateLimit = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));

/** Redis 대신 메모리에 세션을 두는 가짜 세션 저장소 (SRV-06 · SRV-33) */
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

vi.mock('../src/services/social-token.service.js', () => fakeVerifier);
vi.mock('../src/repositories/admin-account.repository.js', () => fakeAccounts);
vi.mock('../src/services/admin-scope.service.js', () => fakeScope);
vi.mock('../src/db/rate-limit.js', () => fakeRateLimit);
vi.mock('../src/db/admin-session.js', () => fakeSessions);

const app = createApp();

const ADMIN_WEB = 'http://localhost:5173';
const WEB_CLIENT_ID = '1234-web.apps.googleusercontent.com';

/** 세션마다 다른 sid · CSRF 토큰 (sid 모양: base64url 43자) */
function sessionIdOf(index: number): string {
  return `s${index}`.padEnd(43, 'x');
}
function csrfTokenOf(index: number): string {
  return `csrf-token-${index}`;
}

let sessionCount = 0;
const SESSION_ID = sessionIdOf(1);
const CSRF_TOKEN = csrfTokenOf(1);
const SESSION_COOKIE = `${ADMIN_SESSION_COOKIE}=${SESSION_ID}`;
const ID_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.signature';

function bodyOf<T>(res: Response): T {
  return res.body as T;
}

function fieldsOf(body: unknown): Record<string, string> {
  return (body as { fields?: Record<string, string> }).fields ?? {};
}

/** Set-Cookie 헤더들을 문자열 배열로 */
function setCookies(res: Response): string[] {
  const value: unknown = res.headers['set-cookie'];
  return Array.isArray(value) ? value.map(String) : [];
}

/** Set-Cookie 헤더에서 sid 쿠키만 `sid=…` 모양으로 꺼내요. (다음 요청의 Cookie 로 그대로 보내요) */
function sessionCookieOf(res: Response): string {
  const cookie = setCookies(res).find((value) => value.startsWith(`${ADMIN_SESSION_COOKIE}=`));
  return cookie?.split(';')[0] ?? '';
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

function adminScope(overrides: Partial<AdminScope> = {}): AdminScope {
  return {
    role: 'class_leader',
    all: false,
    boothIds: [23],
    classIds: [8],
    canReviewPayments: false,
    canReviewCharges: false,
    ...overrides,
  };
}

/** Google 이 확인해 준 계정 정보 */
function identity(overrides: Partial<SocialIdentity> = {}): SocialIdentity {
  return {
    provider: 'google',
    subject: 'google-sub-7',
    email: 'jaewon@example.com',
    name: '이재원',
    emailVerified: true,
    googleHostedDomain: null,
    ...overrides,
  };
}

/** 로그인 요청 (Origin 은 기본으로 백오피스 주소를 보내요. cookie 를 주면 그 브라우저의 이전 세션을 함께 보내요) */
function login(body: unknown = { idToken: ID_TOKEN }, cookie?: string) {
  const req = request(app).post('/admin/auth/google').set('Origin', ADMIN_WEB);
  if (cookie !== undefined) {
    req.set('Cookie', cookie);
  }
  return req.send(body as object);
}

beforeEach(() => {
  vi.stubEnv('ADMIN_WEB_ORIGINS', ADMIN_WEB);
  vi.stubEnv('GOOGLE_WEB_CLIENT_IDS', WEB_CLIENT_ID);
  fakeSessions.store.clear();
  sessionCount = 0;

  fakeSessions.createAdminSession.mockImplementation((adminAccountId: number) => {
    sessionCount += 1;
    const sessionId = sessionIdOf(sessionCount);
    const session = {
      adminAccountId,
      csrfToken: csrfTokenOf(sessionCount),
      createdAt: '2026-12-14T00:00:00.000Z',
    };
    fakeSessions.store.set(sessionId, session);
    return Promise.resolve({ sessionId, session });
  });
  fakeSessions.getAdminSession.mockImplementation((sessionId: string) =>
    Promise.resolve(fakeSessions.store.get(sessionId) ?? null),
  );
  fakeSessions.deleteAdminSession.mockImplementation((sessionId: string) => {
    const existed = fakeSessions.store.delete(sessionId);
    return Promise.resolve(existed);
  });
  fakeSessions.deleteAllAdminSessions.mockResolvedValue(0);

  fakeVerifier.verifySocialToken.mockResolvedValue(identity());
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

describe('POST /admin/auth/google', () => {
  it('관리자 계정이면 200 과 프로필 · CSRF 토큰을 돌려주고 세션 쿠키를 심는다', async () => {
    const res = await login();

    expect(res.status).toBe(200);
    const body = bodyOf<AdminProfile>(res);
    expect(body).toEqual({
      id: 7,
      name: '이재원',
      email: 'jaewon@example.com',
      role: 'class_leader',
      scope: {
        all: false,
        boothIds: [23],
        canReviewPayments: false,
        canReviewCharges: false,
      },
      csrfToken: CSRF_TOKEN,
    });

    // sid 쿠키: httpOnly · secure · 12시간
    const cookie = setCookies(res).find((value) => value.startsWith(`${ADMIN_SESSION_COOKIE}=`));
    expect(cookie).toContain(SESSION_ID);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain(`Max-Age=${12 * 60 * 60}`);
  });

  it('Google ID 토큰을 확인해 이메일로 관리자 계정을 찾고 로그인 시각을 남긴다', async () => {
    await login();

    // 백오피스는 웹 클라이언트 audience 만 허용해요. (앱 클라이언트 토큰은 401)
    expect(fakeVerifier.verifySocialToken).toHaveBeenCalledWith('google', ID_TOKEN, {
      audiences: [WEB_CLIENT_ID],
    });
    expect(fakeAccounts.findByEmail).toHaveBeenCalledWith('jaewon@example.com');
    expect(fakeAccounts.updateLastLogin).toHaveBeenCalledWith(7);
    expect(fakeSessions.createAdminSession).toHaveBeenCalledWith(7);
  });

  it('관리자(admin) 계정이면 모든 부스 · 반과 검토 권한이 담긴 scope 를 돌려준다', async () => {
    fakeAccounts.findByEmail.mockResolvedValue(
      adminAccount({ id: 1, role: 'admin', scopeAll: true, email: 'haneul@example.com' }),
    );
    fakeVerifier.verifySocialToken.mockResolvedValue(identity({ email: 'haneul@example.com' }));
    fakeScope.computeAdminScope.mockResolvedValue(
      adminScope({
        role: 'admin',
        all: true,
        boothIds: [],
        classIds: [],
        canReviewPayments: true,
        canReviewCharges: true,
      }),
    );

    const res = await login();

    expect(res.status).toBe(200);
    expect(bodyOf<AdminProfile>(res).scope).toEqual({
      all: true,
      boothIds: [],
      canReviewPayments: true,
      canReviewCharges: true,
    });
  });

  it('토큰이 잘못됐으면 401 UNAUTHORIZED 이고 세션을 만들지 않는다', async () => {
    fakeVerifier.verifySocialToken.mockRejectedValue(
      new UnauthorizedError({
        message: '소셜 로그인 정보를 확인하지 못했어요. 다시 로그인해 주세요.',
      }),
    );

    const res = await login();

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeSessions.createAdminSession).not.toHaveBeenCalled();
    expect(setCookies(res)).toHaveLength(0);
  });

  it('구글 계정의 이메일이 없으면 401 UNAUTHORIZED', async () => {
    fakeVerifier.verifySocialToken.mockResolvedValue(identity({ email: null }));

    const res = await login();

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeAccounts.findByEmail).not.toHaveBeenCalled();
  });

  it('구글이 확인하지 않은 이메일이면 401 UNAUTHORIZED', async () => {
    fakeVerifier.verifySocialToken.mockResolvedValue(identity({ emailVerified: false }));

    const res = await login();

    expect(res.status).toBe(401);
    expect(fakeAccounts.findByEmail).not.toHaveBeenCalled();
  });

  it('관리자 계정이 없으면 403 NOT_ADMIN 이다 (명부에 있어도 백오피스 계정이 필요해요)', async () => {
    fakeAccounts.findByEmail.mockResolvedValue(null);

    const res = await login();

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'NOT_ADMIN' });
    expect(fakeSessions.createAdminSession).not.toHaveBeenCalled();
  });

  it('사용 중지된 관리자 계정이면 403 NOT_ADMIN 이다', async () => {
    fakeAccounts.findByEmail.mockResolvedValue(
      adminAccount({ disabledAt: '2026-12-01T00:00:00.000Z' }),
    );

    const res = await login();

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'NOT_ADMIN' });
    expect(fakeAccounts.updateLastLogin).not.toHaveBeenCalled();
    expect(fakeSessions.createAdminSession).not.toHaveBeenCalled();
  });

  it('idToken 이 없으면 400 VALIDATION_FAILED 이고 토큰을 확인하지 않는다', async () => {
    const res = await login({});

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fieldsOf(res.body).idToken).toBeTruthy();
    expect(fakeVerifier.verifySocialToken).not.toHaveBeenCalled();
  });

  it('idToken 이 빈 문자열이면 400 VALIDATION_FAILED', async () => {
    const res = await login({ idToken: '   ' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fieldsOf(res.body).idToken).toBeTruthy();
  });

  it('idToken 이 문자열이 아니면 400 VALIDATION_FAILED', async () => {
    const res = await login({ idToken: 42 });

    expect(res.status).toBe(400);
    expect(fieldsOf(res.body).idToken).toBeTruthy();
  });

  it('본문이 JSON 객체가 아니면 400 VALIDATION_FAILED', async () => {
    const res = await request(app)
      .post('/admin/auth/google')
      .set('Origin', ADMIN_WEB)
      .set('Content-Type', 'application/json')
      .send('[]');

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('Origin 이 백오피스 주소가 아니면 403 FORBIDDEN 이고 토큰을 확인하지 않는다', async () => {
    const res = await request(app)
      .post('/admin/auth/google')
      .set('Origin', 'https://evil.example.com')
      .send({ idToken: ID_TOKEN });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(fakeVerifier.verifySocialToken).not.toHaveBeenCalled();
  });

  it('Origin · Referer 가 없으면 403 FORBIDDEN', async () => {
    const res = await request(app).post('/admin/auth/google').send({ idToken: ID_TOKEN });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('요청이 너무 많으면 429 RATE_LIMITED 와 Retry-After 를 돌려준다', async () => {
    fakeRateLimit.checkRateLimit.mockResolvedValue({
      allowed: false,
      count: 301,
      remaining: 0,
      retryAfterSeconds: 42.4,
    });

    const res = await login();

    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ code: 'RATE_LIMITED' });
    expect(res.headers['retry-after']).toBe('43');
    expect(fakeVerifier.verifySocialToken).not.toHaveBeenCalled();
  });

  it('로그인 요청은 IP 기준 로그인 정책으로 횟수를 센다', async () => {
    await login();

    expect(fakeRateLimit.checkRateLimit).toHaveBeenCalledWith(
      expect.stringMatching(/^login:/),
      300,
      60,
    );
  });

  it('계정에 이름이 없으면 name 에 이메일을 넣는다 (AdminMe.name 은 필수 문자열)', async () => {
    fakeAccounts.findByEmail.mockResolvedValue(adminAccount({ name: null }));

    const res = await login();

    expect(res.status).toBe(200);
    const body = bodyOf<AdminProfile>(res);
    expect(body.name).toBe('jaewon@example.com');
    expect(typeof body.name).toBe('string');
  });

  it('계정 이름이 공백뿐이어도 name 에 이메일을 넣는다', async () => {
    fakeAccounts.findByEmail.mockResolvedValue(adminAccount({ name: '   ' }));

    const res = await login();

    expect(res.status).toBe(200);
    expect(bodyOf<AdminProfile>(res).name).toBe('jaewon@example.com');
  });
});

describe('재로그인 · 이전 세션 폐기', () => {
  it('재로그인하면 이전 sid 를 폐기하고 새 sid · CSRF 토큰을 발급한다', async () => {
    const first = await login();
    const firstCookie = sessionCookieOf(first);
    const firstSid = sessionIdOf(1);
    const firstCsrf = bodyOf<AdminProfile>(first).csrfToken;

    // 재로그인 전에는 이 세션으로 내 정보를 읽을 수 있어요.
    expect((await request(app).get('/admin/me').set('Cookie', firstCookie)).status).toBe(200);

    const second = await login({ idToken: ID_TOKEN }, firstCookie);

    expect(second.status).toBe(200);
    const secondCookie = sessionCookieOf(second);
    const secondCsrf = bodyOf<AdminProfile>(second).csrfToken;

    // 새 sid · CSRF 토큰이에요.
    expect(secondCookie).not.toBe(firstCookie);
    expect(secondCookie.split('=')[1]).toBe(sessionIdOf(2));
    expect(secondCsrf).not.toBe(firstCsrf);

    // 이전 세션은 폐기됐어요.
    expect(fakeSessions.deleteAdminSession).toHaveBeenCalledWith(firstSid);
    expect(fakeSessions.store.has(firstSid)).toBe(false);

    // 새 sid 로는 읽히고, 이전 sid 는 401 이에요.
    expect((await request(app).get('/admin/me').set('Cookie', secondCookie)).status).toBe(200);

    const oldRes = await request(app).get('/admin/me').set('Cookie', firstCookie);
    expect(oldRes.status).toBe(401);
    expect(oldRes.body).toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('다른 기기의 세션은 재로그인 뒤에도 그대로 살아 있다', async () => {
    const deviceA = await login();
    const deviceB = await login();
    const cookieB = sessionCookieOf(deviceB);

    const reloginA = await login({ idToken: ID_TOKEN }, sessionCookieOf(deviceA));

    expect(reloginA.status).toBe(200);
    expect(fakeSessions.store.has(sessionIdOf(1))).toBe(false); // A 가 보낸 이전 세션만 폐기
    expect(fakeSessions.store.has(sessionIdOf(2))).toBe(true); // B 세션은 유지
    expect((await request(app).get('/admin/me').set('Cookie', cookieB)).status).toBe(200);
  });

  it('로그인이 실패하면(403) 이전 세션은 폐기하지 않는다', async () => {
    const first = await login();
    const cookie = sessionCookieOf(first);

    fakeAccounts.findByEmail.mockResolvedValue(null);
    const res = await login({ idToken: ID_TOKEN }, cookie);

    expect(res.status).toBe(403);
    expect(fakeSessions.deleteAdminSession).not.toHaveBeenCalled();
    expect((await request(app).get('/admin/me').set('Cookie', cookie)).status).toBe(200);
  });
});

describe('GET /admin/me', () => {
  it('세션이 있으면 담당 범위와 CSRF 토큰을 다시 돌려준다', async () => {
    fakeSessions.store.set(SESSION_ID, {
      adminAccountId: 7,
      csrfToken: CSRF_TOKEN,
      createdAt: '2026-12-14T00:00:00.000Z',
    });

    const res = await request(app).get('/admin/me').set('Cookie', SESSION_COOKIE);

    expect(res.status).toBe(200);
    expect(bodyOf<AdminProfile>(res)).toEqual({
      id: 7,
      name: '이재원',
      email: 'jaewon@example.com',
      role: 'class_leader',
      scope: { all: false, boothIds: [23], canReviewPayments: false, canReviewCharges: false },
      csrfToken: CSRF_TOKEN,
    });
    // 담당 범위는 요청마다 다시 계산해요. (SRV-09)
    expect(fakeScope.computeAdminScope).toHaveBeenCalledTimes(1);
  });

  it('세션 쿠키가 없으면 401 UNAUTHORIZED', async () => {
    const res = await request(app).get('/admin/me');

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('만료됐거나 로그아웃한 세션이면 401 UNAUTHORIZED 이고 쿠키를 지운다', async () => {
    const res = await request(app).get('/admin/me').set('Cookie', SESSION_COOKIE);

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    const cookie = setCookies(res).find((value) => value.startsWith(`${ADMIN_SESSION_COOKIE}=`));
    expect(cookie).toContain(`${ADMIN_SESSION_COOKIE}=;`);
  });

  it('관리자 계정이 삭제 · 사용 중지됐으면 401 UNAUTHORIZED 이고 세션을 지운다', async () => {
    fakeSessions.store.set(SESSION_ID, {
      adminAccountId: 7,
      csrfToken: CSRF_TOKEN,
      createdAt: '2026-12-14T00:00:00.000Z',
    });
    fakeAccounts.findById.mockResolvedValue(
      adminAccount({ disabledAt: '2026-12-01T00:00:00.000Z' }),
    );

    const res = await request(app).get('/admin/me').set('Cookie', SESSION_COOKIE);

    expect(res.status).toBe(401);
    expect(fakeSessions.deleteAdminSession).toHaveBeenCalledWith(SESSION_ID);
  });

  it('계정에 이름이 없으면 name 에 이메일을 넣는다 (로그인과 같은 규칙)', async () => {
    fakeSessions.store.set(SESSION_ID, {
      adminAccountId: 7,
      csrfToken: CSRF_TOKEN,
      createdAt: '2026-12-14T00:00:00.000Z',
    });
    fakeAccounts.findById.mockResolvedValue(adminAccount({ name: null }));

    const res = await request(app).get('/admin/me').set('Cookie', SESSION_COOKIE);

    expect(res.status).toBe(200);
    const body = bodyOf<AdminProfile>(res);
    expect(body.name).toBe('jaewon@example.com');
    expect(typeof body.name).toBe('string');
  });
});

describe('POST /admin/auth/logout', () => {
  beforeEach(() => {
    fakeSessions.store.set(SESSION_ID, {
      adminAccountId: 7,
      csrfToken: CSRF_TOKEN,
      createdAt: '2026-12-14T00:00:00.000Z',
    });
  });

  it('세션과 쿠키를 지우고 204 로 끝난다', async () => {
    const res = await request(app)
      .post('/admin/auth/logout')
      .set('Cookie', SESSION_COOKIE)
      .set('Origin', ADMIN_WEB)
      .set(CSRF_HEADER, CSRF_TOKEN);

    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(fakeSessions.deleteAdminSession).toHaveBeenCalledWith(SESSION_ID);
    expect(fakeSessions.store.has(SESSION_ID)).toBe(false);

    const cookie = setCookies(res).find((value) => value.startsWith(`${ADMIN_SESSION_COOKIE}=`));
    expect(cookie).toContain(`${ADMIN_SESSION_COOKIE}=;`);
  });

  it('CSRF 토큰이 없으면 403 FORBIDDEN 이고 세션을 지우지 않는다', async () => {
    const res = await request(app)
      .post('/admin/auth/logout')
      .set('Cookie', SESSION_COOKIE)
      .set('Origin', ADMIN_WEB);

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(fakeSessions.deleteAdminSession).not.toHaveBeenCalled();
  });

  it('CSRF 토큰이 세션 값과 다르면 403 FORBIDDEN', async () => {
    const res = await request(app)
      .post('/admin/auth/logout')
      .set('Cookie', SESSION_COOKIE)
      .set('Origin', ADMIN_WEB)
      .set(CSRF_HEADER, 'other-csrf-token');

    expect(res.status).toBe(403);
    expect(fakeSessions.deleteAdminSession).not.toHaveBeenCalled();
  });

  it('세션이 없으면 401 UNAUTHORIZED', async () => {
    const res = await request(app)
      .post('/admin/auth/logout')
      .set('Origin', ADMIN_WEB)
      .set(CSRF_HEADER, CSRF_TOKEN);

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
  });
});

describe('로그인 → 내 정보 → 로그아웃', () => {
  it('로그인이 준 쿠키와 CSRF 토큰으로 내 정보를 읽고 로그아웃할 수 있다', async () => {
    const loginRes = await login();
    expect(loginRes.status).toBe(200);
    const { csrfToken } = bodyOf<AdminProfile>(loginRes);

    const cookie = setCookies(loginRes)
      .find((value) => value.startsWith(`${ADMIN_SESSION_COOKIE}=`))!
      .split(';')[0];

    const meRes = await request(app).get('/admin/me').set('Cookie', cookie);
    expect(meRes.status).toBe(200);
    expect(bodyOf<AdminProfile>(meRes).csrfToken).toBe(csrfToken);

    const logoutRes = await request(app)
      .post('/admin/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', ADMIN_WEB)
      .set(CSRF_HEADER, csrfToken);
    expect(logoutRes.status).toBe(204);

    const afterRes = await request(app).get('/admin/me').set('Cookie', cookie);
    expect(afterRes.status).toBe(401);
  });
});
