/**
 * 앱 회원의 역할 · 범위 (SRV-08). 토큰에 넣지 않고 요청마다 DB 에서 다시 계산해요.
 * 그래서 반장 · 캐셔 · 담당 반이 바뀌면 다음 요청부터 바로 반영돼요.
 */

/**
 * 계정 종류 (API 문서 GET /users/me 의 accountType)
 * - student: 학교 명부의 학생
 * - teacher: 학교 명부의 선생님
 * - visitor: 명부에 없는 회원 (방문객 · 외부 계정)
 */
export type AccountType = 'student' | 'teacher' | 'visitor';

/**
 * 회원 역할 (API 문서 GET /users/me · 반 인원 목록의 role)
 * - student: 기본 (명부에 없는 방문객도 student)
 * - cashier: 캐셔로 지정된 회원 (학생 · 방문객)
 * - class_leader: 반장 (캐셔로도 지정됐어도 class_leader 가 먼저)
 * - teacher: 선생님 (담당 반 · 반 인원만, 부스 운영은 안 해요)
 */
export type AppRole = 'student' | 'cashier' | 'class_leader' | 'teacher';

/** 부스에서 맡은 일 (API 문서 operatingBooths[].role). 부스 운영 = 반장 · 캐셔 (공통 규칙 5) */
export type BoothRole = 'class_leader' | 'cashier';

export interface OperatingBooth {
  boothId: number;
  role: BoothRole;
}

export interface AppScope {
  role: AppRole;
  accountType: AccountType;
  /** school_members.id (명부에 없으면 null) */
  schoolMemberId: number | null;
  /** 학생 · 반장의 반 (선생님 · 방문객은 null) */
  classId: number | null;
  /** 선생님이 담당하는 반 */
  teacherClassIds: number[];
  /** 운영할 수 있는 부스와 그 부스에서의 역할 (부스당 하나, 반장 > 캐셔 순) */
  operatingBooths: OperatingBooth[];
}
