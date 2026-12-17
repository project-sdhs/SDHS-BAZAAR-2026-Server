import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import QRCode from 'qrcode';

/**
 * SRV-34: 인쇄용 부스 QR — PDF 한 장 (A4)
 *
 * API 문서에는 `GET /admin/booths/{id}/qr.pdf` 가 `200 application/pdf` 라는 것만 있어요.
 * 그래서 **용지 · 배치를 정했고**, 현장에서 A4 로 바로 인쇄해 붙일 수 있는 한 장으로 만들었어요.
 * (PR 본문 「확인 부탁드립니다」에 근거를 적었어요)
 *
 * - A4 세로 한 장, 가운데 큰 QR (스캔이 잘 되게 여백 · 검정 대비를 충분히)
 * - QR 아래에 QR 코드 글자 · 부스 코드 · 인쇄용 QR 주소 — 스캔이 안 될 때 눈으로 확인할 수 있게
 * - 글자는 표준 폰트(Helvetica)로만 그려요. 서버 · CI 어디서나 같은 결과가 나오게 하려고요.
 *   부스 이름은 한글이고, 한글 폰트를 PDF 에 넣으면 파일이 커지거나(폰트 전체 포함)
 *   글자가 깨져(서브셋) 인쇄물을 못 쓰게 돼서 넣지 않았어요. 부스는 **부스 코드**로 구분해요.
 * - QR 값은 앱이 읽는 인쇄용 값 그대로예요. (`<웹 주소>/q/{코드}?src=print`)
 */

/** A4 세로 (포인트). 1pt = 1/72인치 */
const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;

/** QR 그림 한 변 (포인트) */
const QR_SIZE = 340;

/** 부스 코드 · 주소 글자 크기 */
const URL_FONT_SIZE = 10;

export interface BoothQrLabel {
  /** 부스 코드 (숫자 6자리) — 인쇄물에서 부스를 알아보는 값이에요. */
  boothCode: string;
  /** QR 코드 (영문 · 숫자 10자리) */
  code: string;
  /** QR 에 넣는 값 (`<웹 주소>/q/{코드}?src=print`) */
  qrValue: string;
}

/** 폭에 맞춰 줄을 나눠요. 공백이 없는 긴 주소는 글자 단위로 끊어요. */
function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = '';

  for (const word of text.split(/\s+/)) {
    const next = line === '' ? word : `${line} ${word}`;

    if (font.widthOfTextAtSize(next, size) <= maxWidth) {
      line = next;
      continue;
    }

    if (line !== '') {
      lines.push(line);
    }

    // 한 단어가 한 줄보다 길면(주소) 글자 단위로 끊어요.
    let chunk = '';
    for (const char of word) {
      if (font.widthOfTextAtSize(chunk + char, size) > maxWidth && chunk !== '') {
        lines.push(chunk);
        chunk = '';
      }
      chunk += char;
    }
    line = chunk;
  }

  if (line !== '') {
    lines.push(line);
  }

  return lines;
}

/**
 * 부스 QR PDF 를 만들어요. (A4 한 장)
 *
 * @example
 * const pdf = await buildBoothQrPdf({ boothCode: '230001', code: 'K7Q2M9X4TB', qrValue });
 */
export async function buildBoothQrPdf(label: BoothQrLabel): Promise<Buffer> {
  const document = await PDFDocument.create();
  const helvetica = await document.embedFont(StandardFonts.Helvetica);
  const helveticaBold = await document.embedFont(StandardFonts.HelveticaBold);

  const page = document.addPage([A4_WIDTH, A4_HEIGHT]);
  const margin = 48;
  const centerX = A4_WIDTH / 2;
  const black = rgb(0.1, 0.1, 0.12);
  const gray = rgb(0.42, 0.45, 0.5);

  const drawCentered = (text: string, font: PDFFont, size: number, y: number, color = black) => {
    const width = font.widthOfTextAtSize(text, size);
    page.drawText(text, { x: centerX - width / 2, y, size, font, color });
  };

  // 제목
  drawCentered('BOOTH QR', helveticaBold, 20, A4_HEIGHT - 86, gray);
  drawCentered('PRINT THIS SHEET AND PUT IT ON THE BOOTH', helvetica, 9, A4_HEIGHT - 104, gray);

  // QR 그림 — 스캔이 잘 되게 흰 바탕 위 검정으로, 가운데 크게.
  const png = await QRCode.toBuffer(label.qrValue, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 1024,
    color: { dark: '#000000', light: '#FFFFFF' },
  });
  const image = await document.embedPng(png);

  const qrTop = A4_HEIGHT - 190;
  page.drawImage(image, {
    x: centerX - QR_SIZE / 2,
    y: qrTop - QR_SIZE,
    width: QR_SIZE,
    height: QR_SIZE,
  });

  // QR 코드 글자 — 현장에서 눈으로 확인할 수 있게 크게.
  let cursorY = qrTop - QR_SIZE - 48;
  drawCentered(label.code, helveticaBold, 24, cursorY);
  cursorY -= 34;

  // 부스 코드 — 인쇄물에서 부스를 알아보는 값이에요.
  drawCentered(`BOOTH CODE ${label.boothCode}`, helveticaBold, 14, cursorY);
  cursorY -= 34;

  // QR 에 들어 있는 주소 — 스캔이 안 될 때 주소로 확인할 수 있게.
  for (const line of wrapText(label.qrValue, helvetica, URL_FONT_SIZE, A4_WIDTH - margin * 2)) {
    drawCentered(line, helvetica, URL_FONT_SIZE, cursorY, gray);
    cursorY -= URL_FONT_SIZE + 4;
  }

  cursorY -= 18;
  const hint = 'Scan this QR with the bazaar app to open this booth.';
  for (const line of wrapText(hint, helvetica, 11, A4_WIDTH - margin * 2)) {
    drawCentered(line, helvetica, 11, cursorY, gray);
    cursorY -= 15;
  }

  document.setTitle(`Booth ${label.boothCode} QR`);
  document.setCreator('디지텍 바자회 서버');

  return Buffer.from(await document.save());
}
