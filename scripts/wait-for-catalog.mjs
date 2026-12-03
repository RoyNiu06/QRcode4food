import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";

export async function waitForCatalog(read, matches, message) {
  const deadline = Date.now() + 65_000;
  do {
    const catalog = await read();
    if (matches(catalog)) return catalog;
    await setTimeout(2000);
  } while (Date.now() < deadline);
  assert.fail(message);
}
