import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { withTransaction } from '../db/transaction.js';
import type { AdminAccount } from '../models/admin-account.model.js';
import { lockSettingsRow } from '../repositories/admin-settings.repository.js';
import { insertAuditLog } from '../repositories/audit-log.repository.js';
import { BadRequestError, ConflictError, NotFoundError } from '../utils/http-error.js';

type Assignment =
  | { accountType: 'student'; classId: number }
  | { accountType: 'teacher'; classId?: null | undefined };
type Change =
  | { kind: 'assignment'; value: Assignment }
  | { kind: 'remove' }
  | { kind: 'studentNo'; studentNo: string | null }
  | { kind: 'teacherClasses'; classes: { classId: number; homeroom: boolean }[] };

interface MemberRow extends RowDataPacket {
  email: string | null;
  name: string | null;
  memberId: number | null;
  memberType: 'student' | 'teacher' | null;
  classId: number | null;
  source: string | null;
  studentNo: string | null;
}
async function lockMember(db: PoolConnection, userId: number) {
  const [rows] = await db.execute<MemberRow[]>(
    `SELECT u.email,u.name,sm.id AS memberId,sm.member_type AS memberType,sm.class_id AS classId,sm.source,sm.student_no AS studentNo
  FROM users u LEFT JOIN school_members sm ON sm.id=u.school_member_id AND sm.deleted_at IS NULL
  WHERE u.id=? AND u.deleted_at IS NULL FOR UPDATE`,
    [userId],
  );
  if (!rows[0]) throw new NotFoundError();
  return rows[0];
}
async function requireClass(db: PoolConnection, id: number) {
  const [rows] = await db.execute<RowDataPacket[]>(
    'SELECT id FROM classes WHERE id=? AND deleted_at IS NULL FOR UPDATE',
    [id],
  );
  if (!rows.length) throw new NotFoundError();
}
async function clearTeacherClasses(db: PoolConnection, id: number) {
  await db.execute(
    'UPDATE class_teachers SET deleted_at=NOW(3) WHERE school_member_id=? AND deleted_at IS NULL',
    [id],
  );
}
async function assign(
  db: PoolConnection,
  adminId: number,
  userId: number,
  user: MemberRow,
  value: Assignment,
) {
  const classId = value.classId ?? null;
  if (classId !== null) await requireClass(db, classId);
  let id = user.memberId;
  if (id === null) {
    if (!user.email) throw new ConflictError({ message: '회원 이메일이 필요해요.' });
    const [matches] = await db.execute<(RowDataPacket & { id: number })[]>(
      'SELECT id FROM school_members WHERE email=? AND deleted_at IS NULL FOR UPDATE',
      [user.email],
    );
    if (matches.length > 1) throw new ConflictError();
    id = matches[0]?.id ?? null;
    if (id !== null) {
      const [owners] = await db.execute<RowDataPacket[]>(
        'SELECT id FROM users WHERE school_member_id=? AND deleted_at IS NULL FOR UPDATE',
        [id],
      );
      if (owners.length) throw new ConflictError({ message: '이미 다른 회원과 연결된 명부예요.' });
    }
  }
  if (id === null) {
    const [row] = await db.execute<ResultSetHeader>(
      `INSERT INTO school_members(email,name,member_type,class_id,source,overridden_by_admin_id,overridden_at) VALUES (?,?,?,?,'manual',?,NOW(3))`,
      [user.email, user.name, value.accountType, classId, adminId],
    );
    id = row.insertId;
  } else {
    await db.execute(
      `UPDATE school_members SET is_class_leader=IF(member_type=? AND class_id <=> ?,is_class_leader,FALSE),student_no=IF(member_type=? AND class_id <=> ?,student_no,NULL),
    source='manual', member_type=?,class_id=?,google_group_id=NULL,overridden_by_admin_id=?,overridden_at=NOW(3) WHERE id=?`,
      [
        value.accountType,
        classId,
        value.accountType,
        classId,
        value.accountType,
        classId,
        adminId,
        id,
      ],
    );
    if (value.accountType !== 'teacher') await clearTeacherClasses(db, id);
  }
  await db.execute(
    'UPDATE users SET school_member_id=?,verified_at=COALESCE(verified_at,NOW(3)),verified_by_admin_id=?,verified_by_user_id=NULL WHERE id=?',
    [id, adminId, userId],
  );
}
export async function changeMember(admin: AdminAccount, userId: number, change: Change) {
  await withTransaction(async (db) => {
    await lockSettingsRow(db);
    const user = await lockMember(db, userId);
    switch (change.kind) {
      case 'assignment':
        await assign(db, admin.id, userId, user, change.value);
        break;
      case 'remove':
        if (user.memberId === null) return;
        await clearTeacherClasses(db, user.memberId);
        await db.execute(
          'UPDATE school_members SET deleted_at=NOW(3),is_class_leader=FALSE WHERE id=?',
          [user.memberId],
        );
        await db.execute(
          'UPDATE users SET school_member_id=NULL,verified_at=NULL,verified_by_admin_id=NULL,verified_by_user_id=NULL WHERE id=?',
          [userId],
        );
        break;
      case 'studentNo': {
        if (user.memberType !== 'student')
          throw new ConflictError({ message: '학생에게만 학번을 지정할 수 있어요.' });
        if (change.studentNo !== null) {
          const [others] = await db.execute<RowDataPacket[]>(
            'SELECT id FROM school_members WHERE student_no=? AND id<>? AND deleted_at IS NULL FOR UPDATE',
            [change.studentNo, user.memberId],
          );
          if (others.length) throw new ConflictError({ message: '이미 사용 중인 학번이에요.' });
        }
        await db.execute('UPDATE school_members SET student_no=? WHERE id=?', [
          change.studentNo,
          user.memberId,
        ]);
        break;
      }
      case 'teacherClasses': {
        if (user.memberType !== 'teacher' || user.memberId === null)
          throw new ConflictError({ message: '선생님에게만 담당 반을 지정할 수 있어요.' });
        for (const entry of change.classes) {
          await requireClass(db, entry.classId);
          if (entry.homeroom) {
            const [others] = await db.execute<RowDataPacket[]>(
              'SELECT id FROM class_teachers WHERE class_id=? AND school_member_id<>? AND is_homeroom=TRUE AND deleted_at IS NULL FOR UPDATE',
              [entry.classId, user.memberId],
            );
            if (others.length) throw new ConflictError({ message: '이미 담임이 지정된 반이에요.' });
          }
        }
        await clearTeacherClasses(db, user.memberId);
        for (const entry of change.classes)
          await db.execute(
            'INSERT INTO class_teachers(class_id,school_member_id,is_homeroom) VALUES (?,?,?)',
            [entry.classId, user.memberId, entry.homeroom],
          );
        break;
      }
    }
    await insertAuditLog(db, {
      actor: { type: 'admin_account', adminId: admin.id, role: admin.role },
      action: 'member.override',
      target: { type: 'users', id: userId },
      after: change,
    });
  });
}

export async function changeLeader(admin: AdminAccount, classId: number, userId: number | null) {
  await withTransaction(async (db) => {
    await lockSettingsRow(db);
    await requireClass(db, classId);
    let memberId: number | null = null;
    if (userId !== null) {
      const user = await lockMember(db, userId);
      if (user.memberType !== 'student' || user.classId !== classId)
        throw new BadRequestError({ fields: { userId: '해당 반의 학생을 지정해 주세요.' } });
      memberId = user.memberId;
    }
    await db.execute(
      'UPDATE school_members SET is_class_leader=FALSE WHERE class_id=? AND is_class_leader=TRUE AND deleted_at IS NULL',
      [classId],
    );
    if (memberId !== null)
      await db.execute('UPDATE school_members SET is_class_leader=TRUE WHERE id=?', [memberId]);
    await insertAuditLog(db, {
      actor: { type: 'admin_account', adminId: admin.id, role: admin.role },
      action: 'member.class_leader_update',
      after: { classId, userId },
    });
  });
}
