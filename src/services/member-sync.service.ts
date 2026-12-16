import type { ResultSetHeader, RowDataPacket } from 'mysql2';

import { getPool } from '../db/pool.js';
import type { AdminAccount } from '../models/admin-account.model.js';
import type { GoogleGroupSyncRun } from '../models/google-group-sync-run.model.js';
import { findById as findAdmin } from '../repositories/admin-account.repository.js';
import { insertAuditLog } from '../repositories/audit-log.repository.js';
import { findAll as findGroups } from '../repositories/google-group.repository.js';
import { findById, findLatest } from '../repositories/google-group-sync-run.repository.js';
import { applyRoster, emptySummary } from '../repositories/roster-sync.repository.js';
import { BadRequestError, ConflictError, HttpError } from '../utils/http-error.js';
import { readDirectory } from './google-directory.service.js';

function present(run: GoogleGroupSyncRun, name: string | null) {
  const summary = run.resultSummary as Partial<ReturnType<typeof emptySummary>> | null;
  return {
    status: run.status,
    startedAt: run.createdAt,
    finishedAt: run.finishedAt,
    startedBy: { adminId: run.startedByAdminId, name },
    errorMessage: run.errorMessage,
    counts: { ...emptySummary().counts, ...summary?.counts },
    conflicts: summary?.conflicts ?? [],
  };
}

export async function latestSync() {
  const run = await findLatest();
  if (!run) return null;
  const admin = await findAdmin(run.startedByAdminId);
  return present(run, admin?.name ?? null);
}

export async function syncMembers(admin: AdminAccount) {
  const groups = await findGroups();
  if (!groups.length || groups.some((g) => g.groupType === 'class' && g.classId === null)) {
    throw new BadRequestError({ message: 'Google 그룹 연결 설정을 확인해 주세요.' });
  }
  const db = await getPool().getConnection();
  let locked = false;
  let runId: number;
  try {
    const [locks] = await db.query<(RowDataPacket & { acquired: number })[]>(
      "SELECT GET_LOCK(CONCAT('sync:', SHA1(DATABASE())), 0) AS acquired",
    );
    if (locks[0].acquired !== 1) throw new ConflictError({ message: '이미 동기화 중이에요.' });
    locked = true;
    // 이전 프로세스가 중단되면 연결 잠금은 풀리고 실행 기록만 남아요.
    await db.execute(`UPDATE google_group_sync_runs SET status='failed', finished_at=NOW(3),
      error_message='이전 실행이 중단됐어요.' WHERE status='running' AND deleted_at IS NULL`);
    const [result] = await db.execute<ResultSetHeader>(
      'INSERT INTO google_group_sync_runs (started_by_admin_id) VALUES (?)',
      [admin.id],
    );
    runId = result.insertId;
    try {
      const memberships = await readDirectory(groups).catch(() => {
        throw new HttpError(502, 'GROUP_SYNC_FAILED', 'Google 그룹을 불러오지 못했어요.');
      });
      await db.beginTransaction();
      const summary = await applyRoster(db, runId, groups, memberships);
      await db.execute(
        `UPDATE google_group_sync_runs SET status='succeeded', finished_at=NOW(3),
        result_summary=? WHERE id=?`,
        [JSON.stringify(summary), runId],
      );
      await insertAuditLog(db, {
        actor: { type: 'admin_account', adminId: admin.id, role: admin.role },
        action: 'google_sync.run',
        target: { type: 'google_group_sync_runs', id: runId },
        after: summary.counts,
      });
      await db.commit();
    } catch (error) {
      await db.rollback();
      const message = error instanceof HttpError ? error.message : '학교 명부 저장에 실패했어요.';
      await db.execute(
        `UPDATE google_group_sync_runs SET status='failed', finished_at=NOW(3),
        error_message=? WHERE id=? AND status='running'`,
        [message, runId],
      );
      throw error;
    }
  } finally {
    try {
      if (locked) await db.query("SELECT RELEASE_LOCK(CONCAT('sync:', SHA1(DATABASE())))");
      db.release();
    } catch {
      db.destroy();
    }
  }
  const run = await findById(runId);
  if (!run) throw new Error('동기화 실행 기록을 찾을 수 없어요.');
  return present(run, admin.name);
}
