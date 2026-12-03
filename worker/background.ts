export function logBackgroundError(event: string, error: unknown) {
  console.error(JSON.stringify({
    event,
    type: error instanceof Error ? error.name : "unknown",
  }));
}

export function inBackground(
  ctx: ExecutionContext,
  event: string,
  task: () => Promise<unknown>,
) {
  ctx.waitUntil(Promise.resolve().then(task).catch(error => logBackgroundError(event, error)));
}
