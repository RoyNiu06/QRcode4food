CREATE TABLE daily_site_stats (
  day TEXT NOT NULL PRIMARY KEY,
  catalog_requests INTEGER NOT NULL DEFAULT 0,
  catalog_errors INTEGER NOT NULL DEFAULT 0,
  ranking_errors INTEGER NOT NULL DEFAULT 0,
  health_errors INTEGER NOT NULL DEFAULT 0,
  outbound_clicks INTEGER NOT NULL DEFAULT 0,
  bounced_clicks INTEGER NOT NULL DEFAULT 0,
  attributed_orders INTEGER NOT NULL DEFAULT 0,
  unique_click_visitors INTEGER NOT NULL DEFAULT 0,
  redirect_errors INTEGER NOT NULL DEFAULT 0,
  contribution_attempts INTEGER NOT NULL DEFAULT 0,
  contribution_successes INTEGER NOT NULL DEFAULT 0,
  contribution_errors INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Empty window_id represents the main entrance. Keep counts after a listing is removed.
CREATE TABLE daily_outbound_clicks (
  day TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  window_id TEXT NOT NULL,
  clicks INTEGER NOT NULL,
  bounced_clicks INTEGER NOT NULL DEFAULT 0,
  attributed_orders INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, restaurant_id, window_id)
) WITHOUT ROWID;

-- Short-lived, day-scoped hashes support deduplication without retaining visitor history.
CREATE TABLE daily_click_visitors (
  day TEXT NOT NULL,
  visitor_hash TEXT NOT NULL,
  PRIMARY KEY (day, visitor_hash)
) WITHOUT ROWID;

CREATE TRIGGER count_daily_click_visitor
AFTER INSERT ON daily_click_visitors
BEGIN
  UPDATE daily_site_stats SET unique_click_visitors = unique_click_visitors + 1
  WHERE day = NEW.day;
END;

ALTER TABLE outbound_clicks ADD COLUMN bounced_at INTEGER;

-- Recent event state carries the cross-midnight visitor hash. The raw event table
-- retains its existing lifetime and the daily totals survive event expiry.
CREATE TABLE recent_order_clicks (
  id TEXT NOT NULL PRIMARY KEY,
  client_id TEXT UNIQUE,
  visitor_hash TEXT,
  day TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  window_id TEXT NOT NULL,
  clicked_at_ms INTEGER NOT NULL,
  bounced_at_ms INTEGER,
  attributed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX recent_order_clicks_time ON recent_order_clicks(clicked_at_ms);
CREATE INDEX recent_order_clicks_visitor_time
  ON recent_order_clicks(visitor_hash,clicked_at_ms,id) WHERE bounced_at_ms IS NULL;

CREATE TABLE click_bounce_receipts (
  client_id TEXT NOT NULL PRIMARY KEY,
  reported_at_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX click_bounce_receipts_time ON click_bounce_receipts(reported_at_ms);

CREATE TRIGGER aggregate_click_bounce
AFTER UPDATE OF bounced_at_ms ON recent_order_clicks
WHEN OLD.bounced_at_ms IS NULL AND NEW.bounced_at_ms IS NOT NULL
BEGIN
  UPDATE outbound_clicks SET bounced_at = NEW.bounced_at_ms / 1000 WHERE id = NEW.id;
  UPDATE daily_site_stats SET bounced_clicks = bounced_clicks + 1 WHERE day = NEW.day;
  UPDATE daily_outbound_clicks SET bounced_clicks = bounced_clicks + 1
  WHERE day = NEW.day AND restaurant_id = NEW.restaurant_id AND window_id = NEW.window_id;
END;

CREATE TRIGGER aggregate_click_attribution
AFTER UPDATE OF attributed ON recent_order_clicks
WHEN OLD.attributed <> NEW.attributed
BEGIN
  UPDATE daily_site_stats SET attributed_orders = attributed_orders + NEW.attributed - OLD.attributed
  WHERE day = NEW.day;
  UPDATE daily_outbound_clicks SET attributed_orders = attributed_orders + NEW.attributed - OLD.attributed
  WHERE day = NEW.day AND restaurant_id = NEW.restaurant_id AND window_id = NEW.window_id;
END;

ALTER TABLE contribution_quotas ADD COLUMN last_reservation_id TEXT;

CREATE TABLE contribution_upload_staging (
  id TEXT NOT NULL PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  quota_started_at INTEGER NOT NULL,
  quota_expires_at INTEGER NOT NULL,
  image_ids TEXT NOT NULL,
  cleanup_after INTEGER NOT NULL,
  refunded INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX contribution_upload_staging_cleanup ON contribution_upload_staging(cleanup_after);
