import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import express from 'express';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { errorHandler } from '../src/middlewares/error-handler.js';
import {
  CSV_MAX_BYTES,
  IMAGE_MAX_BYTES,
  uploadedFile,
  uploadSingleFile,
} from '../src/middlewares/upload-file.js';
import { IMAGE_MAX_SIDE, saveImage } from '../src/services/image.service.js';

const anyString = expect.any(String) as string;

/** 테스트용 이미지를 즉석에서 만들어요. (저장소에 이미지 파일을 넣지 않으려고) */
function makeImage(
  width: number,
  height: number,
  format: 'png' | 'jpeg' | 'gif' = 'png',
): Promise<Buffer> {
  const image = sharp({
    create: { width, height, channels: 3, background: { r: 255, g: 120, b: 0 } },
  });
  return image[format]().toBuffer();
}

describe('이미지 업로드 (uploadSingleFile + saveImage)', () => {
  let uploadDir: string;
  let app: express.Express;

  beforeAll(async () => {
    uploadDir = await mkdtemp(path.join(tmpdir(), 'upload-test-'));

    app = express();
    app.post('/image', ...uploadSingleFile(IMAGE_MAX_BYTES), async (req, res) => {
      const saved = await saveImage(uploadedFile(req).buffer, { uploadDir, folder: 'menus' });
      res.status(201).json(saved);
    });
    app.post('/csv', ...uploadSingleFile(CSV_MAX_BYTES), (req, res) => {
      res.json({ bytes: uploadedFile(req).size });
    });
    app.use(errorHandler);
  });

  afterAll(async () => {
    await rm(uploadDir, { recursive: true, force: true });
  });

  it(`큰 PNG 는 긴 변 ${IMAGE_MAX_SIDE}px 로 줄여 WEBP 로 저장한다`, async () => {
    const [width, height] = [3000, 2000];
    const expectedHeight = Math.round((IMAGE_MAX_SIDE * height) / width);

    const res = await request(app)
      .post('/image')
      .attach('file', await makeImage(width, height), 'photo.png');

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      path: expect.stringMatching(/^menus\/[0-9a-f-]{36}\.webp$/) as string,
      url: expect.stringMatching(/^\/uploads\/menus\/[0-9a-f-]{36}\.webp$/) as string,
      width: IMAGE_MAX_SIDE,
      height: expectedHeight,
      bytes: expect.any(Number) as number,
    });

    const saved = await readFile(path.join(uploadDir, (res.body as { path: string }).path));
    const meta = await sharp(saved).metadata();
    expect(meta).toMatchObject({ format: 'webp', width: IMAGE_MAX_SIDE, height: expectedHeight });
  });

  it('작은 이미지는 키우지 않고, 올릴 때마다 새 이름으로 저장한다', async () => {
    const image = await makeImage(200, 100, 'jpeg');
    const first = await request(app).post('/image').attach('file', image, 'a.jpg');
    const second = await request(app).post('/image').attach('file', image, 'a.jpg');

    expect(first.body).toMatchObject({ width: 200, height: 100 });
    expect((first.body as { path: string }).path).not.toBe((second.body as { path: string }).path);
  });

  it('휴대폰 사진의 회전 정보(EXIF)대로 세우고, 메타데이터는 지운다', async () => {
    // 가로 400 × 세로 200 으로 찍혔지만 "90도 돌려서 보라"는 정보가 붙은 사진
    const rotated = await sharp(await makeImage(400, 200, 'jpeg'))
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const res = await request(app).post('/image').attach('file', rotated, 'phone.jpg');
    expect(res.body).toMatchObject({ width: 200, height: 400 });

    const saved = await readFile(path.join(uploadDir, (res.body as { path: string }).path));
    const meta = await sharp(saved).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.orientation).toBeUndefined();
  });

  it('확장자 · Content-Type 이 아니라 내용으로 본다: PNG 를 x.txt · text/plain 으로 보내도 저장한다', async () => {
    const res = await request(app)
      .post('/image')
      .attach('file', await makeImage(20, 10), { filename: 'x.txt', contentType: 'text/plain' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ width: 20, height: 10 });
  });

  it('5MB 를 넘으면 413 VALIDATION_FAILED', async () => {
    const res = await request(app)
      .post('/image')
      .attach('file', Buffer.alloc(IMAGE_MAX_BYTES + 1), 'big.png');

    expect(res.status).toBe(413);
    expect(res.body).toEqual({
      code: 'VALIDATION_FAILED',
      message: anyString,
      fields: { file: anyString },
      requestId: anyString,
    });
  });

  it('CSV 는 2MB 를 넘으면 413 VALIDATION_FAILED', async () => {
    const big = Buffer.alloc(CSV_MAX_BYTES + 1, 'a');
    const ok = await request(app)
      .post('/csv')
      .attach('file', big.subarray(0, CSV_MAX_BYTES), 'a.csv');
    const tooBig = await request(app).post('/csv').attach('file', big, 'big.csv');

    expect(ok.status).toBe(200);
    expect(tooBig.status).toBe(413);
    expect(tooBig.body).toMatchObject({ code: 'VALIDATION_FAILED', fields: { file: anyString } });
  });

  it('sharp 는 읽지만 규칙상 안 되는 GIF · 크기가 적힌 SVG 는 415 (시그니처로 막는다)', async () => {
    const gif = await makeImage(10, 10, 'gif');
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
    );
    // 두 파일 모두 sharp 로는 읽혀요. 시그니처 확인이 없으면 저장돼 버려요.
    await expect(sharp(gif).metadata()).resolves.toMatchObject({ format: 'gif' });
    await expect(sharp(svg).metadata()).resolves.toMatchObject({ format: 'svg' });

    for (const [name, buffer] of [
      ['a.gif', gif],
      ['a.svg', svg],
    ] as const) {
      const res = await request(app).post('/image').attach('file', buffer, name);
      expect(res.status, name).toBe(415);
      expect(res.body, name).toMatchObject({
        code: 'VALIDATION_FAILED',
        fields: { file: anyString },
      });
    }
  });

  it('확장자만 이미지인 파일 · 스크립트 SVG · 깨진 이미지는 415 VALIDATION_FAILED', async () => {
    const png = await makeImage(100, 100);
    const files: [string, Buffer][] = [
      ['fake.png', Buffer.from('이건 그냥 글자예요')],
      [
        'logo.svg',
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      ],
      ['broken.png', png.subarray(0, 40)],
    ];

    for (const [name, buffer] of files) {
      const res = await request(app).post('/image').attach('file', buffer, name);
      expect(res.status, name).toBe(415);
      expect(res.body, name).toMatchObject({
        code: 'VALIDATION_FAILED',
        fields: { file: anyString },
      });
    }
  });

  it('파일이 없거나 다른 칸 이름으로 보내면 400 VALIDATION_FAILED', async () => {
    const noFile = await request(app).post('/image').field('name', '떡볶이');
    expect(noFile.status).toBe(400);
    expect(noFile.body).toMatchObject({ code: 'VALIDATION_FAILED', fields: { file: anyString } });

    const wrongField = await request(app)
      .post('/image')
      .attach('image', await makeImage(10, 10), 'a.png');
    expect(wrongField.status).toBe(400);
    expect(wrongField.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      fields: { image: anyString },
    });
  });

  it('multipart/form-data 가 아니면 415 VALIDATION_FAILED + fields.file', async () => {
    const res = await request(app).post('/image').send({ file: 'base64...' });

    expect(res.status).toBe(415);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', fields: { file: anyString } });
  });
});
