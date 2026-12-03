import { logBackgroundError } from "./background";

export const CONTRIBUTION_LIMIT = 10;
export const CONTRIBUTION_WINDOW = 5 * 60 * 60;

type QuotaRow = { attempts: number; expires_at: number };

export async function reserveContribution(
  db: D1Database,
  browserHash: string,
  id: string,
  imageIds: string[],
) {
  const now = Math.floor(Date.now() / 1000);
  const [quota] = await db.batch<QuotaRow>([
    db.prepare(`INSERT INTO contribution_quotas(browser_hash,attempts,started_at,expires_at,last_reservation_id)
      VALUES(?,1,?,?,?) ON CONFLICT(browser_hash) DO UPDATE SET
        attempts=CASE WHEN expires_at<=? THEN 1 ELSE attempts+1 END,
        started_at=CASE WHEN expires_at<=? THEN excluded.started_at ELSE started_at END,
        expires_at=CASE WHEN expires_at<=? THEN excluded.expires_at ELSE expires_at END,
        last_reservation_id=excluded.last_reservation_id
      WHERE expires_at<=? OR attempts<? RETURNING attempts,expires_at`)
      .bind(browserHash, now, now + CONTRIBUTION_WINDOW, id, now, now, now, now, CONTRIBUTION_LIMIT),
    db.prepare(`INSERT INTO contribution_upload_staging(id,browser_hash,quota_started_at,quota_expires_at,image_ids,cleanup_after)
      SELECT ?,browser_hash,started_at,expires_at,?,? FROM contribution_quotas
      WHERE browser_hash=? AND last_reservation_id=?`)
      .bind(id, JSON.stringify(imageIds), now + 3600, browserHash, id),
  ]);
  return quota.results[0];
}

export async function rollbackContribution(env: Env, id: string) {
  const reservationWindow = `(browser_hash,started_at,expires_at)=(
    SELECT browser_hash,quota_started_at,quota_expires_at
    FROM contribution_upload_staging WHERE id=? AND refunded=0)`;
  const [, , staging] = await env.DB.batch<{ image_ids: string }>([
    env.DB.prepare(`UPDATE contribution_quotas SET attempts=attempts-1
      WHERE attempts>0 AND ${reservationWindow}`).bind(id),
    env.DB.prepare(`DELETE FROM contribution_quotas
      WHERE attempts=0 AND ${reservationWindow}`).bind(id),
    env.DB.prepare(`UPDATE contribution_upload_staging SET refunded=1
      WHERE id=? RETURNING image_ids`).bind(id),
  ]);
  const row = staging.results[0];
  if (!row) return; // A committed submission has already removed its staging record.
  const imageIds: string[] = JSON.parse(row.image_ids);
  if (imageIds.length) await env.IMAGES.delete(imageIds);
  await env.DB.prepare("DELETE FROM contribution_upload_staging WHERE id=? AND refunded=1")
    .bind(id).run();
}

export async function cleanAbandonedContributions(env: Env, now: number) {
  const stale = await env.DB.prepare(`SELECT id FROM contribution_upload_staging
    WHERE cleanup_after<=? ORDER BY cleanup_after LIMIT 100`).bind(now).all<{ id: string }>();
  for (const { id } of stale.results) {
    try {
      await rollbackContribution(env, id);
    } catch (error) {
      logBackgroundError("contribution_cleanup_retry_failed", error);
    }
  }
}
