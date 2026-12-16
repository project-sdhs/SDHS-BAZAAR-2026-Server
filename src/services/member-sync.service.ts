import type { ResultSetHeader, RowDataPacket } from 'mysql2';

import { withTransaction } from '../db/transaction.js';
import { lockSettingsRow } from '../repositories/admin-settings.repository.js';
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
    perGroup: summary?.perGroup ?? [],
    skippedNestedGroups: summary?.skippedNestedGroups ?? 0,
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
  const runId = await withTransaction(async (db) => {
    await lockSettingsRow(db);
    await db.execute(`UPDATE google_group_sync_runs SET status='failed', finished_at=NOW(3),
      error_message='동기화 시간이 초과됐어요.' WHERE status='running' AND deleted_at IS NULL
      AND created_at < NOW(3) - INTERVAL 10 MINUTE`);
    const [running] = await db.query<RowDataPacket[]>(
      "SELECT id FROM google_group_sync_runs WHERE status='running' AND deleted_at IS NULL LIMIT 1 FOR UPDATE",
    );
    if (running.length) return null;
    const [result] = await db.execute<ResultSetHeader>(
      'INSERT INTO google_group_sync_runs (started_by_admin_id) VALUES (?)',
      [admin.id],
    );
    return result.insertId;
  });
  if (runId === null) throw new ConflictError({ message: '이미 동기화 중이에요.' });
  try {
    const { memberships, skippedNestedGroups } = await readDirectory(groups).catch(() => {
      throw new HttpError(502, 'GROUP_SYNC_FAILED', 'Google 그룹을 불러오지 못했어요.');
    });
    await withTransaction(async (db) => {
      const summary = await applyRoster(db, runId, groups, memberships, skippedNestedGroups);
      const [finished] = await db.execute<ResultSetHeader>(
        `UPDATE google_group_sync_runs SET status='succeeded', finished_at=NOW(3),
        result_summary=? WHERE id=? AND status='running' AND deleted_at IS NULL`,
        [JSON.stringify(summary), runId],
      );
      if (finished.affectedRows !== 1)
        throw new ConflictError({ message: '이미 종료된 동기화예요.' });
      await insertAuditLog(db, {
        actor: { type: 'admin_account', adminId: admin.id, role: admin.role },
        action: 'google_sync.run',
        target: { type: 'google_group_sync_runs', id: runId },
        after: summary.counts,
      });
    });
  } catch (error) {
    const message = error instanceof HttpError ? error.message : '학교 명부 저장에 실패했어요.';
    await getPool().execute(
      `UPDATE google_group_sync_runs SET status='failed', finished_at=NOW(3),
        error_message=? WHERE id=? AND status='running'`,
      [message, runId],
    );
    throw error;
  }
  const run = await findById(runId);
  if (!run) throw new Error('동기화 실행 기록을 찾을 수 없어요.');
  return present(run, admin.name);
}
