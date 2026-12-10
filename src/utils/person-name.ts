/**
 * 사람 이름 가리기 (예: `이재원` → `이*원`).
 *
 * 부스 화면에 보여 주는 결제자 이름처럼, 본인 · 운영진에게만 필요한 자리에 써요.
 * (SRV-28 결제 SSE · SRV-30 오늘 결제 목록)
 */
export function maskPersonName(name: string): string {
  const letters = [...name.trim()];

  if (letters.length === 0) {
    return '';
  }

  if (letters.length === 1) {
    return letters[0] ?? '';
  }

  if (letters.length === 2) {
    return `${letters[0]}*`;
  }

  return `${letters[0]}${'*'.repeat(letters.length - 2)}${letters[letters.length - 1]}`;
}
