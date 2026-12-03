import { InputError } from "../shared/validation";
import { ATTRIBUTION_WINDOW_SECONDS, BOUNCE_THRESHOLD_SECONDS, orderVisitorId } from "../shared/click-metrics";
import { inBackground } from "./background";
import { prepareClickAttribution } from "./click-attribution";

const DAY_SECONDS = 86400;
const HONG_KONG_OFFSET = 8 * 3600;

export function hongKongDay(seconds: number): string {
  return new Date((seconds + HONG_KONG_OFFSET) * 1000).toISOString().slice(0, 10);
}

export function hongKongDayStart(seconds: number): number {
  return Math.floor((seconds + HONG_KONG_OFFSET) / DAY_SECONDS) * DAY_SECONDS - HONG_KONG_OFFSET;
}

type Counter =
  | "catalog_requests"
  | "catalog_errors"
  | "ranking_errors"
  | "health_errors"
  | "outbound_clicks"
  | "unique_click_visitors"
  | "redirect_errors"
  | "contribution_attempts"
  | "contribution_successes"
  | "contribution_errors";

function incrementDaily(db: D1Database, day: string, ...counters: Counter[]) {
  // Column names come exclusively from the fixed set of internal counters.
  return db.prepare(`INSERT INTO daily_site_stats(day,${counters.join(",")})
    VALUES(?,${counters.map(() => "1").join(",")})
    ON CONFLICT(day) DO UPDATE SET ${counters.map(name => `${name}=${name}+1`).join(",")}`)
    .bind(day);
}

export function recordPublicRequest(
  env: Env,
  ctx: ExecutionContext,
  path: string,
  method: string,
  status: number,
  startedAt: number,
) {
  const counters: Counter[] = [];
  if (method === "GET") {
    if (path === "/api/catalog") counters.push("catalog_requests");
    if (status >= 500) {
      if (path === "/api/catalog") counters.push("catalog_errors");
      if (path === "/api/rankings") counters.push("ranking_errors");
      if (path === "/api/health") counters.push("health_errors");
      if (path.startsWith("/go/")) counters.push("redirect_errors");
    }
  } else if (method === "POST" && path === "/api/contributions") {
    counters.push("contribution_attempts");
    if (status === 201) counters.push("contribution_successes");
    if (status >= 500) counters.push("contribution_errors");
  }
  if (counters.length) {
    inBackground(ctx, "daily_request_stats_write_failed",
      () => incrementDaily(env.DB, hongKongDay(startedAt), ...counters).run());
  }
}

type ClickTarget = { restaurant_id: string; window_id: string | null };

async function clickVisitorHashes(request: Request, secret: string, day: string) {
  const ip = request.headers.get("CF-Connecting-IP");
  const visitorId = orderVisitorId(request.headers.get("Cookie") ?? "");
  if ((!ip && !visitorId) || !secret) return { daily: null, attribution: null };
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const browser = ip ? [ip, request.headers.get("User-Agent") || ""] : null;
  async function hash(parts: string[]) {
    const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify(parts)));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  }
  const [daily, attribution] = await Promise.all([
    browser ? hash(["daily-click", day, ...browser]) : null,
    visitorId ? hash(["order-attribution", "browser", visitorId])
      : browser ? hash(["order-attribution", "network", ...browser]) : null,
  ]);
  return { daily, attribution };
}

export async function recordOutboundClick(
  env: Env,
  request: Request,
  target: ClickTarget,
  clickedAtMs: number,
  clientId: string | null,
) {
  const { restaurant_id, window_id } = target;
  const clickedAt = Math.floor(clickedAtMs / 1000);
  const day = hongKongDay(clickedAt);
  const hash = await clickVisitorHashes(request, env.AUTH_SECRET, day);
  const id = crypto.randomUUID();
  const db = env.DB;
  const writes = [
    // The target may be removed between resolution and this background write. The daily
    // breakdown still records the original IDs and remains independent of catalog deletions.
    db.prepare(`INSERT INTO outbound_clicks(id,restaurant_id,window_id,clicked_at)
      SELECT ?,id,(SELECT id FROM windows WHERE id=? AND restaurant_id=restaurants.id),?
      FROM restaurants WHERE id=?`)
      .bind(id, window_id, clickedAt, restaurant_id),
    incrementDaily(db, day, "outbound_clicks"),
    db.prepare(`INSERT INTO daily_outbound_clicks(day,restaurant_id,window_id,clicks)
      VALUES(?,?,?,1) ON CONFLICT(day,restaurant_id,window_id) DO UPDATE SET clicks=clicks+1`)
      .bind(day, restaurant_id, window_id ?? ""),
  ];
  if (hash.daily) {
    writes.push(db.prepare(`INSERT INTO daily_click_visitors(day,visitor_hash) VALUES(?,?)
      ON CONFLICT(day,visitor_hash) DO NOTHING`).bind(day, hash.daily));
  }
  writes.push(...prepareClickAttribution(db, {
    id, clientId, visitorHash: hash.attribution, day,
    restaurantId: restaurant_id, windowId: window_id ?? "", clickedAtMs,
  }));
  await db.batch(writes);
}

export function pruneClickVisitors(db: D1Database, now: number) {
  return db.prepare("DELETE FROM daily_click_visitors WHERE day<?")
    .bind(hongKongDay(now - 2 * DAY_SECONDS));
}

function dateSeconds(date: string): number {
  const parsed = Date.parse(date + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed) ||
      new Date(parsed).toISOString().slice(0, 10) !== date) {
    throw new InputError("日期须为有效的 YYYY-MM-DD");
  }
  return parsed / 1000;
}

type ClickCounts = {
  clicks: number;
  bounced_clicks: number;
  non_bounce_clicks: number;
  attributed_orders: number;
};
type ClickRow = ClickCounts & { day: string; restaurant_id: string; window_id: string };
type RestaurantClicks = ClickCounts & {
  day: string;
  restaurant_id: string;
  main_clicks: number;
  main: ClickCounts;
  windows: (ClickCounts & { window_id: string })[];
};
const emptyCounts = (): ClickCounts => ({ clicks: 0, bounced_clicks: 0, non_bounce_clicks: 0, attributed_orders: 0 });

export async function getDailyStats(db: D1Database, params: URLSearchParams, now: number) {
  const to = params.get("to") ?? hongKongDay(now);
  const toSeconds = dateSeconds(to);
  // dateSeconds interprets dates as midnight UTC, which also produces the same calendar label in HK.
  const from = params.get("from") ?? hongKongDay(toSeconds - 13 * DAY_SECONDS);
  const fromSeconds = dateSeconds(from);
  if (fromSeconds > toSeconds || toSeconds - fromSeconds >= 90 * DAY_SECONDS)
    throw new InputError("统计日期范围须为 1 至 90 天");
  const [days, clicks] = await db.batch([
    db.prepare(`SELECT day,catalog_requests,catalog_errors,ranking_errors,health_errors,
      outbound_clicks,bounced_clicks,outbound_clicks-bounced_clicks AS non_bounce_clicks,
      attributed_orders,unique_click_visitors,redirect_errors,
      contribution_attempts,contribution_successes,contribution_errors
      FROM daily_site_stats WHERE day BETWEEN ? AND ? ORDER BY day`).bind(from, to),
    db.prepare(`SELECT day,restaurant_id,window_id,clicks,bounced_clicks,
      clicks-bounced_clicks AS non_bounce_clicks,attributed_orders FROM daily_outbound_clicks
      WHERE day BETWEEN ? AND ? ORDER BY day,restaurant_id,window_id`).bind(from, to),
  ]);
  const restaurants = new Map<string, RestaurantClicks>();
  for (const { day, restaurant_id, window_id, ...counts } of clicks.results as ClickRow[]) {
    const key = `${day}:${restaurant_id}`;
    let restaurant = restaurants.get(key);
    if (!restaurant) {
      restaurant = { day, restaurant_id, ...emptyCounts(), main_clicks: 0, main: emptyCounts(), windows: [] };
      restaurants.set(key, restaurant);
    }
    restaurant.clicks += counts.clicks;
    restaurant.bounced_clicks += counts.bounced_clicks;
    restaurant.non_bounce_clicks += counts.non_bounce_clicks;
    restaurant.attributed_orders += counts.attributed_orders;
    if (window_id) restaurant.windows.push({ window_id, ...counts });
    else {
      restaurant.main_clicks = counts.clicks;
      restaurant.main = counts;
    }
  }
  return {
    timezone: "Asia/Hong_Kong", from, to,
    bounce_threshold_seconds: BOUNCE_THRESHOLD_SECONDS,
    attribution_window_seconds: ATTRIBUTION_WINDOW_SECONDS,
    days: days.results,
    restaurants: [...restaurants.values()],
  };
}
