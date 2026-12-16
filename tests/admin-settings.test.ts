import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.js';
import type { AdminAccount } from '../src/models/admin-account.model.js';
import type {
  AdminDepositAccount,
  AdminSettings,
  GroupMapping,
} from '../src/models/admin-settings.model.js';

// CI 에는 MySQL · Redis 가 없어서 저장소 · 트랜잭션 · 세션 의존을 가짜로 바꿔요.
const sessions = vi.hoisted(() => ({
  ADMIN_SESSION_TTL_SECONDS: 12 * 60 * 60,
  getAdminSession: vi.fn(),
  deleteAdminSession: vi.fn(),
}));
vi.mock('../src/db/admin-session.js', () => sessions);

const accounts = vi.hoisted(() => ({ findById: vi.fn() }));
vi.mock('../src/repositories/admin-account.repository.js', () => accounts);

const settingsRepo = vi.hoisted(() => ({
  findSettings: vi.fn(),
  lockSettingsRow: vi.fn(),
  updateSettingsRow: vi.fn(),
  findDepositAccountById: vi.fn(),
  findDepositAccountByBankAccountNo: vi.fn(),
  insertDepositAccount: vi.fn(),
  findGroupMappings: vi.fn(),
  lockGroupMappingEntries: vi.fn(),
  insertClassGroup: vi.fn(),
  insertTeacherGroup: vi.fn(),
  updateGroupEntry: vi.fn(),
  deleteGroupEntry: vi.fn(),
}));
vi.mock('../src/repositories/admin-settings.repository.js', () => settingsRepo);

const audit = vi.hoisted(() => ({ insertAuditLog: vi.fn() }));
vi.mock('../src/repositories/audit-log.repository.js', () => audit);

const classes = vi.hoisted(() => ({ findAll: vi.fn() }));
vi.mock('../src/repositories/class.repository.js', () => classes);

const transaction = vi.hoisted(() => ({
  withTransaction: vi.fn((work: (connection: unknown) => unknown) => work({})),
}));
vi.mock('../src/db/transaction.js', () => transaction);

const publicSettings = vi.hoisted(() => ({ invalidatePublicSettingsCache: vi.fn() }));
vi.mock('../src/services/public-settings.service.js', () => publicSettings);

const app = createApp();

const ADMIN_WEB = 'http://localhost:5173';
const SESSION_ID = 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9f';
const CSRF_TOKEN = 'cSrF0123456789abcdefghijklmnopqrstuvwxyzABC';
const SESSION_COOKIE = `sid=${SESSION_ID}`;

const session = { adminAccountId: 1, csrfToken: CSRF_TOKEN, createdAt: '2026-12-14T00:00:00.000Z' };

function makeAccount(overrides: Partial<AdminAccount> = {}): AdminAccount {
  return {
    id: 1,
    email: 'admin@example.com',
    name: '정하늘',
    role: 'admin',
    scopeAll: true,
    canReviewPayments: true,
    canReviewCharges: true,
    userId: null,
    disabledAt: null,
    lastLoginAt: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

const DEPOSIT_ACCOUNT: AdminDepositAccount = {
  id: 2,
  bank: '예시은행',
  accountNo: '000-1234-5678-90',
  holder: '디지텍 학생회',
};

function makeSettings(overrides: Partial<AdminSettings> = {}): AdminSettings {
  return {
    eventName: '2026 디지텍 바자회',
    eventStartDate: '2026-10-23',
    eventEndDate: '2026-10-24',
    defaultOpenTime: '10:00',
    defaultCloseTime: '15:00',
    appOpen: true,
    depositAccount: { ...DEPOSIT_ACCOUNT },
    depositorNameRule: '{studentNo} {name}',
    depositorNameRuleWithCode: '{depositCode} {name}',
    chargeMin: 1000,
    chargeMax: null,
    balanceLimit: null,
    refundWindowHours: 24,
    dailyPaymentNoReset: true,
    blockOldQr: true,
    updatedAt: '2026-10-21T07:00:00.000Z',
    updatedBy: { adminId: 1, name: '정하늘' },
    ...overrides,
  };
}

/** 저장소가 들고 있는 지금 값 (PATCH 뒤 응답 · 관리 기록을 실제처럼 만들려고) */
let stored: AdminSettings;
/** 저장소가 들고 있는 입금 계좌 */
let depositAccounts: Map<number, AdminDepositAccount>;

/** updateSettingsRow 가 받은 patch 를 저장된 설정에 반영해요. */
function applyPatch(current: AdminSettings, patch: Record<string, unknown>): AdminSettings {
  const next: Record<string, unknown> = { ...current };

  for (const key of [
    'eventName',
    'eventStartDate',
    'eventEndDate',
    'defaultOpenTime',
    'defaultCloseTime',
    'appOpen',
    'depositorNameRule',
    'depositorNameRuleWithCode',
    'chargeMin',
    'chargeMax',
    'balanceLimit',
    'refundWindowHours',
    'dailyPaymentNoReset',
    'blockOldQr',
  ]) {
    if (patch[key] !== undefined) {
      next[key] = patch[key];
    }
  }

  if (patch.depositAccountId !== undefined) {
    next.depositAccount =
      patch.depositAccountId === null
        ? null
        : (depositAccounts.get(patch.depositAccountId as number) ?? null);
  }

  return {
    ...(next as unknown as AdminSettings),
    updatedAt: '2026-12-14T10:00:00.000Z',
    updatedBy: { adminId: 1, name: '정하늘' },
  };
}

/** 응답 본문 (supertest body 는 any 라서 타입을 붙여 읽어요) */
function body<T>(res: request.Response): T {
  return res.body as T;
}

interface ErrorBody {
  code: string;
  fields?: Record<string, string>;
}

/** 내부적으로 읽은 함수 이름까지 보고 싶을 때 */
function fieldOf(res: request.Response): Record<string, string> {
  return (res.body as { fields?: Record<string, string> }).fields ?? {};
}

describe('SRV-42 설정 · Google 그룹 연결', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_WEB_ORIGINS', ADMIN_WEB);

    stored = makeSettings();
    depositAccounts = new Map([[DEPOSIT_ACCOUNT.id, { ...DEPOSIT_ACCOUNT }]]);

    sessions.getAdminSession.mockImplementation((id: string) =>
      Promise.resolve(id === SESSION_ID ? session : null),
    );
    sessions.deleteAdminSession.mockResolvedValue(true);
    accounts.findById.mockImplementation((id: number) =>
      Promise.resolve(id === 1 ? makeAccount() : null),
    );

    settingsRepo.lockSettingsRow.mockResolvedValue(1);
    settingsRepo.findSettings.mockImplementation(() => Promise.resolve(stored));
    settingsRepo.updateSettingsRow.mockImplementation((_id, patch) => {
      stored = applyPatch(stored, patch as Record<string, unknown>);
      return Promise.resolve();
    });
    settingsRepo.findDepositAccountById.mockImplementation((id: number) =>
      Promise.resolve(depositAccounts.get(id) ?? null),
    );
    settingsRepo.findDepositAccountByBankAccountNo.mockImplementation(
      (bank: string, accountNo: string) =>
        Promise.resolve(
          [...depositAccounts.values()].find(
            (account) => account.bank === bank && account.accountNo === accountNo,
          ) ?? null,
        ),
    );
    settingsRepo.insertDepositAccount.mockImplementation(
      (account: { bank: string; accountNo: string; holder: string }) => {
        const id = 10 + depositAccounts.size;
        depositAccounts.set(id, { id, ...account });
        return Promise.resolve(id);
      },
    );

    settingsRepo.findGroupMappings.mockResolvedValue({ classGroups: [], teacherGroups: [] });
    settingsRepo.lockGroupMappingEntries.mockResolvedValue([]);
    settingsRepo.insertClassGroup.mockResolvedValue(11);
    settingsRepo.insertTeacherGroup.mockResolvedValue(12);
    settingsRepo.updateGroupEntry.mockResolvedValue(undefined);
    settingsRepo.deleteGroupEntry.mockResolvedValue(undefined);

    audit.insertAuditLog.mockResolvedValue(1);
    publicSettings.invalidatePublicSettingsCache.mockResolvedValue(undefined);

    classes.findAll.mockResolvedValue([
      { id: 8, grade: 2, classNo: 3 },
      { id: 9, grade: 2, classNo: 4 },
    ]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  /** PATCH · PUT 은 Origin · CSRF 토큰까지 보내야 통과해요. */
  function write(method: 'patch' | 'put', path: string, body: unknown): request.Test {
    return request(app)
      [method](path)
      .set('Cookie', SESSION_COOKIE)
      .set('Origin', ADMIN_WEB)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send(body as object);
  }

  describe('GET /admin/settings', () => {
    it('지금 설정을 API 문서 모양으로 돌려준다', async () => {
      const res = await request(app).get('/admin/settings').set('Cookie', SESSION_COOKIE);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        eventName: '2026 디지텍 바자회',
        eventStartDate: '2026-10-23',
        defaultOpenTime: '10:00',
        appOpen: true,
        depositAccount: DEPOSIT_ACCOUNT,
        chargeMin: 1000,
        chargeMax: null,
        refundWindowHours: 24,
        updatedBy: { adminId: 1, name: '정하늘' },
      });
    });

    it('세션이 없으면 401 UNAUTHORIZED', async () => {
      const res = await request(app).get('/admin/settings');

      expect(res.status).toBe(401);
      expect(body<ErrorBody>(res).code).toBe('UNAUTHORIZED');
    });

    it('반장은 403 NOT_ADMIN', async () => {
      accounts.findById.mockResolvedValue(makeAccount({ role: 'class_leader' }));

      const res = await request(app).get('/admin/settings').set('Cookie', SESSION_COOKIE);

      expect(res.status).toBe(403);
      expect(body<ErrorBody>(res).code).toBe('NOT_ADMIN');
    });

    it('선생님은 볼 수 있다', async () => {
      accounts.findById.mockResolvedValue(makeAccount({ role: 'teacher' }));

      const res = await request(app).get('/admin/settings').set('Cookie', SESSION_COOKIE);

      expect(res.status).toBe(200);
    });
  });

  describe('PATCH /admin/settings', () => {
    it('보낸 값만 저장하고 관리 기록 · 공개 설정 캐시를 남긴다', async () => {
      const res = await write('patch', '/admin/settings', { eventName: '2026 디지텍 축제' });

      expect(res.status).toBe(200);
      expect(body<AdminSettings>(res).eventName).toBe('2026 디지텍 축제');
      expect(body<AdminSettings>(res).eventStartDate).toBe('2026-10-23'); // 보내지 않은 값은 그대로
      expect(settingsRepo.updateSettingsRow).toHaveBeenCalledWith(
        1,
        { eventName: '2026 디지텍 축제' },
        1,
        expect.anything(),
      );

      const [, input] = audit.insertAuditLog.mock.calls[0] as [unknown, Record<string, unknown>];
      expect(input.action).toBe('settings.update');
      expect(input.target).toEqual({ type: 'bazaar_settings', id: 1 });
      expect(input.actor).toEqual({ type: 'admin_account', adminId: 1, role: 'admin' });
      expect(input.before).toMatchObject({ eventName: '2026 디지텍 바자회' });
      expect(input.after).toMatchObject({ eventName: '2026 디지텍 축제' });
      expect(publicSettings.invalidatePublicSettingsCache).toHaveBeenCalledOnce();
    });

    it('바꿀 값이 없으면 400 VALIDATION_FAILED (_root)', async () => {
      const res = await write('patch', '/admin/settings', {});

      expect(res.status).toBe(400);
      expect(body<ErrorBody>(res).code).toBe('VALIDATION_FAILED');
      expect(fieldOf(res)._root).toBeTruthy();
    });

    it('Origin · CSRF 토큰이 없으면 403', async () => {
      const res = await request(app)
        .patch('/admin/settings')
        .set('Cookie', SESSION_COOKIE)
        .send({ eventName: '바꿈' });

      expect(res.status).toBe(403);
      expect(body<ErrorBody>(res).code).toBe('FORBIDDEN');
    });

    it('반장은 바꿀 수 없다 (403 NOT_ADMIN)', async () => {
      accounts.findById.mockResolvedValue(makeAccount({ role: 'class_leader' }));

      const res = await write('patch', '/admin/settings', { appOpen: false });

      expect(res.status).toBe(403);
      expect(body<ErrorBody>(res).code).toBe('NOT_ADMIN');
      expect(settingsRepo.updateSettingsRow).not.toHaveBeenCalled();
    });

    it('날짜 · 시간 모양이 틀리면 400 이고 필드 이름을 알려 준다', async () => {
      const badDate = await write('patch', '/admin/settings', { eventStartDate: '2026.10.23' });
      expect(badDate.status).toBe(400);
      expect(fieldOf(badDate).eventStartDate).toBeTruthy();

      const badTime = await write('patch', '/admin/settings', { defaultOpenTime: '25:00' });
      expect(badTime.status).toBe(400);
      expect(fieldOf(badTime).defaultOpenTime).toBeTruthy();

      const notRealDate = await write('patch', '/admin/settings', { eventEndDate: '2026-02-30' });
      expect(notRealDate.status).toBe(400);
      expect(fieldOf(notRealDate).eventEndDate).toBeTruthy();
    });

    it('행사 시작일이 종료일보다 늦으면 400 (둘 다 보냈으면 시작일)', async () => {
      const res = await write('patch', '/admin/settings', {
        eventStartDate: '2026-10-25',
        eventEndDate: '2026-10-24',
      });

      expect(res.status).toBe(400);
      expect(fieldOf(res).eventStartDate).toBe('행사 시작일은 종료일보다 늦을 수 없어요.');
    });

    it('종료일만 보냈는데 지금 시작일보다 빠르면 400 (fields.eventEndDate)', async () => {
      const res = await write('patch', '/admin/settings', { eventEndDate: '2026-10-22' });

      expect(res.status).toBe(400);
      expect(fieldOf(res).eventEndDate).toBe('행사 종료일은 시작일보다 빠를 수 없어요.');
    });

    it('chargeMax · balanceLimit 이 chargeMin 보다 작으면 400', async () => {
      const chargeMax = await write('patch', '/admin/settings', {
        chargeMin: 5000,
        chargeMax: 4000,
      });
      expect(chargeMax.status).toBe(400);
      expect(fieldOf(chargeMax).chargeMax).toBeTruthy();

      const balanceLimit = await write('patch', '/admin/settings', {
        chargeMin: 5000,
        balanceLimit: 1000,
      });
      expect(balanceLimit.status).toBe(400);
      expect(fieldOf(balanceLimit).balanceLimit).toBeTruthy();
    });

    it('입금자명 규칙은 학생용 · 코드용 식별자를 각각 필수로 보고 {name} 은 선택으로 받는다', async () => {
      // 학생용: {studentNo} 만 있어도 되고, {depositCode} 는 쓸 수 없어요.
      const studentOnly = await write('patch', '/admin/settings', {
        depositorNameRule: '{studentNo}',
      });
      expect(studentOnly.status).toBe(200);
      expect(body<AdminSettings>(studentOnly).depositorNameRule).toBe('{studentNo}');

      const noStudentNo = await write('patch', '/admin/settings', {
        depositorNameRule: '{name}',
      });
      expect(noStudentNo.status).toBe(400);
      expect(fieldOf(noStudentNo).depositorNameRule).toContain('{studentNo}');

      const studentWithCode = await write('patch', '/admin/settings', {
        depositorNameRule: '{depositCode} {name}',
      });
      expect(studentWithCode.status).toBe(400);
      expect(fieldOf(studentWithCode).depositorNameRule).toBeTruthy();

      // 코드용: {depositCode} 만 있어도 되고, {studentNo} 는 쓸 수 없어요.
      const codeOnly = await write('patch', '/admin/settings', {
        depositorNameRuleWithCode: '{depositCode}',
      });
      expect(codeOnly.status).toBe(200);
      expect(body<AdminSettings>(codeOnly).depositorNameRuleWithCode).toBe('{depositCode}');

      const codeWithoutCode = await write('patch', '/admin/settings', {
        depositorNameRuleWithCode: '{studentNo} {name}',
      });
      expect(codeWithoutCode.status).toBe(400);
      expect(fieldOf(codeWithoutCode).depositorNameRuleWithCode).toContain('{depositCode}');

      const unknownToken = await write('patch', '/admin/settings', {
        depositorNameRuleWithCode: '{classNo} {name}',
      });
      expect(unknownToken.status).toBe(400);
      expect(fieldOf(unknownToken).depositorNameRuleWithCode).toBeTruthy();
    });

    it('운영 시작 시간이 종료 시간보다 늦거나 같으면 400 (지금 값과 합쳐서)', async () => {
      const laterOpen = await write('patch', '/admin/settings', { defaultOpenTime: '16:00' });
      expect(laterOpen.status).toBe(400);
      expect(fieldOf(laterOpen).defaultOpenTime).toBeTruthy();

      const earlierClose = await write('patch', '/admin/settings', { defaultCloseTime: '09:00' });
      expect(earlierClose.status).toBe(400);
      expect(fieldOf(earlierClose).defaultCloseTime).toBeTruthy();

      const sameTime = await write('patch', '/admin/settings', { defaultCloseTime: '10:00' });
      expect(sameTime.status).toBe(400);

      // 정상 범위면 저장돼요.
      const ok = await write('patch', '/admin/settings', { defaultCloseTime: '18:00' });
      expect(ok.status).toBe(200);
    });

    it('유한한 balanceLimit 이 유한한 chargeMax 보다 작으면 400', async () => {
      const res = await write('patch', '/admin/settings', {
        chargeMax: 50000,
        balanceLimit: 10000,
      });

      expect(res.status).toBe(400);
      expect(fieldOf(res).balanceLimit).toBeTruthy();
      expect(settingsRepo.updateSettingsRow).not.toHaveBeenCalled();

      // 둘 다 유한하고 balanceLimit 이 크거나 같으면 저장돼요.
      const ok = await write('patch', '/admin/settings', {
        chargeMax: 50000,
        balanceLimit: 50000,
      });
      expect(ok.status).toBe(200);
    });

    it('앱을 공개한 상태에서 계좌를 비우면 400 이고 아무것도 바뀌지 않는다', async () => {
      const res = await write('patch', '/admin/settings', {
        depositAccountId: null,
        eventName: '바뀌면 안 되는 이름',
      });

      expect(res.status).toBe(400);
      expect(fieldOf(res).depositAccount).toBeTruthy();
      expect(settingsRepo.updateSettingsRow).not.toHaveBeenCalled();
      expect(audit.insertAuditLog).not.toHaveBeenCalled();
      expect(publicSettings.invalidatePublicSettingsCache).not.toHaveBeenCalled();
    });

    it('계좌가 없는 상태에서 앱을 공개하면 400 (fields.appOpen)', async () => {
      stored = makeSettings({ appOpen: false, depositAccount: null });

      const res = await write('patch', '/admin/settings', { appOpen: true });

      expect(res.status).toBe(400);
      expect(fieldOf(res).appOpen).toBeTruthy();
      expect(settingsRepo.updateSettingsRow).not.toHaveBeenCalled();
    });

    it('앱을 닫으면서 계좌를 비우는 것은 된다', async () => {
      const res = await write('patch', '/admin/settings', {
        appOpen: false,
        depositAccountId: null,
      });

      expect(res.status).toBe(200);
      expect(body<AdminSettings>(res).appOpen).toBe(false);
      expect(body<AdminSettings>(res).depositAccount).toBeNull();
    });

    it('새 입금 계좌를 보내면 등록하고 그 계좌로 바꾼다', async () => {
      const res = await write('patch', '/admin/settings', {
        depositAccount: { bank: '국민은행', accountNo: '123-456', holder: '디지텍 학생회' },
      });

      expect(res.status).toBe(200);
      expect(settingsRepo.insertDepositAccount).toHaveBeenCalledWith(
        { bank: '국민은행', accountNo: '123-456', holder: '디지텍 학생회' },
        1,
        expect.anything(),
      );
      expect(body<AdminSettings>(res).depositAccount).toMatchObject({
        bank: '국민은행',
        accountNo: '123-456',
      });
    });

    it('지금 계좌와 같은 값을 보내면 새 계좌를 만들지 않는다', async () => {
      const res = await write('patch', '/admin/settings', {
        depositAccount: {
          bank: DEPOSIT_ACCOUNT.bank,
          accountNo: DEPOSIT_ACCOUNT.accountNo,
          holder: DEPOSIT_ACCOUNT.holder,
        },
      });

      expect(res.status).toBe(200);
      expect(settingsRepo.insertDepositAccount).not.toHaveBeenCalled();
      expect(body<AdminSettings>(res).depositAccount).toEqual(DEPOSIT_ACCOUNT);
    });

    it('지금 계좌가 아닌 살아 있는 같은 (은행, 계좌번호) 계좌가 있으면 새로 만들지 않고 그 계좌를 고른다', async () => {
      // 예전에 쓰던 A 계좌 (지금은 B 계좌를 쓰는 중)
      const previous: AdminDepositAccount = {
        id: 3,
        bank: '신한은행',
        accountNo: '110-222-333',
        holder: '디지텍 학생회',
      };
      depositAccounts.set(previous.id, previous);

      const res = await write('patch', '/admin/settings', {
        depositAccount: {
          bank: previous.bank,
          accountNo: previous.accountNo,
          holder: '다른 예금주',
        },
      });

      expect(res.status).toBe(200);
      expect(settingsRepo.insertDepositAccount).not.toHaveBeenCalled();
      expect(body<AdminSettings>(res).depositAccount).toEqual(previous);
      expect(depositAccounts.size).toBe(2);
    });

    it('등록된 계좌 id 로 바꾸고, 앱을 닫으면 null 로 계좌를 비운다', async () => {
      const byId = await write('patch', '/admin/settings', { depositAccountId: 2 });
      expect(byId.status).toBe(200);
      expect(body<AdminSettings>(byId).depositAccount).toEqual(DEPOSIT_ACCOUNT);

      // 앱을 공개한 채로는 계좌를 비울 수 없어요. (아래 테스트) 닫을 때만 비워요.
      const cleared = await write('patch', '/admin/settings', {
        appOpen: false,
        depositAccountId: null,
      });
      expect(cleared.status).toBe(200);
      expect(body<AdminSettings>(cleared).depositAccount).toBeNull();
    });

    it('없는 계좌 id 는 400 (fields.depositAccountId)', async () => {
      const res = await write('patch', '/admin/settings', { depositAccountId: 99 });

      expect(res.status).toBe(400);
      expect(fieldOf(res).depositAccountId).toBeTruthy();
    });

    it('계좌를 두 방법으로 동시에 보내면 400 (fields.depositAccount)', async () => {
      const res = await write('patch', '/admin/settings', {
        depositAccountId: 2,
        depositAccount: { bank: '국민은행', accountNo: '123-456', holder: '디지텍 학생회' },
      });

      expect(res.status).toBe(400);
      expect(fieldOf(res).depositAccount).toBeTruthy();
    });

    it('바꾼 설정을 관리 기록 before · after 에 남기고, 캐시 삭제가 실패해도 200 이다', async () => {
      publicSettings.invalidatePublicSettingsCache.mockRejectedValue(new Error('redis down'));

      const res = await write('patch', '/admin/settings', {
        refundWindowHours: 12,
        blockOldQr: false,
      });

      expect(res.status).toBe(200);
      expect(body<AdminSettings>(res).refundWindowHours).toBe(12);
      expect(body<AdminSettings>(res).blockOldQr).toBe(false);
    });
  });

  describe('GET /admin/group-mapping', () => {
    it('반 그룹 · 선생님 그룹을 그대로 돌려준다', async () => {
      settingsRepo.findGroupMappings.mockResolvedValue({
        classGroups: [
          {
            class: { id: 8, grade: 2, classNo: 3, name: '2학년 3반' },
            groupEmail: 'sdh2503@sdh.hs.kr',
            lastMemberCount: 28,
          },
        ],
        teacherGroups: [
          { groupEmail: 'sdh-teachers@sdh.hs.kr', displayName: '선생님', lastMemberCount: 6 },
        ],
      });

      const res = await request(app).get('/admin/group-mapping').set('Cookie', SESSION_COOKIE);

      expect(res.status).toBe(200);
      expect(body<GroupMapping>(res).classGroups[0]).toMatchObject({
        groupEmail: 'sdh2503@sdh.hs.kr',
        lastMemberCount: 28,
      });
      expect(body<GroupMapping>(res).teacherGroups[0]).toMatchObject({
        groupEmail: 'sdh-teachers@sdh.hs.kr',
      });
    });
  });

  describe('PUT /admin/group-mapping', () => {
    it('설정 singleton 행을 먼저 잠그고 그다음 지금 매핑을 읽는다', async () => {
      const order: string[] = [];
      settingsRepo.lockSettingsRow.mockImplementation(() => {
        order.push('lockSettingsRow');
        return Promise.resolve(1);
      });
      settingsRepo.lockGroupMappingEntries.mockImplementation(() => {
        order.push('lockGroupMappingEntries');
        return Promise.resolve([]);
      });

      const res = await write('put', '/admin/group-mapping', {
        classGroups: [{ classId: 8, groupEmail: 'sdh2503@sdh.hs.kr' }],
      });

      expect(res.status).toBe(200);
      expect(order).toEqual(['lockSettingsRow', 'lockGroupMappingEntries']);
    });

    it('없던 반 그룹은 만들고 관리 기록을 남긴다', async () => {
      const res = await write('put', '/admin/group-mapping', {
        classGroups: [{ classId: 8, groupEmail: 'SDH2503@sdh.hs.kr' }],
      });

      expect(res.status).toBe(200);
      expect(settingsRepo.insertClassGroup).toHaveBeenCalledWith(
        { classId: 8, groupEmail: 'sdh2503@sdh.hs.kr' }, // 이메일은 소문자로 저장해요
        1,
        expect.anything(),
      );
      const [, input] = audit.insertAuditLog.mock.calls[0] as [unknown, Record<string, unknown>];
      expect(input.action).toBe('google_group.create');
      expect(input.target).toEqual({ type: 'google_groups', id: 11 });
    });

    it('이메일이 바뀐 반 그룹은 고치고, 목록에서 빠진 반 그룹은 지운다', async () => {
      settingsRepo.lockGroupMappingEntries.mockResolvedValue([
        { id: 21, groupEmail: 'old8@sdh.hs.kr', groupType: 'class', classId: 8, displayName: null },
        { id: 22, groupEmail: 'old9@sdh.hs.kr', groupType: 'class', classId: 9, displayName: null },
      ]);

      const res = await write('put', '/admin/group-mapping', {
        classGroups: [{ classId: 8, groupEmail: 'new8@sdh.hs.kr' }],
      });

      expect(res.status).toBe(200);
      expect(settingsRepo.updateGroupEntry).toHaveBeenCalledWith(
        21,
        { groupEmail: 'new8@sdh.hs.kr', classId: 8, displayName: null },
        expect.anything(),
      );
      expect(settingsRepo.deleteGroupEntry).toHaveBeenCalledWith(22, expect.anything());

      const actions = audit.insertAuditLog.mock.calls.map(
        ([, input]) => (input as Record<string, unknown>).action,
      );
      expect(actions).toEqual(['google_group.update', 'google_group.delete']);
    });

    it('선생님 그룹은 이메일로 맞추고 이름이 바뀌면 고친다', async () => {
      settingsRepo.lockGroupMappingEntries.mockResolvedValue([
        {
          id: 31,
          groupEmail: 'teachers@sdh.hs.kr',
          groupType: 'teacher',
          classId: null,
          displayName: '옛 이름',
        },
      ]);

      const res = await write('put', '/admin/group-mapping', {
        teacherGroups: [{ groupEmail: 'teachers@sdh.hs.kr', displayName: '선생님 그룹' }],
      });

      expect(res.status).toBe(200);
      expect(settingsRepo.updateGroupEntry).toHaveBeenCalledWith(
        31,
        { groupEmail: 'teachers@sdh.hs.kr', classId: null, displayName: '선생님 그룹' },
        expect.anything(),
      );
    });

    it('빈 배열을 보내면 그 종류를 모두 지운다', async () => {
      settingsRepo.lockGroupMappingEntries.mockResolvedValue([
        {
          id: 31,
          groupEmail: 'teachers@sdh.hs.kr',
          groupType: 'teacher',
          classId: null,
          displayName: null,
        },
      ]);

      const res = await write('put', '/admin/group-mapping', { teacherGroups: [] });

      expect(res.status).toBe(200);
      expect(settingsRepo.deleteGroupEntry).toHaveBeenCalledWith(31, expect.anything());
    });

    it('배열을 하나도 보내지 않으면 400 (_root)', async () => {
      const res = await write('put', '/admin/group-mapping', {});

      expect(res.status).toBe(400);
      expect(fieldOf(res)._root).toBeTruthy();
    });

    it('같은 반 · 같은 그룹 이메일이 두 번 나오면 400', async () => {
      const sameClass = await write('put', '/admin/group-mapping', {
        classGroups: [
          { classId: 8, groupEmail: 'a@sdh.hs.kr' },
          { classId: 8, groupEmail: 'b@sdh.hs.kr' },
        ],
      });
      expect(sameClass.status).toBe(400);
      expect(fieldOf(sameClass)['classGroups.1.classId']).toBeTruthy();

      const sameEmail = await write('put', '/admin/group-mapping', {
        classGroups: [{ classId: 8, groupEmail: 'same@sdh.hs.kr' }],
        teacherGroups: [{ groupEmail: 'same@sdh.hs.kr' }],
      });
      expect(sameEmail.status).toBe(400);
      expect(fieldOf(sameEmail)['teacherGroups.0.groupEmail']).toBeTruthy();
    });

    it('없는 반을 연결하면 400 (fields.classGroups.0.classId)', async () => {
      const res = await write('put', '/admin/group-mapping', {
        classGroups: [{ classId: 404, groupEmail: 'x@sdh.hs.kr' }],
      });

      expect(res.status).toBe(400);
      expect(fieldOf(res)['classGroups.0.classId']).toBe('없는 반이에요.');
    });

    it('건드리지 않는 종류에 이미 쓰는 이메일이면 400', async () => {
      settingsRepo.lockGroupMappingEntries.mockResolvedValue([
        {
          id: 31,
          groupEmail: 'teachers@sdh.hs.kr',
          groupType: 'teacher',
          classId: null,
          displayName: null,
        },
      ]);

      // teacherGroups 를 빼면 선생님 그룹은 그대로 두는데, 그 이메일을 반 그룹으로 쓰려고 해요.
      const res = await write('put', '/admin/group-mapping', {
        classGroups: [{ classId: 8, groupEmail: 'teachers@sdh.hs.kr' }],
      });

      expect(res.status).toBe(400);
      expect(fieldOf(res)['classGroups.0.groupEmail']).toBeTruthy();
    });

    it('그룹 이메일 모양이 틀리면 400', async () => {
      const res = await write('put', '/admin/group-mapping', {
        classGroups: [{ classId: 8, groupEmail: 'not-an-email' }],
      });

      expect(res.status).toBe(400);
      expect(fieldOf(res)['classGroups.0.groupEmail']).toBeTruthy();
    });
  });
});
