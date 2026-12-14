import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { afterAll, describe, expect, it } from 'vitest';

import { closePool, getPool } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/transaction.js';
import {
  countActiveCashiers,
  deleteCashier,
  findActiveCashierId,
  findMember,
  findMembersByClassId,
  insertCashier,
  lockClassBoothIds,
  lockUser,
  markVerified,
} from '../../src/repositories/class-member.repository.js';
import { setMemberRole } from '../../src/services/class-member.service.js';

interface VerifyRow extends RowDataPacket {
  verified_at: Date | null;
  verified_by_user_id: number | null;
}

interface AuditRow extends RowDataPacket {
  action: string;
}

/** 테스트마다 반 2개 · 부스 1개를 만들고, 명부 · 회원을 붙여요. 끝나면 cleanup() 으로 지워요. */
function createFixture() {
  const pool = getPool();
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const memberIds: number[] = [];
  const userIds: number[] = [];
  const state = {
    classId: null as number | null,
    otherClassId: null as number | null,
    boothId: null as number | null,
  };

  async function createClassesAndBooth(): Promise<{
    classId: number;
    otherClassId: number;
    boothId: number;
  }> {
    const [created] = await pool.execute<ResultSetHeader>(
      'INSERT INTO classes (grade, class_no) VALUES (3, ?), (3, ?)',
      [900 + Math.floor(Math.random() * 90), 990 + Math.floor(Math.random() * 9)],
    );
    state.classId = created.insertId;
    state.otherClassId = created.insertId + 1;

    const [booth] = await pool.execute<ResultSetHeader>(
      `INSERT INTO booths (class_id, name, open_time, close_time, booth_code)
       VALUES (?, '반 인원 테스트', '10:00:00', '15:00:00', ?)`,
      [state.classId, String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')],
    );
    state.boothId = booth.insertId;
    return { classId: state.classId, otherClassId: state.otherClassId, boothId: state.boothId };
  }

  /** 명부 한 줄 + 그 회원 */
  async function addMember(options: {
    classId: number;
    studentNo: string | null;
    memberType?: 'student' | 'teacher';
    leader?: boolean;
    memberDeleted?: boolean;
    userDeleted?: boolean;
    verified?: boolean;
  }): Promise<number> {
    const [member] = await pool.execute<ResultSetHeader>(
      `INSERT INTO school_members
         (email, name, member_type, class_id, student_no, is_class_leader, source, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, 'manual', ?)`,
      [
        `${unique}-${memberIds.length}@sdh.hs.kr`,
        `학생${memberIds.length}`,
        options.memberType ?? 'student',
        options.classId,
        options.studentNo,
        options.leader ?? false,
        options.memberDeleted ? new Date() : null,
      ],
    );
    memberIds.push(member.insertId);

    const [user] = await pool.execute<ResultSetHeader>(
      `INSERT INTO users (auth_provider, auth_subject, school_member_id, verified_at, deleted_at)
       VALUES ('google', ?, ?, ?, ?)`,
      [
        `class-member-${unique}-${userIds.length}`,
        member.insertId,
        options.verified ? new Date('2026-10-20T01:30:00.000Z') : null,
        options.userDeleted ? new Date() : null,
      ],
    );
    userIds.push(user.insertId);
    return user.insertId;
  }

  async function cleanup(): Promise<void> {
    for (const userId of userIds) {
      await pool.execute('DELETE FROM audit_logs WHERE actor_user_id = ?', [userId]);
      await pool.execute('DELETE FROM booth_cashiers WHERE user_id = ?', [userId]);
    }
    if (state.boothId !== null) {
      await pool.execute('DELETE FROM booths WHERE id = ?', [state.boothId]);
    }
    // 확인한 사람(verified_by_user_id)이 다른 회원을 가리켜서, 먼저 연결을 끊고 지워요.
    for (const userId of userIds) {
      await pool.execute('UPDATE users SET verified_by_user_id = NULL WHERE id = ?', [userId]);
    }
    for (const userId of userIds) {
      await pool.execute('DELETE FROM users WHERE id = ?', [userId]);
    }
    for (const memberId of memberIds) {
      await pool.execute('DELETE FROM school_members WHERE id = ?', [memberId]);
    }
    for (const id of [state.classId, state.otherClassId]) {
      if (id !== null) {
        await pool.execute('DELETE FROM classes WHERE id = ?', [id]);
      }
    }
  }

  return { createClassesAndBooth, addMember, cleanup };
}

describe('class-member repository (DB)', () => {
  afterAll(async () => {
    await closePool();
  });

  it('반 인원 · 캐셔 지정 · 해제 · 학생 확인을 DB 에서 처리한다', async () => {
    const pool = getPool();
    const fixture = createFixture();

    try {
      const { classId, otherClassId, boothId } = await fixture.createClassesAndBooth();

      const leader = await fixture.addMember({
        classId,
        studentNo: '3205',
        leader: true,
        verified: true,
      });
      const cashier = await fixture.addMember({ classId, studentNo: '3208' });
      const student = await fixture.addMember({ classId, studentNo: '3214' });
      const noStudentNo = await fixture.addMember({ classId, studentNo: null });
      // 목록에서 빠져야 하는 사람들
      await fixture.addMember({ classId, studentNo: null, memberType: 'teacher' });
      await fixture.addMember({ classId, studentNo: '3220', memberDeleted: true });
      const deletedUser = await fixture.addMember({
        classId,
        studentNo: '3221',
        userDeleted: true,
      });
      const otherClass = await fixture.addMember({ classId: otherClassId, studentNo: '3101' });

      // 캐셔: cashier 는 지정됨, student 는 취소된 지정만 있음
      await pool.execute(
        `INSERT INTO booth_cashiers (booth_id, user_id, deleted_at)
         VALUES (?, ?, NULL), (?, ?, CURRENT_TIMESTAMP(3))`,
        [boothId, cashier, boothId, student],
      );

      const members = await findMembersByClassId(classId);
      expect(members.map((m) => m.userId)).toEqual([leader, cashier, student, noStudentNo]);
      expect(members[0]).toMatchObject({
        studentNo: '3205',
        isClassLeader: true,
        isCashier: false,
        verifiedAt: '2026-10-20T01:30:00.000Z',
      });
      expect(members[1]).toMatchObject({ isClassLeader: false, isCashier: true });
      expect(members[2]).toMatchObject({ isCashier: false, verifiedAt: null });

      expect(await findMember(classId, otherClass)).toBeNull();
      expect(await findMember(classId, student)).toMatchObject({ userId: student });

      await withTransaction(async (connection) => {
        expect(await lockUser(student, connection)).toBe(true);
        expect(await lockUser(deletedUser, connection)).toBe(false);
        expect(await lockClassBoothIds(classId, connection)).toEqual([boothId]);
        expect(await countActiveCashiers(boothId, connection)).toBe(1);
        expect(await findActiveCashierId(boothId, student, connection)).toBeNull();

        const cashierId = await findActiveCashierId(boothId, cashier, connection);
        expect(cashierId).not.toBeNull();

        const newId = await insertCashier(boothId, student, leader, connection);
        expect(await countActiveCashiers(boothId, connection)).toBe(2);
        expect(await findActiveCashierId(boothId, student, connection)).toBe(newId);

        await deleteCashier(cashierId!, connection);
        expect(await countActiveCashiers(boothId, connection)).toBe(1);
        expect(await findActiveCashierId(boothId, cashier, connection)).toBeNull();

        await markVerified(student, leader, connection);
        // 이미 확인된 회원은 바꾸지 않아요.
        await markVerified(leader, student, connection);
      });

      const [verifyRows] = await pool.execute<VerifyRow[]>(
        'SELECT verified_at, verified_by_user_id FROM users WHERE id IN (?, ?) ORDER BY id',
        [leader, student],
      );
      expect(verifyRows[0]).toMatchObject({ verified_by_user_id: null });
      expect(verifyRows[0].verified_at?.toISOString()).toBe('2026-10-20T01:30:00.000Z');
      expect(verifyRows[1].verified_at).not.toBeNull();
      expect(verifyRows[1].verified_by_user_id).toBe(leader);

      expect((await findMember(classId, student))?.isCashier).toBe(true);
      expect((await findMember(classId, cashier))?.isCashier).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('결제(사용자 → 부스 잠금)와 캐셔 지정 · 해제가 겹쳐도 교착 없이 차례로 끝난다', async () => {
    const pool = getPool();
    const fixture = createFixture();

    try {
      const { classId, boothId } = await fixture.createClassesAndBooth();
      const leader = await fixture.addMember({ classId, studentNo: '3205', leader: true });
      const student = await fixture.addMember({ classId, studentNo: '3214' });
      const actor = { userId: leader, role: 'class_leader' as const };

      for (const role of ['cashier', 'student'] as const) {
        // 결제처럼: 다른 연결이 학생 행을 먼저 잠근 채로 있어요.
        const payment = await pool.getConnection();
        let finished = false;
        try {
          await payment.beginTransaction();
          await payment.execute('SELECT id FROM users WHERE id = ? FOR UPDATE', [student]);

          const change = setMemberRole({ classId, userId: student, role, actor });
          // 캐셔 변경이 사용자 잠금에서 기다리게 둬요. (부스는 아직 안 잡았어야 해요)
          await new Promise((resolve) => setTimeout(resolve, 300));

          // 결제가 이어서 부스를 잠가요. 캐셔 변경이 부스를 먼저 잡았다면 여기서 교착이 나요.
          await payment.execute('SELECT id FROM booths WHERE id = ? FOR UPDATE', [boothId]);
          await payment.commit();
          payment.release();
          finished = true;

          await expect(change).resolves.toMatchObject({ userId: student, role });
        } finally {
          if (!finished) {
            await payment.rollback().catch(() => undefined);
            payment.release();
          }
        }
      }

      const [audits] = await pool.execute<AuditRow[]>(
        'SELECT action FROM audit_logs WHERE actor_user_id = ? ORDER BY id',
        [leader],
      );
      expect(audits.map((row) => row.action)).toEqual([
        'booth.cashier_update',
        'booth.cashier_update',
      ]);
    } finally {
      await fixture.cleanup();
    }
  });
});
