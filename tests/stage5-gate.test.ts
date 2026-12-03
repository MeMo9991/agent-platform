import test from 'node:test';
import assert from 'node:assert/strict';
import { changeReady } from '../src/repository-ci/gate.js';
import type { z } from 'zod';
import type { changeSnapshot } from '../src/repository-ci/model.js';

test('change readiness checks open state, conflicts and pinned commit identities', () => {
  const sourceSha = 'a'.repeat(40);
  const targetSha = 'b'.repeat(40);
  const snapshot: z.infer<typeof changeSnapshot> = { change: { provider: 'github', repoKey: 'repo', id: '1',
    sourceSha, targetSha }, state: 'open', sourceSha, targetSha, gate: 'ready', observedAt: new Date().toISOString() };
  assert.equal(changeReady(snapshot), true);
  assert.equal(changeReady({ ...snapshot, state: 'closed' }), false);
  assert.equal(changeReady({ ...snapshot, gate: 'blocked' }), false);
  assert.equal(changeReady({ ...snapshot, gate: 'unknown' }), false);
  assert.equal(changeReady({ ...snapshot, sourceSha: 'c'.repeat(40) }), false);
  assert.equal(changeReady({ ...snapshot, targetSha: 'c'.repeat(40) }), false);
});
