import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfigDocuments } from '../src/configuration/documents.js';
import { loadConfiguration } from '../src/configuration/load.js';
import { readSettings } from '../src/api/settings.js';

test('new instances can load defaults without creating configuration or runtime files', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-platform-config-'));
  try {
    const loaded = loadConfiguration(root, {});
    assert.deepEqual(loaded.platform.interaction, { actorId: 'local-owner', port: 8765 });
    assert.deepEqual(loaded.platform.agents, []);
    assert.deepEqual(loaded.platform.projectGroups, []);
    assert.deepEqual(loaded.schedules.tasks, []);
    assert.deepEqual(loaded.capabilities, { qoderWrite: false });
    assert.equal(loaded.database, join(root, '.runtime/state/agent-platform.sqlite3'));
    assert.equal(existsSync(loaded.runtimeRoot), false);
    assert.equal(existsSync(join(root, '.env')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('local configuration inherits defaults and credential fields use the running snapshot', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-platform-config-'));
  try {
    mkdirSync(join(root, 'config'));
    const local = join(root, 'config/local.yaml');
    writeFileSync(local, `# Per-machine settings
instance:
  runtimeRoot: local state
maintenance:
  workspaceRetentionDays: 0
platform:
  agents:
    - kind: qoder
      enabled: true
      model: auto
  interaction:
    port: 8766
  budget:
    maxRunMs: 1000
`);
    const active = loadConfiguration(root, {});
    assert.deepEqual(active.platform.agents, [{ kind: 'qoder', enabled: true, model: 'auto' }]);
    assert.equal(active.platform.interaction?.port, 8766);
    assert.equal(active.platform.budget.maxConcurrentRuns, 2);
    assert.equal(active.database, join(root, 'local state/state/agent-platform.sqlite3'));
    assert.equal(active.workspaceRetentionMs, 0);
    assert.throws(() => loadConfiguration(root, { AGENT_PLATFORM_CONFIG: 'old.json' }), /no longer supported/);
    assert.throws(() => loadConfiguration(root, { AGENT_PLATFORM_RUNTIME_ROOT: 'other' }), /conflicts with AGENT_PLATFORM_RUNTIME_ROOT/);

    writeFileSync(local, JSON.stringify({ platform: { interaction: { port: 8767 } } }));
    const settings = readSettings(active.paths, { active });
    assert.deepEqual(settings.agents.map(agent => agent.kind), ['qoder']);
    assert.equal(settings.revision, active.revision);
    writeFileSync(local, JSON.stringify({ platform: { budget: 'invalid' } }));
    assert.throws(() => loadConfiguration(root, {}), /Invalid configuration/);
    assert.deepEqual(readSettings(active.paths, { active }).agents.map(agent => agent.kind), ['qoder']);
    writeFileSync(local, 'platform:\n  agents:\n    - kind: qoder\n      enabled: true\n      model: --version\n');
    assert.throws(() => loadConfiguration(root, {}), /Invalid agent model name/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('group connection defaults expand once and preserve explicit repository overrides', () => {
  const group = { projectKey: 'project', autoPr: { enabled: true }, provider: 'gitlab', hostUrl: 'https://git.example',
    targetBranch: 'dev', credentialsRef: 'env:GROUP_TOKEN',
    repositories: [{ repoKey: 'one', projectRef: 'team/one', localPath: '.' },
      { repoKey: 'two', projectRef: 'team/two', localPath: '.', targetBranch: 'release', credentialsRef: 'env:TWO_TOKEN' }],
    verification: { type: 'npm' } };
  const read = (value: unknown) => readConfigDocuments({ local: '/tmp/local.yaml' }, JSON.stringify({
    platform: { projectGroups: [value] },
  }));
  const loaded = read(group);
  const [one, two] = loaded.platform.repositories;
  assert.equal(one?.provider, 'gitlab');
  assert.equal(one?.hostUrl, 'https://git.example');
  assert.equal(one?.targetBranch, 'dev');
  assert.equal(one?.credentialsRef, 'env:GROUP_TOKEN');
  assert.equal(two?.targetBranch, 'release');
  assert.equal(two?.credentialsRef, 'env:TWO_TOKEN');
  assert.deepEqual(loaded.platform.projectGroups[0]?.autoPr, { enabled: true });
  assert.ok(loaded.platform.repositories.every(repo => repo.autoPr?.enabled));
  assert.ok(read({ ...group, autoPr: { enabled: false } }).platform.repositories.every(repo => !repo.autoPr?.enabled));
  const { autoPr: _, ...defaultGroup } = group;
  assert.deepEqual(read(defaultGroup).platform.projectGroups[0]?.autoPr, { enabled: false });
  assert.throws(() => read({ ...group, repositories: [{ ...group.repositories[0], autoPr: { enabled: false } }] }),
    /Unrecognized key/);
  assert.deepEqual(loaded.platform.projectGroups[0]?.verification, { type: 'npm', enabled: true });
  assert.throws(() => read({ ...group, hostUrl: undefined }), /hostUrl/);
  assert.throws(() => read({ ...group, hostUrl: 'invalid' }), /URL/);
  assert.throws(() => read({ ...group, repositories: [{ ...group.repositories[0], localChecks: [
    { command: 'npm', args: ['test'] },
  ] }] }), /must use verification/);
  assert.throws(() => read({ ...group, repositories: [{ ...group.repositories[0], verify: { mode: 'platform' } }] }),
    /must use verification/);
  assert.throws(() => read({ ...group, repositories: [{ ...group.repositories[0], credentialsReff: 'typo' }] }),
    /Unrecognized key/);
  assert.throws(() => readConfigDocuments({ local: '/tmp/local.yaml' }, JSON.stringify({ platform: {
    repositories: [{ repoKey: 'standalone', provider: 'gitlab', hostUrl: 'https://git.example', projectRef: 'team/app',
      targetBranch: 'dev', credentialsRef: 'unconfigured', localChecks: [{ command: 'npm', args: ['test'] }] }],
  } })), /Local verification requires a project group/);
});

test('only YAML is loaded and obsolete file selectors fail explicitly', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-platform-yaml-only-'));
  try {
    mkdirSync(join(root, 'config'));
    writeFileSync(join(root, 'config/platform.json'), '{invalid');
    writeFileSync(join(root, 'config/schedules.json'), '{invalid');
    writeFileSync(join(root, 'config/local.yaml'), 'platform:\n  policyRef: yaml-only\n');
    assert.equal(loadConfiguration(root, {}).platform.policyRef, 'yaml-only');
    for (const key of ['AGENT_PLATFORM_CONFIG', 'AGENT_PLATFORM_SCHEDULES'])
      assert.throws(() => loadConfiguration(root, { [key]: 'old.json' }), /no longer supported.*config\/local.yaml/);
    writeFileSync(join(root, '.env'), 'AGENT_PLATFORM_SCHEDULES=old.json\n');
    assert.throws(() => loadConfiguration(root, {}), /no longer supported/);
    rmSync(join(root, '.env'));
    writeFileSync(join(root, 'config/local.json'), '{}');
    assert.throws(() => loadConfiguration(root, {}), /local.json is no longer supported/);
    rmSync(join(root, 'config/local.json'));
    writeFileSync(join(root, 'config/local.yaml'), 'capabilities:\n  qoderWrite: false\n  qoderWrite: true\n');
    assert.throws(() => loadConfiguration(root, {}), /Map keys must be unique/);
    writeFileSync(join(root, 'config/local.yaml'), 'platform: &platform {}\ntools: *platform\n');
    assert.throws(() => loadConfiguration(root, {}), /alias/i);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('YAML retains environment credentials, instance overrides and false values', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-platform-yaml-env-'));
  try {
    mkdirSync(join(root, 'config'));
    writeFileSync(join(root, '.env'), 'FIXTURE_TOKEN=fixture-secret\nAGENT_PLATFORM_QODER_WRITE_ENABLED=0\n');
    writeFileSync(join(root, 'config/local.yaml'), 'capabilities:\n  qoderWrite: false\nmaintenance:\n  workspaceRetentionDays: 0\nplatform:\n  interaction: false\n');
    const loaded = loadConfiguration(root, { FIXTURE_TOKEN: 'process-token', AGENT_PLATFORM_RUNTIME_ROOT: 'custom-state' });
    assert.deepEqual(loaded.paths, { local: join(root, 'config/local.yaml') });
    assert.equal(loaded.env.FIXTURE_TOKEN, 'process-token');
    assert.equal(loaded.capabilities.qoderWrite, false);
    assert.equal(loaded.workspaceRetentionMs, 0);
    assert.equal(loaded.platform.interaction, undefined);
    assert.equal(loaded.database, join(root, 'custom-state/state/agent-platform.sqlite3'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('removed stage capability switches and environment overrides cannot shadow project group settings', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-platform-group-capabilities-'));
  try {
    mkdirSync(join(root, 'config'));
    const local = join(root, 'config/local.yaml');
    for (const key of ['stage5Worker', 'stage5Writes']) {
      writeFileSync(local, `capabilities:\n  ${key}: false\n`);
      assert.throws(() => loadConfiguration(root, {}), /Unrecognized key/);
    }
    writeFileSync(local, 'capabilities:\n  qoderWrite: true\n');
    assert.deepEqual(loadConfiguration(root, {}).capabilities, { qoderWrite: true });
    for (const key of ['AGENT_PLATFORM_STAGE5_WORKER_ENABLED', 'AGENT_PLATFORM_STAGE5_WRITES_ENABLED'])
      assert.throws(() => loadConfiguration(root, { [key]: '0' }), /no longer supported.*project group/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
