import { stringify } from 'yaml';
import { createConfigFixture } from './config-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfigDocuments } from '../src/configuration/documents.js';
import { authorizationHeaders } from '../src/infrastructure/credentials/devops-credentials.js';
import { readSettings, saveSettings } from '../src/api/settings.js';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { createKernelCoordinator } from '../src/agent/kernel/coordinator.js';
import { createTaskCandidateFinder } from '../src/agent/router/candidate-finder.js';
import { startLocalApi } from '../src/api/local.js';
import { platformConfig, projectGroup, stage5PreflightRepositories } from '../src/configuration/config.js';
import { credential } from '../src/repository-ci/providers/http.js';
import { writeCodeHostToken } from '../src/infrastructure/credentials/code-host-credentials.js';
import { readAgentPat, readQoderPat } from '../src/infrastructure/credentials/qoder-credentials.js';

test('Qoder PAT settings persist privately and are readable without restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-qoder-pat-'));
  const previous = process.env.AGENT_PLATFORM_QODER_PAT_PATH;
  const tokenFile = join(directory, 'qodercn.pat');
  process.env.AGENT_PLATFORM_QODER_PAT_PATH = tokenFile;
  const paths = { local: join(directory, 'local.yaml') };
  writeFileSync(paths.local, stringify({ ...createConfigFixture(), platform: { ...createConfigFixture().platform,
    agents: [{ kind: 'qoder', enabled: true }, { kind: 'second-agent', enabled: false }] } }));
  try {
    const { revision } = readSettings(paths);
    assert.throws(() => saveSettings(paths, 'agentPat', revision, { agentKind: 'qoder', token: 'invalid token' }), /Invalid Agent PAT/);
    assert.equal(saveSettings(paths, 'agentPat', revision, { agentKind: 'qoder', token: 'fixture-qoder-pat' }).restartRequired, false);
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(readQoderPat(), 'fixture-qoder-pat');
    const settings = readSettings(paths);
    assert.deepEqual(settings.agents, [{ kind: 'qoder', patConfigured: true },
      { kind: 'second-agent', patConfigured: false }]);
    saveSettings(paths, 'agentPat', revision, { agentKind: 'second-agent', token: 'second-fixture-pat' });
    assert.equal(readAgentPat('second-agent'), 'second-fixture-pat');
    assert.equal(readQoderPat(), 'fixture-qoder-pat');
    assert.equal(readSettings(paths).agents[1]?.patConfigured, true);
    assert.throws(() => saveSettings(paths, 'agentPat', revision,
      { agentKind: '../../unknown', token: 'secret' }), /Agent is not configured/);
    assert.equal(JSON.stringify(settings).includes('fixture-qoder-pat'), false);
  } finally {
    if (previous === undefined) delete process.env.AGENT_PLATFORM_QODER_PAT_PATH;
    else process.env.AGENT_PLATFORM_QODER_PAT_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('project group accepts only an optional local functional verification URL', () => {
  const base = { projectKey: 'cloudbom', repositories: [], verification: { type: 'npm', enabled: false } };
  assert.equal(projectGroup.parse(base).functionalVerificationUrl, undefined);
  assert.equal(projectGroup.parse({ ...base, functionalVerificationUrl: 'http://127.0.0.1:8888' })
    .functionalVerificationUrl, 'http://127.0.0.1:8888');
  assert.equal(projectGroup.safeParse({ ...base, functionalVerificationUrl: 'https://example.com' }).success, false);
  assert.equal(projectGroup.safeParse({ ...base, functionalVerificationUrl: 'http://127.0.0.1:8888',
    verification: false }).success, false);
});

test('one project group token serves all its repositories and overrides historical tokens', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-code-host-token-'));
  const previous = process.env.AGENT_PLATFORM_CODE_HOST_CREDENTIALS_PATH;
  const tokenFile = join(directory, 'code-host.json');
  process.env.AGENT_PLATFORM_CODE_HOST_CREDENTIALS_PATH = tokenFile;
  const paths = { local: join(directory, 'local.yaml') };
  const raw = createConfigFixture().platform;
  raw.projectGroups[0].repositories.push({ ...raw.projectGroups[0].repositories[0],
    repoKey: 'second-repo', projectRef: 'MeMo9991/second-repo' });
  writeFileSync(paths.local, stringify({ ...createConfigFixture(), platform: raw }));
  try {
    const before = readSettings(paths);
    assert.throws(() => saveSettings(paths, 'projectGroupToken', before.revision,
      { projectKey: 'unknown', token: 'secret-value' }), /Project group is not configured/);
    writeCodeHostToken('agent-platform', 'historical-token');
    const saved = saveSettings(paths, 'projectGroupToken', before.revision,
      { projectKey: 'agent-platform', token: 'secret-value' });
    assert.equal(saved.restartRequired, true);
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(readSettings(paths)).includes('secret-value'), false);
    assert.equal(readFileSync(paths.local, 'utf8').includes('secret-value'), false);
    assert.deepEqual(readSettings(paths).projectGroups, [
      { projectKey: 'agent-platform', tokenConfigured: true },
      { projectKey: 'devops-project-cloudbom', tokenConfigured: false }]);
    const config = readConfigDocuments(paths).platform;
    assert.ok(config.repositories.every(repo => credential(repo) === 'secret-value'));
    saveSettings(paths, 'projectGroupToken', before.revision,
      { projectKey: 'devops-project-cloudbom', token: 'other-group-token' });
    assert.ok(config.repositories.every(repo => credential(repo) === 'secret-value'));
    assert.equal(readSettings(paths).projectGroups[1]?.tokenConfigured, true);
    assert.throws(() => saveSettings(paths, 'projectGroupToken', before.revision,
      { projectKey: 'agent-platform', token: 'invalid token' }));
    assert.deepEqual(stage5PreflightRepositories(config).map(repo => repo.repoKey).sort(),
      ['agent-platform', 'second-repo']);
  } finally {
    if (previous === undefined) delete process.env.AGENT_PLATFORM_CODE_HOST_CREDENTIALS_PATH;
    else process.env.AGENT_PLATFORM_CODE_HOST_CREDENTIALS_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the settings view hides trust roots and credential paths', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-settings-'));
  const previous = process.env.AGENT_PLATFORM_CODE_HOST_CREDENTIALS_PATH;
  process.env.AGENT_PLATFORM_CODE_HOST_CREDENTIALS_PATH = join(directory, 'tokens.json');
  const paths = { local: join(directory, 'local.yaml') };
  const platform = createConfigFixture().platform as Record<string, any>;
  platform.projectGroups[0].repositories[0].localPath = '/private/secret/repository';
  platform.projectGroups[0].repositories[0].credentialsRef = '/private/secret/repo-token';
  platform.projectGroups[1].repositories.push({ repoKey: 'new-service', provider: 'gitlab', hostUrl: 'https://git.example',
    projectRef: 'team/new-service', targetBranch: 'master', localChecks: [],
    credentialsRef: 'unconfigured', localPath: '/private/secret/new-service' });
  platform.interaction.credentialFile = '/private/secret/token';
  platform.projectGroups[0].searchRoot = '/private/secret/projects';
  platform.projectGroups[0].verification = { type: 'npm', enabled: false };
  platform.projectGroups[1].searchRoot = '/private/secret/cloudbom';
  platform.projectGroups[1].defaultRepoKey = 'new-service';
  writeFileSync(paths.local, stringify({ ...createConfigFixture(), platform }));
  try {
    const before = readSettings(paths);
    assert.equal(JSON.stringify(before).includes('/private/secret'), false);
    assert.deepEqual(before.projectGroups.map(group => group.projectKey), ['agent-platform', 'devops-project-cloudbom']);
    assert.equal(before.projectGroups[1]?.tokenConfigured, false);
    assert.deepEqual(Object.keys(before).sort(), ['agents', 'devopsCredentials', 'projectGroups', 'revision']);
    assert.deepEqual(Object.keys(before.projectGroups[0]!).sort(), ['projectKey', 'tokenConfigured']);

  } finally {
    if (previous === undefined) delete process.env.AGENT_PLATFORM_CODE_HOST_CREDENTIALS_PATH;
    else process.env.AGENT_PLATFORM_CODE_HOST_CREDENTIALS_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('settings API requires a separately configured role', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-settings-api-'));
  const paths = { local: join(directory, 'local.yaml') };
  writeFileSync(paths.local, stringify(createConfigFixture()));
  const store = new SqliteStore(':memory:');
  const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['agent-platform'], createTaskCandidateFinder(store));
  const run = async (roles: Array<'answer' | 'configure'>) => {
    const credentialFile = join(directory, `token-${roles.join('-')}`);
    const server = await startLocalApi(store, coordinator, { credentialFile, actorId: 'owner', roles,
      dashboard: { actorId: 'owner', repoKeys: ['agent-platform'], imageDirectory: join(directory, 'images'),
        attachmentReaders: {}, settingsPaths: paths } });
    const headers = { authorization: `Bearer ${readFileSync(credentialFile, 'utf8')}`, 'content-type': 'application/json' };
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const get = await fetch(`${base}/api/settings`, { headers });
      const put = await fetch(`${base}/api/settings/agentPat`, { method: 'PUT', headers,
        body: JSON.stringify({ expectedRevision: 'a'.repeat(64), value: { agentKind: 'qoder', token: 'fixture-pat' } }) });
      return { get, put, body: await get.json() as Record<string, any> };
    } finally { await server.stop(); }
  };
  try {
    const denied = await run(['answer']);
    assert.equal(denied.get.status, 409);
    assert.equal(denied.put.status, 409);
    const allowed = await run(['configure']);
    assert.equal(allowed.get.status, 200);
    assert.equal(allowed.put.status, 409); // stale revision still blocks an authorized writer
    assert.ok(Array.isArray(allowed.body.projectGroups));
    assert.equal(allowed.body.groups, undefined);
    assert.equal(JSON.stringify(allowed.body).includes('local-api.token'), false);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('ordinary settings can only be edited through the file', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-settings-error-'));
  const paths = { local: join(directory, 'local.yaml') };
  writeFileSync(paths.local, stringify(createConfigFixture()));
  const store = new SqliteStore(':memory:');
  const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['agent-platform'], createTaskCandidateFinder(store));
  const credentialFile = join(directory, 'token');
  const server = await startLocalApi(store, coordinator, { credentialFile, actorId: 'owner', roles: ['configure'],
    dashboard: { actorId: 'owner', repoKeys: ['agent-platform'], imageDirectory: join(directory, 'images'),
      attachmentReaders: {}, settingsPaths: paths } });
  const headers = { authorization: `Bearer ${readFileSync(credentialFile, 'utf8')}`, 'content-type': 'application/json' };
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const settings = await (await fetch(`${base}/api/settings`, { headers })).json() as Record<string, any>;
    const response = await fetch(`${base}/api/settings/projectGroups`, { method: 'PUT', headers,
      body: JSON.stringify({ expectedRevision: settings.revision, value: [
        { projectKey: 'group-without-root', repositories: [], defaultRepoKey: 'repo' }] }) });
    assert.equal(response.status, 405);
    const body = await response.json() as { error: string };
    assert.match(body.error, /Edit the local configuration files/);
    assert.equal(readFileSync(paths.local, 'utf8'), stringify(createConfigFixture()));
  } finally { await server.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('credential fields follow the running project group and agent configuration', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-settings-snapshot-'));
  const paths = { local: join(directory, 'local.yaml') };
  writeFileSync(paths.local, stringify(createConfigFixture()));
  try {
    const active = readConfigDocuments(paths);
    writeFileSync(paths.local, stringify({ platform: { agents: [{ kind: 'new-agent', enabled: false }] } }));
    const running = readSettings(paths, { active });
    assert.equal(running.revision, active.revision);
    assert.deepEqual(running.projectGroups.map(group => group.projectKey), ['agent-platform', 'devops-project-cloudbom']);
    assert.deepEqual(running.agents, []);
    const saved = readSettings(paths);
    assert.deepEqual(saved.projectGroups, []);
    assert.deepEqual(saved.agents, [{ kind: 'new-agent', patConfigured: false }]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('DevOps credentials remain editable with an invalid draft and keep untouched values private', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-devops-settings-'));
  const previous = process.env.DEVOPS_CREDENTIALS_PATH;
  const tokenFile = join(directory, 'devops.json');
  const paths = { local: join(directory, 'local.yaml') };
  process.env.DEVOPS_CREDENTIALS_PATH = tokenFile;
  try {
    const active = readConfigDocuments(paths);
    writeFileSync(paths.local, '{ invalid');
    assert.equal(readSettings(paths, { active }).revision, active.revision);
    assert.throws(() => saveSettings(paths, 'devopsCredentials', active.revision, { cookie: 'old-cookie' }, { active }),
      /require both/);
    saveSettings(paths, 'devopsCredentials', active.revision,
      { authorization: 'Bearer fixture-auth', cookie: 'old-cookie' }, { active });
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.throws(() => saveSettings(paths, 'devopsCredentials', active.revision, { cookie: 'a\r\nb' }, { active }),
      /Invalid HTTP header value/);
    saveSettings(paths, 'devopsCredentials', active.revision, { cookie: 'new-cookie' }, { active });
    assert.deepEqual(await authorizationHeaders(), { Authorization: 'Bearer fixture-auth', Cookie: 'new-cookie' });
    const settings = readSettings(paths, { active });
    assert.equal(settings.devopsCredentials.configured, true);
    assert.doesNotMatch(JSON.stringify(settings), /fixture-auth|new-cookie/);
    const externalDevopsAuth = true;
    assert.equal(readSettings(paths, { active, externalDevopsAuth }).devopsCredentials.source, 'external');
    assert.throws(() => saveSettings(paths, 'devopsCredentials', active.revision, { cookie: 'unused' },
      { active, externalDevopsAuth }), /external authorization provider/);
  } finally {
    if (previous === undefined) delete process.env.DEVOPS_CREDENTIALS_PATH;
    else process.env.DEVOPS_CREDENTIALS_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
