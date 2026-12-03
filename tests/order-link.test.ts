import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { BOUNCE_ENDPOINT, BOUNCE_THRESHOLD_SECONDS, isClickId, ORDER_VISITOR_COOKIE } from "../shared/click-metrics";
import { OrderLink, watchOrderReturns } from "../src/order-link";

const origin = "https://example.com";

function browser(t: TestContext, acceptsBeacon: boolean) {
  const storage = new Map<string, string>();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible", cookie: "" });
  const win = Object.assign(new EventTarget(), { setTimeout() {} });
  const beacons: { url: string; body: Blob }[] = [];
  const restoreGlobals: (() => void)[] = [];
  const setGlobal = (key: string, value: unknown) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    restoreGlobals.push(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  };
  setGlobal("document", doc);
  setGlobal("window", win);
  setGlobal("location", new URL(origin));
  setGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  setGlobal("navigator", { sendBeacon(url: string, body: Blob) {
    beacons.push({ url, body });
    return acceptsBeacon;
  } });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const stop = watchOrderReturns();
  t.after(() => {
    stop();
    for (const restore of restoreGlobals) restore();
  });
  function orderClick(metaKey = false) {
    const link = { href: origin + "/go/restaurant/test", target: "", getAttribute: () => "/go/restaurant/test" };
    const event = { currentTarget: link, defaultPrevented: false, button: 0, metaKey };
    OrderLink({ href: link.href }).props.onClick(event);
    return new URL(link.href).searchParams.get("cid");
  }
  function visibility(state: string) {
    doc.visibilityState = state;
    doc.dispatchEvent(new Event("visibilitychange"));
  }
  return { doc, win, beacons, fetch, orderClick, visibility };
}

test("order links keep modifier opens native and send one beacon only after leaving and returning", async t => {
  const app = browser(t, true);
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  assert.equal(app.orderClick(true), null);
  const cid = app.orderClick();
  assert.ok(isClickId(cid));
  assert.match(app.doc.cookie, new RegExp(`^${ORDER_VISITOR_COOKIE}=`));
  app.win.dispatchEvent(new Event("focus"));
  assert.equal(app.beacons.length, 0);

  now += 2000; // Time spent opening the merchant page is outside the return interval.
  app.visibility("hidden");
  now += 1000;
  app.visibility("visible");
  app.win.dispatchEvent(new Event("focus"));
  app.win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  assert.equal(app.beacons.length, 1);
  assert.equal(app.beacons[0].url, BOUNCE_ENDPOINT);
  assert.deepEqual(JSON.parse(await app.beacons[0].body.text()), { cid, elapsed_ms: 1000 });
});

test("pageshow restores a fast return with keepalive fallback and expires a threshold-length absence", t => {
  const app = browser(t, false);
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const cid = app.orderClick();
  now += 1000;
  app.win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  assert.equal(app.fetch.mock.callCount(), 1);
  assert.deepEqual(app.fetch.mock.calls[0].arguments, [
    BOUNCE_ENDPOINT, { method: "POST", body: JSON.stringify({ cid, elapsed_ms: 1000 }),
      keepalive: true, headers: { "Content-Type": "application/json" } },
  ]);

  app.orderClick();
  app.win.dispatchEvent(new Event("pagehide"));
  now += BOUNCE_THRESHOLD_SECONDS * 1000;
  app.win.dispatchEvent(new Event("focus"));
  assert.equal(app.beacons.length, 1);
  assert.equal(app.fetch.mock.callCount(), 1);
});

test("blur and focus can observe a return without visibility or page events", async t => {
  const app = browser(t, true);
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const cid = app.orderClick();
  app.win.dispatchEvent(new Event("blur"));
  now += 1000;
  app.win.dispatchEvent(new Event("focus"));
  assert.equal(app.beacons.length, 1);
  assert.deepEqual(JSON.parse(await app.beacons[0].body.text()), { cid, elapsed_ms: 1000 });
});
