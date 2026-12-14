import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getGoogleClientIds, isSchoolEmail } from '../src/config/social.js';
import { createSocialTokenVerifier } from '../src/services/social-token.service.js';
import { InternalServerError, UnauthorizedError } from '../src/utils/http-error.js';

const GOOGLE_CLIENT_ID = 'client-1.apps.googleusercontent.com';
const WEB_CLIENT_ID = 'client-web.apps.googleusercontent.com';
const ANDROID_CLIENT_ID = 'client-android.apps.googleusercontent.com';
const APPLE_CLIENT_ID = 'com.sdhs.bazaar';
const KAKAO_APP_ID = '1234567';

/** 테스트용 RSA 키 (실제 Google · Apple 공개키 대신 써요) */
type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
let privateKey: KeyPair['privateKey'];
let googleJwks: JWTVerifyGetKey;
let appleJwks: JWTVerifyGetKey;

async function jwksOf(publicKey: KeyPair['publicKey']): Promise<JWTVerifyGetKey> {
  const jwk = await exportJWK(publicKey);
  return createLocalJWKSet({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] });
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  googleJwks = await jwksOf(pair.publicKey);
  appleJwks = await jwksOf(pair.publicKey);
});

beforeEach(() => {
  vi.stubEnv('GOOGLE_CLIENT_IDS', [GOOGLE_CLIENT_ID, ANDROID_CLIENT_ID].join(','));
  vi.stubEnv('APPLE_CLIENT_IDS', APPLE_CLIENT_ID);
  vi.stubEnv('KAKAO_APP_ID', KAKAO_APP_ID);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

/** provider 가 서명한 것처럼 ID 토큰을 만들어요. */
function signIdToken(
  claims: Record<string, unknown>,
  {
    issuer,
    audience = GOOGLE_CLIENT_ID,
    expiresIn = '5m',
  }: {
    issuer: string;
    audience?: string;
    expiresIn?: string | number;
  },
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(privateKey);
}

const verifier = () => createSocialTokenVerifier({ googleJwks, appleJwks, fetch: vi.fn() });

describe('Google ID 토큰 확인', () => {
  it('서명 · issuer · audience 가 맞으면 계정 정보를 돌려준다 (이메일은 소문자로)', async () => {
    const token = await signIdToken(
      {
        sub: 'google-sub-1',
        email: 'Gildong@SDH.HS.KR',
        email_verified: true,
        name: '홍길동',
        hd: 'sdh.hs.kr',
      },
      { issuer: 'https://accounts.google.com' },
    );

    await expect(verifier()('google', token)).resolves.toEqual({
      provider: 'google',
      subject: 'google-sub-1',
      email: 'gildong@sdh.hs.kr',
      name: '홍길동',
      emailVerified: true,
      googleHostedDomain: 'sdh.hs.kr',
    });
  });

  it('issuer 가 accounts.google.com (https 없이) 인 토큰도 받는다', async () => {
    const token = await signIdToken(
      { sub: 'google-sub-1', email: 'a@example.com' },
      { issuer: 'accounts.google.com' },
    );

    await expect(verifier()('google', token)).resolves.toMatchObject({
      subject: 'google-sub-1',
      email: 'a@example.com',
      emailVerified: false,
    });
  });

  it('다른 앱(audience)을 위해 만든 토큰이면 401 UNAUTHORIZED', async () => {
    const token = await signIdToken(
      { sub: 'google-sub-1' },
      { issuer: 'https://accounts.google.com', audience: 'other-app.apps.googleusercontent.com' },
    );

    await expect(verifier()('google', token)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  describe('호출마다 허용 audience 를 바꿀 때 (SRV-33 백오피스 로그인)', () => {
    it('넘긴 audience 의 토큰만 통과한다', async () => {
      const webToken = await signIdToken(
        { sub: 'google-sub-1', email: 'admin@example.com' },
        { issuer: 'https://accounts.google.com', audience: WEB_CLIENT_ID },
      );
      const androidToken = await signIdToken(
        { sub: 'google-sub-1', email: 'admin@example.com' },
        { issuer: 'https://accounts.google.com', audience: ANDROID_CLIENT_ID },
      );

      await expect(
        verifier()('google', webToken, { audiences: [WEB_CLIENT_ID] }),
      ).resolves.toMatchObject({ email: 'admin@example.com' });

      // 기본 목록(GOOGLE_CLIENT_IDS)에는 Android 가 들어 있어도, 넘긴 목록에 없으면 401 이에요.
      await expect(
        verifier()('google', androidToken, { audiences: [WEB_CLIENT_ID] }),
      ).rejects.toBeInstanceOf(UnauthorizedError);
    });
  });

  it('만료된 토큰이면 401 UNAUTHORIZED', async () => {
    const token = await signIdToken(
      { sub: 'google-sub-1' },
      { issuer: 'https://accounts.google.com', expiresIn: Math.floor(Date.now() / 1000) - 60 },
    );

    await expect(verifier()('google', token)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('다른 issuer 의 토큰이면 401 UNAUTHORIZED', async () => {
    const token = await signIdToken(
      { sub: 'google-sub-1' },
      { issuer: 'https://evil.example.com' },
    );

    await expect(verifier()('google', token)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('HS256 처럼 다른 알고리즘으로 서명한 토큰이면 401 UNAUTHORIZED', async () => {
    const token = await new SignJWT({ sub: 'google-sub-1' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('https://accounts.google.com')
      .setAudience(GOOGLE_CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('a'.repeat(32)));

    await expect(verifier()('google', token)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('sub 이 없거나 문자열이 아니면 401 UNAUTHORIZED', async () => {
    for (const sub of [undefined, 123]) {
      const token = await signIdToken({ sub }, { issuer: 'https://accounts.google.com' });
      await expect(verifier()('google', token)).rejects.toBeInstanceOf(UnauthorizedError);
    }
  });

  it('GOOGLE_CLIENT_IDS 가 비어 있으면 서버 설정 에러(500)로 올린다', async () => {
    vi.stubEnv('GOOGLE_CLIENT_IDS', '');
    const token = await signIdToken(
      { sub: 'google-sub-1' },
      { issuer: 'https://accounts.google.com' },
    );

    await expect(verifier()('google', token)).rejects.toThrow('GOOGLE_CLIENT_IDS');
  });
});

describe('Apple identity 토큰 확인', () => {
  it('서명 · issuer · audience 가 맞으면 계정 정보를 돌려준다', async () => {
    const token = await signIdToken(
      {
        sub: 'apple-sub-1',
        email: 'kid@sdh.hs.kr',
        email_verified: 'true',
      },
      { issuer: 'https://appleid.apple.com', audience: APPLE_CLIENT_ID },
    );

    await expect(verifier()('apple', token)).resolves.toEqual({
      provider: 'apple',
      subject: 'apple-sub-1',
      email: 'kid@sdh.hs.kr',
      name: null,
      emailVerified: true,
      googleHostedDomain: null,
    });
  });

  it('Google audience 로 만든 토큰은 Apple 로그인에 쓸 수 없다 (401)', async () => {
    const token = await signIdToken(
      { sub: 'apple-sub-1' },
      { issuer: 'https://appleid.apple.com', audience: GOOGLE_CLIENT_ID },
    );

    await expect(verifier()('apple', token)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('APPLE_CLIENT_IDS 가 비어 있으면 서버 설정 에러(500)로 올린다', async () => {
    vi.stubEnv('APPLE_CLIENT_IDS', '');
    const token = await signIdToken(
      { sub: 'apple-sub-1' },
      { issuer: 'https://appleid.apple.com', audience: APPLE_CLIENT_ID },
    );

    await expect(verifier()('apple', token)).rejects.toThrow('APPLE_CLIENT_IDS');
  });
});

describe('카카오 Access 토큰 확인', () => {
  function fetchResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  /** 우리 앱이 발급한 토큰 정보 응답 */
  function tokenInfo(appId: number | string = Number(KAKAO_APP_ID)) {
    return { id: 123456789, expires_in: 43199, app_id: appId };
  }

  /** 토큰 정보 API · 회원 정보 API 를 URL 로 나눠 응답하는 가짜 fetch */
  function kakaoFetch(
    profile: unknown = {
      id: 123456789,
      kakao_account: {
        email: 'Gildong@SDH.HS.KR',
        is_email_verified: true,
        profile: { nickname: '홍길동' },
      },
    },
    info: unknown = tokenInfo(),
  ) {
    return vi.fn((url: string) =>
      Promise.resolve(
        fetchResponse(200, url.endsWith('/v1/user/access_token_info') ? info : profile),
      ),
    );
  }

  it('우리 앱이 발급한 토큰이면 회원 번호 · 이메일 · 닉네임을 읽는다', async () => {
    const fakeFetch = kakaoFetch();
    const kakao = createSocialTokenVerifier({ fetch: fakeFetch });

    await expect(kakao('kakao', 'kakao-access-token')).resolves.toEqual({
      provider: 'kakao',
      subject: '123456789',
      email: 'gildong@sdh.hs.kr',
      name: '홍길동',
      emailVerified: true,
      googleHostedDomain: null,
    });

    // 1) 토큰 정보로 앱 ID 를 먼저 확인하고 2) 회원 정보를 읽어요.
    expect(fakeFetch).toHaveBeenNthCalledWith(
      1,
      'https://kapi.kakao.com/v1/user/access_token_info',
      expect.objectContaining({ headers: { Authorization: 'Bearer kakao-access-token' } }),
    );
    expect(fakeFetch).toHaveBeenNthCalledWith(
      2,
      'https://kapi.kakao.com/v2/user/me',
      expect.objectContaining({ headers: { Authorization: 'Bearer kakao-access-token' } }),
    );
  });

  it('다른 앱이 발급한 토큰(app_id 가 다름)이면 401 UNAUTHORIZED 이고 회원 정보를 읽지 않는다', async () => {
    const fakeFetch = kakaoFetch(undefined, tokenInfo(9999999));
    const kakao = createSocialTokenVerifier({ fetch: fakeFetch });

    await expect(kakao('kakao', 'other-app-token')).rejects.toBeInstanceOf(UnauthorizedError);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  it('토큰 정보에 app_id 가 없으면 서버 에러(500)로 올린다', async () => {
    const fakeFetch = kakaoFetch(undefined, { id: 1, expires_in: 43199 });
    const kakao = createSocialTokenVerifier({ fetch: fakeFetch });

    await expect(kakao('kakao', 'token')).rejects.toBeInstanceOf(InternalServerError);
  });

  it('KAKAO_APP_ID 가 없으면 서버 설정 에러로 올린다', async () => {
    vi.stubEnv('KAKAO_APP_ID', '');
    const kakao = createSocialTokenVerifier({ fetch: kakaoFetch() });

    await expect(kakao('kakao', 'token')).rejects.toThrow('KAKAO_APP_ID');
  });

  it('닉네임이 profile 에 없으면 properties.nickname 을 쓴다', async () => {
    const fakeFetch = kakaoFetch({ id: 1, properties: { nickname: '길동' } });
    const kakao = createSocialTokenVerifier({ fetch: fakeFetch });

    await expect(kakao('kakao', 'token')).resolves.toMatchObject({
      subject: '1',
      email: null,
      name: '길동',
      emailVerified: false,
    });
  });

  it('카카오가 401 을 주면 (만료 · 잘못된 토큰) 401 UNAUTHORIZED', async () => {
    const fakeFetch = vi
      .fn()
      .mockResolvedValue(fetchResponse(401, { msg: 'invalid token', code: -401 }));
    const kakao = createSocialTokenVerifier({ fetch: fakeFetch });

    await expect(kakao('kakao', 'expired')).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('카카오 API 가 5xx 면 서버 에러(500)로 올린다', async () => {
    const fakeFetch = vi.fn().mockResolvedValue(fetchResponse(503, { msg: 'maintenance' }));
    const kakao = createSocialTokenVerifier({ fetch: fakeFetch });

    await expect(kakao('kakao', 'token')).rejects.toBeInstanceOf(InternalServerError);
  });

  it('카카오 API 에 연결하지 못하면 서버 에러(500)로 올린다', async () => {
    const fakeFetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const kakao = createSocialTokenVerifier({ fetch: fakeFetch });

    await expect(kakao('kakao', 'token')).rejects.toBeInstanceOf(InternalServerError);
  });

  it('카카오 회원 정보 응답에 회원 번호가 없으면 서버 에러(500)로 올린다', async () => {
    const fakeFetch = kakaoFetch({ kakao_account: {} });
    const kakao = createSocialTokenVerifier({ fetch: fakeFetch });

    await expect(kakao('kakao', 'token')).rejects.toBeInstanceOf(InternalServerError);
  });
});

describe('학교 계정 이메일 확인', () => {
  it.each([
    ['gildong@sdh.hs.kr', true],
    ['Gildong@SDH.HS.KR', true],
    ['gildong@sdh.hs.kr.example.com', false],
    ['gildong@example.com', false],
    [null, false],
  ])('%s → %s', (email, expected) => {
    expect(isSchoolEmail(email)).toBe(expected);
  });

  it('GOOGLE_CLIENT_IDS 를 쉼표로 여러 개 적을 수 있다', () => {
    vi.stubEnv(
      'GOOGLE_CLIENT_IDS',
      ' a.apps.googleusercontent.com , b.apps.googleusercontent.com , ',
    );

    expect(getGoogleClientIds()).toEqual([
      'a.apps.googleusercontent.com',
      'b.apps.googleusercontent.com',
    ]);
  });
});
