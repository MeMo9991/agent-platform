import type { z } from 'zod';
import type { changeSnapshot } from './model.js';

export function changeReady(snapshot: z.infer<typeof changeSnapshot>): boolean {
  return snapshot.state === 'open' && snapshot.gate === 'ready' &&
    snapshot.change.sourceSha === snapshot.sourceSha && snapshot.change.targetSha === snapshot.targetSha &&
    /^[a-f0-9]{40}$/.test(snapshot.sourceSha) && /^[a-f0-9]{40}$/.test(snapshot.targetSha);
}
