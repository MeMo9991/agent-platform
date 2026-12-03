type Stop = () => void | Promise<void>;
type Phase = 'inputs' | 'execution' | 'storage' | 'lock';

export function createShutdown() {
  const resources: Record<Phase, Stop[]> = { inputs: [], execution: [], storage: [], lock: [] };
  let stopping: Promise<void> | undefined;
  return {
    add(phase: Phase, stop: Stop) { resources[phase].push(stop); },
    stop() {
      return stopping ??= (async () => {
        const errors: unknown[] = [];
        for (const phase of ['inputs', 'execution', 'storage', 'lock'] as const) {
          const results = await Promise.allSettled(resources[phase].map(stop => Promise.resolve().then(stop)));
          for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
        }
        if (errors.length) throw new AggregateError(errors, 'Shutdown failed');
      })();
    },
  };
}
