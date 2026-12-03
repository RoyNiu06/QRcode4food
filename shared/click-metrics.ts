export const BOUNCE_THRESHOLD_SECONDS = 30;
export const ATTRIBUTION_WINDOW_SECONDS = 30 * 60;

export const CLICK_ID_PARAM = "cid";
export const BOUNCE_ENDPOINT = "/api/clicks/bounce";
export const ORDER_VISITOR_COOKIE = "qr_order_visitor";

export function isClickId(value: unknown): value is string {
  return typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

export function isBounceElapsed(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) &&
    value >= 0 && value < BOUNCE_THRESHOLD_SECONDS * 1000;
}

export function orderVisitorId(cookieHeader: string): string | null {
  const prefix = ORDER_VISITOR_COOKIE + "=";
  const id = cookieHeader.split(";").map(part => part.trim())
    .find(part => part.startsWith(prefix))?.slice(prefix.length);
  return isClickId(id) ? id : null;
}
