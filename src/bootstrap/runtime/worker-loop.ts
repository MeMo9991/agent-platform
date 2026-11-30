export function startWorkerLoop(worker: { tick(): Promise<unknown>; poll?(): Promise<unknown> },
  intervalMs: number, onError: (error: unknown) => void) {
  let stopping = false;
  let active: Promise<void> | undefined;
  const runOnce = () => {
    if (stopping || active) return;
    active = (async () => { await worker.tick(); await worker.poll?.(); })()
      .catch(onError).finally(() => { active = undefined; });
  };
  const timer = setInterval(runOnce, intervalMs);
  return { runOnce, async stop() {
    if (stopping) { if (active) await active; return; }
    stopping = true;
    clearInterval(timer);
    if (active) await active;
  } };
}

export function startWorkerExecutionLoops(worker: {
  tick(): Promise<unknown>; poll(): Promise<unknown>; processStop(): Promise<void>;
}, processInputs: () => void, intervalMs: number, onError: (error: unknown) => void) {
  const interrupts = startWorkerLoop({ async tick() {
    processInputs();
    await worker.processStop();
    processInputs();
  } }, intervalMs, onError);
  const runs = startWorkerLoop(worker, intervalMs, onError);
  return {
    runOnce() { interrupts.runOnce(); runs.runOnce(); },
    async stop() { await Promise.all([interrupts.stop(), runs.stop()]); },
  };
}
