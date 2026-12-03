import { inBackground, logBackgroundError } from "./background";

export async function publicCache(
  url: URL,
  ctx: ExecutionContext,
  load: () => Promise<Response>,
): Promise<Response> {
  const cache = (globalThis.caches as (CacheStorage & { readonly default?: Cache }) | undefined)?.default;
  const key = new Request(url.toString());
  let response: Response | undefined;
  try {
    response = await cache?.match(key);
  } catch (error) {
    logBackgroundError("public_cache_read_failed", error);
  }
  if (!response) {
    response = await load();
    if (response.status !== 200 || response.headers.has("Set-Cookie")) return response;
    if (cache) {
      const entry = response.clone();
      entry.headers.set("Cache-Control", "public, max-age=60");
      inBackground(ctx, "public_cache_write_failed", () => cache.put(key, entry));
    }
  }
  const result = new Response(response.body, response);
  // Keep the TTL at the Worker edge so client fetches still reach the request counter.
  result.headers.set("Cache-Control", "public, max-age=0, must-revalidate");
  return result;
}
