import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

test('production build keeps heavy pages lazy and chunks below the warning threshold', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const result = await build({ root, logLevel: 'silent', build: { write: false } });
  assert.ok(!Array.isArray(result) && 'output' in result);
  const chunks = result.output.filter(output => output.type === 'chunk');
  for (const chunk of chunks) {
    assert.ok(Buffer.byteLength(chunk.code) < 500_000, `${chunk.fileName} exceeds 500 kB`);
    for (const id of Object.keys(chunk.modules)) {
      assert.doesNotMatch(id, /node_modules\/(?:motion|motion-dom|motion-utils|framer-motion)\//);
    }
  }
  const entry = chunks.find(chunk => chunk.isEntry);
  assert.ok(entry);
  const eager = new Set([entry.fileName]);
  for (const name of eager) {
    const chunk = chunks.find(item => item.fileName === name);
    assert.ok(chunk);
    for (const dependency of chunk.imports) eager.add(dependency);
    for (const id of Object.keys(chunk.modules)) {
      assert.doesNotMatch(id, /pages\/(?:tasks|task-detail|event|settings)\.tsx|features\/manual-submit\.tsx|node_modules\/react-diff-view\//);
    }
  }
});
