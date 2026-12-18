import { randomUUID } from 'node:crypto';
import { afterAll, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { createApp } from '../../src/app.js';
import { getPool, closePool } from '../../src/db/pool.js';

const session = vi.hoisted(() => ({ getAdminSession: vi.fn() }));
vi.mock('../../src/db/admin-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/db/admin-session.js')>()),
  ...session,
}));
afterAll(closePool);
it('회원 배정, 학번, 반장, 담당 반과 해제를 같은 HTTP 경로에서 처리한다', async () => {
  const pool = getPool();
  const key = randomUUID();
  const email = key + '@sdh.hs.kr';
  const [admin] = await pool.execute<ResultSetHeader>(
    "INSERT INTO admin_accounts(email,role,name) VALUES (?,'admin','관리자')",
    [key + '@example.test'],
  );
  const [user] = await pool.execute<ResultSetHeader>(
    "INSERT INTO users(auth_provider,auth_subject,email,name,google_hosted_domain) VALUES ('google',?,?,'회원','sdh.hs.kr')",
    [key, email],
  );
  const [schoolClass] = await pool.execute<ResultSetHeader>(
    'INSERT INTO classes(grade,class_no) VALUES (2,30000)',
  );
  const secondEmail = key + '-other@sdh.hs.kr';
  const [second] = await pool.execute<ResultSetHeader>(
    "INSERT INTO users(auth_provider,auth_subject,email,name) VALUES ('google',?,?,'후보')",
    [key + '-other', secondEmail],
  );
  const app = request(createApp());
  const headers = {
    Cookie: 'sid=' + 's'.repeat(43),
    Origin: 'http://localhost:5173',
    'X-CSRF-Token': 'x'.repeat(43),
  };
  vi.stubEnv('ADMIN_WEB_ORIGINS', headers.Origin);
  session.getAdminSession.mockResolvedValue({
    adminAccountId: admin.insertId,
    csrfToken: headers['X-CSRF-Token'],
    createdAt: new Date().toISOString(),
  });
  const base = '/admin/members/' + user.insertId;
  const classId = schoolClass.insertId;
  try {
    await app
      .put(base + '/assignment')
      .send({})
      .expect(401);
    await app
      .put(base + '/assignment')
      .set('Cookie', headers.Cookie)
      .send({})
      .expect(403);
    await app
      .put(base + '/assignment')
      .set(headers)
      .send({ accountType: 'student' })
      .expect(400);
    const assigned = await app
      .put(base + '/assignment')
      .set(headers)
      .send({ accountType: 'student', classId })
      .expect(200);
    expect(assigned.body).toMatchObject({
      assignmentSource: 'manual',
      accountType: 'student',
      class: { id: classId },
    });
    const student = await app
      .patch(base + '/student-no')
      .set(headers)
      .send({ studentNo: '29149' })
      .expect(200);
    expect(student.body).toMatchObject({ studentNo: '29149' });
    await app
      .put(base + '/teacher-classes')
      .set(headers)
      .send({ classes: [] })
      .expect(400);
    const changed = await app
      .patch(base + '/student-no')
      .set(headers)
      .send({ studentNo: '3192' })
      .expect(200);
    async function audit(id: string) {
      const [logs] = await pool.execute<RowDataPacket[]>(
        'SELECT target_type,target_id,before_value,after_value FROM audit_logs WHERE request_id=?',
        [id],
      );
      return logs[0];
    }
    expect(await audit(String(changed.headers['x-request-id']))).toMatchObject({
      target_type: 'users',
      target_id: user.insertId,
      before_value: { studentNo: '29149' },
      after_value: { studentNo: '3192' },
    });
    const leader = await app
      .put('/admin/classes/' + classId + '/leader')
      .set(headers)
      .send({ userId: user.insertId })
      .expect(200);
    expect(leader.body).toMatchObject({ leader: { userId: user.insertId } });
    expect(await audit(String(leader.headers['x-request-id']))).toMatchObject({
      target_type: 'classes',
      target_id: classId,
      before_value: { userId: null },
      after_value: { userId: user.insertId },
    });
    const other = '/admin/members/' + second.insertId;
    const path = '/admin/classes/' + classId + '/leader';
    const setLeader = (userId: number | null) => app.put(path).set(headers).send({ userId });
    async function accounts(userId: number) {
      return (
        await pool.execute<(RowDataPacket & { id: number; disabled_at: Date | null })[]>(
          'SELECT id,disabled_at FROM admin_accounts WHERE user_id=?',
          [userId],
        )
      )[0];
    }
    const [original] = await accounts(user.insertId);
    expect(original.disabled_at).toBeNull();
    await app
      .put(other + '/assignment')
      .set(headers)
      .send({ accountType: 'student', classId })
      .expect(200);
    const [collision] = await pool.execute<ResultSetHeader>(
      "INSERT INTO admin_accounts(email,role) VALUES (?,'teacher')",
      [secondEmail],
    );
    try {
      for (const disabledAt of [null, new Date()]) {
        for (const sameEmail of [true, false]) {
          await pool.execute(
            'UPDATE admin_accounts SET email=?,user_id=?,disabled_at=? WHERE id=?',
            [
              sameEmail ? secondEmail : key + '-alias@example.test',
              sameEmail ? null : second.insertId,
              disabledAt,
              collision.insertId,
            ],
          );
          await setLeader(second.insertId).expect(409);
          expect(await accounts(user.insertId)).toEqual([{ id: original.id, disabled_at: null }]);
          const [flags] = await pool.execute<RowDataPacket[]>(
            'SELECT email,is_class_leader FROM school_members WHERE email IN (?,?)',
            [email, secondEmail],
          );
          expect(flags).toHaveLength(2);
          expect(flags).toEqual(
            expect.arrayContaining([
              { email, is_class_leader: 1 },
              { email: secondEmail, is_class_leader: 0 },
            ]),
          );
          const [matches] = await pool.execute<RowDataPacket[]>(
            'SELECT id FROM admin_accounts WHERE deleted_at IS NULL AND (email=? OR user_id=?)',
            [secondEmail, second.insertId],
          );
          expect(matches).toEqual([{ id: collision.insertId }]);
        }
      }
    } finally {
      await pool.execute('DELETE FROM admin_accounts WHERE id=?', [collision.insertId]);
    }
    await setLeader(second.insertId).expect(200);
    expect((await accounts(user.insertId))[0].disabled_at).toBeTruthy();
    expect((await accounts(second.insertId))[0].disabled_at).toBeNull();
    await setLeader(null).expect(200);
    expect((await accounts(second.insertId))[0].disabled_at).toBeTruthy();
    await setLeader(user.insertId).expect(200);
    expect(await accounts(user.insertId)).toEqual([{ id: original.id, disabled_at: null }]);
    await app
      .put(other + '/assignment')
      .set(headers)
      .send({ accountType: 'teacher' })
      .expect(200);
    await app
      .put(base + '/assignment')
      .set(headers)
      .send({ accountType: 'teacher' })
      .expect(200);
    await app
      .patch(base + '/student-no')
      .set(headers)
      .send({ studentNo: '29149' })
      .expect(409);
    const teacher = await app
      .put(base + '/teacher-classes')
      .set(headers)
      .send({ classes: [{ classId, homeroom: true }] })
      .expect(200);
    expect(teacher.body).toMatchObject({
      accountType: 'teacher',
      studentNo: null,
      teacherClasses: [{ id: classId, homeroom: true }],
    });
    await app
      .put(other + '/teacher-classes')
      .set(headers)
      .send({ classes: [{ classId, homeroom: true }] })
      .expect(409);
    const removed = await app
      .delete(base + '/assignment')
      .set(headers)
      .expect(200);
    expect(await audit(String(removed.headers['x-request-id']))).toMatchObject({
      before_value: { accountType: 'teacher', teacherClasses: [{ classId, homeroom: true }] },
      after_value: { accountType: 'visitor', teacherClasses: [] },
    });
    expect(removed.body).toMatchObject({
      accountType: 'visitor',
      assignmentSource: 'none',
      status: 'unlinked',
      teacherClasses: [],
    });
  } finally {
    vi.unstubAllEnvs();
    await pool.execute('DELETE FROM audit_logs WHERE actor_admin_id=?', [admin.insertId]);
    await pool.execute('DELETE FROM class_teachers WHERE class_id=?', [classId]);
    await pool.execute('DELETE FROM admin_accounts WHERE user_id IN (?,?)', [
      user.insertId,
      second.insertId,
    ]);
    await pool.execute('DELETE FROM users WHERE id IN (?,?)', [user.insertId, second.insertId]);
    await pool.execute('DELETE FROM school_members WHERE email IN (?,?)', [email, secondEmail]);
    await pool.execute('DELETE FROM classes WHERE id=?', [classId]);
    await pool.execute('DELETE FROM admin_accounts WHERE id=?', [admin.insertId]);
  }
});
