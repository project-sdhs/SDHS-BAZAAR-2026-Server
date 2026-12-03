import { SCHOOL_EMAIL_DOMAIN, isSchoolEmail } from '../config/social.js';
import type {
  AppClass,
  AppOperatingBooth,
  AppTeacherClass,
  AppUser,
} from '../models/app-user.model.js';
import type { SchoolClass } from '../models/class.model.js';
import type { User } from '../models/user.model.js';
import * as appScopeRepository from '../repositories/app-scope.repository.js';
import * as classRepository from '../repositories/class.repository.js';
import * as classTeacherRepository from '../repositories/class-teacher.repository.js';
import * as schoolMemberRepository from '../repositories/school-member.repository.js';
import { computeAppScope } from './app-scope.service.js';

/**
 * 로그인 응답(GET /users/me 와 같은 모양)에 넣을 회원 정보를 만들어요.
 *
 * 역할 · 범위(role · accountType · operatingBooths)는 SRV-08 의 computeAppScope 를 그대로 써서
 * 요청마다 계산하는 규칙과 어긋나지 않게 해요. (`/users/me` 도 이 함수를 쓰면 돼요)
 */

/** classes 테이블에는 이름 칸이 없어서 "2학년 3반" 처럼 만들어요. */
function classNameOf(grade: number, classNo: number): string {
  return `${grade}학년 ${classNo}반`;
}

function toAppClass(schoolClass: SchoolClass): AppClass {
  return {
    id: schoolClass.id,
    grade: schoolClass.grade,
    classNo: schoolClass.classNo,
    name: classNameOf(schoolClass.grade, schoolClass.classNo),
  };
}

/**
 * 학교 계정으로 로그인했는지.
 * 학교 이메일(@sdh.hs.kr)이거나 Google Workspace 소속 도메인이 학교 도메인이면 학교 계정이에요.
 * 명부에 배정됐는지(assigned)와는 별개라서, 명부 연결이 취소돼도 이 값은 그대로예요.
 */
function isSchoolAccount(user: User): boolean {
  return user.googleHostedDomain === SCHOOL_EMAIL_DOMAIN || isSchoolEmail(user.email);
}

export async function buildAppUser(user: User): Promise<AppUser> {
  const scope = await computeAppScope(user);

  const [member, schoolClass, teacherClassRows, boothNames] = await Promise.all([
    user.schoolMemberId === null
      ? Promise.resolve(null)
      : schoolMemberRepository.findById(user.schoolMemberId),
    scope.classId === null ? Promise.resolve(null) : classRepository.findById(scope.classId),
    user.schoolMemberId === null || scope.role !== 'teacher'
      ? Promise.resolve([])
      : classTeacherRepository.findTeacherClasses(user.schoolMemberId),
    scope.operatingBooths.length === 0
      ? Promise.resolve([])
      : appScopeRepository.findBoothNamesByIds(scope.operatingBooths.map((booth) => booth.boothId)),
  ]);

  const boothNameById = new Map(boothNames.map((booth) => [booth.boothId, booth.name]));
  const operatingBooths: AppOperatingBooth[] = scope.operatingBooths.flatMap(
    ({ boothId, role }) => {
      const name = boothNameById.get(boothId);
      // 부스가 그사이 삭제됐으면 이름이 없어요. 이름 없는 부스를 내보내지 않아요.
      return name === undefined ? [] : [{ boothId, name, role }];
    },
  );

  const teacherClasses: AppTeacherClass[] =
    scope.role === 'teacher'
      ? teacherClassRows.map((teacherClass) => ({
          id: teacherClass.classId,
          grade: teacherClass.grade,
          classNo: teacherClass.classNo,
          name: classNameOf(teacherClass.grade, teacherClass.classNo),
          homeroom: teacherClass.homeroom,
        }))
      : [];

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    provider: user.authProvider,
    accountType: scope.accountType,
    schoolAccount: isSchoolAccount(user),
    studentNo: member?.studentNo ?? null,
    depositCode: user.depositCode,
    class: schoolClass === null ? null : toAppClass(schoolClass),
    role: scope.role,
    teacherClasses,
    assigned: member !== null,
    verified: user.verifiedAt !== null,
    verifiedAt: user.verifiedAt,
    operatingBooths,
  };
}
