import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { ATTRIBUTION_WINDOW_SECONDS, BOUNCE_ENDPOINT, BOUNCE_THRESHOLD_SECONDS, ORDER_VISITOR_COOKIE } from "../shared/click-metrics";
import worker from "../worker/index";
import { BOUNCE_REPORT_WINDOW_SECONDS } from "../worker/click-attribution";
import { hongKongDay } from "../worker/daily-stats";
import { digest } from "../worker/security";

const origin = "https://example.com";
const restaurant = "10000000-0000-0000-0000-000000000000";
const windowId = "20000000-0000-0000-0000-000000000000";
const clickPath = `/go/restaurant/${restaurant}`;
const statsPath = "/api/admin/stats/daily";
const migrationsDir = new URL("../migrations/", import.meta.url);
const migrationFiles = readdirSync(migrationsDir).filter(file => file.endsWith(".sql")).sort();
const migrations = migrationFiles.map(file => readFileSync(new URL(file, migrationsDir), "utf8"));

function harness(t: TestContext) {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of migrations) sqlite.exec(migration);
  t.after(() => sqlite.close());
  const logs: string[] = [];
  t.mock.method(console, "error", (message: string) => { logs.push(message); });

  class Statement {
    constructor(readonly sql: string, readonly args: SQLInputValue[] = []) {}
    bind(...args: SQLInputValue[]) { return new Statement(this.sql, args); }
    async first() { return sqlite.prepare(this.sql).get(...this.args) ?? null; }
    async all() { return this.execute(); }
    async run() { return this.execute(); }
    execute() {
      const results = sqlite.prepare(this.sql).all(...this.args);
      const meta = sqlite.prepare("SELECT changes() AS changes").get();
      return { results, meta };
    }
  }
  const db = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map(statement => statement.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const objectIds = new Set<string>();
  let putCount = 0;
  const images = {
    async put(key: string) { ++putCount; objectIds.add(key); },
    async delete(keys: string[]) { for (const key of keys) objectIds.delete(key); },
  };
  const env = { DB: db, IMAGES: images, AUTH_SECRET: "local-test-only" } as unknown as Env;
  const tasks: Promise<unknown>[] = [];
  const ctx = { waitUntil(promise: Promise<unknown>) { tasks.push(promise); } } as ExecutionContext;
  const flush = async () => { await Promise.all(tasks.splice(0)); };
  const call = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(origin + path, init), env, ctx);
  const quota = async (cookie = "") => {
    const headers = new Headers();
    if (cookie) headers.set("Cookie", cookie);
    const response = await call("/api/contribute/quota", { headers });
    const token = response.headers.get("Set-Cookie")?.split(";")[0] || cookie;
    return { result: await response.json() as { used: number; resets_at: number }, cookie: token };
  };
  const seedRestaurant = () => {
    sqlite.prepare("INSERT INTO restaurants(id,name,url,status) VALUES(?,?,?,'published')")
      .run(restaurant, "Test eatery", "https://merchant.example/order");
    sqlite.prepare("INSERT INTO windows(id,restaurant_id,name,url) VALUES(?,?,?,?)")
      .run(windowId, restaurant, "Window", "https://merchant.example/window");
  };
  const adminHeaders = async () => {
    const token = "a".repeat(64);
    sqlite.exec("INSERT INTO admin(id,password_hash,salt,must_change) VALUES(1,'test','test',0)");
    sqlite.prepare("INSERT INTO sessions VALUES(?,?,1)")
      .run(await digest(token), Math.floor(Date.now() / 1000) + 3600);
    return { Cookie: `qr_session=${token}` };
  };
  const day = () => hongKongDay(Date.now() / 1000);
  const site = (date = day()) =>
    sqlite.prepare("SELECT * FROM daily_site_stats WHERE day=?").get(date);
  return { sqlite, db, env, ctx, daily: site, day, call, flush, images, logs, objectIds,
    putCount: () => putCount, quota, seedRestaurant, adminHeaders };
}

function useTestCache(t: TestContext) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const entries = new Map<string, { response: Response; expires: number }>();
  Object.defineProperty(globalThis, "caches", { configurable: true, value: {
    default: {
      async match(key: Request) {
        const entry = entries.get(key.url);
        return entry && entry.expires > Date.now() ? entry.response.clone() : undefined;
      },
      async put(key: Request, response: Response) {
        assert.equal(response.headers.get("Cache-Control"), "public, max-age=60");
        entries.set(key.url, { response, expires: Date.now() + 60_000 });
      },
    },
  } });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "caches", descriptor);
    else Reflect.deleteProperty(globalThis, "caches");
  });
  return entries;
}

function submitForm(name = "Community eatery") {
  const form = new FormData();
  form.set("restaurant_name", name);
  const png = new Uint8Array(24);
  png.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  new DataView(png.buffer).setUint32(16, 1);
  new DataView(png.buffer).setUint32(20, 1);
  form.set("image", new Blob([png], { type: "image/png" }), "qr.png");
  return form;
}

function submitRequest(cookie: string, body: FormData): RequestInit {
  return { method: "POST", headers: { Origin: origin, Cookie: cookie }, body };
}

function bounceRequest(cid: string, elapsed_ms: number, requestOrigin = origin): RequestInit {
  return {
    method: "POST", headers: { Origin: requestOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ cid, elapsed_ms }),
  };
}

test("area migration classifies explicit CUHK listings and preserves their original addresses", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const areaMigration = migrationFiles.indexOf("0008_restaurant_areas.sql");
    for (const sql of migrations.slice(0, areaMigration)) sqlite.exec(sql);
    sqlite.exec(`INSERT INTO restaurants(id,name,address,url) VALUES
      ('a','CUHK联合书院餐厅（开心轩）','香港中文大学',''),
      ('b','另一个校内窗口','香港中文大學 · 餘下位置',''),
      ('c','附近餐厅','商场二楼','');
      INSERT INTO contributions(id,browser_hash,restaurant_id,restaurant_name)
      VALUES ('d','browser','a','补充一个窗口');`);
    sqlite.exec(migrations[areaMigration]);
    const entries = sqlite.prepare("SELECT name, area, address FROM restaurants ORDER BY id").all();
    assert.deepEqual(entries.map(row => [row.area, row.address]), [
      ["cuhk", "香港中文大学"], ["cuhk", "香港中文大學 · 餘下位置"], ["cityu", "商场二楼"],
    ]);
    assert.equal(sqlite.prepare("SELECT area FROM contributions WHERE id='d'").get()?.area, "cuhk");
  } finally {
    sqlite.close();
  }
});

test("restaurant areas survive edits and reviewed submissions independently of addresses", async t => {
  const app = harness(t);
  const admin = await app.adminHeaders();
  const jsonHeaders = { ...admin, Origin: origin, "Content-Type": "application/json" };
  const payload = { name: "New campus fixture", address: "Teaching block 2/F", status: "published" };
  const created = await app.call("/api/admin/restaurants", { method: "POST", headers: jsonHeaders,
    body: JSON.stringify({ ...payload, area: "cuhk" }) });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };
  const route = `/api/admin/restaurants/${id}`;
  assert.equal((await app.call(route, { method: "PUT", headers: jsonHeaders,
    body: JSON.stringify(payload) })).status, 200);
  assert.equal((await app.call(route, { method: "PUT", headers: jsonHeaders,
    body: JSON.stringify({ ...payload, area: "unknown" }) })).status, 400);

  const form = new FormData();
  const details = { mode: "restaurant", include_main: false, restaurant_name: "Approved fixture", area: "cityu" };
  form.set("details", JSON.stringify(details));
  const submitted = await app.call("/api/contributions", { method: "POST", headers: { Origin: origin }, body: form });
  assert.equal(submitted.status, 201);
  const { id: submissionId } = await submitted.json() as { id: string };
  const reviewRoute = `/api/admin/contributions/${submissionId}`;
  assert.equal((await app.call(reviewRoute, { method: "PUT", headers: jsonHeaders,
    body: JSON.stringify({ ...details, area: "cuhk" }) })).status, 200);
  assert.equal((await app.call(`${reviewRoute}/approve`, {
    method: "POST", headers: jsonHeaders,
  })).status, 200);

  const response = await app.call("/api/catalog");
  const { restaurants } = await response.json() as { restaurants: { name: string; area: string; address: string }[] };
  assert.deepEqual(restaurants.map(({ name, area, address }) => [name, area, address]).sort(), [
    ["Approved fixture", "cuhk", ""], [payload.name, "cuhk", payload.address],
  ]);
  await app.flush();
});

test("catalog counts edge hits, normalizes keys, and expires after 60 seconds", async t => {
  const app = harness(t);
  const cache = useTestCache(t);
  const start = Date.parse("2026-12-02T08:00:00Z");
  let now = start;
  t.mock.method(Date, "now", () => now);
  const first = await app.call("/api/catalog");
  assert.equal((await first.json() as { restaurants: unknown[] }).restaurants.length, 0);
  assert.match(first.headers.get("Cache-Control")!, /max-age=0/);
  await app.flush();
  app.seedRestaurant();
  now = start + 59_999;
  const hit = await app.call("/api/catalog?unrelated=1");
  assert.equal((await hit.json() as { restaurants: unknown[] }).restaurants.length, 0);
  await app.flush();
  now = start + 60_000;
  const expired = await app.call("/api/catalog");
  assert.equal((await expired.json() as { restaurants: unknown[] }).restaurants.length, 1);
  await app.flush();
  assert.equal(cache.size, 1);
  assert.equal(app.daily()?.catalog_requests, 3);
});

test("invalid rankings and 5xx responses stay out of cache; today rolls over at HK midnight", async t => {
  const app = harness(t);
  const cache = useTestCache(t);
  const start = Date.parse("2026-12-02T15:59:59Z");
  let now = start;
  t.mock.method(Date, "now", () => now);
  assert.equal((await app.call("/api/rankings?period=bad")).status, 400);
  app.sqlite.exec("ALTER TABLE raffle_settings RENAME TO unavailable_raffle");
  const failure = await app.call("/api/catalog");
  assert.equal(failure.status, 500);
  assert.equal(failure.headers.get("Cache-Control"), "no-store");
  await app.flush();
  assert.equal(cache.size, 0);
  assert.equal(app.daily()?.catalog_errors, 1);
  app.sqlite.exec("ALTER TABLE unavailable_raffle RENAME TO raffle_settings");
  const today = await app.call("/api/rankings?unit=restaurant");
  assert.equal((await today.json() as { as_of: number }).as_of, start / 1000);
  await app.flush();
  await app.call("/api/rankings?other=ignored&period=today");
  await app.flush();
  assert.equal(cache.size, 1);
  now += 1000;
  const nextDay = await app.call("/api/rankings");
  assert.equal((await nextDay.json() as { as_of: number }).as_of, now / 1000);
  await app.call("/api/rankings?unit=window&period=week");
  await app.flush();
  assert.equal(cache.size, 3);
});

test("rankings exclude bounces and wait for unsettled clicks in both comparison periods", async t => {
  const app = harness(t);
  app.seedRestaurant();
  const start = Date.parse("2026-12-02T08:00:00Z");
  let now = start;
  t.mock.method(Date, "now", () => now);
  const seconds = start / 1000;
  const settled = seconds - BOUNCE_REPORT_WINDOW_SECONDS - 5;
  const pending = seconds - 5;
  const seed = app.sqlite.prepare(`INSERT INTO outbound_clicks
    (id,restaurant_id,window_id,clicked_at,bounced_at) VALUES(?,?,?,?,?)`);
  seed.run("main", restaurant, null, settled, null);
  seed.run("window", restaurant, windowId, settled, null);
  seed.run("bounced", restaurant, windowId, settled, settled + 1);
  seed.run("pending", restaurant, windowId, pending, null);
  seed.run("previous", restaurant, windowId, settled - 86400, null);
  seed.run("previous-pending", restaurant, windowId, pending - 86400, null);
  seed.run("previous-bounce", restaurant, windowId, settled - 86400, settled + 1 - 86400);
  async function ranking(query: string) {
    const response = await app.call("/api/rankings?" + query);
    assert.equal(response.status, 200);
    const { items } = await response.json() as {
      items: { id: string; count: number; previous_count: number }[];
    };
    return items;
  }
  const [total] = await ranking("period=today&unit=restaurant");
  assert.deepEqual([total.count, total.previous_count], [2, 1]);
  const counter = (await ranking("period=24h&unit=window")).find(item => item.id === windowId)!;
  assert.deepEqual([counter.count, counter.previous_count], [1, 1]);

  now += BOUNCE_REPORT_WINDOW_SECONDS * 1000;
  const [updated] = await ranking("period=today&unit=restaurant");
  assert.deepEqual([updated.count, updated.previous_count], [3, 2]);
  assert.equal(app.sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_clicks").get()?.n, 7);
});

test("redirect returns before its D1 batch and survives a background write rejection", { timeout: 2000 }, async t => {
  const app = harness(t);
  app.seedRestaurant();
  const batch = app.db.batch;
  let rejectWrite!: (error: Error) => void;
  const blocked = new Promise<void>((_, reject) => { rejectWrite = reject; });
  t.mock.method(app.db, "batch", async (writes: Parameters<typeof batch>[0]) => {
    if (writes.some(write => write.sql.includes("INSERT INTO outbound_clicks"))) await blocked;
    return batch(writes);
  });
  const response = await app.call(clickPath);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Location"), "https://merchant.example/order");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  rejectWrite(new Error("D1 unavailable for analytics write"));
  await app.flush();
  assert.ok(app.logs.some(log => log.includes("outbound_click_write_failed")));
  assert.equal(app.daily(), undefined);
  app.sqlite.exec("ALTER TABLE restaurants RENAME TO unavailable_restaurants");
  assert.equal((await app.call(clickPath)).status, 500);
  await app.flush();
  assert.equal(app.daily()?.redirect_errors, 1);
});

test("daily clicks dedupe visitors and preserve restaurant/window counts after pruning", async t => {
  const app = harness(t);
  app.seedRestaurant();
  const clickedDay = "2026-11-01";
  let now = Date.parse("2026-11-01T15:59:59Z");
  t.mock.method(Date, "now", () => now);
  const visitor = { "CF-Connecting-IP": "192.0.2.1", "User-Agent": "Test UA" };
  for (const path of [clickPath, clickPath, `/go/window/${windowId}`]) {
    assert.equal((await app.call(path, { headers: visitor })).status, 302);
  }
  await app.flush();
  assert.equal(app.daily(clickedDay)?.unique_click_visitors, 1);
  now += 1000;
  await app.call(clickPath, { headers: visitor });
  await app.call(clickPath); // Without a trusted visitor signal, only the click is counted.
  await app.flush();
  assert.equal(app.daily("2026-11-02")?.outbound_clicks, 2);
  assert.equal(app.daily("2026-11-02")?.unique_click_visitors, 1);
  assert.equal(app.sqlite.prepare("SELECT COUNT(DISTINCT visitor_hash) AS n FROM daily_click_visitors").get()?.n, 2);
  now = Date.parse("2026-12-03T04:00:00Z");
  await worker.scheduled({} as ScheduledController, app.env);
  assert.equal(app.sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_clicks").get()?.n, 0);
  assert.equal(app.sqlite.prepare("SELECT COUNT(*) AS n FROM daily_click_visitors").get()?.n, 0);
  assert.equal(app.sqlite.prepare("SELECT COUNT(*) AS n FROM recent_order_clicks").get()?.n, 0);
  app.sqlite.prepare("DELETE FROM restaurants WHERE id=?").run(restaurant);
  const headers = await app.adminHeaders();
  const result = await app.call(statsPath + "?from=2026-11-01&to=2026-11-02", { headers });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  const report = await result.json() as {
    days: { outbound_clicks: number; unique_click_visitors: number; attributed_orders: number }[];
    restaurants: unknown[];
  };
  assert.deepEqual(report.days.map(day => [day.outbound_clicks, day.unique_click_visitors, day.attributed_orders]),
    [[3, 1, 0], [2, 1, 2]]);
  assert.deepEqual(report.restaurants[0], {
    day: clickedDay, restaurant_id: restaurant, clicks: 3, main_clicks: 2,
    bounced_clicks: 0, non_bounce_clicks: 3, attributed_orders: 0,
    main: { clicks: 2, bounced_clicks: 0, non_bounce_clicks: 2, attributed_orders: 0 },
    windows: [{ window_id: windowId, clicks: 1, bounced_clicks: 0, non_bounce_clicks: 1, attributed_orders: 0 }],
  });
});

test("last-click attribution follows the same browser across networks and falls back when the last click bounces", async t => {
  const app = harness(t);
  app.seedRestaurant();
  const otherRestaurant = "30000000-0000-0000-0000-000000000000";
  app.sqlite.prepare("INSERT INTO restaurants(id,name,url,status) VALUES(?,?,?,'published')")
    .run(otherRestaurant, "Other eatery", "https://merchant.example/other");
  let now = Date.parse("2026-12-02T08:00:00Z");
  t.mock.method(Date, "now", () => now);
  const Cookie = `${ORDER_VISITOR_COOKIE}=${crypto.randomUUID()}`;
  const last = crypto.randomUUID();
  const headers = { Cookie, "CF-Connecting-IP": "192.0.2.1" };
  await app.call(clickPath, { headers });
  now += (ATTRIBUTION_WINDOW_SECONDS * 1000) / 2;
  const redirect = await app.call(`/go/restaurant/${otherRestaurant}?cid=${last}`, {
    headers: { ...headers, "CF-Connecting-IP": "192.0.2.2" },
  });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("Location"), "https://merchant.example/other");
  await app.flush();
  const attributedTo = () => app.sqlite.prepare(`SELECT restaurant_id FROM daily_outbound_clicks WHERE attributed_orders=1`).get()?.restaurant_id;
  assert.equal(attributedTo(), otherRestaurant);

  now += BOUNCE_THRESHOLD_SECONDS * 1000 - 1;
  const report = bounceRequest(last, BOUNCE_THRESHOLD_SECONDS * 1000 - 1);
  assert.equal((await app.call(BOUNCE_ENDPOINT, report)).status, 204);
  assert.equal((await app.call(BOUNCE_ENDPOINT, report)).status, 204);
  assert.equal(attributedTo(), restaurant);
  assert.equal(app.daily()?.outbound_clicks, 2);
  assert.equal(app.daily()?.bounced_clicks, 1);
  assert.equal(app.daily()?.attributed_orders, 1);
  assert.equal(app.sqlite.prepare("SELECT COUNT(*) AS n FROM outbound_clicks WHERE bounced_at IS NOT NULL").get()?.n, 1);

  const admin = await app.adminHeaders();
  const response = await app.call(statsPath, { headers: admin });
  const totals = (await response.json() as { days: Record<string, number>[] }).days.at(-1)!;
  assert.deepEqual([totals.outbound_clicks, totals.bounced_clicks, totals.non_bounce_clicks, totals.attributed_orders],
    [2, 1, 1, 1]);
});

test("an early bounce is applied when the click write arrives; late or cross-origin reports do not mark clicks", { timeout: 2000 }, async t => {
  const app = harness(t);
  app.seedRestaurant();
  let now = Date.parse("2026-12-02T08:00:00Z");
  t.mock.method(Date, "now", () => now);
  const batch = app.db.batch;
  let unblock!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  t.mock.method(app.db, "batch", async (writes: Parameters<typeof batch>[0]) => {
    if (writes.some(write => write.sql.includes("INSERT INTO outbound_clicks"))) await blocked;
    return batch(writes);
  });
  const early = crypto.randomUUID();
  assert.equal((await app.call(`${clickPath}?cid=${early}`)).status, 302);
  now += 1000;
  assert.equal((await app.call(BOUNCE_ENDPOINT, bounceRequest(early, 1000, "https://other.example"))).status, 403);
  assert.equal((await app.call(BOUNCE_ENDPOINT, bounceRequest("bad-id", 1000))).status, 400);
  assert.equal((await app.call(BOUNCE_ENDPOINT, bounceRequest(early, BOUNCE_THRESHOLD_SECONDS * 1000))).status, 400);
  assert.equal((await app.call(BOUNCE_ENDPOINT, bounceRequest(early, 1000))).status, 204);
  assert.equal(app.daily(), undefined);
  unblock();
  await app.flush();
  assert.equal(app.daily()?.bounced_clicks, 1);
  assert.equal(app.daily()?.attributed_orders, 0);

  const late = crypto.randomUUID();
  assert.equal((await app.call(`${clickPath}?cid=${late}`)).status, 302);
  await app.flush();
  now += (BOUNCE_THRESHOLD_SECONDS + 60) * 1000;
  assert.equal((await app.call(BOUNCE_ENDPOINT, bounceRequest(late, 1000))).status, 204);
  assert.equal(app.daily()?.bounced_clicks, 1);
  assert.equal(app.daily()?.attributed_orders, 1);
});

test("only non-bounced clicks bridge the rolling window; a gap of exactly 30 minutes starts a new attribution", async t => {
  const app = harness(t);
  app.seedRestaurant();
  const first = Date.parse("2026-12-02T08:00:00Z");
  const period = ATTRIBUTION_WINDOW_SECONDS * 1000;
  let now = first;
  t.mock.method(Date, "now", () => now);
  const headers = { "CF-Connecting-IP": "192.0.2.1", "User-Agent": "Rolling test" };
  const bridge = crypto.randomUUID();
  await app.call(clickPath, { headers });
  now = first + period - 1000;
  await app.call(`${clickPath}?cid=${bridge}`, { headers });
  now = first + period;
  await app.call(`/go/window/${windowId}`, { headers });
  await app.flush();
  assert.equal(app.daily()?.attributed_orders, 1);
  now += 1000;
  await app.call(BOUNCE_ENDPOINT, bounceRequest(bridge, 2000));
  assert.equal(app.daily()?.outbound_clicks, 3);
  assert.equal(app.daily()?.bounced_clicks, 1);
  assert.equal(app.daily()?.attributed_orders, 2);
  const windows = app.sqlite.prepare("SELECT window_id,attributed_orders FROM daily_outbound_clicks ORDER BY window_id").all();
  assert.deepEqual(windows.map(row => [row.window_id, row.attributed_orders]), [["", 1], [windowId, 1]]);
});

test("health checks settings; daily reporting requires admin and validates date range", async t => {
  const app = harness(t);
  assert.equal((await app.call("/api/health")).status, 200);
  app.sqlite.exec("DELETE FROM settings");
  const unhealthy = await app.call("/api/health");
  assert.equal(unhealthy.status, 503);
  assert.deepEqual(await unhealthy.json(), { ok: false });
  await app.flush();
  assert.equal(app.daily()?.health_errors, 1);
  assert.equal((await app.call(statsPath)).status, 401);
  const headers = await app.adminHeaders();
  for (const query of ["from=2026-02-30", "from=2026-01-01&to=2026-07-01", "from=2026-12-02&to=2026-12-01"])
    assert.equal((await app.call(`${statsPath}?${query}`, { headers })).status, 400);
  app.sqlite.exec("UPDATE admin SET must_change=1");
  assert.equal((await app.call(statsPath, { headers })).status, 403);
});

test("concurrent submissions reserve quota before R2 and full quota skips reading the body", async t => {
  const app = harness(t);
  const { cookie } = await app.quota();
  const requests = Array.from({ length: 12 }, (_, index) =>
    app.call("/api/contributions", submitRequest(cookie, submitForm(`Proposal ${index}`))));
  const statuses = (await Promise.all(requests)).map(response => response.status);
  assert.equal(statuses.filter(status => status === 201).length, 10);
  assert.equal(statuses.filter(status => status === 429).length, 2);
  assert.equal(app.putCount(), 10);
  let pulls = 0;
  const body = new ReadableStream({ pull(controller) { ++pulls; controller.close(); } }, { highWaterMark: 0 });
  const response = await app.call("/api/contributions", {
    method: "POST", headers: {
      Origin: origin, Cookie: cookie, "Content-Type": "multipart/form-data; boundary=test",
    }, body, duplex: "half",
  } as RequestInit);
  assert.equal(response.status, 429);
  assert.equal(pulls, 0);
  await app.flush();
  assert.equal(app.daily()?.contribution_attempts, 13);
  assert.equal(app.daily()?.contribution_successes, 10);
  assert.equal(app.sqlite.prepare("SELECT COUNT(*) AS n FROM contribution_upload_staging").get()?.n, 0);
});

test("failed D1 submission rolls back quota and R2; an interrupted cleanup remains retryable", async t => {
  const app = harness(t);
  const { cookie } = await app.quota();
  app.sqlite.exec(`CREATE TRIGGER reject_test_contribution BEFORE INSERT ON contributions
    BEGIN SELECT RAISE(ABORT, 'test D1 failure'); END;`);
  const deleteMock = t.mock.method(app.images, "delete", async () => { throw new Error("test R2 failure"); });
  assert.equal((await app.call("/api/contributions", submitRequest(cookie, submitForm()))).status, 500);
  assert.equal((await app.quota(cookie)).result.used, 0);
  assert.equal((await app.quota(cookie)).result.resets_at, 0);
  assert.equal(app.objectIds.size, 1);
  assert.equal(app.sqlite.prepare("SELECT refunded FROM contribution_upload_staging").get()?.refunded, 1);
  deleteMock.mock.restore();
  app.sqlite.exec("DROP TRIGGER reject_test_contribution; UPDATE contribution_upload_staging SET cleanup_after=0");
  const success = await app.call("/api/contributions", submitRequest(cookie, submitForm()));
  assert.equal(success.status, 201);
  await app.flush();
  await worker.scheduled({} as ScheduledController, app.env);
  assert.equal((await app.quota(cookie)).result.used, 1);
  assert.equal(app.objectIds.size, 1);
  assert.equal(app.sqlite.prepare("SELECT COUNT(*) AS n FROM contribution_upload_staging").get()?.n, 0);
  assert.equal(app.daily()?.contribution_successes, 1);
  assert.equal(app.daily()?.contribution_errors, 1);
});

test("partial R2 upload failure deletes all staged objects and refunds the slot", async t => {
  const app = harness(t);
  const { cookie } = await app.quota();
  const form = submitForm();
  form.set("details", JSON.stringify({
    mode: "restaurant", include_main: true, restaurant_name: "Proposal",
    windows: [{ name: "Window" }],
  }));
  form.set("main_image", form.get("image")!);
  form.set("window_image_0", form.get("image")!);
  form.delete("image");
  const put = app.images.put;
  t.mock.method(app.images, "put", async (key: string) => {
    await put(key);
    if (app.putCount() === 2) throw new Error("test put interrupted after creating an object");
  });
  assert.equal((await app.call("/api/contributions", submitRequest(cookie, form))).status, 500);
  await app.flush();
  assert.equal(app.putCount(), 2);
  assert.equal(app.objectIds.size, 0);
  assert.equal((await app.quota(cookie)).result.used, 0);
  assert.equal(app.sqlite.prepare("SELECT COUNT(*) AS n FROM contribution_upload_staging").get()?.n, 0);
  assert.equal(app.sqlite.prepare("SELECT COUNT(*) AS n FROM contributions").get()?.n, 0);
});
