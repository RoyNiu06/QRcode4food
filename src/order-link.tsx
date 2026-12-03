import type { ComponentPropsWithoutRef } from "react";
import {
  ATTRIBUTION_WINDOW_SECONDS,
  BOUNCE_ENDPOINT,
  CLICK_ID_PARAM,
  isBounceElapsed,
  isClickId,
  ORDER_VISITOR_COOKIE,
  orderVisitorId,
} from "../shared/click-metrics";

const STORAGE_KEY = "qr-pending-order-click";
type PendingClick = { cid: string; leaveAt: number; left: boolean };
let fallback: PendingClick | null | undefined;

function rememberClick(click: PendingClick | null) {
  fallback = click;
  try {
    if (click) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(click));
    else sessionStorage.removeItem(STORAGE_KEY);
    fallback = undefined;
  } catch {
    // Browsers with storage blocked can still observe a return to the same document.
  }
}

function readClick(): PendingClick | null {
  if (fallback !== undefined) return fallback;
  try {
    const click = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || "null");
    return click && isClickId(click.cid) && Number.isFinite(click.leaveAt) && typeof click.left === "boolean"
      ? click : null;
  } catch {
    return null;
  }
}

function reportBounce(cid: string, elapsed_ms: number) {
  const body = JSON.stringify({ cid, elapsed_ms });
  try {
    if (navigator.sendBeacon?.(BOUNCE_ENDPOINT, new Blob([body], { type: "application/json" }))) return;
  } catch {
    // Fall back to an ordinary beacon-sized fetch on browsers that reject sendBeacon.
  }
  void fetch(BOUNCE_ENDPOINT, {
    method: "POST", body, keepalive: true, headers: { "Content-Type": "application/json" },
  }).catch(() => {});
}

function refreshOrderVisitor() {
  try {
    const id = orderVisitorId(document.cookie) ?? crypto.randomUUID();
    const secure = location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${ORDER_VISITOR_COOKIE}=${id}; Path=/; Max-Age=${ATTRIBUTION_WINDOW_SECONDS * 2}; SameSite=Lax${secure}`;
  } catch {
    // Cookie blocking must not affect ordering or prevent the per-click return signal.
  }
}

export function watchOrderReturns() {
  function noteDeparture() {
    const click = readClick();
    if (click && !click.left) {
      const leaveAt = Date.now();
      rememberClick(isBounceElapsed(leaveAt - click.leaveAt) ? { ...click, leaveAt, left: true } : null);
    }
  }
  function noteReturn(historyReturn = false) {
    if (document.visibilityState !== "visible") return;
    const click = readClick();
    if (!click || (!click.left && !historyReturn)) return;
    rememberClick(null);
    const elapsed = Date.now() - click.leaveAt;
    if (isBounceElapsed(elapsed)) reportBounce(click.cid, elapsed);
  }
  function historyTraversal() {
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    return navigation?.type === "back_forward";
  }
  const onVisibility = () => {
    if (document.visibilityState === "hidden") noteDeparture();
    else noteReturn();
  };
  const onPageShow = (event: PageTransitionEvent) => noteReturn(event.persisted || historyTraversal());
  const onFocus = () => noteReturn();
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", noteDeparture);
  window.addEventListener("blur", noteDeparture);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("focus", onFocus);
  noteReturn(historyTraversal());
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", noteDeparture);
    window.removeEventListener("blur", noteDeparture);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("focus", onFocus);
  };
}

export function OrderLink({ onClick, ...props }: ComponentPropsWithoutRef<"a">) {
  return <a {...props} onClick={event => {
    onClick?.(event);
    const link = event.currentTarget;
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey ||
        event.shiftKey || event.altKey || (link.target && link.target !== "_self")) return;
    const cid = globalThis.crypto?.randomUUID?.();
    const href = link.getAttribute("href");
    if (!cid || !href) return;
    const tracked = new URL(link.href);
    tracked.searchParams.set(CLICK_ID_PARAM, cid);
    refreshOrderVisitor();
    rememberClick({ cid, leaveAt: Date.now(), left: false });
    link.href = tracked.href;
    // Keep the native navigation, and restore the link for later opens or copies.
    window.setTimeout(() => {
      if (link.href === tracked.href) link.setAttribute("href", href);
    }, 0);
  }} />;
}
