import { selectedSkills } from '../../event/model.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { KernelCoordinator } from '../kernel/model.js';
import { claimStop, recordStopResult, type StopExecutionStore } from '../kernel/stop-inbox.js';
import type { Task, TaskMandate } from '../task/model.js';
import type { AgentRunner, Run, WorkspaceManager } from './model.js';
import { z } from 'zod';
import { investigationReport } from './output.js';
import { readWorkerOutcome, workerOutputId, type WorkerOutputStore, type WorkerOutputReceipt } from './output-ingress.js';
export { parseReviewOutput } from './output.js';
import { bindingOfRun, reviewEvidence, functionalVerificationEvidence, type executionAttestation, type developmentEvidence,
  type verificationEvidence, type agentSnapshot } from './model.js';
import type { SkillLoader } from '../../skills/model.js';
import { editPolicyCheck } from '../kernel/task-workflow-inputs.js';
import type { ResolvedReview } from '../../authorization/policy/config.js';
import type { TaskRecord } from '../task/model.js';
import type { SourceFact } from '../../event/model.js';
import type { SourceEvent } from '../kernel/source-event.js';
import type { AttachmentReader, AttachmentRef } from '../../event/model.js';

export type ExecutionAttestation = z.infer<typeof executionAttestation>;
type CheckReceipt = z.infer<typeof verificationEvidence>['checks'][number];
export interface VerifyPlan {
  mode: 'agent' | 'platform';
  workspace: 'clone' | 'copy';
  prepare: readonly { command: string; args: readonly string[]; timeoutMs: number }[];
  env: Readonly<Record<string, string>>;
  cacheKeyFiles: readonly string[];
}
const defaultVerifyPlan: VerifyPlan = { mode: 'agent', workspace: 'clone', prepare: [], env: {}, cacheKeyFiles: [] };
export interface ExecutionBoundary {
  attest(input: { runId: string; repoKey: string; workspacePath: string; mode: 'read' | 'write';
    mandate: TaskMandate; agentRequired?: boolean; checkWorkspacePath?: string;
    selectedSkills?: readonly string[]; cachePaths?: readonly string[] }): Promise<ExecutionAttestation | undefined>;
  runCheck?(input: { proof: ExecutionAttestation; command: string; args: readonly string[];
    timeoutMs: number; cwd: string; signal: AbortSignal; env?: Readonly<Record<string, string>> }): {
      completion: Promise<{ result: 'passed' | 'failed' | 'timeout' | 'unavailable';
        exitCode: number | null; logRef: string; terminationConfirmed: boolean }>;
      terminate(): Promise<{ terminated: boolean; logRef?: string }>;
    };
  prepareDependencies?(input: { proof: ExecutionAttestation; cwd: string; commands: readonly string[] }): Promise<{
    command: string; args: string[]; timeoutMs: number; startedAt: string; endedAt: string;
    result: 'passed' | 'failed' | 'timeout' | 'unavailable'; exitCode: number | null;
    logRef: string; terminationConfirmed: boolean } | undefined>;
  release?(proof: ExecutionAttestation): Promise<void>;
}
export interface WorkerStore extends StopExecutionStore, WorkerOutputStore {
  usageRecoveryRunIds(): string[];
  claimRun(workerId: string, at: string, leaseUntil: string, limits: {
    maxConcurrentRuns: number; perRepoConcurrentRuns: number; perAgentConcurrentRuns: number; reservedHumanResume: number;
  }, agentKinds: readonly string[], stages?: readonly Run['stage'][],
  stageFilter?: (run: Run, task: Task) => boolean): Run | undefined;
  get(id: string): (SourceFact & Pick<SourceEvent, 'routingData'>) | undefined;
  getRecord(id: string): TaskRecord | undefined;
  getRun(id: string): Run | undefined;
  openQuestionForRun(runId: string): TaskRecord | undefined;
  renewRunLease(runId: string, workerId: string, leaseUntil: string): void;
  replaceRun(run: Run, expectedStatus: Run['status']): void;
  saveRecord(record: TaskRecord): void;
  setAnswerStatus(recordId: string, from: 'pending', to: 'delivered' | 'uncertain'): void;
  setEventLinkStatus(taskId: string, eventId: string, from: 'pending' | 'delivered' | 'uncertain',
    to: 'delivered' | 'handled' | 'uncertain' | 'handback'): void;
  setTaskBaseRef(taskId: string, sha: string): void;
  firstDevelopmentBase(taskId: string): string | undefined;
  recoverableRunIds(workerId: string): string[];
  runningRunIds(workerId: string): string[];
  workerEventLinks(taskId: string): { eventId: string; status: string; includeAttachments?: boolean }[];
  eventLinkStatus(taskId: string, eventId: string): string | undefined;
  pendingRunAnswers(runId: string): Extract<TaskRecord, { kind: 'answer' }>[];
  workerAnswers(taskId: string): Extract<TaskRecord, { kind: 'answer' }>[];
  recentSuccessfulRunIds(taskId: string, excludedRunId: string): string[];
  recentDevelopmentIds(taskId: string): string[];
  latestReview(taskId: string, iteration?: number): Extract<TaskRecord, { kind: 'review' }> | undefined;
  latestReviewedSha(taskId: string): string | undefined;
  latestCi(taskId: string): Extract<TaskRecord, { kind: 'ci' }> | undefined;
  latestDeliveryEffect(taskId: string, action: 'open_pr' | 'merge', doneOnly?: boolean): Extract<TaskRecord, { kind: 'effect' }> | undefined;
  reopenRecordId(taskId: string, iteration: number): string | undefined;
  checksForSubject(taskId: string, sha: string): Extract<TaskRecord, { kind: 'check' }>[];
  verifiedDevelopment(taskId: string, sha: string): Extract<TaskRecord, { kind: 'development' }> | undefined;
  hasPolicyWarning(taskId: string, ruleId: string, gate: string): boolean;
  hasInFlightStop(taskId: string): boolean;
}

export function createWorkerManager(input: { store: WorkerStore; coordinator: KernelCoordinator;
  runners: Readonly<Record<string, AgentRunner | undefined>>; enabledAgents: readonly string[];
  workspace: WorkspaceManager; skills: SkillLoader; boundary: ExecutionBoundary;
  riskPolicy?: { assess(task: Task, run: Run): 'low' | 'medium' | 'high' | 'unknown' };
  policyVersion?: string;
  localChecks?: Readonly<Record<string, readonly { command: string; args: readonly string[]; timeoutMs: number }[]>>;
  groupChecks?: Readonly<Record<string, readonly { command: string; args: readonly string[]; timeoutMs: number }[]>>;
  functionalVerificationUrls?: Readonly<Record<string, string>>;
  groupSnapshotRepos?: ReadonlySet<string>;
  verifyPlans?: Readonly<Record<string, VerifyPlan | undefined>>;
  cacheRoot?: string;
  agentVerifyEnabled?: boolean;
  attachmentReaders?: Readonly<Record<string, AttachmentReader>>;
  checkLogDirectory?: string;
  skillRepoPath: string; skillCommitSha: string; maxRunMs: number;
  reviewPolicy?: ResolvedReview;
  enabledStages?: readonly Run['stage'][];
  limits: { maxConcurrentRuns: number; perRepoConcurrentRuns: number; perAgentConcurrentRuns: number;
    reservedHumanResume: number } }) {
  const workerId = randomUUID();
  const busyTasks = new Set<string>();
  async function bounded<T>(promise: Promise<T>, milliseconds: number): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([promise, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), milliseconds);
    })]); }
    finally { if (timer) clearTimeout(timer); }
  }
  async function unavailableLog(): Promise<string> {
    const directory = resolve(input.checkLogDirectory ?? '.runtime/check-logs');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = resolve(directory, `${randomUUID()}.log`);
    await writeFile(path, 'Local check was unavailable or could not complete.\n', { mode: 0o600, flag: 'wx' });
    return path;
  }
  async function checkedLogRef(path: string | undefined): Promise<string> {
    if (path && isAbsolute(path)) {
      try { if ((await stat(path)).isFile()) return path; } catch { /* use a local failure log */ }
    }
    return unavailableLog();
  }
  async function terminateCheck(handle: ReturnType<NonNullable<ExecutionBoundary['runCheck']>>) {
    try { return await bounded(Promise.resolve().then(() => handle.terminate()), 5000); }
    catch { return undefined; }
  }
  const verifyPlanFor = (repoKey: string): VerifyPlan => input.verifyPlans?.[repoKey] ?? defaultVerifyPlan;
  function resolveCheckEnv(plan: VerifyPlan, cachePath: string, checkWorkspace: string): Record<string, string> {
    const values = { CACHE: cachePath, CHECK_WORKSPACE: checkWorkspace } as const;
    const result: Record<string, string> = {};
    for (const [key, raw] of Object.entries(plan.env)) {
      if (!key || /(?:token|secret|password|credential|key|qodercn|agent_platform)/i.test(key) ||
          key.includes('=') || key.includes('\0') || raw.includes('\0'))
        throw new Error(`Check environment variable ${key || '(empty)'} is not allowed`);
      result[key] = raw.replace(/\$\{(CACHE|CHECK_WORKSPACE)\}/g, (_, name: keyof typeof values) => values[name]);
    }
    return result;
  }
  async function prepareCache(plan: VerifyPlan, repoKey: string, workspacePath: string):
    Promise<{ path: string; key: string } | undefined> {
    if (!input.cacheRoot || !plan.cacheKeyFiles.length) return undefined;
    const workspaceRoot = resolve(workspacePath);
    const hash = createHash('sha256');
    for (const file of plan.cacheKeyFiles) {
      const path = resolve(workspaceRoot, file);
      if (!path.startsWith(`${workspaceRoot}/`)) throw new Error('Cache key file is outside the workspace');
      let data: Buffer;
      try {
        const canonical = await realpath(path);
        if (!canonical.startsWith(`${await realpath(workspaceRoot)}/`)) throw new Error('Cache key file is outside the workspace');
        const info = await stat(canonical);
        if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('Cache key file is not a regular file');
        data = await readFile(canonical);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
      hash.update(file); hash.update('\0'); hash.update(data);
    }
    const key = hash.digest('hex').slice(0, 32);
    const cacheRoot = resolve(input.cacheRoot, repoKey);
    if (cacheRoot === workspaceRoot || cacheRoot.startsWith(`${workspaceRoot}/`) ||
        workspaceRoot.startsWith(`${cacheRoot}/`))
      throw new Error('Dependency cache overlaps the Run workspace');
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const path = resolve(cacheRoot, key);
    await mkdir(path, { recursive: true, mode: 0o700 });
    const canonical = await realpath(path);
    const canonicalRoot = await realpath(cacheRoot);
    if (!canonical.startsWith(`${canonicalRoot}/`) || canonical === canonicalRoot)
      throw new Error('Dependency cache escaped its repository root');
    return { path: canonical, key };
  }
  async function runPlatformCheck(command: { command: string; args: readonly string[];
    timeoutMs: number }, cwd: string, env: Readonly<Record<string, string>>,
    proof: ExecutionAttestation, cachePath: string, modules?: readonly string[],
    tests?: readonly string[]): Promise<CheckReceipt> {
    const values = { CACHE: cachePath, CHECK_WORKSPACE: cwd } as const;
    if (command.args.includes('${CHANGED_MODULES}') && !modules?.length)
      throw new Error('Changed modules are unavailable');
    if (command.args.some(arg => arg.includes('${CHANGED_TESTS}')) && !tests?.length)
      throw new Error('Changed Maven tests are unavailable');
    const args = command.args.map(arg => arg === '${CHANGED_MODULES}'
      ? modules!.join(',')
      : arg.replace(/\$\{(CACHE|CHECK_WORKSPACE)\}/g,
        (_, name: keyof typeof values) => values[name]).replace(/\$\{CHANGED_TESTS\}/g,
        () => tests!.join(',')));
    const startedAt = new Date().toISOString();
    const controller = new AbortController();
    let handle: ReturnType<NonNullable<ExecutionBoundary['runCheck']>> | undefined;
    let receipt: { result: 'passed' | 'failed' | 'timeout' | 'unavailable';
      exitCode: number | null; logRef: string; terminationConfirmed: boolean };
    try {
      if (!input.boundary.runCheck) {
        receipt = { result: 'unavailable', exitCode: null, logRef: await unavailableLog(),
          terminationConfirmed: true };
      } else {
        handle = input.boundary.runCheck({ proof, command: command.command, args,
          timeoutMs: command.timeoutMs, cwd, signal: controller.signal, env });
        const completed = await bounded(handle.completion, command.timeoutMs);
        if (!completed) {
          controller.abort();
          const stopped = await terminateCheck(handle);
          receipt = { result: stopped?.terminated ? 'timeout' : 'unavailable', exitCode: null,
            logRef: await checkedLogRef(stopped?.logRef), terminationConfirmed: stopped?.terminated === true };
        } else receipt = completed;
      }
      if (!isAbsolute(receipt.logRef) || !(await stat(receipt.logRef)).isFile() ||
          (receipt.result === 'passed' && receipt.exitCode !== 0) ||
          (receipt.result === 'failed' && (receipt.exitCode === null || receipt.exitCode === 0)) ||
          (['timeout', 'unavailable'].includes(receipt.result) && receipt.exitCode !== null) ||
          (receipt.result === 'passed' && !receipt.terminationConfirmed))
        throw new Error('Platform check returned inconsistent evidence');
    } catch {
      controller.abort();
      const stopped = handle ? await terminateCheck(handle) : undefined;
      receipt = { result: 'unavailable', exitCode: null, logRef: await checkedLogRef(stopped?.logRef),
        terminationConfirmed: stopped?.terminated === true };
    }
    return { command: command.command, args, timeoutMs: command.timeoutMs,
      startedAt, endedAt: new Date().toISOString(), ...receipt };
  }
  async function runPlatformVerification(run: Run, task: Task, plan: VerifyPlan):
    Promise<z.infer<typeof verificationEvidence>> {
    if (!run.execution || run.execution.mode !== 'read' || !run.commitSha || !run.workspaceRef ||
        !run.checkWorkspaceRef)
      throw new Error('Platform verification workspace or isolation proof is missing');
    const checkWorkspace = run.checkWorkspaceRef;
    let explicitCache: string | undefined;
    if (run.cacheKey && input.cacheRoot) {
      try { explicitCache = await realpath(resolve(input.cacheRoot, task.repoKey, run.cacheKey)); }
      catch { explicitCache = undefined; }
    }
    const cachePath = explicitCache ?? resolve(checkWorkspace, '.agent-cache');
    await mkdir(cachePath, { recursive: true, mode: 0o700 });
    const env = resolveCheckEnv(plan, cachePath, checkWorkspace);
    const checks: CheckReceipt[] = [];
    let prepareFailed = false;
    let checkCount = 0;
    for (const command of plan.prepare) {
      const receipt = await runPlatformCheck(command, checkWorkspace, env, run.execution, cachePath);
      checks.push(receipt);
      if (receipt.result !== 'passed' || receipt.exitCode !== 0 || !receipt.terminationConfirmed) {
        prepareFailed = true;
        break;
      }
    }
    if ((input.groupSnapshotRepos?.has(task.repoKey) ?? Boolean(input.groupChecks?.[task.repoKey])) && !run.groupManifest)
      throw new Error('Group verification has no pinned input manifest');
    const modules = run.groupManifest?.changedModules?.map(module =>
      relative(dirname(run.groupManifest!.buildFile), module) || '.');
    if (!prepareFailed) for (const command of input.groupChecks?.[task.repoKey] ?? input.localChecks?.[task.repoKey] ?? []) {
      if (command.args.some(arg => arg.includes('${CHANGED_TESTS}')) && !run.groupManifest?.changedTests?.length)
        continue;
      checkCount++;
      const receipt = await runPlatformCheck(command, checkWorkspace, env, run.execution, cachePath,
        modules, run.groupManifest?.changedTests);
      checks.push(receipt);
      if (receipt.result !== 'passed' || receipt.exitCode !== 0 || !receipt.terminationConfirmed) break;
    }
    const terminationUnconfirmed = checks.some(check => !check.terminationConfirmed);
    let postCheckError: string | undefined;
    if (terminationUnconfirmed) postCheckError = 'Local check process termination is unconfirmed';
    else if (prepareFailed) postCheckError = 'Dependency preparation failed';
    else if (!checkCount) postCheckError = 'No verification checks are configured';
    else {
      try {
        if (!input.workspace.verifyAfterChecks) throw new Error('Post-check Git verifier is unavailable');
        await input.workspace.verifyAfterChecks(run, run.commitSha);
        if (run.groupManifest) {
          if (!input.workspace.verifyGroupCheckCopy) throw new Error('Group input verifier is unavailable');
          await input.workspace.verifyGroupCheckCopy(run);
        }
      } catch (error) { postCheckError = error instanceof Error ? error.message : String(error); }
    }
    return { subjectSha: run.commitSha, checks, postCheckVerified: !postCheckError,
      ...(postCheckError ? { postCheckError } : {}),
      ...(explicitCache && run.cacheKey ? { cacheKey: run.cacheKey } : {}),
      ...(run.groupManifest ? { groupManifest: run.groupManifest } : {}) };
  }
  async function startPlatformVerify(claimed: Run, task: Task, plan: VerifyPlan): Promise<boolean> {
    let proof: ExecutionAttestation | undefined;
    let checkCopy: string | undefined;
    let groupManifest: Run['groupManifest'];
    let copiedCheckWorkspace = false;
    try {
      const workspace = await input.workspace.prepare(claimed);
      if (workspace.repoKey !== task.repoKey) throw new Error('Workspace repository mismatch');
      if (plan.workspace === 'copy') {
        if (!input.workspace.prepareCheckCopy) throw new Error('Check workspace copy is unavailable');
        await input.workspace.cleanupCheckCopy?.(claimed);
        const copy = await input.workspace.prepareCheckCopy(claimed);
        checkCopy = copy.path;
        groupManifest = copy.groupManifest;
        if ((input.groupSnapshotRepos?.has(task.repoKey) ?? Boolean(input.groupChecks?.[task.repoKey])) !== Boolean(groupManifest))
          throw new Error('Group check configuration and snapshot do not match');
        copiedCheckWorkspace = true;
      } else checkCopy = workspace.path;
      const cache = await prepareCache(plan, task.repoKey, groupManifest ? checkCopy! : workspace.path);
      proof = await input.boundary.attest({ runId: claimed.id, repoKey: task.repoKey,
        workspacePath: workspace.path, mode: 'read', mandate: task.mandate, agentRequired: false,
        ...(copiedCheckWorkspace ? { checkWorkspacePath: checkCopy } : {}),
        cachePaths: cache ? [cache.path] : [] });
      if (!proof || !proof.verified || proof.runId !== claimed.id || proof.repoKey !== task.repoKey ||
          proof.workspacePath !== workspace.path || proof.mode !== 'read' || !proof.adapterVersion ||
          !proof.configDigest)
        throw new Error('Platform verification isolation is unverified');
      input.store.replaceRun({ ...claimed, status: 'running', workspaceRef: workspace.path,
        checkWorkspaceRef: checkCopy, cacheKey: cache?.key, commitSha: workspace.baseSha,
        ...(groupManifest ? { groupManifest } : {}),
        execution: proof, startedAt: new Date().toISOString() }, 'running');
      return true;
    } catch (error) {
      if (copiedCheckWorkspace)
        await input.workspace.cleanupCheckCopy?.(claimed).catch(() => {});
      if (proof) await input.boundary.release?.(proof).catch(() => {});
      input.coordinator.onWorkerFailure(claimed, error instanceof Error
        ? error.message : 'Platform verification preflight failed', 'pause');
      return true;
    }
  }
  async function finishPlatformVerify(run: Run, task: Task, plan: VerifyPlan): Promise<void> {
    let verification: z.infer<typeof verificationEvidence>;
    try {
      verification = await runPlatformVerification(run, task, plan);
    } catch (error) {
      if (run.checkWorkspaceRef && run.checkWorkspaceRef !== run.workspaceRef)
        await input.workspace.cleanupCheckCopy?.(run).catch(() => {});
      if (run.execution) await input.boundary.release?.(run.execution).catch(() => {});
      input.coordinator.onWorkerFailure(run, error instanceof Error
        ? error.message : 'Platform verification failed', 'pause');
      return;
    }
    // The stop worker releases this check workspace once the running check has exited.
    if (input.store.hasInFlightStop(task.id) && verification.checks.every(check => check.terminationConfirmed)) return;
    try {
      await input.coordinator.onSignal({ kind: 'agent_event', taskId: task.id, binding: bindingOfRun(run),
        event: { kind: 'result', runId: run.id, status: 'succeeded', exitCode: 0, verification } });
    } finally {
      if (run.checkWorkspaceRef && run.checkWorkspaceRef !== run.workspaceRef)
        await input.workspace.cleanupCheckCopy?.(run).catch(() => {});
      if (run.execution) await input.boundary.release?.(run.execution).catch(() => {});
    }
  }
  async function stageImage(workspacePath: string, sourceId: string, ref: AttachmentRef,
    remainingBytes: number): Promise<{ path: string; bytes: number }> {
    if (ref.kind !== 'image') throw new Error('Agent attachment kind is unsupported');
    const reader = input.attachmentReaders?.[sourceId];
    if (!reader) throw new Error(`Attachment reader is unavailable for source ${sourceId}`);
    const stream = await reader.open(sourceId, ref);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.byteLength;
      if (size > 10 * 1024 * 1024 || size > remainingBytes)
        throw new Error('Agent image exceeds per-image or per-Run byte limit');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    const hex = bytes.subarray(0, 12).toString('hex');
    const type = hex.startsWith('89504e470d0a1a0a') ? 'png'
      : hex.startsWith('ffd8ff') ? 'jpg'
      : bytes.subarray(0, 6).toString() === 'GIF87a' || bytes.subarray(0, 6).toString() === 'GIF89a' ? 'gif'
      : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP' ? 'webp'
      : undefined;
    if (!type) throw new Error('Agent image format is unsupported');
    const directory = resolve(workspacePath, '.git', 'agent-input');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const canonical = await realpath(directory);
    if (!(await lstat(directory)).isDirectory() || canonical !== resolve(await realpath(workspacePath), '.git', 'agent-input'))
      throw new Error('Run image input directory is not isolated');
    const path = resolve(canonical, `${randomUUID()}.${type}`);
    await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
    return { path, bytes: size };
  }
  async function completeRun(run: Run, snapshot: Extract<z.infer<typeof agentSnapshot>, { kind: 'finished' }>,
    recovered = false, output?: WorkerOutputReceipt): Promise<void> {
    const successful = snapshot.exitCode === 0 && output?.outcome?.kind !== 'failed';
    let error = output?.outcome?.kind === 'failed' ? output.outcome.reason.slice(0, 2048) : snapshot.error;
    let development: z.infer<typeof developmentEvidence> | undefined;
    let verification: z.infer<typeof verificationEvidence> | undefined;
    let functionalVerification: z.infer<typeof functionalVerificationEvidence> | undefined;
    let review: z.infer<typeof reviewEvidence> | undefined;
    if ((run.stage === 'develop' || run.stage === 'verify') && successful && snapshot.resultRef) {
      try {
        const task = input.store.getTask(run.taskId);
        if (!task || !run.execution || run.execution.mode !== (run.stage === 'develop' ? 'write' : 'read') ||
            run.execution.runId !== run.id || run.execution.repoKey !== task.repoKey ||
            run.execution.workspacePath !== run.workspaceRef || !run.commitSha ||
            (run.stage === 'develop' && (run.commitSha !== task.baseRef || !input.workspace.verifyDevelopment)))
          throw new Error('Run has no matching workspace, SHA or isolation proof');
        const firstDevelopment = run.stage === 'develop' ? input.store.firstDevelopmentBase(task.id) : undefined;
        if (firstDevelopment !== undefined && (typeof firstDevelopment !== 'string' ||
            !/^[a-f0-9]{40}$/.test(firstDevelopment))) throw new Error('First development base SHA is invalid');
        if (run.stage === 'develop' && await input.workspace.developmentCommitRequired?.(run)) {
          if (task.state !== 'developing' || !task.mandate.allowedActions.includes('edit'))
            throw new Error('Development commit is not authorized by the current Task');
          const committed = await runPlatformCheck({ command: '/bin/sh', args: ['-c',
            'git -c core.hooksPath=/dev/null add --all && ' +
            'git -c core.hooksPath=/dev/null -c commit.gpgSign=false ' +
            '-c user.name="Agent Platform" -c user.email=agent-platform@localhost ' +
            'commit --no-verify -m "Complete authorized development changes"'], timeoutMs: 30_000 },
          run.workspaceRef!, {}, run.execution, '');
          if (!committed.terminationConfirmed) {
            input.coordinator.onWorkerFailure(run,
              `Development commit termination is unconfirmed; inspect ${committed.logRef}`, 'pause', true);
            return;
          }
          if (committed.result !== 'passed' || committed.exitCode !== 0)
            throw new Error(`Development commit ${committed.result}; inspect ${committed.logRef}`);
        }
        const git = run.stage === 'develop' ? await input.workspace.verifyDevelopment!(run,
          firstDevelopment ?? run.commitSha)
          : { baseSha: task.baseRef ?? '', commitSha: run.commitSha, diffRef: '' };
        if (run.stage === 'develop' && git.baseSha !== run.commitSha)
          throw new Error('Verified diff base does not match Run');
        const checks: z.infer<typeof developmentEvidence>['checks'] = [];
        let terminationUnconfirmed = false;
        let dependencyFailed = false;
        const localChecks = input.localChecks?.[task.repoKey] ?? [];
        if (localChecks.length && input.boundary.prepareDependencies) {
          try {
            const preparation = await input.boundary.prepareDependencies({ proof: run.execution, cwd: run.workspaceRef!,
              commands: localChecks.map(check => check.command) });
            if (preparation) {
              checks.push(preparation);
              dependencyFailed = preparation.result !== 'passed' || preparation.exitCode !== 0 ||
                !preparation.terminationConfirmed;
              if (!preparation.terminationConfirmed) terminationUnconfirmed = true;
            }
          } catch {
            checks.push({ command: 'prepare-dependencies', args: [], timeoutMs: 180_000,
              startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
              result: 'unavailable', exitCode: null, logRef: await unavailableLog(), terminationConfirmed: false });
            dependencyFailed = true;
            terminationUnconfirmed = true;
          }
        }
        for (const check of localChecks) {
          const startedAt = new Date().toISOString();
          let receipt: { result: 'passed' | 'failed' | 'timeout' | 'unavailable';
            exitCode: number | null; logRef: string; terminationConfirmed: boolean };
          const controller = new AbortController();
          let handle: ReturnType<NonNullable<ExecutionBoundary['runCheck']>> | undefined;
          const noStart = !input.boundary.runCheck || terminationUnconfirmed || dependencyFailed;
          try {
            if (noStart) receipt = { result: 'unavailable', exitCode: null,
              logRef: await unavailableLog(), terminationConfirmed: true };
            else {
              handle = input.boundary.runCheck!({ proof: run.execution, command: check.command,
                args: check.args, timeoutMs: check.timeoutMs, cwd: run.workspaceRef!, signal: controller.signal });
              const completed = await bounded(handle.completion, check.timeoutMs);
              if (!completed) {
                controller.abort();
                const stopped = await terminateCheck(handle);
                receipt = { result: stopped?.terminated ? 'timeout' : 'unavailable', exitCode: null,
                  logRef: await checkedLogRef(stopped?.logRef), terminationConfirmed: stopped?.terminated === true };
              } else receipt = completed;
            }
            if (!isAbsolute(receipt.logRef) || !(await stat(receipt.logRef)).isFile() ||
                (receipt.result === 'passed' && receipt.exitCode !== 0) ||
                (receipt.result === 'failed' && (receipt.exitCode === null || receipt.exitCode === 0)) ||
                (['timeout', 'unavailable'].includes(receipt.result) && receipt.exitCode !== null) ||
                (receipt.result === 'passed' && !receipt.terminationConfirmed))
              throw new Error('Isolated check returned inconsistent evidence');
          } catch {
            controller.abort();
            const stopped = handle ? await terminateCheck(handle) : undefined;
            receipt = { result: 'unavailable', exitCode: null, logRef: await checkedLogRef(stopped?.logRef),
              terminationConfirmed: noStart || stopped?.terminated === true };
          }
          if (!receipt.terminationConfirmed) terminationUnconfirmed = true;
          checks.push({ ...check, args: [...check.args], startedAt,
            endedAt: new Date().toISOString(), ...receipt });
        }
        let postCheckError: string | undefined;
        if (terminationUnconfirmed) postCheckError = 'Local check process termination is unconfirmed';
        else if (dependencyFailed) postCheckError = 'Dependency preparation failed';
        else {
          try {
            if (!input.workspace.verifyAfterChecks) throw new Error('Post-check Git verifier is unavailable');
            await input.workspace.verifyAfterChecks(run, git.commitSha);
          } catch (error) { postCheckError = error instanceof Error ? error.message : String(error); }
        }
        if (run.stage === 'develop') development = { ...git, checks, postCheckVerified: !postCheckError, postCheckError };
        else verification = { subjectSha: run.commitSha, checks, postCheckVerified: !postCheckError, postCheckError };
      } catch (cause) {
        error = `${run.stage} evidence rejected: ${cause instanceof Error ? cause.message : String(cause)}`;
        input.store.saveRecord({ id: randomUUID(), taskId: run.taskId, runId: run.id,
          kind: 'agent_report', status: 'failed',
          summary: error,
          at: new Date().toISOString() });
      }
    }
    if (run.stage === 'review' && successful && snapshot.resultRef && run.sessionId && run.commitSha) {
      try {
        const runner = run.agentKind ? input.runners[run.agentKind] : undefined;
        if (!runner?.resultSummary || !run.execution || run.execution.mode !== 'read' ||
            run.execution.workspacePath !== run.workspaceRef || !input.workspace.verifyAfterChecks)
          throw new Error('Review session or isolation proof is missing');
        if (output?.outcome?.kind !== 'completed') throw new Error('Review report is missing');
        review = reviewEvidence.parse(output.outcome.report);
        if (review.subjectSha !== run.commitSha) throw new Error('Review result names another SHA');
        await input.workspace.verifyAfterChecks(run, run.commitSha);
      } catch (error) {
        input.store.saveRecord({ id: randomUUID(), taskId: run.taskId, runId: run.id,
          kind: 'agent_report', status: 'failed',
          summary: `Review evidence rejected: ${error instanceof Error ? error.message : String(error)}`,
          at: new Date().toISOString() });
      }
    }
    if (run.stage === 'functional_verify' && successful && snapshot.resultRef && run.sessionId && run.commitSha) {
      try {
        const runner = run.agentKind ? input.runners[run.agentKind] : undefined;
        if (!runner?.resultSummary || !run.execution || run.execution.mode !== 'read' ||
            run.execution.workspacePath !== run.workspaceRef || !input.workspace.verifyAfterChecks)
          throw new Error('Functional verification session or isolation proof is missing');
        if (output?.outcome?.kind !== 'completed') throw new Error('Functional verification report is missing');
        functionalVerification = functionalVerificationEvidence.parse(output.outcome.report);
        if (functionalVerification.subjectSha !== run.commitSha)
          throw new Error('Functional verification names another SHA');
        await input.workspace.verifyAfterChecks(run, run.commitSha);
      } catch (error) {
        input.store.saveRecord({ id: randomUUID(), taskId: run.taskId, runId: run.id,
          kind: 'agent_report', status: 'failed',
          summary: `Functional verification evidence rejected: ${error instanceof Error ? error.message : String(error)}`,
          at: new Date().toISOString() });
      }
    }
    const investigation = run.stage === 'investigate' && output?.outcome?.kind === 'completed'
      ? investigationReport.safeParse(output.outcome.report).data : undefined;
    const investigationVerdict = investigation?.verdict;
    try {
      if (recovered) await input.coordinator.onSignal({ kind: 'recovery', taskId: run.taskId, runId: run.id, binding: bindingOfRun(run),
        observation: { kind: 'finished', sessionId: run.sessionId!, exitCode: snapshot.exitCode,
          resultRef: snapshot.resultRef, error, ...(output?.outcome?.kind === 'failed' ? { workerStatus: 'failed' as const } : {}), development, verification,
          functionalVerification, review, investigationVerdict } }, output && `${output.id}:recovered`);
      else await input.coordinator.onSignal({ kind: 'agent_event', taskId: run.taskId, binding: bindingOfRun(run),
        event: { kind: 'result', runId: run.id, status: successful ? 'succeeded' : 'failed',
          exitCode: snapshot.exitCode, resultRef: snapshot.resultRef, error,
          development, verification, functionalVerification, review, investigationVerdict } }, output && `${output.id}:result`);
    } finally {
      if (run.workspaceRef) await rm(resolve(run.workspaceRef, '.git', 'agent-input'), { recursive: true, force: true });
      if (run.execution) await input.boundary.release?.(run.execution);
    }
  }
  async function reportUsage(run: Run, snapshot: z.infer<typeof agentSnapshot>): Promise<void> {
    if (run.status !== 'running' || snapshot.kind === 'unknown' || snapshot.runId !== run.id || !snapshot.usage ||
        JSON.stringify(snapshot.usage) === JSON.stringify(run.usage)) return;
    await input.coordinator.onSignal({ kind: 'agent_event', taskId: run.taskId, binding: bindingOfRun(run),
      event: { kind: 'usage', runId: run.id, usage: snapshot.usage } });
  }
  async function settleFinishedRun(run: Run, runner: AgentRunner | undefined,
    snapshot: Extract<z.infer<typeof agentSnapshot>, { kind: 'finished' }>, recovered = false): Promise<void> {
    await reportUsage(run, snapshot);
    let output: WorkerOutputReceipt | undefined;
    if (snapshot.exitCode === 0 && (runner?.resultSummary || run.outputProtocol === 1)) {
      try {
        if (!runner || !snapshot.resultRef) throw new Error('Worker final result reference is missing');
        output = await readWorkerOutcome(input.store, run, runner, snapshot.resultRef);
        if (output.error) throw new Error(output.error);
        const outcome = output.outcome!;
        if (outcome.kind === 'needs_input' && !input.store.openQuestionForRun(run.id))
          await input.coordinator.onSignal({ kind: 'agent_event', taskId: run.taskId, binding: bindingOfRun(run),
            event: { kind: 'question', runId: run.id, questionId: `${output.id}:question`, prompt: outcome.prompt } },
          `${output.id}:question`);
      } catch (error) {
        let confirmed = false;
        try {
          const durable = run.sessionId && await runner?.readDurable?.(run.id, run.sessionId);
          confirmed = !!durable && durable.kind === 'finished' && durable.runId === run.id;
        } catch { /* A result read failure cannot establish process termination. */ }
        if (confirmed && run.execution) await input.boundary.release?.(run.execution);
        input.coordinator.onWorkerFailure(run, error instanceof Error ? error.message : 'Worker result could not be parsed',
          'pause', !confirmed);
        return;
      }
    }
    if (!input.store.openQuestionForRun(run.id)) { await completeRun(run, snapshot, recovered, output); return; }
    if (!run.sessionId || !runner?.readDurable) {
      if (recovered) await input.coordinator.onSignal({ kind: 'recovery', taskId: run.taskId, runId: run.id, binding: bindingOfRun(run),
        observation: { kind: 'unknown', reason: 'Question process has no durable termination evidence' } });
      else input.coordinator.onWorkerFailure(run, 'Question process has no durable termination evidence', 'pause', true);
      return;
    }
    let durable: z.infer<typeof agentSnapshot>;
    try { durable = await runner.readDurable(run.id, run.sessionId); }
    catch { durable = { kind: 'unknown', runId: run.id }; }
    if (durable.kind !== 'finished' || durable.runId !== run.id || durable.exitCode !== snapshot.exitCode) {
      if (recovered) await input.coordinator.onSignal({ kind: 'recovery', taskId: run.taskId, runId: run.id, binding: bindingOfRun(run),
        observation: { kind: 'unknown', reason: 'Question process termination is unconfirmed' } });
      else input.coordinator.onWorkerFailure(run, 'Question process termination is unconfirmed', 'pause', true);
      return;
    }
    if (durable.exitCode !== 0) {
      if (recovered) await input.coordinator.onSignal({ kind: 'recovery', taskId: run.taskId, runId: run.id, binding: bindingOfRun(run),
        observation: { kind: 'finished', sessionId: run.sessionId, exitCode: durable.exitCode } });
      else input.coordinator.onWorkerFailure(run, 'Question process exited unsuccessfully', 'pause');
      return;
    }
    try {
      if (run.workspaceRef) await rm(resolve(run.workspaceRef, '.git', 'agent-input'), { recursive: true, force: true });
      if (run.execution) await input.boundary.release?.(run.execution);
    } catch {
      if (recovered) await input.coordinator.onSignal({ kind: 'recovery', taskId: run.taskId, runId: run.id, binding: bindingOfRun(run),
        observation: { kind: 'unknown', reason: 'Question process cleanup failed' } });
      else input.coordinator.onWorkerFailure(run, 'Question process cleanup failed', 'pause', true);
      return;
    }
    if (recovered) await input.coordinator.onSignal({ kind: 'recovery', taskId: run.taskId, runId: run.id, binding: bindingOfRun(run),
      observation: { kind: 'finished', sessionId: run.sessionId, exitCode: durable.exitCode } });
    else input.coordinator.onQuestionProcessEnded(run, run.sessionId, `${workerOutputId(run)}:question-ended`);
  }
  return { async processStop(): Promise<void> {
    const message = claimStop(input.store, busyTasks);
    if (!message) return;
    const runner = input.runners[message.target.agentKind];
    let confirmed = false;
    try {
      if (message.target.sessionId) confirmed = (await runner?.cancel(message.target.sessionId))?.kind === 'accepted';
      else {
        const run = input.store.getRun(message.target.runId);
        if (run?.stage === 'verify' && run.workerId === workerId && run.execution &&
            verifyPlanFor(run.execution.repoKey).mode === 'platform') {
          await input.workspace.cleanupCheckCopy?.(run);
          await input.boundary.release?.(run.execution);
          confirmed = true;
        }
      }
    } catch { confirmed = false; }
    recordStopResult(input.store, message.id, confirmed,
      confirmed ? undefined : 'Agent termination is unconfirmed; inspect the Run');
  }, async recover(): Promise<number> {
    for (const runId of input.store.usageRecoveryRunIds()) {
      const run = input.store.getRun(runId);
      const runner = run?.agentKind ? input.runners[run.agentKind] : undefined;
      if (!run?.sessionId || !runner?.readDurable || runner.capabilities().usage !== 'supported') continue;
      let snapshot: z.infer<typeof agentSnapshot>;
      try { snapshot = await runner.readDurable(run.id, run.sessionId); } catch { continue; }
      if (snapshot.kind === 'finished' && snapshot.runId === run.id && snapshot.usage && snapshot.usage.kind !== 'unknown' &&
          JSON.stringify(snapshot.usage) !== JSON.stringify(run.usage))
        input.store.replaceRun({ ...run, usage: snapshot.usage }, run.status);
    }
    const runIds = input.store.recoverableRunIds(workerId);
    for (const runId of runIds) {
      const run = input.store.getRun(runId);
      if (!run) continue;
      const runner = run.agentKind ? input.runners[run.agentKind] : undefined;
      let snapshot: z.infer<typeof agentSnapshot> | undefined;
      try { if (runner?.readDurable && run.sessionId) snapshot = await runner.readDurable(run.id, run.sessionId); }
      catch { /* Missing durable evidence is an unknown process state. */ }
      if (!snapshot || snapshot.runId !== run.id || snapshot.kind !== 'finished') {
        await input.coordinator.onSignal({ kind: 'recovery', taskId: run.taskId, binding: bindingOfRun(run),
          runId: run.id, observation: { kind: 'unknown', reason: 'Run recovery requires manual process inspection' } });
      } else if (run.status === 'paused') await input.coordinator.onSignal({ kind: 'recovery', taskId: run.taskId, binding: bindingOfRun(run),
        runId: run.id, observation: { kind: 'finished', sessionId: run.sessionId!, exitCode: snapshot.exitCode,
          resultRef: snapshot.resultRef, error: snapshot.error } });
      else await settleFinishedRun(run, runner, snapshot, true);
    }
    return runIds.length;
  }, async tick(): Promise<boolean> {
    const at = new Date();
    const claimed = input.store.claimRun(workerId, at.toISOString(),
      new Date(at.getTime() + input.maxRunMs + 60_000).toISOString(), input.limits, Object.keys(input.runners),
      input.enabledStages, (run, task) => !busyTasks.has(task.id) && (run.stage !== 'verify' ||
        verifyPlanFor(task.repoKey).mode === 'platform' || input.agentVerifyEnabled !== false));
    if (!claimed) return false;
    const task = input.store.getTask(claimed.taskId);
    if (!task) { input.coordinator.onWorkerFailure(claimed, 'Task is missing', 'pause'); return true; }
    const verifyPlan = claimed.stage === 'verify' ? verifyPlanFor(task.repoKey) : undefined;
    let launchedSession: string | undefined;
    let launchedRunner: AgentRunner | undefined;
    let executionRun = claimed;
    let attemptedNewSession = false;
    let startedNewSession = false;
    let pendingAnswerIds: string[] = [];
    let pendingEventIds: string[] = [];
    let attested: ExecutionAttestation | undefined;
    let attachmentDirectory: string | undefined;
    busyTasks.add(task.id);
    try {
      if (verifyPlan?.mode === 'platform') return await startPlatformVerify(claimed, task, verifyPlan);
      const runner = claimed.agentKind && input.runners[claimed.agentKind];
      if (!runner || !claimed.agentKind || !input.enabledAgents.includes(claimed.agentKind) ||
          runner.capabilities().start !== 'supported') throw new Error('Agent runner is unavailable or unverified');
      if (claimed.stage === 'functional_verify' && !input.functionalVerificationUrls?.[task.repoKey])
        throw new Error('Configured local functional verification URL is missing');
      const humanResume = claimed.queueClass === 'human_resume';
      if (humanResume && claimed.sessionId &&
          (runner.capabilities().resume !== 'supported' || runner.capabilities().send !== 'supported')) {
        const previous = runner.readDurable
          ? await runner.readDurable(claimed.id, claimed.sessionId) : await runner.read(claimed.sessionId);
        if (previous.kind !== 'finished') throw new Error('Previous session may still be running');
        if (claimed.execution) await input.boundary.release?.(claimed.execution);
      }
      const mode = claimed.stage === 'develop' ? 'write' : 'read';
      const checkEdit = (current: Task) => input.coordinator.submitInput(editPolicyCheck.create<boolean>({
        runId: claimed.id, binding: bindingOfRun(claimed),
        risk: input.riskPolicy?.assess(current, claimed) ?? 'unknown' }, 'worker'));
      if (mode === 'write' && !checkEdit(task)) return true;
      // 临时关闭自定义 Skill 加载：不读取 skills/<stage>/SKILL.md，也不把提示词注入 Qoder。
      // 需要恢复时取消下面注释，并同步恢复 runRequest.skill 与 system-prompt 的 {{skill}} 占位符。
      // const skill = await input.skills.load({ repoRef: input.skillRepoPath,
      //   path: `skills/${claimed.stage}/SKILL.md`, commitSha: input.skillCommitSha, stage: claimed.stage });
      const workspace = await input.workspace.prepare(claimed);
      if (workspace.repoKey !== task.repoKey) throw new Error('Workspace repository mismatch');
      if (claimed.stage === 'investigate' || claimed.stage === 'develop')
        input.store.setTaskBaseRef(task.id, workspace.baseSha);
      const investigationLinks = claimed.stage === 'investigate' ? input.store.workerEventLinks(task.id) : undefined;
      const skills = [...new Set((investigationLinks ?? []).flatMap(({ eventId }) => {
        const event = input.store.get(eventId);
        return event?.sourceId === `manual:${task.repoKey}` && event.metaData.skills !== undefined
          ? selectedSkills.parse(event.metaData.skills) : [];
      }))];
      const attestation = await input.boundary.attest({ runId: claimed.id, repoKey: task.repoKey, workspacePath: workspace.path,
        mode, mandate: task.mandate, ...(skills.length ? { selectedSkills: skills } : {}) });
      attested = attestation;
      if (!attestation || !attestation.verified || attestation.runId !== claimed.id ||
          attestation.repoKey !== task.repoKey || attestation.workspacePath !== workspace.path ||
          attestation.mode !== mode || !attestation.adapterVersion || !attestation.configDigest)
        throw new Error('Execution isolation is unverified');
      const latest = input.store.getTask(task.id);
      if (!latest || latest.iteration !== claimed.iteration || latest.state === 'paused' ||
          (mode === 'write' && !latest.mandate.allowedActions.includes('edit')))
        throw new Error('Task or Mandate changed before CLI start');
      const linkedEvents = investigationLinks ?? input.store.workerEventLinks(task.id);
      const initialEventIds = linkedEvents.filter(link => link.status === 'pending').map(link => link.eventId);
      pendingEventIds = initialEventIds;
      const pendingAnswers = humanResume ? input.store.pendingRunAnswers(claimed.id) : [];
      pendingAnswerIds = pendingAnswers.map(record => record!.id);
      if (humanResume && pendingAnswers.length === 0) throw new Error('Human resume has no pending answer');
      const eventFacts = linkedEvents.map(({ eventId, status, includeAttachments }) => {
        const event = input.store.get(eventId);
        const humanRoute = event?.routingData?.humanDecision;
        const repoKey = event?.metaData.repositorySelection === 'default' && humanRoute?.choice === 'new_task' &&
          event.routingData?.taskId === task.id ? humanRoute.repoKey : event?.repoKey;
        if (!event || (repoKey && repoKey !== task.repoKey)) throw new Error('Linked event is missing or belongs to another repository');
        return { eventId, status, sourceId: event.sourceId, title: event.title, body: event.body,
          attachmentRefs: includeAttachments === false ? [] : event.attachments,
          ...(includeAttachments === false && event.attachments.length ? { omittedHistoricalImages: event.attachments.length } : {}) };
      });
      const attachmentPaths: string[] = [];
      const attachments = new Map<string | number, { sourceId: string; ref: typeof eventFacts[number]['attachmentRefs'][number] }>();
      for (const event of eventFacts) for (const ref of event.attachmentRefs) {
        const key = ref.stableKey ? JSON.stringify([event.sourceId, ref.stableKey]) : attachments.size;
        attachments.set(key, { sourceId: event.sourceId, ref });
      }
      if (attachments.size) {
        if (attachments.size > 8) throw new Error('Run has more than 8 images');
        if (runner.capabilities().attachments !== 'supported') throw new Error('Agent attachment capability is unavailable');
        attachmentDirectory = resolve(workspace.path, '.git', 'agent-input');
        let totalBytes = 0;
        for (const { sourceId, ref } of attachments.values()) {
          const staged = await stageImage(workspace.path, sourceId, ref, 20 * 1024 * 1024 - totalBytes);
          totalBytes += staged.bytes;
          attachmentPaths.push(staged.path);
        }
      }
      const previousResults = [] as { runId: string; resultRef: string; commitSha?: string;
        conclusion: { kind: 'unverified_agent_conclusion'; text: string } }[];
      const readConclusions = async (taskId: string, excludedRunId: string) => {
        const results: typeof previousResults = [];
        for (const runId of input.store.recentSuccessfulRunIds(taskId, excludedRunId)) {
          const previousRun = input.store.getRun(runId);
          const previousRunner = previousRun?.agentKind ? input.runners[previousRun.agentKind] : undefined;
          if (!previousRun || previousRun.taskId !== taskId || previousRun.status !== 'succeeded' ||
              !previousRun.sessionId || !previousRun.resultRef || !previousRunner?.resultSummary)
            throw new Error('Previous Run conclusion cannot be verified for handoff');
          const text = await previousRunner.resultSummary(previousRun.id, previousRun.sessionId, previousRun.resultRef);
          if (!text.trim() || Buffer.byteLength(text, 'utf8') > 8192)
            throw new Error('Previous Run conclusion is missing or exceeds 8 KiB');
          results.push({ runId: previousRun.id, resultRef: previousRun.resultRef,
            commitSha: previousRun.commitSha,
            conclusion: { kind: 'unverified_agent_conclusion', text } });
        }
        return results;
      };
      if (claimed.stage !== 'review') previousResults.push(...await readConclusions(task.id, claimed.id));
      let parentTaskFacts;
      if (task.parentTaskId && claimed.stage !== 'review') {
        const parent = input.store.getTask(task.parentTaskId);
        if (!parent || parent.repoKey !== task.repoKey || parent.id === task.id)
          throw new Error('Related Task is missing or belongs to another repository');
        const developmentEvidence = [] as { runId: string; baseSha: string; commitSha: string; diffRef: string }[];
        for (const recordId of input.store.recentDevelopmentIds(parent.id)) {
          const record = input.store.getRecord(recordId);
          if (record?.kind !== 'development' || !record.runId) throw new Error('Related Task evidence is invalid');
          const run = input.store.getRun(record.runId);
          if (run?.taskId === parent.id && run.status === 'succeeded' && record.postCheckVerified &&
              run.commitSha === record.commitSha)
            developmentEvidence.push({ runId: run.id, baseSha: record.baseSha,
              commitSha: record.commitSha, diffRef: record.diffRef });
        }
        const reviewedSha = input.store.latestReviewedSha(parent.id);
        const merge = input.store.latestDeliveryEffect(parent.id, 'merge', true);
        const ci = input.store.latestCi(parent.id);
        const mergedSha = merge?.receipt?.merged && merge.receipt.observedSourceSha === reviewedSha &&
          merge.request?.repoKey === parent.repoKey && merge.request.policyVersion === parent.mandate.policyVersion
          ? merge.receipt.mergedSha
          : ci?.mergeVerified && ci.state === 'merged' && ci.subjectSha === reviewedSha ? ci.mergedSha : undefined;
        parentTaskFacts = { taskId: parent.id, state: parent.state, iteration: parent.iteration,
          title: parent.title.slice(0, 2048), scope: parent.scope.slice(0, 2048),
          baseSha: parent.baseRef, mergedSha, previousResults: await readConclusions(parent.id, claimed.id),
          developmentEvidence };
      }
      let reopenEvidence;
      const reopenId = input.store.reopenRecordId(task.id, task.iteration);
      if (reopenId && claimed.stage !== 'review') {
        const record = input.store.getRecord(reopenId);
        if (record?.kind !== 'reopen' || record.nextIteration !== task.iteration)
          throw new Error('Current Task reopening evidence is missing or stale');
        const related = input.store.getTask(record.relatedTaskId);
        const evidenceRun = input.store.getRun(record.evidenceRunId);
        const report = input.store.getRecord(record.evidenceRecordId);
        const previousRunner = evidenceRun?.agentKind ? input.runners[evidenceRun.agentKind] : undefined;
        if (!related || related.parentTaskId !== task.id || related.repoKey !== task.repoKey ||
            related.state !== 'cancelled' || !evidenceRun || evidenceRun.taskId !== related.id ||
            evidenceRun.stage !== 'investigate' || evidenceRun.status !== 'succeeded' ||
            evidenceRun.commitSha !== record.reviewedSha || !evidenceRun.sessionId || !evidenceRun.resultRef ||
            report?.kind !== 'agent_report' || report.status !== 'succeeded' ||
            report.taskId !== related.id || report.runId !== evidenceRun.id || !previousRunner?.resultSummary)
          throw new Error('Related investigation evidence cannot be verified for handoff');
        const text = await previousRunner.resultSummary(evidenceRun.id, evidenceRun.sessionId, evidenceRun.resultRef);
        if (!text.trim() || Buffer.byteLength(text, 'utf8') > 8192)
          throw new Error('Related investigation conclusion is missing or exceeds 8 KiB');
        reopenEvidence = { relatedTaskId: related.id, evidenceRunId: evidenceRun.id,
          finding: record.finding, reviewedSha: record.reviewedSha, resultRef: evidenceRun.resultRef,
          conclusion: { kind: 'unverified_agent_conclusion', text } };
      }
      const answeredFacts = input.store.workerAnswers(task.id).map(({ questionId, runId, content, status }) => {
        const question = input.store.getRecord(questionId);
        if (question?.kind !== 'question' || question.taskId !== task.id || question.runId !== runId)
          throw new Error('Human answer does not match a question in this Task and Run');
        return { questionId, question: question.prompt, content, status };
      });
      async function stageDiff(reference: string, name: string) {
        const evidenceRoot = await realpath(resolve(input.checkLogDirectory ?? '.runtime/check-logs', '..', 'evidence'));
        const diffPath = await realpath(reference);
        if (!diffPath.startsWith(`${evidenceRoot}/`) || (await stat(diffPath)).size > 2 * 1024 * 1024)
          throw new Error('Development diff is outside the trusted evidence directory or too large');
        const directory = resolve(workspace.path, '.git', 'agent-input');
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const stagedDiff = resolve(directory, name);
        await writeFile(stagedDiff, await readFile(diffPath), { mode: 0o600, flag: 'wx' });
        return stagedDiff;
      }
      let reviewEvidenceFacts;
      if (claimed.stage === 'review') {
        if (!claimed.commitSha) throw new Error('Review has no pinned SHA');
        const record = input.store.verifiedDevelopment(task.id, claimed.commitSha);
        if (record?.kind !== 'development' || !record.diffRef) throw new Error('Review diff evidence is missing');
        const stagedDiff = await stageDiff(record.diffRef, 'review.patch');
        const checks = input.store.checksForSubject(task.id, claimed.commitSha);
        reviewEvidenceFacts = { sourceSha: claimed.commitSha, diffPath: stagedDiff,
          checks: checks.map(({ command, args, result, exitCode }) => ({ command, args, result, exitCode })) };
      }
      const feedback = claimed.stage === 'investigate' && latest.mandate.authority.kind === 'human_approval'
        ? input.store.getRecord(latest.mandate.authority.approvalRef) : undefined;
      let correction;
      if (feedback?.kind === 'manual_reopen' && feedback.previousState === 'paused' && feedback.nextIteration === task.iteration) {
        const review = input.store.latestReview(task.id, feedback.previousIteration);
        const development = input.store.verifiedDevelopment(task.id, workspace.baseSha);
        const patch = development?.cumulativeDiffRef ?? development?.diffRef;
        correction = { diffPath: patch ? await stageDiff(patch, 'previous.patch') : undefined,
          feedbackEventId: feedback.eventId, sourceRunId: feedback.sourceRunId,
          baseSha: input.store.firstDevelopmentBase(task.id) ?? workspace.baseSha, sourceSha: workspace.baseSha,
          reviewFindings: review?.subjectSha === workspace.baseSha ? review.findings : undefined,
          checks: input.store.checksForSubject(task.id, workspace.baseSha).map(({ command, result, exitCode }) =>
            ({ command, result, exitCode })) };
      }
      const facts = { selectedSkills: skills, correction, taskId: task.id, iteration: task.iteration, repoKey: task.repoKey,
        scope: task.scope, baseSha: claimed.stage === 'functional_verify' ? workspace.baseSha
          : task.baseRef ?? workspace.baseSha, previousResults, parentTaskFacts,
        reopenEvidence: claimed.stage === 'review' ? undefined : reopenEvidence, reviewEvidence: reviewEvidenceFacts,
        events: eventFacts, answers: answeredFacts,
        functionalVerificationUrl: claimed.stage === 'functional_verify'
          ? input.functionalVerificationUrls?.[task.repoKey] : undefined };
      const reviewContract = claimed.stage === 'review' && runner.outputProtocol !== 1
        ? `${JSON.stringify(facts)}\n\nYou are the independent reviewer, not the implementer. Do not implement, modify files, run tests, or summarize the change. Return exactly one raw JSON object and nothing else: {"subjectSha":"${claimed.commitSha}","verdict":"pass" or "block","findings":[...]}. If evidence is missing, use verdict "block".`
        : JSON.stringify(facts);
      const outputProtocol = claimed.sessionId ? claimed.outputProtocol : runner.outputProtocol;
      const request = { taskId: task.id, runId: claimed.id, stage: claimed.stage, outputProtocol,
        mandate: latest.mandate, repoKey: latest.repoKey, workspace,
        input: { kind: 'task' as const, runId: claimed.id, prompt: reviewContract,
          sourceEventIds: initialEventIds }, execution: attestation,
        attachmentPaths, ...(skills.length ? { selectedSkills: skills } : {}), timeoutMs: input.maxRunMs };
      if (mode === 'write') {
        const current = input.store.getTask(task.id);
        if (!current || current.iteration !== claimed.iteration || !['queued', 'developing'].includes(current.state) ||
            JSON.stringify(current.mandate) !== JSON.stringify(latest.mandate))
          throw new Error('Task or Mandate changed before CLI start');
        if (!checkEdit(current)) {
          await input.boundary.release?.(attestation);
          if (attachmentDirectory) await rm(attachmentDirectory, { recursive: true, force: true });
          return true;
        }
      }
      let started: Awaited<ReturnType<AgentRunner['start']>> | { kind: 'unsupported' };
      if (humanResume && claimed.sessionId && runner.capabilities().resume === 'supported' &&
          runner.capabilities().send === 'supported')
        started = await runner.resume(request);
      else started = { kind: 'unsupported' };
      if ('kind' in started) {
        attemptedNewSession = true;
        started = await runner.start(request);
        startedNewSession = true;
        if (claimed.sessionId && started.sessionId === claimed.sessionId)
          throw new Error('New session reused the old session identity');
      }
      launchedSession = started.sessionId;
      launchedRunner = runner;
      const running = { ...claimed, outputProtocol, sessionId: started.sessionId, workspaceRef: workspace.path,
        ...(startedNewSession ? { model: started.model } : {}),
        commitSha: workspace.baseSha, execution: attestation };
      input.store.replaceRun(running, 'running');
      executionRun = running;
      if (humanResume && claimed.sessionId && started.sessionId !== claimed.sessionId)
        input.store.saveRecord({ id: randomUUID(), taskId: task.id, runId: claimed.id,
          kind: 'session_handoff', fromSessionId: claimed.sessionId, toSessionId: started.sessionId,
          summary: 'Previous session finished; task facts retained and answer pending delivery',
          at: new Date().toISOString() });
      for (const eventId of initialEventIds)
        input.store.setEventLinkStatus(task.id, eventId, 'pending', 'delivered');
      if (startedNewSession) for (const answerId of pendingAnswerIds)
        input.store.setAnswerStatus(answerId, 'pending', 'delivered');
      await input.coordinator.onSignal({ kind: 'agent_event', taskId: task.id, binding: bindingOfRun(running),
        event: { kind: 'progress', runId: claimed.id, text: 'Worker started', at: new Date().toISOString() } });
      return true;
    } catch (error) {
      if (attemptedNewSession) for (const answerId of pendingAnswerIds) {
        const answer = input.store.getRecord(answerId);
        if (answer?.kind === 'answer' && answer.status === 'pending')
          input.store.setAnswerStatus(answerId, 'pending', 'uncertain');
      }
      if (startedNewSession) for (const eventId of pendingEventIds) {
        if (input.store.eventLinkStatus(task.id, eventId) === 'pending')
          input.store.setEventLinkStatus(task.id, eventId, 'pending', 'uncertain');
      }
      if (launchedSession && launchedRunner) {
        let cancelled: { kind: 'accepted' | 'unsupported' };
        try { cancelled = await launchedRunner.cancel(launchedSession); }
        catch { cancelled = { kind: 'unsupported' }; }
        if (cancelled.kind !== 'accepted') {
          input.coordinator.onWorkerFailure(executionRun, 'CLI started but cancellation is unconfirmed', 'pause', true);
          return true;
        }
      }
      if (attested) await input.boundary.release?.(attested);
      if (attachmentDirectory) await rm(attachmentDirectory, { recursive: true, force: true });
      const startupTerminated = error instanceof Error &&
        (error as Error & { terminationConfirmed?: boolean }).terminationConfirmed === true;
      input.coordinator.onWorkerFailure(executionRun, error instanceof Error ? error.message : 'Worker preflight failed',
        'pause', attemptedNewSession && !launchedSession && !startupTerminated);
      return true;
    } finally { busyTasks.delete(task.id); }
  }, async poll(): Promise<number> {
    let finished = 0;
    for (const runId of input.store.runningRunIds(workerId)) {
      const run = input.store.getRun(runId);
      if (!run) continue;
      if (busyTasks.has(run.taskId) || input.store.hasInFlightStop(run.taskId)) continue;
      busyTasks.add(run.taskId);
      try {
        const task = input.store.getTask(run.taskId);
        const plan = run.stage === 'verify' && task ? verifyPlanFor(task.repoKey) : undefined;
        if (plan?.mode === 'platform' && !run.sessionId) {
          if (!task) { input.coordinator.onWorkerFailure(run, 'Task is missing', 'pause'); continue; }
          await finishPlatformVerify(run, task, plan);
          finished++;
          continue;
        }
        const runner = run.agentKind && input.runners[run.agentKind];
        if (!runner || !run.sessionId) { input.coordinator.onWorkerFailure(run,
          'Agent session is unavailable', 'pause', true); continue; }
        if (run.startedAt && Date.now() - Date.parse(run.startedAt) > input.maxRunMs) {
          let cancelled: { kind: 'accepted' | 'unsupported' };
          try { cancelled = await runner.cancel(run.sessionId); }
          catch { cancelled = { kind: 'unsupported' }; }
          if (cancelled.kind === 'accepted' && run.execution) await input.boundary.release?.(run.execution);
          if (cancelled.kind === 'accepted' && run.workspaceRef)
            await rm(resolve(run.workspaceRef, '.git', 'agent-input'), { recursive: true, force: true });
          input.coordinator.onWorkerFailure(run, cancelled.kind === 'accepted'
            ? 'Run exceeded configured time budget' : 'Run timed out and process termination is unconfirmed',
          'pause', cancelled.kind !== 'accepted');
          continue;
        }
        let snapshot: z.infer<typeof agentSnapshot>;
        try { snapshot = await runner.read(run.sessionId); }
        catch { input.coordinator.onWorkerFailure(run, 'Agent process status could not be read', 'pause', true); continue; }
        if (snapshot.runId !== run.id || snapshot.kind === 'unknown') { input.coordinator.onWorkerFailure(run,
          snapshot.runId !== run.id ? 'Agent snapshot Run ID does not match the active Run' : 'Agent process state is unknown',
          'pause', true); continue; }
        if (snapshot.kind === 'finished') {
          await settleFinishedRun(run, runner, snapshot);
          finished++;
        } else {
          await reportUsage(run, snapshot);
          if (runner.capabilities().send === 'supported') {
            for (const answer of input.store.pendingRunAnswers(run.id)) {
              try {
                const receipt = await runner.send(run.sessionId, { kind: 'human_answer', questionId: answer.questionId,
                  content: answer.content, idempotencyKey: answer.idempotencyKey });
                if (receipt.kind === 'accepted') input.store.setAnswerStatus(answer.id, 'pending', 'delivered');
              } catch { input.store.setAnswerStatus(answer.id, 'pending', 'uncertain'); }
            }
            for (const { eventId, status } of input.store.workerEventLinks(run.taskId)) {
              if (status !== 'pending') continue;
              const event = input.store.get(eventId);
              if (!event) continue;
              try {
                const receipt = await runner.send(run.sessionId, { kind: 'source_followup', eventId, content: event.body });
                if (receipt.kind === 'accepted') input.store.setEventLinkStatus(run.taskId, eventId, 'pending', 'delivered');
              } catch { input.store.setEventLinkStatus(run.taskId, eventId, 'pending', 'uncertain'); }
            }
          }
          input.store.renewRunLease(run.id, workerId, new Date(Date.now() + input.maxRunMs + 60_000).toISOString());
        }
      } finally { busyTasks.delete(run.taskId); }
    }
    return finished;
  } };
}
