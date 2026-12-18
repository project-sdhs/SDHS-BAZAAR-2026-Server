import { describe, expect, it } from 'vitest';

import { fillDepositorNameRule, normalizeDepositorName } from '../src/utils/depositor-name.js';

/**
 * 입금자명 규칙 · 정규화 — ERD 서버 규칙 6 · 17
 *
 * - 규칙: `{studentNo}` · `{name}` · `{depositCode}` 자리표시로 입금자명을 만들어요.
 * - 정규화: 공백과 괄호 `(){}[]` 를 지우고 영문은 대문자로 바꿔요. 학번·방문 코드는 이름 앞에 고정해요.
 *   은행 CSV(SRV-27)도 이 함수를 써요.
 */

describe('fillDepositorNameRule', () => {
  it('재학생은 학번을 붙여 `{studentNo} {name}` 으로 만든다', () => {
    expect(fillDepositorNameRule('{studentNo} {name}', { studentNo: '2205', name: '이재원' })).toBe(
      '2205 이재원',
    );
  });

  it('방문객 · 선생님은 V 코드를 붙여 `{depositCode} {name}` 으로 만든다', () => {
    expect(
      fillDepositorNameRule('{depositCode} {name}', { depositCode: 'V3071', name: '김하린' }),
    ).toBe('V3071 김하린');
  });

  it('값이 없는 자리표시는 지우고 남는 공백을 한 칸으로 줄인다', () => {
    expect(fillDepositorNameRule('{studentNo} {name}', { studentNo: null, name: '김하린' })).toBe(
      '김하린',
    );
  });
});

describe('normalizeDepositorName (ERD 서버 규칙 6)', () => {
  it('공백과 괄호를 지우고 영문은 대문자로 바꾼다 (`V0001 (Test)` → `V0001TEST`)', () => {
    expect(normalizeDepositorName('V0001 (Test)')).toBe('V0001TEST');
  });

  it('띄어쓰기가 달라도 같은 값이 된다 (`2205 이재원` ↔ `2205이재원`)', () => {
    expect(normalizeDepositorName('2205 이재원')).toBe('2205이재원');
    expect(normalizeDepositorName('2205이재원')).toBe('2205이재원');
  });

  it('학번이 입금자명 앞이나 뒤에 있어도 같은 값이 된다', () => {
    expect(normalizeDepositorName('2205 이재원')).toBe(normalizeDepositorName('이재원2205'));
  });

  it('괄호는 지우고 그 안의 글자는 남긴다 (`(주) 디지텍` → `주디지텍`)', () => {
    expect(normalizeDepositorName('(주) 디지텍')).toBe('주디지텍');
  });

  it('괄호 네 종류 `(){}[]` 를 모두 지운다', () => {
    expect(normalizeDepositorName('V0001 {Test}')).toBe('V0001TEST');
    expect(normalizeDepositorName('V0001 [Test]')).toBe('V0001TEST');
    expect(normalizeDepositorName('V0001 (Test)')).toBe('V0001TEST');
  });

  it('앞뒤 공백과 사이의 여러 칸도 지운다', () => {
    expect(normalizeDepositorName('  V0001   Test  ')).toBe('V0001TEST');
  });

  it('영문 이름은 대소문자만 달라도 같은 값이 된다 (`Kim` ↔ `kim`)', () => {
    expect(normalizeDepositorName('Kim')).toBe(normalizeDepositorName('kim'));
    expect(normalizeDepositorName('kim')).toBe('KIM');
  });

  it('한글 이름은 그대로 두고 공백만 지운다', () => {
    expect(normalizeDepositorName('2205 이재원')).toBe('2205이재원');
  });
});
