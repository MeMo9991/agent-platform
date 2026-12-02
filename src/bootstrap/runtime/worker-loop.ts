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
  let stopping = false;
  let interrupt: Promise<void> | undefined;
  const control = () => {
    if (stopping) return;
    try {
      processInputs();
      if (!interrupt) interrupt = worker.processStop().then(processInputs)
        .catch(onError).finally(() => { interrupt = undefined; });
    } catch (error) { onError(error); }
  };
  const timer = setInterval(control, intervalMs);
  const starts = startWorkerLoop({ tick: () => worker.tick() }, intervalMs, onError);
  const observations = startWorkerLoop({ tick: () => worker.poll() }, intervalMs, onError);
  return {
    runOnce() { control(); starts.runOnce(); observations.runOnce(); },
    async stop() {
      stopping = true;
      clearInterval(timer);
      await Promise.all([interrupt, starts.stop(), observations.stop()]);
    },
  };
}
