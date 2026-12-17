import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb, type PDFFont, type PDFImage } from 'pdf-lib';
import QRCode from 'qrcode';

import { InternalServerError } from '../utils/http-error.js';

/**
 * SRV-34: 인쇄용 부스 QR — PDF 한 장 (A5)
 *
 * 첨부 openapi.yaml 의 PDF 규격은 **A5 한 장**에 **부스 이름 · 결제 안내 · 지금 쓰는 QR** 이에요.
 * 그래서 현장에서 A5 로 바로 인쇄해 부스에 붙일 수 있는 한 장으로 만들어요.
 *
 * - A5 세로 한 장 (420 × 595.28pt = 148 × 210mm), 가운데 큰 QR (스캔이 잘 되게 여백 · 검정 대비를 충분히)
 * - 맨 위에 부스 이름 (한글) — 이름으로 부스를 알아볼 수 있게 크게
 * - QR 아래에 QR 코드 글자 · 부스 코드 · 결제 안내 · 인쇄용 QR 주소 (스캔이 안 될 때 눈으로 확인)
 * - 한글은 저장소에 넣어 둔 **나눔고딕**(`assets/fonts/NanumGothic-Regular.ttf`, OFL)을 PDF 에 넣어요.
 *   폰트를 넣지 않으면(표준 Helvetica) 한글 부스 이름이 인쇄되지 않아요.
 *   폰트 서브셋(`subset: true`)은 pdf-lib · fontkit 이 한글 글리프를 잘못 매핑해서 인쇄물이
 *   깨지기 때문에 쓰지 않아요. 폰트 전체를 넣어 어디서나 같은 모양으로 찍히게 해요.
 *   (A5 한 장 PDF 약 780KB — 인쇄용이라 한 번씩만 내려받아요)
 * - QR 값은 앱이 읽는 인쇄용 값 그대로예요. (`<웹 주소>/q/{코드}?src=print`)
 */

/** A5 세로 (포인트). 1pt = 1/72인치 */
const A5_WIDTH = 419.53;
const A5_HEIGHT = 595.28;

/** QR 그림 한 변 (포인트) */
const QR_SIZE = 236;

/** 부스 이름 글자 크기 (긴 이름은 줄을 나누고 크기를 줄여요) */
const BOOTH_NAME_MAX_SIZE = 26;
const BOOTH_NAME_MIN_SIZE = 14;
const BOOTH_NAME_MAX_LINES = 3;

/** 결제 안내 (인쇄물에 그대로 나가요) */
const PAYMENT_GUIDE_LINES = [
  '결제할 때 이 QR 을 스캔해 주세요.',
  '디지텍 바자회 앱 → QR 결제 → 스캔',
  '결제 전에 메뉴와 금액을 확인해 주세요.',
];

/** 저장소에 넣어 둔 한글 폰트 (나눔고딕 · OFL) */
const FONT_FILE = 'NanumGothic-Regular.ttf';

export interface BoothQrLabel {
  /** 부스 이름 (한글) — 인쇄물에서 부스를 알아보는 값이에요. */
  boothName: string;
  /** 부스 코드 (숫자 6자리) */
  boothCode: string;
  /** QR 코드 (영문 · 숫자 10자리) */
  code: string;
  /** QR 에 넣는 값 (`<웹 주소>/q/{코드}?src=print`) */
  qrValue: string;
}

let fontBytes: Promise<Buffer> | null = null;

/** 폰트를 찾을 자리 — 환경 변수 → 실행 폴더 → 이 파일 위치(tsx · build) 순서예요. */
function fontCandidates(): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url));

  return [
    ...(process.env.BOOTH_QR_FONT_PATH ? [process.env.BOOTH_QR_FONT_PATH] : []),
    path.resolve(process.cwd(), 'assets/fonts', FONT_FILE),
    path.resolve(here, '../../assets/fonts', FONT_FILE),
    path.resolve(here, '../../../assets/fonts', FONT_FILE),
  ];
}

/** 한글 폰트 파일을 읽어요. (한 번만 읽고 기억해요) */
function loadFontBytes(): Promise<Buffer> {
  if (fontBytes === null) {
    fontBytes = (async () => {
      for (const candidate of fontCandidates()) {
        try {
          return await readFile(candidate);
        } catch {
          // 다음 후보를 봐요.
        }
      }

      throw new InternalServerError({
        code: 'BOOTH_QR_FONT_MISSING',
        message: '인쇄용 QR 의 한글 폰트를 찾지 못했어요. (assets/fonts/NanumGothic-Regular.ttf)',
      });
    })();

    fontBytes.catch(() => {
      fontBytes = null;
    });
  }

  return fontBytes;
}

/** 테스트에서 폰트를 다시 읽게 해요. */
export function resetBoothQrFontCache(): void {
  fontBytes = null;
}

/** 폭에 맞춰 줄을 나눠요. 공백이 없는 긴 주소 · 긴 한글 이름은 글자 단위로 끊어요. */
function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = '';

  for (const word of text.split(/\s+/).filter((part) => part !== '')) {
    const next = line === '' ? word : `${line} ${word}`;

    if (font.widthOfTextAtSize(next, size) <= maxWidth) {
      line = next;
      continue;
    }

    if (line !== '') {
      lines.push(line);
    }

    // 한 단어가 한 줄보다 길면(주소 · 긴 한글 이름) 글자 단위로 끊어요.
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

/** 부스 이름을 폭에 맞는 크기 · 줄로 만들어요. */
function fitBoothName(
  name: string,
  font: PDFFont,
  maxWidth: number,
): { size: number; lines: string[] } {
  for (let size = BOOTH_NAME_MAX_SIZE; size >= BOOTH_NAME_MIN_SIZE; size -= 1) {
    const lines = wrapText(name, font, size, maxWidth);
    if (lines.length <= BOOTH_NAME_MAX_LINES) {
      return { size, lines };
    }
  }

  const size = BOOTH_NAME_MIN_SIZE;
  return { size, lines: wrapText(name, font, size, maxWidth).slice(0, BOOTH_NAME_MAX_LINES) };
}

/**
 * 부스 QR PDF 를 만들어요. (A5 한 장)
 *
 * @example
 * const pdf = await buildBoothQrPdf({ boothName: '2-3 타코야끼', boothCode: '230001', code: 'K7Q2M9X4TB', qrValue });
 */
export async function buildBoothQrPdf(label: BoothQrLabel): Promise<Buffer> {
  const document = await PDFDocument.create();
  document.registerFontkit(fontkit);

  // 서브셋은 쓰지 않아요. (pdf-lib · fontkit 이 한글 글리프를 잘못 매핑해 인쇄물이 깨져요)
  const font = await document.embedFont(await loadFontBytes(), { subset: false });

  const page = document.addPage([A5_WIDTH, A5_HEIGHT]);
  const margin = 32;
  const contentWidth = A5_WIDTH - margin * 2;
  const centerX = A5_WIDTH / 2;
  const black = rgb(0.1, 0.1, 0.12);
  const gray = rgb(0.42, 0.45, 0.5);

  const drawCentered = (text: string, size: number, y: number, color = black) => {
    const width = font.widthOfTextAtSize(text, size);
    page.drawText(text, { x: centerX - width / 2, y, size, font, color });
  };

  // 머리말
  drawCentered('부스 결제 QR', 11, A5_HEIGHT - 44, gray);

  // 부스 이름 — 인쇄물에서 부스를 알아보는 값이에요.
  const boothName = fitBoothName(label.boothName.trim() || '부스', font, contentWidth);
  let cursorY = A5_HEIGHT - 78;
  for (const line of boothName.lines) {
    drawCentered(line, boothName.size, cursorY);
    cursorY -= boothName.size + 6;
  }

  // QR 그림 — 스캔이 잘 되게 흰 바탕 위 검정으로, 가운데 크게.
  const png = await QRCode.toBuffer(label.qrValue, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 1024,
    color: { dark: '#000000', light: '#FFFFFF' },
  });
  const image: PDFImage = await document.embedPng(png);

  const qrTop = Math.min(cursorY - 14, 462);
  page.drawImage(image, {
    x: centerX - QR_SIZE / 2,
    y: qrTop - QR_SIZE,
    width: QR_SIZE,
    height: QR_SIZE,
  });

  // QR 코드 글자 — 현장에서 눈으로 확인할 수 있게 크게.
  cursorY = qrTop - QR_SIZE - 30;
  drawCentered(label.code, 18, cursorY);
  cursorY -= 24;

  // 부스 코드 — 인쇄물에서 부스를 알아보는 값이에요.
  drawCentered(`부스 코드 ${label.boothCode}`, 12, cursorY, gray);
  cursorY -= 28;

  // 결제 안내
  for (const line of PAYMENT_GUIDE_LINES) {
    drawCentered(
      line,
      line === PAYMENT_GUIDE_LINES[0] ? 12 : 9.5,
      cursorY,
      line === PAYMENT_GUIDE_LINES[0] ? black : gray,
    );
    cursorY -= line === PAYMENT_GUIDE_LINES[0] ? 17 : 14;
  }

  // QR 에 들어 있는 주소 — 스캔이 안 될 때 주소로 확인할 수 있게.
  cursorY -= 8;
  for (const line of wrapText(label.qrValue, font, 7.5, contentWidth)) {
    drawCentered(line, 7.5, cursorY, gray);
    cursorY -= 10;
  }

  document.setTitle(`${label.boothName} QR (${label.boothCode})`);
  document.setCreator('디지텍 바자회 서버');
  document.setProducer('디지텍 바자회 서버');

  return Buffer.from(await document.save());
}
