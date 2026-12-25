import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { createGitWorkspaceManager } from '../src/agent/worker/workspace.js';
import { platformConfig, projectGroup, configuredGroupVerifier } from '../src/configuration/config.js';
import { groupVerifier } from '../src/agent/worker/group-verifiers.js';
import { mavenVerifier } from '../src/agent/worker/verifiers/maven.js';
import { changedMavenModules, changedMavenTests } from '../src/agent/worker/maven-modules.js';

function git(path: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function repository(root: string, directory: string, repoKey: string) {
  const path = join(root, directory);
  mkdirSync(path);
  git(path, 'init');
  git(path, 'remote', 'add', 'origin', `https://git.example/team/${repoKey}.git`);
  writeFileSync(join(path, 'pom.xml'), `<project>${repoKey}</project>\n`);
  git(path, 'add', 'pom.xml');
  git(path, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'initial');
  return { path, remote: `https://git.example/team/${repoKey}.git`,
    fetchTarget: async (cwd: string) => git(cwd, 'rev-parse', 'HEAD') };
}

test('group verification snapshots every repository and detects changed check inputs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-platform-group-'));
  const store = new SqliteStore(':memory:');
  try {
    const first = repository(root, 'service-a', 'a');
    const second = repository(root, 'service-b', 'b');
    mkdirSync(join(root, 'build'));
    writeFileSync(join(root, 'build', 'pom.xml'), '<project>aggregate</project>\n');
    const repos = { a: first, b: second };
    const config = platformConfig.parse({ projectGroups: [{ projectKey: 'other-maven-project', searchRoot: root,
      repositories: Object.entries(repos).map(([repoKey, repo]) => ({ repoKey, provider: 'gitlab',
        hostUrl: 'https://git.example', projectRef: `team/${repoKey}`, targetBranch: 'dev',
        credentialsRef: 'unconfigured', localPath: repo.path })),
      verification: { type: 'maven', buildFile: 'build/pom.xml' } }],
      agents: [], budget: { maxRunMs: 1000 }, policyRef: 'p1' });
    const verifier = configuredGroupVerifier(config.projectGroups[0]!);
    assert.equal(verifier?.buildFile, 'build/pom.xml');
    assert.equal(verifier?.moduleSelection, 'changed-maven');
    assert.equal(configuredGroupVerifier({ ...config.projectGroups[0]!, verification: false }), undefined);
    assert.equal(platformConfig.safeParse({ ...config, projectGroups: [{ ...config.projectGroups[0]!, verification: { checks: [] } }] }).success, false);
    const runtime = join(root, 'runtime');
    const now = new Date().toISOString();
    const originalBase = git(first.path, 'rev-parse', 'HEAD');
    store.saveTask({ id: 'task', title: 'Change Maven project', scope: 'Change Maven project', repoKey: 'a',
      state: 'verifying', iteration: 2, priority: 0, createdAt: now, updatedAt: now,
      mandate: { sourceEventId: 'event', repoKey: 'a', goal: 'Change Maven project', policyVersion: 'p1',
        allowedActions: ['investigate'], maxAutoRisk: 'low', authority: { kind: 'trusted_rule', ruleRef: 'test' } } });
    const workspace = createGitWorkspaceManager(repos, runtime, () => 'a',
      run => run.stage === 'verify' ? join(runtime, 'clones', 'develop') : undefined,
      undefined, run => store.workspaceBaseRef(run), { a: { projectKey: 'other-maven-project', searchRoot: root,
        buildFile: 'build/pom.xml', moduleSelection: 'changed-maven', repositories: repos } });
    const develop = { id: 'develop', taskId: 'task', iteration: 1, stage: 'develop' as const,
      status: 'running' as const, priority: 0, attempt: 0, createdAt: now };
    const base = await workspace.prepare(develop);
    writeFileSync(join(base.path, 'pom.xml'), '<project>changed</project>\n');
    mkdirSync(join(base.path, 'src/test/java/x'), { recursive: true });
    writeFileSync(join(base.path, 'src/test/java/x/NewTest.java'), 'package x; class NewTest {}');
    git(base.path, 'add', '.');
    git(base.path, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'change');
    const sha = git(base.path, 'rev-parse', 'HEAD');
    store.saveRecord({ id: 'development', taskId: 'task', runId: develop.id, kind: 'development',
      baseSha: originalBase, commitSha: sha, diffRef: 'diff', postCheckVerified: true, at: now });
    const verify = { ...develop, id: 'verify', stage: 'verify' as const, iteration: 2, commitSha: sha };
    store.setTaskBaseRef('task', sha);
    assert.equal(store.workspaceBaseRef(verify), originalBase);
    assert.equal(store.workspaceBaseRef({ ...verify, stage: 'investigate' }), sha);
    await workspace.prepare(verify);
    const copy = await workspace.prepareCheckCopy!(verify);
    assert.equal(copy.groupManifest?.inputs.length, 2);
    assert.deepEqual(copy.groupManifest?.changedTests, ['x.NewTest']);
    assert.equal(copy.groupManifest?.inputs.find(item => item.repoKey === 'a')?.sha, sha);
    assert.equal(copy.groupManifest?.inputs.find(item => item.repoKey === 'b')?.sha,
      git(second.path, 'rev-parse', 'HEAD'));
    const running = { ...verify, workspaceRef: join(runtime, 'clones', 'verify'),
      checkWorkspaceRef: copy.path, groupManifest: copy.groupManifest };
    await workspace.verifyGroupCheckCopy!(running);
    await assert.rejects(workspace.verifyGroupCheckCopy!({ ...running,
      groupManifest: { ...copy.groupManifest!, changedTests: ['ForgedTest'] } }), /test selection/);
    writeFileSync(join(copy.path, 'service-b', 'pom.xml'), 'tampered\n');
    await assert.rejects(workspace.verifyGroupCheckCopy!(running), /changed during checks/);
    writeFileSync(join(copy.path, 'service-b', 'pom.xml'), '<project>b</project>\n');
    writeFileSync(join(copy.path, 'build', 'pom.xml'), 'tampered\n');
    await assert.rejects(workspace.verifyGroupCheckCopy!(running), /build file changed/);
    writeFileSync(join(copy.path, 'build', 'pom.xml'), '<project>aggregate</project>\n');
    writeFileSync(copy.groupManifest!.buildFileRef, 'tampered\n');
    await assert.rejects(workspace.verifyGroupCheckCopy!(running), /build evidence changed/);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('repository Maven and npm verification are selected by type for arbitrary projects', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-platform-typed-group-'));
  try {
    writeFileSync(join(root, 'pom.xml'), '<project/>');
    const base = { projectKey: 'any-project', repositories: [{ repoKey: 'any-repo', provider: 'gitlab',
      hostUrl: 'https://git.example', projectRef: 'team/repo', targetBranch: 'main',
      credentialsRef: 'unconfigured', localPath: root }] };
    const maven = configuredGroupVerifier(projectGroup.parse({ ...base, verification: { type: 'maven' } }));
    assert.equal(maven?.buildFile, undefined);
    assert.equal(maven?.checks[0]?.args.at(-1), 'verify');
    assert.equal(maven?.checks[0]?.args.includes('${CHANGED_MODULES}'), false);
    assert.equal(maven?.checks[0]?.args.some(arg => arg.includes('mockito')), false);
    const npm = configuredGroupVerifier(projectGroup.parse({ ...base, verification: { type: 'npm' } }));
    assert.deepEqual(npm?.checks, [{ command: 'npm', args: ['run', 'verify'], timeoutMs: 600000 }]);
    assert.deepEqual(npm?.verify.prepare[0]?.args.slice(0, 2), ['ci', '--ignore-scripts']);
    assert.equal(projectGroup.safeParse({ ...base, verification: { type: 'maven', buildFile: '../pom.xml' } }).success, false);
    assert.equal(projectGroup.safeParse({ ...base, verification: { type: 'maven', scope: 'group' } }).success, false);
    assert.equal(projectGroup.safeParse({ ...base, verification: { type: 'npm', checks: [] } }).success, false);
    assert.equal(projectGroup.safeParse({ ...base, verification: { type: 'maven', testJvmArgs: ['-Xmx1g'] } }).success, true);
    assert.equal(projectGroup.safeParse({ ...base, verification: { type: 'maven', testJvmArgs: [''] } }).success, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('changed Maven modules come from pinned Git commits and reactor POMs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-platform-maven-modules-'));
  try {
    git(root, 'init');
    mkdirSync(join(root, 'domain'));
    mkdirSync(join(root, 'app'));
    writeFileSync(join(root, 'pom.xml'), '<project><modules><module>domain</module><module>app</module></modules></project>');
    writeFileSync(join(root, 'domain', 'pom.xml'), '<project/>');
    writeFileSync(join(root, 'app', 'pom.xml'), '<project/>');
    writeFileSync(join(root, 'domain', 'Service.java'), 'class Service {}');
    git(root, 'add', '.');
    git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'initial');
    const base = git(root, 'rev-parse', 'HEAD');
    writeFileSync(join(root, 'domain', 'Service.java'), 'class Service { int value; }');
    git(root, 'add', '.');
    git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'domain change');
    const domainSha = git(root, 'rev-parse', 'HEAD');
    assert.deepEqual(await changedMavenModules(root, base, domainSha), ['domain']);
    writeFileSync(join(root, 'pom.xml'), '<project><modules><module>domain</module><module>app</module></modules><name>new</name></project>');
    git(root, 'add', '.');
    git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'root change');
    assert.deepEqual(await changedMavenModules(root, domainSha, git(root, 'rev-parse', 'HEAD')),
      ['.', 'app', 'domain']);
    mkdirSync(join(root, 'unknown'));
    writeFileSync(join(root, 'unknown', 'pom.xml'), '<project/>');
    writeFileSync(join(root, 'unknown', 'Code.java'), 'class Code {}');
    git(root, 'add', '.');
    git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'unknown module');
    await assert.rejects(changedMavenModules(root, domainSha, git(root, 'rev-parse', 'HEAD')),
      /outside the reactor/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('changed Maven tests include added and modified test classes but exclude deletions and helpers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-platform-maven-tests-'));
  try {
    git(root, 'init');
    const files = ['a/src/test/java/com/one/ServiceTest.java', 'a/src/test/java/com/one/DeletedTest.java'];
    for (const file of files) {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), 'class Test {}');
    }
    git(root, 'add', '.');
    git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'base');
    const base = git(root, 'rev-parse', 'HEAD');
    rmSync(join(root, files[1]!));
    for (const file of [files[0]!, 'b/src/test/java/com/two/ServiceTest.java',
      'b/src/test/java/com/two/TestNew.java', 'b/src/test/java/com/two/Helper.java',
      'b/src/main/java/com/two/ProductionTest.java']) {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), 'class Test { int changed; }');
    }
    git(root, 'add', '.');
    git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'tests');
    const sha = git(root, 'rev-parse', 'HEAD');
    assert.deepEqual(await changedMavenTests(root, base, sha),
      ['com.one.ServiceTest', 'com.two.ServiceTest', 'com.two.TestNew']);
    assert.deepEqual(await changedMavenTests(root, sha, sha), []);
    await assert.rejects(changedMavenTests(root, 'invalid', sha), /pinned commits/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('npm builder installs dependencies and requires a working repository verify script', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-platform-npm-builder-'));
  try {
    const pkg = { name: 'verify-fixture', version: '1.0.0', scripts: {
      verify: 'node verify.cjs', postinstall: 'node should-not-run.cjs',
    } };
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ name: pkg.name, version: pkg.version,
      lockfileVersion: 3, packages: { '': { name: pkg.name, version: pkg.version } } }));
    writeFileSync(join(root, 'verify.cjs'), "require('node:fs').writeFileSync('verified', 'passed')");
    const verifier = groupVerifier({ type: 'npm', enabled: true });
    const options = { cwd: root, env: { ...process.env, npm_config_cache: join(root, 'cache') },
      stdio: 'pipe' as const };
    for (const command of [...verifier.verify.prepare, ...verifier.checks])
      execFileSync(command.command, command.args, { ...options, timeout: command.timeoutMs });
    assert.equal(readFileSync(join(root, 'verified'), 'utf8'), 'passed');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ ...pkg, scripts: {} }));
    const check = verifier.checks[0]!;
    assert.throws(() => execFileSync(check.command, check.args, options), /Missing script: "verify"/);
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(root, 'verify.cjs'), 'process.exitCode = 1');
    assert.throws(() => execFileSync(check.command, check.args, options));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Maven builder keeps host tools and generates normal lifecycle checks without project-specific arguments', () => {
  const verifier = mavenVerifier({ type: 'maven', buildFile: 'custom/pom.xml' },
    { settings: '/tools/settings.xml', javaHome: '/tools/jdk' });
  assert.deepEqual(verifier.checks, [{ command: 'mvn',
    args: ['-gs', '/tools/settings.xml', '-B', '-ntp', '-f', 'custom/pom.xml', 'verify'], timeoutMs: 600000 }]);
  assert.equal(verifier.verify.env.JAVA_HOME, '/tools/jdk');
  assert.equal(verifier.verify.env.MAVEN_OPTS, '-Dmaven.repo.local=${CACHE}');
});
