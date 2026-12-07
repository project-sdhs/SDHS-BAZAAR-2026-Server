import { parseCsv } from '../seed/csv.js';
import { UPLOAD_FIELD } from '../middlewares/upload-file.js';
import { BadRequestError, HttpError } from '../utils/http-error.js';

/** 한 파일에서 읽는 최대 행 수 (헤더 제외) */
export const CSV_MAX_ROWS = 5000;

/** 읽은 한 줄: 파일 안의 줄 번호(헤더가 1번)와 { 열 이름: 값 } */
export interface CsvRow {
  line: number;
  values: Record<string, string>;
}

/** 읽지 못한 줄: 줄 번호와 이유 (공통 규칙 12 "줄 오류는 줄 번호와 함께") */
export interface CsvLineError {
  line: number;
  message: string;
}

export interface UploadedCsv {
  header: string[];
  rows: CsvRow[];
  errors: CsvLineError[];
}

function notCsv(): HttpError {
  return new HttpError(415, 'VALIDATION_FAILED', 'UTF-8 CSV 파일만 올릴 수 있어요.', {
    fields: {
      [UPLOAD_FIELD]: 'UTF-8 로 저장한 CSV 파일을 올려 주세요. (엑셀 파일 · 이미지는 안 돼요)',
    },
  });
}

function badFile(message: string): BadRequestError {
  return new BadRequestError({ message, fields: { [UPLOAD_FIELD]: message } });
}

/** UTF-8 글자로 바꿔요. UTF-8 이 아니거나(엑셀 · 이미지 · 다른 인코딩) 글자 파일이 아니면 415 */
function decodeUtf8(buffer: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw notCsv();
  }
  if (text.includes('\u0000')) {
    throw notCsv();
  }
  return text;
}

/**
 * 올린 CSV(UTF-8)를 읽어요. 줄을 나누는 일은 시드 도구와 같은 parseCsv(src/seed/csv.ts)가 해요.
 * - 파일 전체 400: 따옴표가 닫히지 않음 · 필요한 열이 없음 · 행이 없음 · 행이 너무 많음
 * - 줄 문제(열 개수가 다름)는 그 줄만 errors 에 줄 번호(헤더가 1번)와 이유를 담고 나머지는 읽어요.
 * - 각 값 검사(금액이 숫자인지 등)는 쓰는 쪽에서 zod 로 하고, 실패하면 같은 모양으로 errors 에 더해요.
 *
 * @example
 * const csv = readUploadedCsv(uploadedFile(req).buffer, { requiredColumns: ['입금일시', '입금자명', '금액'] });
 * for (const row of csv.rows) { ... row.line ... row.values['금액'] ... }
 */
export function readUploadedCsv(
  buffer: Buffer,
  {
    requiredColumns,
    maxRows = CSV_MAX_ROWS,
  }: { requiredColumns: readonly string[]; maxRows?: number },
): UploadedCsv {
  const text = decodeUtf8(buffer);

  let table: ReturnType<typeof parseCsv>;
  try {
    table = parseCsv(text);
  } catch (error) {
    // 따옴표가 닫히지 않아서 어디까지가 한 줄인지 알 수 없을 때만 파일 전체를 막아요.
    throw badFile(error instanceof Error ? error.message : 'CSV 형식이 올바르지 않아요.');
  }

  const { header } = table;
  const missing = requiredColumns.filter((column) => !header.includes(column));
  if (missing.length > 0) {
    throw badFile(`1번 줄(헤더)에 필요한 열이 없어요: ${missing.join(', ')}`);
  }
  if (table.records.length === 0) {
    throw badFile('읽을 행이 없어요.');
  }
  if (table.records.length > maxRows) {
    throw badFile(`행은 ${maxRows}개까지 올릴 수 있어요.`);
  }

  const rows: CsvRow[] = [];
  const errors: CsvLineError[] = [];
  for (const { line, values } of table.records) {
    if (values.length !== header.length) {
      errors.push({
        line,
        message: `열이 ${header.length}개여야 하는데 ${values.length}개예요.`,
      });
      continue;
    }
    rows.push({
      line,
      values: Object.fromEntries(header.map((column, index) => [column, values[index]])),
    });
  }

  return { header, rows, errors };
}
