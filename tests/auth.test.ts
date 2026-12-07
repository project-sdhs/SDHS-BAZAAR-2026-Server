import { createHash } from 'node:crypto';

import { jwtVerify, SignJWT } from 'jose';
import request from 'supertest';
import type { Response } from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import { ACCESS_TOKEN_TTL_SECONDS, REFRESH_TOKEN_TTL_SECONDS } from '../src/config/auth.js';
import type { AppUser } from '../src/models/app-user.model.js';
import type { RefreshResult, SocialIdentity, SocialLoginResult } from '../src/models/auth.model.js';
import type { RefreshToken } from '../src/models/refresh-token.model.js';
import type { User } from '../src/models/user.model.js';
import { UnauthorizedError } from '../src/utils/http-error.js';

// CI 에는 MySQL · Redis 가 없어서 저장소 · 거래 · 횟수 제한을 가짜로 바꿔서 테스트해요.
const fakeVerifier = vi.hoisted(() => ({ verifySocialToken: vi.fn() }));
const fakeUsers = vi.hoisted(() => ({
  findById: vi.fn(),
  findByAuth: vi.fn(),
  findBySchoolMemberId: vi.fn(),
  insert: vi.fn(),
  updateLastLogin: vi.fn(),
  linkSchoolMember: vi.fn(),
}));
const fakeTokens = vi.hoisted(() => ({
  findByTokenHash: vi.fn(),
  insert: vi.fn(),
  revokeById: vi.fn(),
  revokeActiveByUserId: vi.fn(),
}));
const fakeMembers = vi.hoisted(() => ({ findByEmail: vi.fn() }));
const fakeSettings = vi.hoisted(() => ({ lockSingleton: vi.fn() }));
const fakeAppUser = vi.hoisted(() => ({ buildAppUser: vi.fn() }));
const fakeRateLimit = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));
const fakeTransaction = vi.hoisted(() => ({ withTransaction: vi.fn() }));

vi.mock('../src/services/social-token.service.js', () => fakeVerifier);
vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/repositories/refresh-token.repository.js', () => fakeTokens);
vi.mock('../src/repositories/school-member.repository.js', () => fakeMembers);
vi.mock('../src/repositories/bazaar-settings.repository.js', () => fakeSettings);
vi.mock('../src/services/app-user.service.js', () => fakeAppUser);
vi.mock('../src/db/rate-limit.js', () => fakeRateLimit);
vi.mock('../src/db/transaction.js', () => fakeTransaction);

const app = createApp();

const SECRET = 'test-secret-0123456789-abcdefghijklmnop';

/** supertest 응답 본문을 테스트에서 쓸 모양으로 읽어요. (res.body 는 any 라서 그냥 쓰면 lint 가 경고해요) */
function bodyOf<T>(res: Response): T {
  return res.body as T;
}

/** 테스트용 회원 */
function user(overrides: Partial<User> = {}): User {
  return {
    id: 42,
    authProvider: 'google',
    authSubject: 'google-sub-42',
    email: 'gildong@sdh.hs.kr',
    googleHostedDomain: 'sdh.hs.kr',
    name: '홍길동',
    schoolMemberId: 7,
    verifiedAt: '2026-12-03T09:00:00.000Z',
    verifiedByUserId: null,
    verifiedByAdminId: null,
    depositCode: null,
    creditBalance: 0,
    lastLoginAt: '2026-12-03T09:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-03T09:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

/** provider 가 확인해 준 계정 정보 */
function identity(overrides: Partial<SocialIdentity> = {}): SocialIdentity {
  return {
    provider: 'google',
    subject: 'google-sub-42',
    email: 'gildong@sdh.hs.kr',
    name: '홍길동',
    emailVerified: true,
    googleHostedDomain: 'sdh.hs.kr',
    ...overrides,
  };
}

/** 로그인 응답에 넣을 회원 정보 (GET /users/me 와 같은 모양) */
function appUser(overrides: Partial<AppUser> = {}): AppUser {
  return {
    id: 42,
    name: '홍길동',
    email: 'gildong@sdh.hs.kr',
    provider: 'google',
    accountType: 'student',
    schoolAccount: true,
    studentNo: '2205',
    depositCode: null,
    class: { id: 8, grade: 2, classNo: 3, name: '2학년 3반' },
    role: 'class_leader',
    teacherClasses: [],
    assigned: true,
    verified: true,
    verifiedAt: '2026-12-03T09:00:00.000Z',
    operatingBooths: [{ boothId: 23, name: '2-3 타코야끼', role: 'class_leader' }],
    ...overrides,
  };
}

/** 저장된 Refresh 토큰 한 줄 */
function refreshToken(overrides: Partial<RefreshToken> = {}): RefreshToken {
  return {
    id: 900,
    userId: 42,
    tokenHash: 'a'.repeat(64),
    platform: 'android',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    revokedAt: null,
    revokedReason: null,
    replacedById: null,
    createdAt: '2026-12-03T09:00:00.000Z',
    updatedAt: '2026-12-03T09:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function hashOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 로그아웃처럼 로그인이 필요한 API 에 붙일 Access 토큰 (app-auth 와 같은 HS256 · sub=회원 id) */
function accessTokenFor(userId: number, expiresIn: string | number = '30m'): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(String(userId))
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(new TextEncoder().encode(SECRET));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('JWT_ACCESS_SECRET', SECRET);

  fakeVerifier.verifySocialToken.mockResolvedValue(identity());
  fakeUsers.findByAuth.mockResolvedValue(null);
  fakeUsers.findBySchoolMemberId.mockResolvedValue(null);
  fakeUsers.insert.mockResolvedValue(42);
  fakeUsers.findById.mockResolvedValue(user());
  fakeUsers.updateLastLogin.mockResolvedValue(undefined);
  fakeUsers.linkSchoolMember.mockResolvedValue(undefined);
  fakeSettings.lockSingleton.mockResolvedValue(undefined);
  fakeMembers.findByEmail.mockResolvedValue({
    id: 7,
    email: 'gildong@sdh.hs.kr',
    name: '홍길동',
    memberType: 'student',
    classId: null,
    studentNo: null,
    isClassLeader: false,
    source: 'google_sync',
    googleGroupId: null,
    lastSyncRunId: null,
    overriddenByAdminId: null,
    overriddenAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    deletedAt: null,
  });
  fakeTokens.insert.mockResolvedValue(901);
  fakeAppUser.buildAppUser.mockResolvedValue(appUser());
  fakeRateLimit.checkRateLimit.mockResolvedValue({
    allowed: true,
    count: 1,
    remaining: 299,
    retryAfterSeconds: 0,
  });
  fakeTransaction.withTransaction.mockImplementation(
    (fn: (connection: unknown) => Promise<unknown>) => fn({}),
  );
});

describe('POST /auth/social', () => {
  it('처음 보는 학교 계정이면 회원을 만들고 명부에 연결한 뒤 Access · Refresh 토큰을 준다', async () => {
    const res = await request(app)
      .post('/auth/social')
      .send({ provider: 'google', token: 'google-id-token', platform: 'android' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      user: appUser(),
      accessTokenExpiresIn: ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenExpiresIn: REFRESH_TOKEN_TTL_SECONDS,
      tokenType: 'Bearer',
      isNewUser: true,
    });
    expect(res.headers['x-request-id']).toEqual(expect.any(String));

    // 응답의 user 는 GET /users/me 와 같은 모양이라, 저장된 회원으로 만들어요.
    expect(fakeAppUser.buildAppUser).toHaveBeenCalledWith(expect.objectContaining({ id: 42 }));

    // 학교 계정 이메일은 명부에서 같은 이메일을 찾아 연결해요. (회원을 만든 뒤 연결)
    expect(fakeMembers.findByEmail).toHaveBeenCalledWith('gildong@sdh.hs.kr', {});
    expect(fakeUsers.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        authProvider: 'google',
        authSubject: 'google-sub-42',
        email: 'gildong@sdh.hs.kr',
        schoolMemberId: null,
      }),
      {},
    );
    expect(fakeUsers.linkSchoolMember).toHaveBeenCalledWith(42, 7, {});

    // 같은 계정의 첫 로그인이 동시에 와도 회원이 하나만 생기게 설정 1행을 잠가요. (ERD 규칙 39)
    expect(fakeSettings.lockSingleton).toHaveBeenCalledWith({});

    const body = bodyOf<SocialLoginResult>(res);

    // Access 토큰은 app-auth 미들웨어와 같은 방식(HS256, sub=회원 id, 30분)으로 확인돼요.
    const { payload } = await jwtVerify(body.accessToken, new TextEncoder().encode(SECRET));
    expect(payload.sub).toBe('42');
    expect(Number(payload.exp) - Number(payload.iat)).toBe(ACCESS_TOKEN_TTL_SECONDS);

    // Refresh 토큰은 원문 대신 SHA-256 해시로 저장해요.
    expect(body.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fakeTokens.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 42,
        tokenHash: hashOf(body.refreshToken),
        platform: 'android',
      }),
      {},
    );
    const [inserted] = fakeTokens.insert.mock.calls[0] as [{ ttlSeconds: number }];
    expect(inserted.ttlSeconds).toBe(REFRESH_TOKEN_TTL_SECONDS);
  });

  it('이미 있는 회원이면 새로 만들지 않고 마지막 로그인 시각만 남긴다', async () => {
    fakeUsers.findByAuth.mockResolvedValue(user());

    const res = await request(app)
      .post('/auth/social')
      .send({ provider: 'google', token: 'google-id-token' });

    expect(res.status).toBe(200);
    expect(fakeUsers.insert).not.toHaveBeenCalled();
    expect(fakeUsers.updateLastLogin).toHaveBeenCalledWith(42, {});
    expect(fakeUsers.linkSchoolMember).not.toHaveBeenCalled();
    expect(fakeTokens.insert).toHaveBeenCalledOnce();
    expect(bodyOf<SocialLoginResult>(res).isNewUser).toBe(false);
    // 살아 있는 회원을 이미 찾았으므로 설정 행을 잠글 필요가 없어요.
    expect(fakeSettings.lockSingleton).not.toHaveBeenCalled();
  });

  it('명부에 아직 연결되지 않은 회원이면 학교 계정 이메일로 연결한다', async () => {
    fakeUsers.findByAuth.mockResolvedValue(user({ schoolMemberId: null }));
    fakeUsers.findById.mockResolvedValue(user());

    const res = await request(app)
      .post('/auth/social')
      .send({ provider: 'google', token: 'google-id-token' });

    expect(res.status).toBe(200);
    expect(fakeUsers.linkSchoolMember).toHaveBeenCalledWith(42, 7, {});
  });

  it('그 명부에 이미 다른 살아 있는 회원이 붙어 있으면 연결하지 않는다', async () => {
    fakeUsers.findByAuth.mockResolvedValue(user({ id: 42, schoolMemberId: null }));
    fakeUsers.findBySchoolMemberId.mockResolvedValue(user({ id: 77 }));

    const res = await request(app)
      .post('/auth/social')
      .send({ provider: 'google', token: 'google-id-token' });

    expect(res.status).toBe(200);
    expect(fakeUsers.linkSchoolMember).not.toHaveBeenCalled();
  });

  it('플랫폼을 안 보내면 refresh_tokens.platform 은 null 이다', async () => {
    const res = await request(app)
      .post('/auth/social')
      .send({ provider: 'google', token: 'google-id-token' });

    expect(res.status).toBe(200);
    expect(fakeTokens.insert).toHaveBeenCalledWith(expect.objectContaining({ platform: null }), {});
  });

  it('명부에 없는 학교 이메일이면 방문객으로 만들고 verifiedAt 은 null 이다', async () => {
    fakeMembers.findByEmail.mockResolvedValue(null);
    fakeUsers.findById.mockResolvedValue(user({ schoolMemberId: null, verifiedAt: null }));
    fakeAppUser.buildAppUser.mockResolvedValue(
      appUser({
        accountType: 'visitor',
        studentNo: null,
        class: null,
        role: 'student',
        assigned: false,
        verified: false,
        verifiedAt: null,
        operatingBooths: [],
      }),
    );

    const res = await request(app)
      .post('/auth/social')
      .send({ provider: 'google', token: 'google-id-token' });

    expect(res.status).toBe(200);
    expect(bodyOf<SocialLoginResult>(res).user).toMatchObject({
      accountType: 'visitor',
      assigned: false,
    });
    expect(fakeAppUser.buildAppUser).toHaveBeenCalledWith(
      expect.objectContaining({ schoolMemberId: null }),
    );
    expect(fakeUsers.insert).toHaveBeenCalledWith(
      expect.objectContaining({ schoolMemberId: null }),
      {},
    );
  });

  it.each([
    ['학교가 아닌 이메일', identity({ email: 'gildong@example.com', googleHostedDomain: null })],
    ['provider 가 확인하지 않은 이메일', identity({ emailVerified: false })],
    ['이메일이 없는 계정', identity({ email: null })],
    ['hd 가 없는 개인 Gmail', identity({ googleHostedDomain: null })],
    ['카카오 계정', identity({ provider: 'kakao', googleHostedDomain: null })],
    ['Apple 계정', identity({ provider: 'apple', googleHostedDomain: null })],
  ])('%s 이면 명부를 조회하지 않는다', async (_name, verified) => {
    fakeVerifier.verifySocialToken.mockResolvedValue(verified);
    fakeUsers.findById.mockResolvedValue(user({ schoolMemberId: null, verifiedAt: null }));

    const res = await request(app)
      .post('/auth/social')
      .send({ provider: verified.provider, token: 'id-token' });

    expect(res.status).toBe(200);
    expect(fakeMembers.findByEmail).not.toHaveBeenCalled();
    expect(fakeUsers.insert).toHaveBeenCalledWith(
      expect.objectContaining({ schoolMemberId: null }),
      {},
    );
    expect(fakeUsers.linkSchoolMember).not.toHaveBeenCalled();
  });

  it('탈퇴한 계정으로 다시 로그인하면 같은 OAuth 로 새 회원을 만든다 (ERD 규칙 39)', async () => {
    // findByAuth 는 살아 있는 회원만 찾아요. 탈퇴한 회원은 없는 것과 같아요.
    fakeUsers.findByAuth.mockResolvedValue(null);
    fakeUsers.insert.mockResolvedValue(88);
    fakeUsers.findById.mockResolvedValue(user({ id: 88 }));

    const res = await request(app)
      .post('/auth/social')
      .send({ provider: 'google', token: 'google-id-token' });

    expect(res.status).toBe(200);
    expect(fakeUsers.insert).toHaveBeenCalledWith(
      expect.objectContaining({ authProvider: 'google', authSubject: 'google-sub-42' }),
      {},
    );
    expect(fakeUsers.findById).toHaveBeenCalledWith(88, {});
    expect(bodyOf<SocialLoginResult>(res).isNewUser).toBe(true);
  });

  it('소셜 토큰을 확인하지 못하면 401 UNAUTHORIZED 이고 회원을 만들지 않는다', async () => {
    fakeVerifier.verifySocialToken.mockRejectedValue(new UnauthorizedError());

    const res = await request(app)
      .post('/auth/social')
      .send({ provider: 'kakao', token: 'kakao-access-token' });

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeUsers.findByAuth).not.toHaveBeenCalled();
    expect(fakeTokens.insert).not.toHaveBeenCalled();
  });

  it.each([
    [{}, ['provider', 'token']],
    [{ provider: 'naver', token: 'token' }, ['provider']],
    [{ provider: 'google', token: '' }, ['token']],
    [{ provider: 'google', token: '   ' }, ['token']],
    [{ provider: 'google', token: 'token', platform: 'desktop' }, ['platform']],
  ])(
    '본문이 잘못되면(%j) 400 VALIDATION_FAILED 로 어느 칸이 틀렸는지 알려 준다',
    async (body, fields) => {
      const res = await request(app).post('/auth/social').send(body);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(Object.keys(bodyOf<{ fields: Record<string, string> }>(res).fields).sort()).toEqual(
        fields,
      );
      expect(fakeVerifier.verifySocialToken).not.toHaveBeenCalled();
    },
  );

  it('요청 횟수 제한을 넘으면 429 RATE_LIMITED 와 Retry-After 를 준다', async () => {
    fakeRateLimit.checkRateLimit.mockResolvedValue({
      allowed: false,
      count: 301,
      remaining: 0,
      retryAfterSeconds: 12,
    });

    const res = await request(app)
      .post('/auth/social')
      .send({ provider: 'google', token: 'google-id-token' });

    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ code: 'RATE_LIMITED' });
    expect(res.headers['retry-after']).toBe('12');
    expect(fakeVerifier.verifySocialToken).not.toHaveBeenCalled();
  });

  it('서버에 비밀키가 없으면 500 INTERNAL (서버 설정 문제)', async () => {
    vi.stubEnv('JWT_ACCESS_SECRET', '');

    const res = await request(app)
      .post('/auth/social')
      .send({ provider: 'google', token: 'google-id-token' });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'INTERNAL' });
  });
});

describe('POST /auth/refresh', () => {
  const token = 'a'.repeat(43);

  it('살아 있는 Refresh 토큰이면 새 Access · Refresh 토큰을 주고 예전 토큰은 rotated 로 폐기한다', async () => {
    fakeTokens.findByTokenHash.mockResolvedValue(refreshToken({ tokenHash: hashOf(token) }));
    fakeTokens.insert.mockResolvedValue(902);

    const res = await request(app).post('/auth/refresh').send({ refreshToken: token });

    expect(res.status).toBe(200);
    const body = bodyOf<RefreshResult>(res);
    expect(body.refreshToken).not.toBe(token);
    expect(body.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.accessTokenExpiresIn).toBe(ACCESS_TOKEN_TTL_SECONDS);
    expect(body.refreshTokenExpiresIn).toBe(REFRESH_TOKEN_TTL_SECONDS);
    expect(body.tokenType).toBe('Bearer');
    // 내부 값(refreshTokenId)은 응답에 나가지 않아요.
    expect(body).not.toHaveProperty('refreshTokenId');

    const { payload } = await jwtVerify(body.accessToken, new TextEncoder().encode(SECRET));
    expect(payload.sub).toBe('42');

    // 새 토큰은 같은 회원 · 같은 기기(platform)로 저장해요.
    expect(fakeTokens.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 42,
        tokenHash: hashOf(body.refreshToken),
        platform: 'android',
      }),
      {},
    );
    // 예전 토큰은 새 토큰 id 를 replaced_by_id 에 남기고 폐기해요.
    expect(fakeTokens.revokeById).toHaveBeenCalledWith(900, 'rotated', {
      connection: {},
      replacedById: 902,
    });
  });

  it('모르는 Refresh 토큰이면 401 UNAUTHORIZED', async () => {
    fakeTokens.findByTokenHash.mockResolvedValue(null);

    const res = await request(app).post('/auth/refresh').send({ refreshToken: token });

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeTokens.insert).not.toHaveBeenCalled();
  });

  it('이미 회전된 토큰을 다시 보내면 탈취 의심으로 그 회원의 모든 토큰을 끊고 401', async () => {
    fakeTokens.findByTokenHash.mockResolvedValue(
      refreshToken({ revokedAt: '2026-12-03T09:10:00.000Z', revokedReason: 'rotated' }),
    );

    const res = await request(app).post('/auth/refresh').send({ refreshToken: token });

    expect(res.status).toBe(401);
    expect(fakeTokens.revokeActiveByUserId).toHaveBeenCalledWith(42, 'reuse_detected', {});
    expect(fakeTokens.insert).not.toHaveBeenCalled();
  });

  it('로그아웃으로 폐기된 토큰이 다시 와도 탈취 의심으로 모든 토큰을 끊는다', async () => {
    fakeTokens.findByTokenHash.mockResolvedValue(
      refreshToken({ revokedAt: '2026-12-03T09:10:00.000Z', revokedReason: 'logout' }),
    );

    const res = await request(app).post('/auth/refresh').send({ refreshToken: token });

    expect(res.status).toBe(401);
    expect(fakeTokens.revokeActiveByUserId).toHaveBeenCalledWith(42, 'reuse_detected', {});
    expect(fakeTokens.insert).not.toHaveBeenCalled();
  });

  it('만료된 Refresh 토큰이면 401 UNAUTHORIZED 이고 새 토큰을 만들지 않는다', async () => {
    fakeTokens.findByTokenHash.mockResolvedValue(
      refreshToken({ expiresAt: new Date(Date.now() - 1_000).toISOString() }),
    );

    const res = await request(app).post('/auth/refresh').send({ refreshToken: token });

    expect(res.status).toBe(401);
    expect(fakeTokens.insert).not.toHaveBeenCalled();
    expect(fakeTokens.revokeById).not.toHaveBeenCalled();
  });

  it('탈퇴한 회원의 토큰이면 401 이고 account_deleted 로 폐기한다', async () => {
    fakeTokens.findByTokenHash.mockResolvedValue(refreshToken());
    fakeUsers.findById.mockResolvedValue(null);

    const res = await request(app).post('/auth/refresh').send({ refreshToken: token });

    expect(res.status).toBe(401);
    expect(fakeTokens.revokeById).toHaveBeenCalledWith(900, 'account_deleted', {
      connection: {},
    });
    expect(fakeTokens.insert).not.toHaveBeenCalled();
  });

  it('Refresh 토큰을 안 보내면 400 VALIDATION_FAILED', async () => {
    const res = await request(app).post('/auth/refresh').send({});

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fakeTokens.findByTokenHash).not.toHaveBeenCalled();
  });
});

describe('POST /auth/logout', () => {
  const token = 'b'.repeat(43);

  it('로그인한 본인의 Refresh 토큰을 logout 으로 폐기하고 204 를 준다', async () => {
    fakeTokens.findByTokenHash.mockResolvedValue(
      refreshToken({ id: 905, tokenHash: hashOf(token) }),
    );

    const res = await request(app)
      .post('/auth/logout')
      .set('Authorization', `Bearer ${await accessTokenFor(42)}`)
      .send({ refreshToken: token });

    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(fakeTokens.findByTokenHash).toHaveBeenCalledWith(hashOf(token));
    expect(fakeTokens.revokeById).toHaveBeenCalledWith(905, 'logout');
  });

  it('다른 사람의 Refresh 토큰이면 폐기하지 않고 204 로 끝낸다', async () => {
    fakeTokens.findByTokenHash.mockResolvedValue(
      refreshToken({ id: 905, userId: 77, tokenHash: hashOf(token) }),
    );

    const res = await request(app)
      .post('/auth/logout')
      .set('Authorization', `Bearer ${await accessTokenFor(42)}`)
      .send({ refreshToken: token });

    expect(res.status).toBe(204);
    expect(fakeTokens.revokeById).not.toHaveBeenCalled();
  });

  it.each([
    ['모르는 토큰', null],
    [
      '이미 폐기된 토큰',
      refreshToken({ revokedAt: '2026-12-03T09:10:00.000Z', revokedReason: 'logout' }),
    ],
  ])('%s 이어도 204 로 조용히 끝낸다 (두 번 보내도 문제 없게)', async (_name, stored) => {
    fakeTokens.findByTokenHash.mockResolvedValue(stored);

    const res = await request(app)
      .post('/auth/logout')
      .set('Authorization', `Bearer ${await accessTokenFor(42)}`)
      .send({ refreshToken: token });

    expect(res.status).toBe(204);
    expect(fakeTokens.revokeById).not.toHaveBeenCalled();
  });

  it('Access 토큰이 없으면 401 UNAUTHORIZED (인증 없이 남의 토큰을 폐기할 수 없다)', async () => {
    const res = await request(app).post('/auth/logout').send({ refreshToken: token });

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeTokens.findByTokenHash).not.toHaveBeenCalled();
    expect(fakeTokens.revokeById).not.toHaveBeenCalled();
  });

  it('Access 토큰이 만료됐으면 401 TOKEN_EXPIRED', async () => {
    const res = await request(app)
      .post('/auth/logout')
      .set(
        'Authorization',
        `Bearer ${await accessTokenFor(42, Math.floor(Date.now() / 1000) - 60)}`,
      )
      .send({ refreshToken: token });

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'TOKEN_EXPIRED' });
    expect(fakeTokens.findByTokenHash).not.toHaveBeenCalled();
  });

  it('Refresh 토큰이 없으면 400 VALIDATION_FAILED', async () => {
    const res = await request(app)
      .post('/auth/logout')
      .set('Authorization', `Bearer ${await accessTokenFor(42)}`)
      .send({ refreshToken: '' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fakeTokens.findByTokenHash).not.toHaveBeenCalled();
  });
});
