import type { AuthProvider } from '../models/user.model.js';

/**
 * 앱 소셜 로그인(Google · 카카오 · Apple) 설정. (SRV-18)
 *
 * env.ts 의 loadEnv() 는 DB 값이 꼭 있어야 해서, DB 없이 도는 테스트에서도 쓸 수 있게
 * config/auth.ts · config/admin.ts 처럼 필요한 순간에 따로 읽어요.
 */

/**
 * 서울디지텍고등학교 학교 계정 도메인이에요.
 * 이 도메인의 이메일로 로그인하면 school_members 명부와 자동으로 연결해요.
 */
export const SCHOOL_EMAIL_DOMAIN = 'sdh.hs.kr';

/**
 * .env 의 쉼표 구분 목록을 배열로 바꿔요.
 * 비어 있으면 서버 설정이 빠진 것이라 에러를 던져요. (요청 처리 중이면 500 INTERNAL)
 */
function readList(name: string, source: NodeJS.ProcessEnv): string[] {
  const values = (source[name] ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '');

  if (values.length === 0) {
    throw new Error(
      `${name} 을 .env 에 적어 주세요. (예: ${name}=1234-abc.apps.googleusercontent.com)`,
    );
  }

  return values;
}

/** Google ID 토큰의 audience 목록 (Android · iOS · 웹 OAuth 클라이언트 ID) */
export function getGoogleClientIds(source: NodeJS.ProcessEnv = process.env): string[] {
  return readList('GOOGLE_CLIENT_IDS', source);
}

/**
 * 백오피스(관리자 웹) Google 로그인이 받는 audience 목록. (SRV-33)
 *
 * 앱 로그인은 Android · iOS · 웹 클라이언트 토큰을 모두 받지만, 백오피스는 웹 화면에서만
 * 로그인하므로 **웹 OAuth 클라이언트 ID** 의 토큰만 받아요. 그래서 GOOGLE_CLIENT_IDS 와
 * 따로 적어 두고 관리자 경로에서만 이 목록으로 검증해요. (리뷰: 관리자 로그인 audience 분리)
 * 예: GOOGLE_WEB_CLIENT_IDS=1234-web.apps.googleusercontent.com
 */
export function getGoogleWebClientIds(source: NodeJS.ProcessEnv = process.env): string[] {
  return readList('GOOGLE_WEB_CLIENT_IDS', source);
}

/** Apple identity 토큰의 audience 목록 (앱 번들 ID · Services ID) */
export function getAppleClientIds(source: NodeJS.ProcessEnv = process.env): string[] {
  return readList('APPLE_CLIENT_IDS', source);
}

/**
 * 카카오 앱 ID. (카카오 디벨로퍼스 앱의 "앱 ID" 숫자)
 * 카카오 Access 토큰은 카카오 API 에 물어서 확인하는데, 그 응답의 `app_id` 가 이 값과 같아야
 * 우리 앱이 발급받은 토큰이에요. (다른 앱 · 악성 앱이 받은 토큰을 그대로 쓰지 못하게)
 */
export function getKakaoAppId(source: NodeJS.ProcessEnv = process.env): string {
  const value = (source.KAKAO_APP_ID ?? '').trim();

  if (value === '') {
    throw new Error('KAKAO_APP_ID 을 .env 에 적어 주세요. (예: KAKAO_APP_ID=1234567)');
  }

  return value;
}

/**
 * provider 의 토큰 검증에 필요한 audience 목록을 돌려줘요.
 * 카카오는 JWT audience 대신 앱 ID(`KAKAO_APP_ID`)를 따로 확인해요. (getKakaoAppId)
 */
export function getProviderAudiences(provider: AuthProvider): string[] | null {
  switch (provider) {
    case 'google':
      return getGoogleClientIds();
    case 'apple':
      return getAppleClientIds();
    case 'kakao':
      return null;
  }
}

/**
 * 학교 계정 이메일인지 확인해요. (대소문자 구분 없이 @sdh.hs.kr 로 끝나면 학교 계정)
 * 예: "Hong.Gildong@sdh.hs.kr" → true, "a@sdh.hs.kr.example.com" → false
 */
export function isSchoolEmail(email: string | null): boolean {
  if (email === null) {
    return false;
  }

  return email.trim().toLowerCase().endsWith(`@${SCHOOL_EMAIL_DOMAIN}`);
}
