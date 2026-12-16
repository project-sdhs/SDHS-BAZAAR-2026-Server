import { randomUUID } from 'node:crypto';
import { afterAll, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { ResultSetHeader } from 'mysql2';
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
    const leader = await app
      .put('/admin/classes/' + classId + '/leader')
      .set(headers)
      .send({ userId: user.insertId })
      .expect(200);
    expect(leader.body).toMatchObject({ leader: { userId: user.insertId } });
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
    const removed = await app
      .delete(base + '/assignment')
      .set(headers)
      .expect(200);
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
    await pool.execute('DELETE FROM users WHERE id=?', [user.insertId]);
    await pool.execute('DELETE FROM school_members WHERE email=?', [email]);
    await pool.execute('DELETE FROM classes WHERE id=?', [classId]);
    await pool.execute('DELETE FROM admin_accounts WHERE id=?', [admin.insertId]);
  }
});
