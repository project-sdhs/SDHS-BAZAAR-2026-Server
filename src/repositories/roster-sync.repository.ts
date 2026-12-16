import type { PoolConnection } from 'mysql2/promise';
import type { RowDataPacket } from 'mysql2';

import { SCHOOL_EMAIL_DOMAIN } from '../config/social.js';
import type { GoogleGroup } from '../models/google-group.model.js';
import { ConflictError } from '../utils/http-error.js';
import { lockGroupMappingEntries, lockSettingsRow } from './admin-settings.repository.js';
import { linkSchoolMember } from './user.repository.js';

interface Member extends RowDataPacket {
  id: number;
  email: string;
  name: string | null;
  deleted_at: Date | null;
  source: 'manual' | 'google_sync';
  class_id: number | null;
  member_type: 'student' | 'teacher';
  google_group_id: number | null;
}
interface User extends RowDataPacket {
  id: number;
  email: string;
  name: string | null;
  school_member_id: number | null;
}
interface Conflict {
  kind:
    'multiple_class_groups' | 'student_and_teacher' | 'existing_assignment' | 'user_link_conflict';
  email: string;
  userId: number | null;
  name: string | null;
  groups: string[];
}

export function emptySummary() {
  const conflicts: Conflict[] = [];
  return {
    counts: {
      groups: 0,
      membersSeen: 0,
      membersCreated: 0,
      membersUpdated: 0,
      membersRemoved: 0,
      manualSkipped: 0,
      conflicts: 0,
      usersLinked: 0,
    },
    perGroup: [] as { groupEmail: string; members: number; matchedUsers: number }[],
    skippedNestedGroups: 0,
    conflicts,
  };
}

export async function applyRoster(
  db: PoolConnection,
  runId: number,
  groups: GoogleGroup[],
  memberships: Map<string, GoogleGroup[]>,
  skippedNestedGroups: number,
) {
  await lockSettingsRow(db);
  const current = await lockGroupMappingEntries(db);
  if (
    current.length !== groups.length ||
    current.some((item, index) => {
      const group = groups[index];
      return (
        item.id !== group.id ||
        item.groupEmail !== group.groupEmail ||
        item.groupType !== group.groupType ||
        item.classId !== group.classId
      );
    })
  )
    throw new ConflictError({ message: '그룹 설정이 변경됐어요. 다시 동기화해 주세요.' });

  const [members] = await db.execute<Member[]>(
    'SELECT id,email,name,source,class_id,member_type,google_group_id,deleted_at FROM school_members ORDER BY (deleted_at IS NULL), deleted_at, id FOR UPDATE',
  );
  const [users] = await db.execute<User[]>(
    `SELECT id,email,name,school_member_id FROM users WHERE deleted_at IS NULL
     AND auth_provider='google' AND google_hosted_domain=? AND email IS NOT NULL FOR UPDATE`,
    [SCHOOL_EMAIL_DOMAIN],
  );
  const [owners] = await db.execute<(RowDataPacket & { school_member_id: number; id: number })[]>(
    'SELECT school_member_id,id FROM users WHERE deleted_at IS NULL AND school_member_id IS NOT NULL FOR UPDATE',
  );
  const ownerByMember = new Map(owners.map((row) => [row.school_member_id, row.id]));
  const membersByEmail = new Map(members.map((member) => [member.email.toLowerCase(), member]));
  const usersByEmail = new Map(users.map((user) => [user.email.toLowerCase(), user]));
  const summary = emptySummary();
  const { counts, conflicts } = summary;
  summary.skippedNestedGroups = skippedNestedGroups;
  summary.perGroup = groups.map((group) => ({
    groupEmail: group.groupEmail,
    members: 0,
    matchedUsers: 0,
  }));
  const stats = new Map(summary.perGroup.map((row) => [row.groupEmail, row]));
  counts.groups = groups.length;
  counts.membersSeen = memberships.size;

  for (const [email, matches] of memberships) {
    const member = membersByEmail.get(email);
    const user = usersByEmail.get(email);
    for (const group of matches) {
      const row = stats.get(group.groupEmail)!;
      row.members++;
      if (user) row.matchedUsers++;
    }
    if (member?.source === 'manual' && !member.deleted_at) {
      counts.manualSkipped++;
      continue;
    }
    const classes = matches.filter((group) => group.groupType === 'class');
    const mixed = classes.length > 0 && classes.length !== matches.length;
    if (
      mixed ||
      classes.length > 1 ||
      (user?.school_member_id && user.school_member_id !== member?.id)
    ) {
      conflicts.push({
        kind: mixed
          ? 'student_and_teacher'
          : classes.length > 1
            ? 'multiple_class_groups'
            : 'existing_assignment',
        email,
        userId: user?.id ?? null,
        name: user?.name ?? member?.name ?? null,
        groups: matches.map((group) => group.groupEmail),
      });
      continue;
    }
    const group = matches[0];
    const type = group.groupType === 'class' ? 'student' : 'teacher';
    let memberId: number;
    if (!member) {
      const [result] = await db.execute<import('mysql2').ResultSetHeader>(
        `INSERT INTO school_members (email,name,member_type,class_id,source,google_group_id,last_sync_run_id)
         VALUES (?,?,?,?,'google_sync',?,?)`,
        [email, user?.name ?? null, type, group.classId, group.id, runId],
      );
      memberId = result.insertId;
      counts.membersCreated++;
    } else {
      memberId = member.id;
      const changed = member.member_type !== type || member.class_id !== group.classId;
      if (member.deleted_at || changed || member.google_group_id !== group.id)
        counts.membersUpdated++;
      if (changed && member.member_type === 'teacher') await removeTeacherClasses(db, member.id);
      await db.execute(
        `UPDATE school_members SET deleted_at=NULL, source='google_sync', member_type=?, class_id=?, google_group_id=?, last_sync_run_id=?,
         is_class_leader=IF(?,FALSE,is_class_leader), student_no=IF(?,NULL,student_no) WHERE id=?`,
        [type, group.classId, group.id, runId, changed, changed, memberId],
      );
    }
    if (user && user.school_member_id === null) {
      if (ownerByMember.has(memberId)) {
        conflicts.push({
          kind: 'user_link_conflict',
          email,
          userId: user.id,
          name: user.name,
          groups: matches.map((group) => group.groupEmail),
        });
        continue;
      }
      await linkSchoolMember(user.id, memberId, db);
      counts.usersLinked++;
    }
  }

  for (const member of members) {
    if (
      member.deleted_at ||
      member.source !== 'google_sync' ||
      memberships.has(member.email.toLowerCase())
    )
      continue;
    await removeTeacherClasses(db, member.id);
    await db.execute(
      'UPDATE users SET school_member_id=NULL, verified_at=NULL, verified_by_user_id=NULL, verified_by_admin_id=NULL WHERE school_member_id=?',
      [member.id],
    );
    await db.execute(
      'UPDATE school_members SET deleted_at=NOW(3), is_class_leader=FALSE, last_sync_run_id=? WHERE id=?',
      [runId, member.id],
    );
    counts.membersRemoved++;
  }
  counts.conflicts = conflicts.length;
  return summary;
}

async function removeTeacherClasses(db: PoolConnection, memberId: number) {
  await db.execute(
    'UPDATE class_teachers SET deleted_at=NOW(3) WHERE school_member_id=? AND deleted_at IS NULL',
    [memberId],
  );
}
