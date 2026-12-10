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
 * 은행 CSV 는 띄어쓰기가 다르게 찍히는 일이 많아서 (예: `2205 이재원` ↔ `이재원2205`),
 * 공백을 모두 지우고 영문은 소문자로 맞춰요. (SRV-27 입금 매칭도 같은 규칙을 써요)
 */
export function normalizeDepositorName(name: string): string {
  return name.replace(/\s+/g, '').toLowerCase();
}
