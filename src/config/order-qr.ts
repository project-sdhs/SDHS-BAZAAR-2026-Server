/**
 * 주문 QR 값에 쓰는 웹 주소 설정.
 * env.ts 의 loadEnv() 는 DB 값이 꼭 있어야 해서, DB 없이 도는 테스트에서도 쓸 수 있게 따로 읽어요.
 * (config/admin.ts · config/auth.ts 와 같은 방식)
 *
 * 주문 QR 값은 `<웹 주소>/q/{QR 코드}?src=board` 모양이에요.
 * 앱은 이 값을 읽어 코드(영문 · 숫자 10자리)와 출처(`src=board`)를 꺼내요. (앱 `QrPayload`)
 */

/** 주문 QR 값의 웹 주소를 적는 환경 변수 이름. */
export const ORDER_QR_ORIGIN_ENV = 'ORDER_QR_WEB_ORIGIN';

/**
 * .env 의 ORDER_QR_WEB_ORIGIN 을 돌려줘요.
 *
 * 배포한 웹 주소를 적어요. 경로까지 있으면 그대로 써요.
 * 예: `https://api.wkrdjqtlf.work/bazaar` → `https://api.wkrdjqtlf.work/bazaar/q/K7Q2M9X4TB?src=board`
 *
 * - 설정이 없으면 `null` 이에요. 이때는 요청이 들어온 주소로 QR 값을 만들어요. (board.service)
 * - 주소 모양이 아니거나 http · https 가 아니면, 쿼리 · 해시가 붙어 있으면 에러를 던져요.
 */
export function getOrderQrOrigin(source: NodeJS.ProcessEnv = process.env): string | null {
  const value = (source[ORDER_QR_ORIGIN_ENV] ?? '').trim();

  if (value === '') {
    return null;
  }

  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new Error(`${ORDER_QR_ORIGIN_ENV} 의 '${value}' 가 주소 모양이 아니에요.`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(
      `${ORDER_QR_ORIGIN_ENV} 의 '${value}' 는 http:// 또는 https:// 로 시작해야 해요.`,
    );
  }

  if (url.search !== '' || url.hash !== '') {
    throw new Error(`${ORDER_QR_ORIGIN_ENV} 에는 쿼리 · 해시 없이 웹 주소만 적어 주세요.`);
  }

  // 끝의 `/` 만 지워요. (`https://api.wkrdjqtlf.work/bazaar/` → `https://api.wkrdjqtlf.work/bazaar`)
  return url.href.replace(/\/+$/, '');
}
