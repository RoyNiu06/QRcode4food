import { ATTRIBUTION_WINDOW_SECONDS, BOUNCE_THRESHOLD_SECONDS } from "../shared/click-metrics";

type ClickKey = "id" | "client_id";
export const BOUNCE_REPORT_WINDOW_SECONDS = BOUNCE_THRESHOLD_SECONDS + 10;
const RECENT_CLICK_TTL_MS = 2 * 24 * 60 * 60 * 1000;
const RECEIPT_TTL_MS = (BOUNCE_THRESHOLD_SECONDS + 60) * 1000;

function markBounce(db: D1Database, key: ClickKey, value: string) {
  return db.prepare(`UPDATE recent_order_clicks AS click SET bounced_at_ms = (
    SELECT reported_at_ms FROM click_bounce_receipts WHERE client_id=click.client_id
  ) WHERE ${key}=? AND bounced_at_ms IS NULL AND EXISTS (
    SELECT 1 FROM click_bounce_receipts WHERE client_id=click.client_id
      AND reported_at_ms BETWEEN click.clicked_at_ms AND click.clicked_at_ms + ?
  )`).bind(value, BOUNCE_REPORT_WINDOW_SECONDS * 1000);
}

// A non-bounced click owns an attribution when the next non-bounced click from
// this visitor is outside the rolling window. A change only affects this click
// and its predecessor, including when a beacon or redirect write arrives late.
function reconcileAttribution(db: D1Database, key: ClickKey, value: string) {
  return db.prepare(`WITH changed AS (
    SELECT id,visitor_hash,clicked_at_ms FROM recent_order_clicks WHERE ${key}=?
  )
  UPDATE recent_order_clicks AS click SET attributed = (
    click.bounced_at_ms IS NULL AND NOT EXISTS (
      SELECT 1 FROM recent_order_clicks AS next WHERE next.visitor_hash=click.visitor_hash
        AND next.bounced_at_ms IS NULL AND (next.clicked_at_ms,next.id) > (click.clicked_at_ms,click.id)
        AND next.clicked_at_ms < click.clicked_at_ms + ?
    )
  ) WHERE click.id=(SELECT id FROM changed) OR click.id=(
    SELECT previous.id FROM recent_order_clicks AS previous JOIN changed
      ON previous.visitor_hash=changed.visitor_hash
    WHERE previous.bounced_at_ms IS NULL
      AND (previous.clicked_at_ms,previous.id) < (changed.clicked_at_ms,changed.id)
    ORDER BY previous.clicked_at_ms DESC, previous.id DESC LIMIT 1
  )`).bind(value, ATTRIBUTION_WINDOW_SECONDS * 1000);
}

type RecentClick = {
  id: string;
  clientId: string | null;
  visitorHash: string | null;
  day: string;
  restaurantId: string;
  windowId: string;
  clickedAtMs: number;
};

export function prepareClickAttribution(db: D1Database, click: RecentClick) {
  const { id, clientId, visitorHash, day, restaurantId, windowId, clickedAtMs } = click;
  const insert = db.prepare(`INSERT INTO recent_order_clicks
    (id,client_id,visitor_hash,day,restaurant_id,window_id,clicked_at_ms)
    VALUES(?,CASE WHEN EXISTS(SELECT 1 FROM recent_order_clicks WHERE client_id=?) THEN NULL ELSE ? END,?,?,?,?,?)`)
    .bind(id, clientId, clientId, visitorHash, day, restaurantId, windowId, clickedAtMs);
  const writes = [insert];
  if (clientId) writes.push(markBounce(db, "id", id));
  writes.push(reconcileAttribution(db, "id", id));
  return writes;
}

export async function recordBounce(db: D1Database, clientId: string, reportedAtMs: number) {
  await db.batch([
    db.prepare(`INSERT INTO click_bounce_receipts(client_id,reported_at_ms) VALUES(?,?)
      ON CONFLICT(client_id) DO NOTHING`).bind(clientId, reportedAtMs),
    markBounce(db, "client_id", clientId),
    reconcileAttribution(db, "client_id", clientId),
  ]);
}

export function pruneClickAttribution(db: D1Database, now: number) {
  return [
    db.prepare("DELETE FROM recent_order_clicks WHERE clicked_at_ms<?").bind(now * 1000 - RECENT_CLICK_TTL_MS),
    db.prepare("DELETE FROM click_bounce_receipts WHERE reported_at_ms<?").bind(now * 1000 - RECEIPT_TTL_MS),
  ];
}
