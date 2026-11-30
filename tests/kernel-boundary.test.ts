import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

test('kernel and approval policy do not import infrastructure', () => {
  const kernel = new URL('../src/agent/kernel/', import.meta.url);
  const files = [
    ...readdirSync(kernel).filter(name => name.endsWith('.ts')).map(name => new URL(name, kernel)),
    new URL('../src/authorization/policy/evaluate.ts', import.meta.url),
    new URL('../src/authorization/human-approval.ts', import.meta.url),
  ];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /(?:from\s*|import\s*\(?\s*)['"](?:node:(?:fs|sqlite|http|https|child_process)|[^'"]*\/(?:storage|bootstrap|api|providers|event\/sources|worker\/agents)\/)/,
      file.pathname);
  }
});

test('inbox dispatch stays independent of domain payload definitions', () => {
  const source = readFileSync(new URL('../src/agent/kernel/input-inbox.ts', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/\bfrom ['"]([^'"]+)['"]/g)].map(([, path]) => path);
  assert.deepEqual(imports.sort(), ['../../shared/model.js', 'node:crypto', 'node:util', 'zod']);
});

test('inbound adapters and delivery orchestration leave Task and Run transitions to the kernel', () => {
  const src = new URL('../src/', import.meta.url);
  for (const directory of ['api', 'interaction', 'event', 'authorization', 'bootstrap']) {
    const root = new URL(`${directory}/`, src);
    for (const name of readdirSync(root, { recursive: true }).filter(name => name.endsWith('.ts'))) {
      const file = new URL(name, root);
      assert.doesNotMatch(readFileSync(file, 'utf8'),
        /\.(?:saveTask|saveTransition|saveRun|replaceRun|setTaskOwner|saveReopenedTask|deleteInactiveTask)\s*\(/, file.pathname);
    }
  }
});

test('kernel business handlers submit Task and Run changes through the lifecycle workflow', () => {
  const kernel = new URL('../src/agent/kernel/', import.meta.url);
  for (const name of readdirSync(kernel).filter(name => name.endsWith('.ts') && name !== 'task-lifecycle.ts')) {
    assert.doesNotMatch(readFileSync(new URL(name, kernel), 'utf8'),
      /\.(?:saveTransition|saveRun|replaceRun|saveReopenedTask|deleteInactiveTask)\s*\(/, name);
  }
});
