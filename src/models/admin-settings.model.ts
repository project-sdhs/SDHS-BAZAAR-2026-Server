import { z } from 'zod';

/**
 * SRV-42: 백오피스 설정 — 바자회 설정 · Google 그룹 연결
 *
 * - GET   /admin/settings       : 지금 설정 (관리자만 보는 값까지)
 * - PATCH /admin/settings       : 바꿀 값만 보내면 저장하고 바뀐 설정을 돌려줘요
 * - GET   /admin/group-mapping  : 반 · 선생님 Google 그룹 연결
 * - PUT   /admin/group-mapping  : 그룹 연결을 한 번에 바꿔요
 *
 * 응답 필드 이름은 API 문서 「설정」 그대로예요. 앱에 공개하는 값은 SRV-20 의
 * `GET /settings/public` 이 따로 내려주고, 여기에는 관리자만 보는 한도 · QR 정책 · 수정자까지 담아요.
 */

/** 지금 쓰는 입금 계좌 (GET /admin/settings 의 depositAccount) */
export interface AdminDepositAccount {
  id: number;
  bank: string;
  accountNo: string;
  holder: string;
}

/** 마지막으로 저장한 관리자 (updatedBy) */
export interface AdminSettingsUpdatedBy {
  adminId: number;
  /** 관리자 계정 이름. 이름이 비어 있는 계정은 이메일을 써요. (AdminRef.name 은 문자열) */
  name: string;
}

/** GET · PATCH /admin/settings 의 응답 */
export interface AdminSettings {
  eventName: string;
  /** 행사 시작일 (YYYY-MM-DD, 한국 날짜) */
  eventStartDate: string;
  /** 행사 마지막 날 (YYYY-MM-DD, 한국 날짜) */
  eventEndDate: string;
  /** 기본 운영 시작 시간 (HH:mm) */
  defaultOpenTime: string;
  /** 기본 운영 종료 시간 (HH:mm) */
  defaultCloseTime: string;
  appOpen: boolean;
  /** 지금 쓰는 입금 계좌. 등록된 계좌가 없으면 null */
  depositAccount: AdminDepositAccount | null;
  depositorNameRule: string;
  depositorNameRuleWithCode: string;
  /** 한 번에 충전할 수 있는 최소 금액 */
  chargeMin: number;
  /** 한 번에 충전할 수 있는 최대 금액. 제한이 없으면 null */
  chargeMax: number | null;
  /** 잔액 + 확인 중인 충전의 상한. 제한이 없으면 null */
  balanceLimit: number | null;
  /** 결제를 취소 · 환불할 수 있는 시간 (시간 단위) */
  refundWindowHours: number;
  /** 결제 번호를 날짜가 바뀌어도 이어서 매길지 (true 면 부스별로 계속 이어져요) */
  dailyPaymentNoReset: boolean;
  /** QR 을 다시 발급하면 이전 QR 을 막을지 */
  blockOldQr: boolean;
  /** 마지막으로 저장한 시각 (ISO 8601) */
  updatedAt: string;
  /** 마지막으로 저장한 관리자. 한 번도 저장하지 않았으면 null */
  updatedBy: AdminSettingsUpdatedBy | null;
}

// ── 요청 검증 ─────────────────────────────────────────────────────────────

/** 바자회 설정 칸 길이 (migrations/025_create_bazaar_settings.sql) */
export const EVENT_NAME_MAX_LENGTH = 40;
export const DEPOSITOR_NAME_RULE_MAX_LENGTH = 40;
/** 입금 계좌 칸 길이 (migrations/024_create_deposit_accounts.sql) */
export const DEPOSIT_ACCOUNT_MAX_LENGTH = 30;
/** 결제 취소 · 환불 가능 시간의 위쪽 한도 (한 달) */
export const REFUND_WINDOW_HOURS_MAX = 720;

const MAX_AMOUNT = Number.MAX_SAFE_INTEGER;

/** YYYY-MM-DD 형식이면서 실제로 있는 날짜인지 (2026-02-30 같은 값 거르기) */
function isRealDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

const dateString = z
  .string({ error: '날짜는 YYYY-MM-DD 형식으로 보내 주세요.' })
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, '날짜는 YYYY-MM-DD 형식으로 보내 주세요.')
  .refine(isRealDate, '없는 날짜예요.');

const timeString = z
  .string({ error: '시간은 HH:mm 형식으로 보내 주세요.' })
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, '시간은 HH:mm 형식으로 보내 주세요.')
  .transform((value) => value.slice(0, 5));

/**
 * 입금자명 규칙 자리표시자
 *
 * - 학생용 규칙에는 학생을 찾는 {studentNo} 가 꼭 들어가요. (예: `{studentNo} {name}`)
 * - 코드용 규칙에는 방문객을 찾는 {depositCode} 가 꼭 들어가요. (예: `{depositCode} {name}`)
 * - {name} 은 두 규칙 모두에서 선택이에요. 은행 내역에 이름이 없어도 입금자를 찾을 수 있어야 해요.
 * - 두 규칙은 서로의 식별자를 쓰지 않아요. (학생용에 {depositCode}, 코드용에 {studentNo} 는 400)
 */
export const STUDENT_DEPOSITOR_NAME_TOKENS = ['{studentNo}', '{name}'] as const;
export const CODE_DEPOSITOR_NAME_TOKENS = ['{depositCode}', '{name}'] as const;

/** 두 규칙에 나올 수 있는 자리표시자 전부 */
export const DEPOSITOR_NAME_TOKENS = ['{studentNo}', '{depositCode}', '{name}'] as const;

/**
 * 입금자명 규칙 하나를 검사해요.
 *
 * - `allowedTokens` 에 없는 자리표시자는 쓸 수 없어요.
 * - `requiredToken` 은 규칙에 꼭 있어야 해요. (입금 매칭에 필요한 식별자)
 */
function depositorNameRule(
  requiredToken: string,
  allowedTokens: readonly string[],
  label: '학생용' | '코드용',
) {
  return z
    .string({ error: '입금자명 규칙은 문자열로 보내 주세요.' })
    .trim()
    .min(1, '입금자명 규칙을 입력해 주세요.')
    .max(DEPOSITOR_NAME_RULE_MAX_LENGTH, '입금자명 규칙이 너무 길어요.')
    .refine(
      (value) => (value.match(/\{[^}]*\}/g) ?? []).every((token) => allowedTokens.includes(token)),
      `${label} 입금자명 규칙에는 ${allowedTokens.join(' · ')} 만 쓸 수 있어요.`,
    )
    .refine(
      (value) => value.includes(requiredToken),
      `${label} 입금자명 규칙에는 ${requiredToken} 이 꼭 들어가야 해요.`,
    );
}

const depositAccountInput = z.object(
  {
    bank: z
      .string({ error: '은행 이름을 입력해 주세요.' })
      .trim()
      .min(1, '은행 이름을 입력해 주세요.')
      .max(DEPOSIT_ACCOUNT_MAX_LENGTH, '은행 이름이 너무 길어요.'),
    accountNo: z
      .string({ error: '계좌번호를 입력해 주세요.' })
      .trim()
      .min(1, '계좌번호를 입력해 주세요.')
      .max(DEPOSIT_ACCOUNT_MAX_LENGTH, '계좌번호가 너무 길어요.'),
    holder: z
      .string({ error: '예금주를 입력해 주세요.' })
      .trim()
      .min(1, '예금주를 입력해 주세요.')
      .max(DEPOSIT_ACCOUNT_MAX_LENGTH, '예금주가 너무 길어요.'),
  },
  { error: '입금 계좌는 { bank, accountNo, holder } 모양으로 보내 주세요.' },
);

/**
 * PATCH /admin/settings 본문 (API 문서에 본문 표가 없어 응답 필드에 맞춰 정했어요)
 *
 * 바꾸고 싶은 값만 보내고, 보내지 않은 값은 지금 값을 그대로 둬요.
 * 입금 계좌는 두 가지 방법 중 하나만 쓸 수 있어요.
 * - `depositAccountId`: 이미 등록된 계좌로 바꾸기 (null 이면 계좌 없음)
 * - `depositAccount`: 새 계좌를 등록하고 그 계좌로 바꾸기 (null 이면 계좌 없음)
 */
export const updateSettingsBody = z
  .object(
    {
      eventName: z
        .string({ error: '행사 이름은 문자열로 보내 주세요.' })
        .trim()
        .min(1, '행사 이름을 입력해 주세요.')
        .max(EVENT_NAME_MAX_LENGTH, '행사 이름이 너무 길어요.')
        .optional(),
      eventStartDate: dateString.optional(),
      eventEndDate: dateString.optional(),
      defaultOpenTime: timeString.optional(),
      defaultCloseTime: timeString.optional(),
      appOpen: z.boolean({ error: 'appOpen 은 true · false 로 보내 주세요.' }).optional(),
      depositAccountId: z
        .number({ error: 'depositAccountId 는 숫자로 보내 주세요.' })
        .int('depositAccountId 는 정수로 보내 주세요.')
        .positive('depositAccountId 는 1 이상이어야 해요.')
        .nullable()
        .optional(),
      depositAccount: depositAccountInput.nullable().optional(),
      depositorNameRule: depositorNameRule(
        '{studentNo}',
        STUDENT_DEPOSITOR_NAME_TOKENS,
        '학생용',
      ).optional(),
      depositorNameRuleWithCode: depositorNameRule(
        '{depositCode}',
        CODE_DEPOSITOR_NAME_TOKENS,
        '코드용',
      ).optional(),
      chargeMin: z
        .number({ error: 'chargeMin 은 숫자로 보내 주세요.' })
        .int('chargeMin 은 정수로 보내 주세요.')
        .min(1, 'chargeMin 은 1 이상이어야 해요.')
        .max(MAX_AMOUNT, 'chargeMin 이 너무 커요.')
        .optional(),
      chargeMax: z
        .number({ error: 'chargeMax 는 숫자로 보내 주세요.' })
        .int('chargeMax 는 정수로 보내 주세요.')
        .min(1, 'chargeMax 는 1 이상이어야 해요.')
        .max(MAX_AMOUNT, 'chargeMax 가 너무 커요.')
        .nullable()
        .optional(),
      balanceLimit: z
        .number({ error: 'balanceLimit 은 숫자로 보내 주세요.' })
        .int('balanceLimit 은 정수로 보내 주세요.')
        .min(0, 'balanceLimit 은 0 이상이어야 해요.')
        .max(MAX_AMOUNT, 'balanceLimit 이 너무 커요.')
        .nullable()
        .optional(),
      refundWindowHours: z
        .number({ error: 'refundWindowHours 는 숫자로 보내 주세요.' })
        .int('refundWindowHours 는 정수로 보내 주세요.')
        .min(0, 'refundWindowHours 는 0 이상이어야 해요.')
        .max(REFUND_WINDOW_HOURS_MAX, 'refundWindowHours 는 720시간(한 달)을 넘을 수 없어요.')
        .optional(),
      dailyPaymentNoReset: z
        .boolean({ error: 'dailyPaymentNoReset 은 true · false 로 보내 주세요.' })
        .optional(),
      blockOldQr: z.boolean({ error: 'blockOldQr 은 true · false 로 보내 주세요.' }).optional(),
    },
    { error: '요청 본문은 JSON 객체로 보내 주세요.' },
  )
  .refine((body) => Object.keys(body).length > 0, {
    error: '바꿀 값을 하나 이상 보내 주세요.',
    path: [],
  })
  .refine((body) => !(body.depositAccountId !== undefined && body.depositAccount !== undefined), {
    error: '입금 계좌는 depositAccountId 와 depositAccount 중 하나만 보내 주세요.',
    path: ['depositAccount'],
  });

/** PATCH /admin/settings 본문 타입 */
export type UpdateSettingsBody = z.output<typeof updateSettingsBody>;

// ── Google 그룹 연결 ───────────────────────────────────────────────────────

/** 그룹과 연결된 학교 명부 인원 수를 셀 때 쓰는 이름 */
export interface GroupMappingClassGroup {
  /** 그룹이 연결된 반 */
  class: { id: number; grade: number; classNo: number; name: string };
  groupEmail: string;
  /** 그 그룹으로 연결된 학교 명부 인원 (마지막 동기화 결과) */
  lastMemberCount: number;
}

export interface GroupMappingTeacherGroup {
  groupEmail: string;
  /** 백오피스에 보여 줄 그룹 이름 */
  displayName: string | null;
  lastMemberCount: number;
}

/** GET · PUT /admin/group-mapping 의 응답 */
export interface GroupMapping {
  classGroups: GroupMappingClassGroup[];
  teacherGroups: GroupMappingTeacherGroup[];
}

const classGroupInput = z.object(
  {
    classId: z
      .number({ error: 'classId 는 숫자로 보내 주세요.' })
      .int('classId 는 정수로 보내 주세요.')
      .positive('classId 는 1 이상이어야 해요.'),
    groupEmail: z
      .string({ error: '그룹 이메일을 입력해 주세요.' })
      .trim()
      .toLowerCase()
      .max(254, '그룹 이메일이 너무 길어요.')
      .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, '그룹 이메일 주소를 확인해 주세요.'),
  },
  { error: '반 그룹은 { classId, groupEmail } 모양으로 보내 주세요.' },
);

const teacherGroupInput = z.object(
  {
    groupEmail: z
      .string({ error: '그룹 이메일을 입력해 주세요.' })
      .trim()
      .toLowerCase()
      .max(254, '그룹 이메일이 너무 길어요.')
      .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, '그룹 이메일 주소를 확인해 주세요.'),
    displayName: z
      .string({ error: '그룹 이름은 문자열로 보내 주세요.' })
      .trim()
      .min(1, '그룹 이름을 입력해 주세요.')
      .max(100, '그룹 이름이 너무 길어요.')
      .nullable()
      .optional(),
  },
  { error: '선생님 그룹은 { groupEmail, displayName } 모양으로 보내 주세요.' },
);

/**
 * PUT /admin/group-mapping 본문
 *
 * 보낸 배열만 통째로 바꿔요. (배열을 빼면 그 종류는 지금 연결을 그대로 둬요)
 * - `classGroups`: 이 목록에 없는 반 그룹 연결은 지워요.
 * - `teacherGroups`: 이 목록에 없는 선생님 그룹 연결은 지워요.
 */
export const groupMappingBody = z
  .object(
    {
      classGroups: z
        .array(classGroupInput, { error: 'classGroups 는 배열로 보내 주세요.' })
        .max(200, 'classGroups 는 200개까지 보낼 수 있어요.')
        .optional(),
      teacherGroups: z
        .array(teacherGroupInput, { error: 'teacherGroups 는 배열로 보내 주세요.' })
        .max(50, 'teacherGroups 는 50개까지 보낼 수 있어요.')
        .optional(),
    },
    { error: '요청 본문은 JSON 객체로 보내 주세요.' },
  )
  .refine((body) => body.classGroups !== undefined || body.teacherGroups !== undefined, {
    error: 'classGroups 또는 teacherGroups 를 하나 이상 보내 주세요.',
    path: [],
  })
  .superRefine((body, ctx) => {
    // 같은 반 · 같은 그룹이 두 번 나오면 어느 쪽이 맞는지 정할 수 없어요.
    const classIds = new Set<number>();
    body.classGroups?.forEach((group, index) => {
      if (classIds.has(group.classId)) {
        ctx.addIssue({
          code: 'custom',
          message: '같은 반이 두 번 들어 있어요.',
          path: ['classGroups', index, 'classId'],
        });
      }
      classIds.add(group.classId);
    });

    const emails = new Set<string>();
    const addEmail = (email: string, path: (string | number)[]): void => {
      if (emails.has(email)) {
        ctx.addIssue({ code: 'custom', message: '같은 그룹 이메일이 두 번 들어 있어요.', path });
      }
      emails.add(email);
    };
    body.classGroups?.forEach((group, index) =>
      addEmail(group.groupEmail, ['classGroups', index, 'groupEmail']),
    );
    body.teacherGroups?.forEach((group, index) =>
      addEmail(group.groupEmail, ['teacherGroups', index, 'groupEmail']),
    );
  });

/** PUT /admin/group-mapping 본문 타입 */
export type GroupMappingBody = z.output<typeof groupMappingBody>;
