/**
 * 입금자명 규칙 (bazaar_settings.depositor_name_rule · depositor_name_rule_with_code)
 *
 * 규칙에는 `{studentNo}` · `{name}` · `{depositCode}` 자리표시가 들어가요.
 * (기본값: 재학생 `{studentNo} {name}` · 방문객 `{depositCode} {name}`)
 */

/** 규칙에 넣을 수 있는 값 */
export interface DepositorNameValues {
  studentNo?: string | null;
  name?: string | null;
  depositCode?: string | null;
}

const TOKEN = /\{(?:studentNo|name|depositCode)\}/g;

function valueOf(values: DepositorNameValues, token: string): string {
  switch (token) {
    case '{studentNo}':
      return values.studentNo ?? '';
    case '{name}':
      return values.name ?? '';
    case '{depositCode}':
      return values.depositCode ?? '';
    default:
      return token;
  }
}

/**
 * 규칙의 자리표시를 실제 값으로 바꾸고, 남는 공백을 정리해요.
 *
 * 값이 없는 자리표시 (예: 학번 없는 방문객의 `{studentNo}`) 는 빈 문자열이 돼요.
 * 그래서 결과에 공백이 두 개 남거나 앞뒤에 붙지 않게 한 칸으로 줄이고 다듬어요.
 */
export function fillDepositorNameRule(rule: string, values: DepositorNameValues): string {
  return rule
    .replace(TOKEN, (token) => valueOf(values, token))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 은행 입금 내역과 맞출 때 쓰는 정규화 (charge_requests.depositor_name_normalized)
 *
 * ERD 서버 규칙 6: 공백과 괄호 `(){}[]` 를 지우고 영문은 대문자로 바꿔요.
 * 은행 CSV 는 띄어쓰기 · 괄호 · 영문 대소문자가 다르게 찍히는 일이 많아서
 * (예: `2205 이재원` ↔ `이재원2205`, `V0001 (Test)` ↔ `V0001TEST`)
 * 학번이나 방문 코드는 이름 앞·뒤 순서가 달라도 같은 값이 되게 맞춰요.
 *
 * 은행 CSV(SRV-27 입금 매칭)도 이 함수 하나로 같은 값을 만들어야 자동 매칭이 맞아요.
 */
export function normalizeDepositorName(name: string): string {
  // 괄호는 지우고 그 안의 글자는 남겨요. (`(주)디지텍` → `주디지텍`)
  const compact = name.replace(/[\s()[\]{}]+/g, '').toUpperCase();
  const leadingIdentifier = compact.match(/^((?:V\d{4}|\d{4,8}))(.+)$/);
  if (leadingIdentifier) {
    return `${leadingIdentifier[1]}${leadingIdentifier[2]}`;
  }

  const trailingIdentifier = compact.match(/^(.+?)((?:V\d{4}|\d{4,8}))$/);
  if (trailingIdentifier) {
    return `${trailingIdentifier[2]}${trailingIdentifier[1]}`;
  }

  return compact;
}
