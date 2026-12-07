import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { readUploadedCsv } from '../src/services/csv.service.js';
import { HttpError } from '../src/utils/http-error.js';

const COLUMNS = ['입금일시', '입금자명', '금액'];
const CSV =
  '입금일시,입금자명,금액\n2026-11-20 10:00,2205김민수,5000\n2026-11-20 10:05,1103이서연,3000\n';

/** 함수가 던진 에러를 꺼내요. */
function errorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('에러가 나야 하는데 나지 않았어요.');
}

const read = (text: string | Buffer, maxRows?: number) =>
  readUploadedCsv(typeof text === 'string' ? Buffer.from(text) : text, {
    requiredColumns: COLUMNS,
    maxRows,
  });

describe('readUploadedCsv', () => {
  it('헤더를 열 이름으로 써서 행을 { 줄 번호, 값 } 으로 돌려준다 (헤더가 1번 줄)', () => {
    expect(read(CSV)).toEqual({
      header: COLUMNS,
      rows: [
        { line: 2, values: { 입금일시: '2026-11-20 10:00', 입금자명: '2205김민수', 금액: '5000' } },
        { line: 3, values: { 입금일시: '2026-11-20 10:05', 입금자명: '1103이서연', 금액: '3000' } },
      ],
      errors: [],
    });
  });

  it('빈 줄을 건너뛰어도 줄 번호는 파일 그대로이고, 값의 앞뒤 공백은 지운다', () => {
    const csv = read(' 입금일시 , 입금자명 ,금액\n\n a , b , 1 \n\n c , d , 2 \n');

    expect(csv.rows).toEqual([
      { line: 3, values: { 입금일시: 'a', 입금자명: 'b', 금액: '1' } },
      { line: 5, values: { 입금일시: 'c', 입금자명: 'd', 금액: '2' } },
    ]);
  });

  it('엑셀이 붙이는 BOM 이 있어도 첫 열 이름이 깨지지 않는다', () => {
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(CSV)]);

    expect(read(withBom).header).toEqual(COLUMNS);
  });

  it('열 개수가 틀린 줄은 그 줄만 줄 번호 · 이유를 모으고, 나머지 줄은 읽는다', () => {
    const csv = read('입금일시,입금자명,금액\na,b,1\nc,d\ne,f,3,추가\ng,h,4\n');

    expect(csv.rows.map((row) => row.line)).toEqual([2, 5]);
    expect(csv.errors).toEqual([
      { line: 3, message: expect.stringContaining('2개') as string },
      { line: 4, message: expect.stringContaining('4개') as string },
    ]);
  });

  it('따옴표가 닫히지 않아 파일을 읽을 수 없으면 파일 전체 400 (줄 번호 포함)', () => {
    const error = errorOf(() => read('입금일시,입금자명,금액\n"2026-11-20,김민수,5000\n'));

    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      fields: { file: expect.stringContaining('2번 줄') as string },
    });
  });

  it('필요한 열이 없으면 400 + fields.file 에 빠진 열', () => {
    const error = errorOf(() => read('입금일시,금액\n2026-11-20,5000\n'));

    expect(error).toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      fields: { file: expect.stringContaining('입금자명') as string },
    });
  });

  it('행이 없거나 너무 많으면 400', () => {
    expect(errorOf(() => read('입금일시,입금자명,금액\n'))).toMatchObject({ status: 400 });
    expect(errorOf(() => read(CSV, 1))).toMatchObject({ status: 400 });
  });

  it('UTF-8 이 아닌 파일(EUC-KR · 이미지)은 415 + fields.file', async () => {
    // "김" 을 EUC-KR(CP949)로 쓴 바이트: UTF-8 로는 읽을 수 없어요.
    const eucKr = Buffer.concat([
      Buffer.from('입금일시,입금자명,금액\n2026-11-20,'),
      Buffer.from([0xb1, 0xe8]),
      Buffer.from(',5000\n'),
    ]);
    const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#fff' } })
      .png()
      .toBuffer();

    for (const buffer of [eucKr, png]) {
      expect(errorOf(() => read(buffer))).toMatchObject({
        status: 415,
        code: 'VALIDATION_FAILED',
        fields: { file: expect.any(String) as string },
      });
    }
  });
});
