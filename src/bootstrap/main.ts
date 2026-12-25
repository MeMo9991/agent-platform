import { discoverQoderSkills } from '../agent/worker/agents/qoder-skills.js';
import { relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createScheduledRuntime } from './schedules/start-schedules.js';
import { loadConfiguration } from '../configuration/load.js';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createKernelCoordinator } from '../agent/kernel/coordinator.js';
import { recoverStopInbox } from '../agent/kernel/stop-inbox.js';
import { createTaskCandidateFinder } from '../agent/router/candidate-finder.js';
import { startLocalApi } from '../api/local.js';
import { createWorkerManager } from '../agent/worker/manager.js';
import type { AgentRunner, Run } from '../agent/worker/model.js';
import { workerOutputId } from '../agent/worker/output-ingress.js';
import { renderWorkerReport } from '../agent/worker/output.js';
import { createQoderRunner, unavailableQoderLauncher } from '../agent/worker/agents/qoder.js';
import { createMacQoderRuntime } from '../agent/worker/mac-sandbox.js';
import { createGitWorkspaceManager } from '../agent/worker/workspace.js';
import { createGitSkillLoader } from '../skills/git-loader.js';
import { execFileSync } from 'node:child_process';
import { startWorkerExecutionLoops, startWorkerLoop } from './runtime/worker-loop.js';
import { runStartupTasks } from './runtime/startup-tasks.js';
import { acquireInstanceLock } from './runtime/instance-lock.js';
import { createManualAttachmentReader } from '../event/sources/manual/attachment.js';
import { createRepositorySelector } from '../configuration/repository-selection.js';
import { codeHostControlPaths, createCodeHosts } from '../repository-ci/providers/index.js';
import { gitDelivery } from '../repository-ci/providers/git-delivery.js';
import { createDeliveryRuntime } from '../authorization/delivery-runtime.js';
import { builtinHooks } from '../authorization/policy/hooks.js';
import { resolveReview } from '../authorization/policy/config.js';
import { createPolicyAuditSink } from './runtime/policy-audit.js';
import { autoPrMandate } from '../authorization/auto-pr.js';
import { authorizationHeaders as defaultAuthorizationHeaders } from '../infrastructure/credentials/devops-credentials.js';
import { configuredGroupVerifier, stage5PreflightRepositories } from '../configuration/config.js';
import type { GroupWorkspaceConfig } from '../agent/worker/workspace.js';
import type { GroupVerifier } from '../agent/worker/verification.js';
import { createWorkerRiskPolicy } from '../authorization/worker-risk-policy.js';
import { createShutdown } from './runtime/shutdown.js';

const root = process.cwd();
const config = loadConfiguration(root);
const { runtimeRoot, database, capabilities, authProvider } = config;
const check = process.argv[2];
if (check && !['--check', '--port'].includes(check)) throw new Error(`Unsupported startup option: ${check}`);
if (check === '--check' || check === '--port') {
  const port = config.platform.interaction?.port;
  console.log(check === '--port' ? port ?? '' : JSON.stringify({
    configuration: config.paths, runtimeRoot, database, port, capabilities,
  }, null, 2));
  process.exit(0);
}
for (const [key, value] of Object.entries(config.env))
  if (value !== undefined) process.env[key] = value;
if (config.javaHome) process.env.JAVA_HOME = config.javaHome;
if (config.mavenSettings) process.env.MAVEN_SETTINGS = config.mavenSettings;
const instanceLock = await acquireInstanceLock(database, () => {
  console.error('Instance lock was lost; stopping to prevent concurrent dispatch');
  process.exit(1);
});
const shutdown = createShutdown();
shutdown.add('lock', () => instanceLock.release());
try {
let authorizationProvider: Promise<() => Promise<HeadersInit>> | undefined;
const authorizationHeaders = () => {
  if (!authProvider) return defaultAuthorizationHeaders();
  authorizationProvider ??= (async () => {
    const provider: unknown = await import(pathToFileURL(authProvider).href);
    const fn = (provider as { authorizationHeaders?: unknown }).authorizationHeaders;
    if (typeof fn !== 'function') throw new Error('Authorization provider must export authorizationHeaders()');
    return fn as () => Promise<HeadersInit>;
  })();
  return authorizationProvider.then(read => read());
};

const runtime = createScheduledRuntime(database, config.platform, config.schedules, authorizationHeaders,
  (taskId, error) => { console.error(`Scheduled task ${taskId} failed`, error); });
shutdown.add('inputs', runtime.stopScanning);
shutdown.add('storage', runtime.closeStore);
const platform = runtime.platform;

const policyAudit = createPolicyAuditSink(runtimeRoot);
const resolvedReview = resolveReview(platform.review ?? { mode: 'off' }, platform.policyRef, policyAudit)!;
const reviewPolicy = { ...resolvedReview, hooks: builtinHooks,
  repositories: Object.fromEntries(platform.repositories.filter(repo => repo.review).map(repo =>
    [repo.repoKey, { ...resolveReview(repo.review, platform.policyRef, policyAudit)!, hooks: builtinHooks }])) };
const sourceRepoKeys = runtime.sourceRepoKeys;
const trustedRepoBySource: Record<string, string | readonly string[]> = { ...sourceRepoKeys };
for (const repo of platform.repositories) trustedRepoBySource[`manual:${repo.repoKey}`] = repo.repoKey;
const attachmentReaders = runtime.attachmentReaders;
const imageDirectory = resolve(runtimeRoot, 'manual-images');
await mkdir(imageDirectory, { recursive: true, mode: 0o700 });
for (const repo of platform.repositories) attachmentReaders[`manual:${repo.repoKey}`] =
  createManualAttachmentReader(`manual:${repo.repoKey}`, imageDirectory);
const qoderPath = resolve(homedir(), '.local/bin/qoderclicn');
const cloneRoot = resolve(runtimeRoot, 'clones');
const cacheRoot = platform.cache?.root ? resolve(root, platform.cache.root) : resolve(runtimeRoot, 'caches');
const qoderAgent = platform.agents.find(agent => agent.kind === 'qoder' && agent.enabled);
const qoderRuntime = qoderAgent
  ? await (async () => {
    await mkdir(cloneRoot, { recursive: true, mode: 0o700 });
    return createMacQoderRuntime({ cloneRoot, profileRoot: resolve(runtimeRoot, 'sandbox-profiles'),
      qoderPath,
      writeEnabled: capabilities.qoderWrite });
  })() : undefined;
const runners: Record<string, AgentRunner> = { qoder: createQoderRunner(qoderRuntime?.launcher ?? unavailableQoderLauncher,
  resolve(runtimeRoot, 'logs'), qoderAgent?.model) };
const agentKind = 'qoder';
const codeHosts = createCodeHosts(platform.repositories);
const writableRepos = new Set<string>();
let checkingRepo: string | undefined;
try {
  const repositories = stage5PreflightRepositories(platform).filter(repo => repo.autoPr?.enabled);
  for (const repo of repositories) {
    checkingRepo = repo.repoKey;
    const host = codeHosts[repo.repoKey];
    if (!host?.readTarget) throw new Error('Code-host preflight is unavailable');
    await host.readTarget(repo.targetBranch);
  }
  for (const repo of repositories) writableRepos.add(repo.repoKey);
} catch (error) {
  console.warn(`External code-host writes disabled: startup preflight failed${checkingRepo ? ` for ${checkingRepo}` : ''}`, error);
}
const verificationDisabledRepos = new Set(platform.projectGroups.filter(group =>
  typeof group.verification === 'object' && !group.verification.enabled).flatMap(group => group.repoKeys));
const groupVerifications: Record<string, GroupWorkspaceConfig> = Object.create(null);
const repoGroupVerifiers: Record<string, GroupVerifier> = Object.create(null);
for (const group of platform.projectGroups) {
  if (typeof group.verification === 'object' && !group.verification.enabled) continue;
  const verifier = configuredGroupVerifier(group);
  if (group.functionalVerificationUrl && !verifier)
    throw new Error(`Functional verification for ${group.projectKey} requires an enabled, ready group verifier`);
  if (!verifier) {
    if (group.verification)
      throw new Error(`Verification for ${group.projectKey} requires accessible localPath entries and Maven buildFile if configured`);
    continue;
  }
  if (!qoderRuntime) throw new Error(`Verification for ${group.projectKey} requires an enabled isolated Qoder runtime`);
  for (const repoKey of group.repoKeys) repoGroupVerifiers[repoKey] = verifier;
  if (verifier.buildFile) {
    const workspaceConfig = { projectKey: group.projectKey, searchRoot: group.searchRoot!,
      moduleSelection: verifier.moduleSelection, buildFile: verifier.buildFile,
      repositories: Object.fromEntries(group.repositories.map(repo =>
        [repo.repoKey, { path: resolve(repo.localPath!), remote: `${repo.hostUrl}/${repo.projectRef}.git` }])) };
    for (const repoKey of group.repoKeys) groupVerifications[repoKey] = workspaceConfig;
  }
}
const groupChecks: Record<string, GroupVerifier['checks']> = Object.create(null);
for (const [repoKey, verifier] of Object.entries(repoGroupVerifiers)) groupChecks[repoKey] = verifier.checks;
const functionalVerificationUrls = Object.fromEntries(platform.projectGroups.filter(group =>
  group.functionalVerificationUrl && !group.repoKeys.some(repoKey => verificationDisabledRepos.has(repoKey)))
  .flatMap(group => group.repoKeys.map(repoKey => [repoKey, group.functionalVerificationUrl!] as const)));
const investigationApprovalSources = new Set(config.schedules.tasks.map(task => task.id));
const coordinator = createKernelCoordinator(runtime.store, trustedRepoBySource, platform.policyRef,
  'configured-source', agentKind, platform.repositories.map(repo => repo.repoKey),
  createTaskCandidateFinder(runtime.store), event => {
    const repo = platform.repositories.find(item => item.repoKey === event.repoKey);
    if (!repo) return undefined;
    return autoPrMandate(event, repo, platform.policyRef);
  }, sourceRepoKeys, reviewPolicy, repoKey => Boolean(groupChecks[repoKey]), () => false,
  repoKey => writableRepos.has(repoKey) && Boolean(platform.repositories.find(repo =>
    repo.repoKey === repoKey)?.autoPr?.enabled), repoKey => Boolean(functionalVerificationUrls[repoKey]),
  investigationApprovalSources, repoKey => verificationDisabledRepos.has(repoKey));
for (const { runId, repoKey, reason } of runtime.store.functionalReviewRecoveryCandidates()) {
  if (functionalVerificationUrls[repoKey])
    coordinator.offerFunctionalReview(runId, reason ?? 'Functional verification stopped without a valid result');
}
let deliveryTimer: ReturnType<typeof setInterval> | undefined;
shutdown.add('inputs', () => {
  if (deliveryTimer) clearInterval(deliveryTimer);
});
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const skills = createGitSkillLoader({ 'agent-platform': root });
// 临时关闭自定义 Skill：启动时不再预加载 skills/verify、skills/review 的 SKILL.md。
const workspace = createGitWorkspaceManager(Object.fromEntries(platform.repositories.filter(repo => repo.localPath)
  .map(repo => [repo.repoKey, { path: resolve(repo.localPath!),
    remote: `${repo.hostUrl}/${repo.projectRef}.git`, fetchTarget: cwd => gitDelivery.fetchTarget(repo, cwd) }])), runtimeRoot,
  run => runtime.store.getTask(run.taskId)?.repoKey ?? '', run => {
    if (!run.commitSha) return undefined;
    const development = runtime.store.verifiedDevelopment(run.taskId, run.commitSha);
    const source = development?.runId ? runtime.store.getRun(development.runId) : undefined;
    return source?.stage === 'develop' && source.status === 'succeeded' &&
      source.commitSha === run.commitSha ? source.workspaceRef : undefined;
  }, run => {
    if (run.stage !== 'investigate') return runtime.store.investigationWorkspace(run.taskId, run.iteration);
    const source = runtime.store.pausedFeedbackSource(run.taskId, run.iteration);
    if (source && (source.taskId !== run.taskId || !source.workspaceRef ||
        resolve(source.workspaceRef) !== resolve(runtimeRoot, 'clones', source.id)))
      throw new Error('Paused workspace identity changed');
    return source?.workspaceRef;
  },
  run => runtime.store.workspaceBaseRef(run), groupVerifications);
const delivery = createDeliveryRuntime({ store: runtime.store, kernel: coordinator,
  repositories: Object.fromEntries(platform.repositories.map(repo => [repo.repoKey, { ...repo,
    sensitivePaths: [...codeHostControlPaths, ...(repo.sensitivePaths ?? [])] }])),
  hosts: codeHosts, workspace, policyVersion: platform.policyRef, git: gitDelivery,
  writableRepos: writableRepos, reviewPolicy, verificationDisabledRepos,
  reposWithCredentials: () => stage5PreflightRepositories(platform).map(repo => repo.repoKey) });
const enabledStages: readonly Run['stage'][] = ['investigate', 'develop', 'verify', 'functional_verify', 'review'];
const manager = createWorkerManager({ store: runtime.store, coordinator,
  runners,
  enabledAgents: platform.agents.filter(agent => agent.enabled).map(agent => agent.kind),
  enabledStages,
  workspace, skills,
  boundary: qoderRuntime?.boundary ?? { async attest() { return undefined; } },
  skillRepoPath: 'agent-platform', skillCommitSha: head,
  riskPolicy: createWorkerRiskPolicy(platform.repositories, platform.policyRef),
  policyVersion: platform.policyRef, reviewPolicy,
  localChecks: {},
  groupChecks,
  functionalVerificationUrls,
  groupSnapshotRepos: new Set(Object.keys(groupVerifications)),
  verifyPlans: Object.fromEntries(platform.repositories.map(repo =>
    [repo.repoKey, repoGroupVerifiers[repo.repoKey]?.verify])),
  cacheRoot, agentVerifyEnabled: false,
  attachmentReaders,
  checkLogDirectory: resolve(runtimeRoot, 'check-logs'),
  maxRunMs: platform.budget.maxRunMs, limits: platform.budget });
const processPendingInputs = () => {
  try { coordinator.processPending(100, reason => console.error('Kernel inbox rejected an input', reason)); }
  catch (error) { console.error('Kernel inbox processing failed', error); }
};
// Recover persisted work before opening inputs or starting dispatch.
const supersededEvents = runtime.store.coalesceUnroutedDevopsEvents();
if (supersededEvents) console.log(`Consolidated ${supersededEvents} superseded unrouted DevOps snapshots`);
recoverStopInbox(runtime.store);
processPendingInputs();
delivery.recover();
await manager.recover();
const startup = await runStartupTasks({ platform, store: runtime.store, runtimeRoot,
  qoderPath, retentionMs: config.workspaceRetentionMs, orphanGraceMs: config.workspaceOrphanGraceMs,
  onError: (task, error) => console.error(`Startup task ${task} failed`, error) });
if (startup.prune && (startup.prune.clonesDeleted || startup.prune.checkWorkspacesDeleted))
  console.log(`Pruned ${startup.prune.clonesDeleted} Run clones and ${startup.prune.checkWorkspacesDeleted} check workspaces`);
for (const agent of startup.agents) if (!agent.linked)
  console.warn(`Agent ${agent.kind} is not linked: ${agent.detail}`);
const agentLinks = startup.agents;
// Confirm the API is listening before loops can claim new work.
const api = platform.interaction ? await startLocalApi(runtime.store, coordinator, {
    ...platform.interaction,
    dashboard: { actorId: platform.interaction.actorId,
      qoderSkills: qoderRuntime ? () => discoverQoderSkills(qoderPath) : undefined,
      repoKeys: platform.repositories.map(repo => repo.repoKey),
      unverifiedRepoKeys: platform.repositories.filter(repo => !verificationDisabledRepos.has(repo.repoKey) && !groupChecks[repo.repoKey])
        .map(repo => repo.repoKey),
      projectGroups: Object.fromEntries(platform.projectGroups.map(group => [group.projectKey,
        { repoKeys: group.repoKeys, defaultRepoKey: group.defaultRepoKey }])),
      selectRepositoryByGroup: Object.fromEntries(platform.projectGroups.map(group =>
        [group.projectKey, createRepositorySelector(group, platform.repositories)])),
      sourceRepoKeys,
      imageDirectory, attachmentReaders,
      evidenceRoot: runtimeRoot,
      readWorkerConclusion: async run => {
        const runner = run.agentKind && runners[run.agentKind];
        if (!runner || !run.sessionId || !run.resultRef || !runner.resultSummary)
          throw new Error('Worker conclusion is unavailable');
        const raw = await runner.resultSummary(run.id, run.sessionId, run.resultRef);
        const receipt = runtime.store.getWorkerOutput(workerOutputId(run));
        if (receipt && receipt.rawDigest !== createHash('sha256').update(raw).digest('hex'))
          throw new Error('Worker conclusion conflicts with its recorded output');
        return receipt?.outcome ? renderWorkerReport(receipt.outcome) : raw;
      },
      requestDelivery: delivery.requestDelivery,
      writableRepoKeys: [...writableRepos],
      agentLinks,
      workerKinds: platform.agents.map(agent => agent.kind),
      investigationApprovalSources,
      settingsPaths: config.paths,
      settingsSnapshot: { platform: config.platform, revision: config.revision },
      externalDevopsAuth: Boolean(authProvider),
      manualCloneRoot: relative(root, cloneRoot),
      takeoverEvidence: { workspace, boundary: qoderRuntime?.boundary ?? { async attest() { return undefined; } },
        localChecks: Object.fromEntries(platform.repositories.map(repo => [repo.repoKey, repo.localChecks])),
        policyVersion: platform.policyRef },
      workerCapacity: platform.budget.maxConcurrentRuns },
  }) : undefined;
if (api) shutdown.add('inputs', api.stop);
processPendingInputs();
runtime.start();
const workerLoop = startWorkerExecutionLoops(manager, processPendingInputs, 1000,
  error => console.error('Worker loop failed', error));
shutdown.add('execution', workerLoop.stop);
const deliveryLoop = startWorkerLoop(delivery, 1000, error => console.error('Delivery execution failed', error));
shutdown.add('execution', deliveryLoop.stop);
if (platform.delivery.scheduleEnabled && delivery.scheduleIntervalMs !== undefined) {
  const scheduleDelivery = () => {
    try { delivery.schedule(new Date().toISOString()); }
    catch (error) { console.error('Could not submit code-host schedule', error); }
  };
  scheduleDelivery();
  deliveryTimer = setInterval(scheduleDelivery, delivery.scheduleIntervalMs);
}
if (api) console.log(`Local interaction API listening at http://127.0.0.1:${api.port}`);
console.log('Agent platform ready');

const stop = () => {
  void shutdown.stop().catch(error => { console.error('Shutdown failed', error); process.exitCode = 1; });
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
} catch (error) {
  try { await shutdown.stop(); }
  catch (cleanupError) { console.error('Shutdown failed', cleanupError); }
  throw error;
}
