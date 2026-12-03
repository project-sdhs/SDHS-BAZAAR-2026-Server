import { SignJWT } from 'jose';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import type { AppUser, DeleteMeResult } from '../src/models/app-user.model.js';
import type { User } from '../src/models/user.model.js';
import { ConflictError } from '../src/utils/http-error.js';

// CI 에는 MySQL 이 없어서 회원 저장소(app-auth) · 내 정보 서비스를 가짜로 바꿔요.
const fakeUsers = vi.hoisted(() => ({ findById: vi.fn() }));
const fakeUsersService = vi.hoisted(() => ({ getMe: vi.fn(), deleteMe: vi.fn() }));

vi.mock('../src/repositories/user.repository.js', () => fakeUsers);
vi.mock('../src/services/users.service.js', () => fakeUsersService);

const app = createApp();

const SECRET = 'test-secret-0123456789-abcdefghijklmnop';
const OTHER_SECRET = 'other-secret-0123456789-abcdefghijklmno';

function user(overrides: Partial<User> = {}): User {
  return {
    id: 1042,
    authProvider: 'google',
    authSubject: 'google-sub-1042',
    email: 'jaewon@sdh.hs.kr',
    googleHostedDomain: 'sdh.hs.kr',
    name: '이재원',
    schoolMemberId: 7,
    verifiedAt: '2026-10-20T01:30:00.000Z',
    verifiedByUserId: null,
    verifiedByAdminId: null,
    depositCode: '2205',
    creditBalance: 3000,
    lastLoginAt: '2026-10-23T00:00:00.000Z',
    createdAt: '2026-10-20T01:30:00.000Z',
    updatedAt: '2026-10-23T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

function appUser(overrides: Partial<AppUser> = {}): AppUser {
  return {
    id: 1042,
    name: '이재원',
    email: 'jaewon@sdh.hs.kr',
    provider: 'google',
    accountType: 'student',
    schoolAccount: true,
    studentNo: '2205',
    depositCode: '2205',
    class: { id: 8, grade: 2, classNo: 3, name: '2학년 3반' },
    role: 'class_leader',
    teacherClasses: [],
    assigned: true,
    verified: true,
    verifiedAt: '2026-10-20T01:30:00.000Z',
    operatingBooths: [{ boothId: 23, name: '2-3 타코야끼', role: 'class_leader' }],
    ...overrides,
  };
}

function deleted(overrides: Partial<DeleteMeResult> = {}): DeleteMeResult {
  return { deletedAt: '2026-10-24T06:10:00.000Z', forfeitedCredit: 3000, ...overrides };
}

/** 테스트용 Access 토큰 (실제 발급은 /auth/social · /auth/refresh) */
function signToken({
  sub = '1042',
  secret = SECRET,
  expiresAt = '30m',
}: { sub?: string; secret?: string; expiresAt?: string | number } = {}): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(new TextEncoder().encode(secret));
}

function bodyOf<T>(res: Response): T {
  return res.body as T;
}

const anyString = expect.any(String) as string;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('JWT_ACCESS_SECRET', SECRET);

  fakeUsers.findById.mockResolvedValue(user());
  fakeUsersService.getMe.mockResolvedValue(appUser());
  fakeUsersService.deleteMe.mockResolvedValue(deleted());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('GET /users/me', () => {
  it('로그인한 회원 정보를 로그인 응답과 같은 모양으로 돌려준다', async () => {
    const token = await signToken();

    const res = await request(app).get('/users/me').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(bodyOf<AppUser>(res)).toEqual(appUser());
    expect(fakeUsersService.getMe).toHaveBeenCalledWith(expect.objectContaining({ id: 1042 }));

    // 응답에는 내부 값(비밀번호 · 토큰 해시 같은 것)이 섞이지 않아요.
    expect(Object.keys(res.body as object)).toEqual(Object.keys(appUser()));
  });

  it('토큰이 없거나 틀리면 401 UNAUTHORIZED', async () => {
    const noHeader = await request(app).get('/users/me');
    expect(noHeader.status).toBe(401);
    expect(noHeader.body).toMatchObject({ code: 'UNAUTHORIZED', requestId: anyString });

    const wrongSecret = await request(app)
      .get('/users/me')
      .set('Authorization', `Bearer ${await signToken({ secret: OTHER_SECRET })}`);
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fakeUsersService.getMe).not.toHaveBeenCalled();
  });

  it('만료된 토큰이면 401 TOKEN_EXPIRED', async () => {
    const oneMinuteAgo = Math.floor(Date.now() / 1000) - 60;

    const res = await request(app)
      .get('/users/me')
      .set('Authorization', `Bearer ${await signToken({ expiresAt: oneMinuteAgo })}`);

    expect(res.status).toBe(401);
    expect(bodyOf<{ code: string }>(res).code).toBe('TOKEN_EXPIRED');
  });

  it('탈퇴했거나 없는 회원의 토큰이면 401 UNAUTHORIZED', async () => {
    fakeUsers.findById.mockResolvedValue(null);

    const res = await request(app)
      .get('/users/me')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(401);
    expect(bodyOf<{ code: string }>(res).code).toBe('UNAUTHORIZED');
  });
});

describe('DELETE /users/me', () => {
  it('탈퇴 처리하고 소멸한 크레딧을 돌려준다 (본문 없이도 돼요)', async () => {
    const token = await signToken();

    const res = await request(app).delete('/users/me').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(bodyOf<DeleteMeResult>(res)).toEqual(deleted());
    expect(fakeUsersService.deleteMe).toHaveBeenCalledTimes(1);

    const [options] = fakeUsersService.deleteMe.mock.calls[0] as [
      { user: User; reason?: string; requestId?: string },
    ];
    expect(options.user.id).toBe(1042);
    expect(options.reason).toBeUndefined();
    expect(options.requestId).toEqual(expect.any(String));
  });

  it('탈퇴 사유를 보내면 서비스에 그대로 넘긴다', async () => {
    const res = await request(app)
      .delete('/users/me')
      .set('Authorization', `Bearer ${await signToken()}`)
      .send({ reason: '  학교를 졸업해서  ' });

    expect(res.status).toBe(200);
    expect(fakeUsersService.deleteMe).toHaveBeenCalledWith(
      expect.objectContaining({ reason: '학교를 졸업해서' }),
    );
  });

  it('탈퇴 사유가 200자를 넘거나 문자열이 아니면 400 VALIDATION_FAILED', async () => {
    const token = await signToken();

    const tooLong = await request(app)
      .delete('/users/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: '가'.repeat(201) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body).toMatchObject({ code: 'VALIDATION_FAILED', requestId: anyString });
    expect((tooLong.body as { fields: { reason: string } }).fields.reason).toEqual(
      expect.any(String),
    );

    const notString = await request(app)
      .delete('/users/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 1234 });
    expect(notString.status).toBe(400);
    expect(notString.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((notString.body as { fields: { reason: string } }).fields.reason).toEqual(
      expect.any(String),
    );

    // 본문이 JSON 객체가 아니어도 400 이에요.
    const notObject = await request(app)
      .delete('/users/me')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/json')
      .send('"이유"');
    expect(notObject.status).toBe(400);
    expect(notObject.body).toMatchObject({ code: 'VALIDATION_FAILED' });

    expect(fakeUsersService.deleteMe).not.toHaveBeenCalled();
  });

  it('깨진 JSON 본문이면 400 VALIDATION_FAILED', async () => {
    const res = await request(app)
      .delete('/users/me')
      .set('Authorization', `Bearer ${await signToken()}`)
      .set('Content-Type', 'application/json')
      .send('{ "reason": ');

    expect(res.status).toBe(400);
    expect(bodyOf<{ code: string }>(res).code).toBe('VALIDATION_FAILED');
  });

  it('토큰이 없으면 본문을 보내도 401 UNAUTHORIZED', async () => {
    const res = await request(app).delete('/users/me').send({ reason: '탈퇴' });

    expect(res.status).toBe(401);
    expect(bodyOf<{ code: string }>(res).code).toBe('UNAUTHORIZED');
    expect(fakeUsersService.deleteMe).not.toHaveBeenCalled();
  });

  it('지금 상태와 충돌하면(운영 부스 · 처리 중인 충전 등) 409 CONFLICT', async () => {
    fakeUsersService.deleteMe.mockRejectedValue(
      new ConflictError({ message: '운영 중인 부스가 있어요.' }),
    );

    const res = await request(app)
      .delete('/users/me')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'CONFLICT',
      message: '운영 중인 부스가 있어요.',
      requestId: anyString,
    });
  });
});
