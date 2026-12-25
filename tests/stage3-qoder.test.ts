import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQoderRunner } from '../src/agent/worker/agents/qoder.js';
import { buildQoderSystemPrompt } from '../src/agent/worker/agents/qoder/system-prompt.js';

test('Qoder reads edited investigate prompt text without a separate question prompt', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qoder-prompt-'));
  try {
    writeFileSync(join(directory, 'system-prompt.md'), '{{mandate}}\n{{skill}}');
    writeFileSync(join(directory, 'investigate.md'), 'Investigate only');
    // An empty question.md must not break the build: no stage loads it anymore.
    writeFileSync(join(directory, 'question.md'), '');
    const request = { stage: 'investigate', mandate: { goal: 'Investigate' },
      skill: { content: 'Read only' }, workspace: { baseSha: 'a'.repeat(40) } } as Parameters<typeof buildQoderSystemPrompt>[0];
    assert.match(buildQoderSystemPrompt(request, directory), /Investigate only$/);
    writeFileSync(join(directory, 'investigate.md'), 'Investigate and confirm first');
    assert.match(buildQoderSystemPrompt(request, directory), /Investigate and confirm first$/);
    assert.throws(() => { writeFileSync(join(directory, 'system-prompt.md'), '{{skill}}');
      buildQoderSystemPrompt(request, directory); }, /required placeholder/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('investigate prompt bounds code reading and stops after verifying the primary path', () => {
  const prompt = buildQoderSystemPrompt({ stage: 'investigate', outputProtocol: 1, mandate: { goal: 'Investigate' },
    workspace: { baseSha: 'a'.repeat(40) } } as Parameters<typeof buildQoderSystemPrompt>[0]);
  assert.match(prompt, /strictly read-only/);
  assert.match(prompt, /Start with the smallest relevant range/);
  assert.match(prompt, /Do not repeat the same tool call or reread an overlapping range/);
  assert.match(prompt, /When the primary path and relevant rules are established, stop searching/);
  assert.match(prompt, /Follow a shared caller only if/);
  assert.match(prompt, /Reopen only decisions affected by the correction/i);
  assert.match(prompt, /Do not invoke external skills unless/);
  assert.match(prompt, /frontier/);
  assert.match(prompt, /A question that depends on an unanswered question belongs to a later round/);
  assert.match(prompt, /actual human answers/);
  assert.match(prompt, /replies like “A” using the paired question’s options/);
  assert.equal(prompt.match(/"version":1,"kind":"needs_input"/g)?.length, 1);
  assert.doesNotMatch(prompt, /iWork API|trace every caller/);
});

test('protocol v1 output contract is appended for every Qoder stage', () => {
  for (const stage of ['investigate', 'develop', 'verify', 'functional_verify', 'review', 'release_prepare'] as const) {
    const prompt = buildQoderSystemPrompt({ stage, outputProtocol: 1, mandate: { goal: 'Check' },
      workspace: { baseSha: 'a'.repeat(40) } } as Parameters<typeof buildQoderSystemPrompt>[0]);
    assert.match(prompt, /Worker output protocol v1 is required/);
    assert.match(prompt, /"version":1,"kind":"needs_input"/);
    assert.match(prompt, /"version":1,"kind":"completed"/);
    assert.match(prompt, /"version":1,"kind":"failed"/);
    assert.match(prompt, /platform binds the Run and Session identity/);
  }
});

test('develop prompt reuses the shared format and narrows revalidation to the change point', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qoder-develop-prompt-'));
  try {
    writeFileSync(join(directory, 'system-prompt.md'), '{{mandate}}');
    writeFileSync(join(directory, 'develop.md'), 'Develop only');
    writeFileSync(join(directory, 'worker-output.md'), 'Shared output');
    // A leftover empty question.md must not be loaded by any stage.
    writeFileSync(join(directory, 'question.md'), '');
    const request = { stage: 'develop', mandate: { goal: 'Develop' },
      workspace: { baseSha: 'a'.repeat(40) } } as Parameters<typeof buildQoderSystemPrompt>[0];
    assert.match(buildQoderSystemPrompt(request, directory), /Develop only\nShared output$/);
  } finally { rmSync(directory, { recursive: true, force: true }); }

  const prompt = buildQoderSystemPrompt({ stage: 'develop', mandate: { goal: 'Develop' },
    workspace: { baseSha: 'a'.repeat(40) } } as Parameters<typeof buildQoderSystemPrompt>[0]);
  assert.match(prompt, /Start at the change point identified by investigation/);
  assert.match(prompt, /Widen the search only if/);
  assert.match(prompt, /ask the blocking question.*before editing/);
  assert.match(prompt, /Run existing checks only as needed/);
  assert.match(prompt, /Add tests only if the task explicitly requests them or repository rules require them/);
  assert.match(prompt, /Leave formal verification and review to their respective stages/);
  assert.match(prompt, /A successful build alone does not prove the behavior works/);
  assert.equal(prompt.match(/"version":1,"kind":"needs_input"/g)?.length, 1);
  assert.doesNotMatch(prompt, /Ponytail|grilling/);
});

test('review prompt requires reviewer role and one raw JSON object', () => {
  const prompt = buildQoderSystemPrompt({ stage: 'review', mandate: { goal: 'Review' },
    workspace: { baseSha: 'a'.repeat(40) } } as Parameters<typeof buildQoderSystemPrompt>[0]);
  assert.match(prompt, /independent reviewer/);
  assert.match(prompt, /one raw JSON object/);
  assert.match(prompt, /a{40}/);
});

test('develop grants only the built-in tools needed to edit and commit in its sandbox', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qoder-develop-'));
  const workspace = join(directory, 'clone');
  mkdirSync(workspace);
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill: () => true }) as unknown as ChildProcess;
  const runner = createQoderRunner({ verified: true, launch(_command, args) {
    assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), ['--model', 'auto']);
    assert.equal(args.filter(arg => arg === '--append-system-prompt').length, 1);
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'bypass_permissions');
    assert.match(args[args.indexOf('--append-system-prompt') + 1]!, /Commit authorized changes.*Git worktree clean/);
    assert.match(args[args.indexOf('--append-system-prompt') + 1]!, /previousResults are historical, unverified reports/);
    assert.match(args[args.indexOf('--append-system-prompt') + 1]!, /"kind":"needs_input"/);
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
    assert.deepEqual(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 10),
      ['--tools', 'Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash', 'Skill',
        '--allowed-tools', 'Read,Grep,Glob,Edit,Write,Bash,Skill']);
    return { process: child, terminate: () => true, isTerminated: () => true };
  } }, directory, 'auto');
  try {
    const started = runner.start({ taskId: 'task', runId: 'run', stage: 'develop', repoKey: 'repo',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Edit', allowedActions: ['edit'],
        maxAutoRisk: 'high', policyVersion: 'p1', authority: { kind: 'human_approval', approvalRef: 'approval' } },
      workspace: { repoKey: 'repo', path: workspace, baseSha: 'a'.repeat(40) },
      input: { kind: 'task', runId: 'run', prompt: 'Edit', sourceEventIds: [] },
      skill: { content: 'Edit', ref: { repoRef: 'repo', path: 'skills/develop/SKILL.md',
        commitSha: 'a'.repeat(40), stage: 'develop' } },
      execution: { verified: true, runId: 'run', repoKey: 'repo', workspacePath: workspace,
        mode: 'write', adapterVersion: 'test', configDigest: 'digest' }, timeoutMs: 1000 });
    child.stdout?.emit('data', JSON.stringify({ type: 'result', subtype: 'success',
      session_id: 'develop-session', result: 'Done', is_error: false }) + '\n');
    child.emit('close', 0);
    assert.deepEqual(await started, { sessionId: 'develop-session' });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('review asks for one raw JSON verdict bound to the pinned SHA', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qoder-review-'));
  const workspace = join(directory, 'clone');
  mkdirSync(workspace);
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill: () => true }) as unknown as ChildProcess;
  const sha = 'b'.repeat(40);
  const runner = createQoderRunner({ verified: true, launch(_command, args) {
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dont_ask');
    assert.match(args[args.indexOf('--append-system-prompt') + 1]!, /one raw JSON object/);
    assert.match(args[args.indexOf('--append-system-prompt') + 1]!, new RegExp(`"subjectSha":"${sha}"`));
    assert.match(args[args.indexOf('--append-system-prompt') + 1]!, /Do not use Markdown, code fences, prose/);
    return { process: child, terminate: () => true, isTerminated: () => true };
  } }, directory);
  try {
    const started = runner.start({ taskId: 'task', runId: 'review-run', stage: 'review', repoKey: 'repo',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Review', allowedActions: ['investigate'],
        maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'rule' } },
      workspace: { repoKey: 'repo', path: workspace, baseSha: sha },
      input: { kind: 'task', runId: 'review-run', prompt: 'Review', sourceEventIds: [] },
      skill: { content: 'Review', ref: { repoRef: 'repo', path: 'skills/review/SKILL.md',
        commitSha: sha, stage: 'review' } },
      execution: { verified: true, runId: 'review-run', repoKey: 'repo', workspacePath: workspace,
        mode: 'read', adapterVersion: 'test', configDigest: 'digest' }, timeoutMs: 1000 });
    child.stdout?.emit('data', JSON.stringify({ type: 'result', subtype: 'success',
      session_id: 'review-session', result: `{"subjectSha":"${sha}","verdict":"pass","findings":[]}`, is_error: false }) + '\n');
    child.emit('close', 0);
    await started;
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('functional verification gives Qoder local HTTP tools and a structured verdict contract', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qoder-functional-'));
  const workspace = join(directory, 'clone');
  mkdirSync(workspace);
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill: () => true }) as unknown as ChildProcess;
  const sha = 'b'.repeat(40);
  const runner = createQoderRunner({ verified: true, launch(_command, args) {
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dont_ask');
    assert.deepEqual(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 8),
      ['--tools', 'Read', 'Grep', 'Glob', 'Bash', 'Skill', '--allowed-tools', 'Read,Grep,Glob,Bash,Skill']);
    assert.match(args[args.indexOf('--append-system-prompt') + 1]!, /bounded curl requests/);
    return { process: child, terminate: () => true, isTerminated: () => true };
  } }, directory);
  try {
    const started = runner.start({ taskId: 'task', runId: 'functional-run', stage: 'functional_verify', repoKey: 'repo',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Verify', allowedActions: ['investigate'],
        maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'rule' } },
      workspace: { repoKey: 'repo', path: workspace, baseSha: sha },
      input: { kind: 'task', runId: 'functional-run', prompt: 'Local check', sourceEventIds: [] },
      execution: { verified: true, runId: 'functional-run', repoKey: 'repo', workspacePath: workspace,
        mode: 'read', adapterVersion: 'test', configDigest: 'digest' }, timeoutMs: 1000 });
    child.stdout?.emit('data', JSON.stringify({ type: 'result', subtype: 'success',
      session_id: 'functional-session', result: `{"subjectSha":"${sha}","verdict":"pass","reason":"Observed"}`,
      is_error: false }) + '\n');
    child.emit('close', 0);
    await started;
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Qoder confirms input only after assistant output and keeps an early exit pending', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qoder-runner-'));
  const workspace = join(directory, 'clone');
  const inputDirectory = join(workspace, '.git', 'agent-input');
  mkdirSync(inputDirectory, { recursive: true });
  const imagePath = join(inputDirectory, 'sample.png');
  writeFileSync(imagePath, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill: () => true }) as unknown as ChildProcess;
  let launched = false;
  const runner = createQoderRunner({ verified: true, launch(command, args, cwd, proof) {
    launched = true;
    assert.equal(command, 'qoderclicn');
    assert.equal(cwd, workspace);
    assert.equal(proof.runId, 'run-1');
    assert.equal(args[args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
    // 临时关闭自定义 Skill：即使请求里带了 skill 内容，也不再注入系统提示词。
    assert.doesNotMatch(args[args.indexOf('--append-system-prompt') + 1]!, /Pinned skill content/);
    assert.doesNotMatch(args[args.indexOf('--append-system-prompt') + 1]!, /Bug/);
    assert.match(args.at(-1)!, /Bug/);
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
    assert.equal(args.includes('--model'), false);
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dont_ask');
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
    assert.deepEqual(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 6),
      ['--tools', 'Read', 'Grep', 'Glob', '--allowed-tools', 'Read,Grep,Glob']);
    assert.equal(args[args.indexOf('--attachment') + 1], realpathSync(imagePath));
    return { process: child, terminate: () => true, isTerminated: () => true };
  } }, directory);
  assert.equal(runner.capabilities().cancel, 'supported');
  assert.equal(runner.capabilities().resume, 'unsupported');
  assert.equal(runner.capabilities().send, 'unsupported');
  assert.equal(runner.capabilities().attachments, 'supported');
  assert.equal(runner.capabilities().usage, 'supported');
  try {
    const request = { taskId: 'task-1', runId: 'run-1', stage: 'investigate' as const,
      mandate: { sourceEventId: 'event-1', repoKey: 'agent-platform', goal: 'Investigate',
        allowedActions: ['investigate'] as Array<'investigate'>, maxAutoRisk: 'low' as const,
        policyVersion: 'p1', authority: { kind: 'trusted_rule' as const, ruleRef: 'rule' } },
      repoKey: 'agent-platform', workspace: { repoKey: 'agent-platform', path: workspace, baseSha: 'a'.repeat(40) },
      input: { kind: 'task' as const, runId: 'run-1', prompt: 'Bug', sourceEventIds: ['event-1'] },
      skill: { content: 'Pinned skill content', ref: { repoRef: 'agent-platform',
        path: 'skills/investigate/SKILL.md', commitSha: 'a'.repeat(40), stage: 'investigate' as const } },
      execution: { verified: true as const, runId: 'run-1', repoKey: 'agent-platform',
        workspacePath: workspace, mode: 'read' as const, adapterVersion: 'test', configDigest: 'digest' },
      attachmentPaths: [imagePath],
      timeoutMs: 1000 };
    const outsidePath = join(directory, 'outside.png');
    writeFileSync(outsidePath, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
    await assert.rejects(runner.start({ ...request, attachmentPaths: [outsidePath] }), /outside the Run input directory/);
    let completed = false;
    const starting = runner.start(request).then(receipt => { completed = true; return receipt; });
    await Promise.resolve();
    assert.equal(launched, true);
    assert.equal(completed, false);
    child.stdout?.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'Auto' }) + '\n');
    await Promise.resolve();
    assert.equal(completed, false);
    child.stdout?.emit('data', JSON.stringify({ type: 'assistant', session_id: 'native-1',
      message: { content: [{ type: 'text', text: 'Investigating' }] } }) + '\n');
    assert.deepEqual(await starting, { sessionId: 'native-1', model: 'Auto' });
    const reportCredits = (requestId: string, credits: unknown, sessionId = 'native-1') =>
      child.stdout?.emit('data', JSON.stringify({ type: 'assistant', session_id: sessionId,
        message: { id: requestId, usage: { request_id: requestId, credits } } }) + '\n');
    reportCredits('request-1', 0.25);
    reportCredits('request-1', 0.5);
    reportCredits('request-2', 0.25);
    reportCredits('other-session', 100, 'foreign-session');
    reportCredits('invalid', -1);
    reportCredits('invalid-string', '10');
    const liveUsage = await runner.read('native-1');
    assert.deepEqual(liveUsage.kind !== 'unknown' && liveUsage.usage, { kind: 'credits', credits: 0.75 });

    let cancellationConfirmed = false;
    const cancelling = runner.cancel('native-1').then(value => { cancellationConfirmed = true; return value; });
    await Promise.resolve();
    assert.equal(cancellationConfirmed, false);
    child.stdout?.emit('data', JSON.stringify({ type: 'result', subtype: 'success',
      session_id: 'native-1', result: 'Investigated', is_error: false, total_credits: 1.5 }) + '\n');
    child.emit('close', 0);
    const finished = await runner.read('native-1');
    assert.equal(finished.kind, 'finished');
    assert.deepEqual(finished.kind !== 'unknown' && finished.usage, { kind: 'credits', credits: 1.5 });
    assert.equal(finished.kind === 'finished' && finished.exitCode, 0);
    const resultRef = finished.kind === 'finished' ? finished.resultRef! : '';
    const restarted = createQoderRunner({ verified: true, launch() { throw new Error('unexpected launch'); } }, directory);
    assert.equal((await restarted.read('native-1')).kind, 'unknown');
    const restoredUsage = await restarted.readDurable!('run-1', 'native-1');
    assert.equal(restoredUsage.kind, 'finished');
    assert.deepEqual(restoredUsage.kind !== 'unknown' && restoredUsage.usage, { kind: 'credits', credits: 1.5 });
    assert.equal(await restarted.resultSummary!('run-1', 'native-1', resultRef), 'Investigated');
    assert.equal((await restarted.readDurable!('run-1', 'wrong-session')).kind, 'unknown');
    const savedLog = JSON.parse(readFileSync(resultRef, 'utf8'));
    writeFileSync(resultRef, JSON.stringify({ ...savedLog, terminationConfirmed: false }));
    assert.equal((await restarted.readDurable!('run-1', 'native-1')).kind, 'unknown');
    await assert.rejects(restarted.resultSummary!('run-1', 'native-1', resultRef), /unavailable or mismatched/);
    assert.deepEqual(await cancelling, { kind: 'accepted' });
    const early = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }) as ChildProcess;
    const earlyRunner = createQoderRunner({ verified: true,
      launch() { return { process: early, terminate: () => true, isTerminated: () => true }; } }, directory);
    const startingEarly = assert.rejects(earlyRunner.start(request), error =>
      error instanceof Error && /exited before confirming/.test(error.message) &&
      (error as Error & { terminationConfirmed?: boolean }).terminationConfirmed === true);
    early.stdout?.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'native-2' }) + '\n');
    early.emit('close', 1);
    await startingEarly;
    let terminated = false;
    const stalled = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }) as ChildProcess;
    const stalledRunner = createQoderRunner({ verified: true,
      launch() { return { process: stalled, terminate: () => {
        terminated = true; stalled.emit('close', 143); return true;
      }, isTerminated: () => true }; } }, directory);
    const startingStalled = assert.rejects(stalledRunner.start({ ...request, timeoutMs: 10 }),
      /confirmation timed out/);
    stalled.stdout?.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'native-3' }) + '\n');
    await startingStalled;
    assert.equal(terminated, true);
    const resultOnly = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }) as ChildProcess;
    const resultRunner = createQoderRunner({ verified: true,
      launch() { return { process: resultOnly, terminate: () => true, isTerminated: () => true }; } }, directory);
    const resultRequest = { ...request, input: { ...request.input, runId: 'run-1' } };
    const startingResult = resultRunner.start(resultRequest);
    resultOnly.stdout?.emit('data', JSON.stringify({ type: 'result', subtype: 'success',
      session_id: 'native-4', result: 'Done', is_error: false }) + '\n');
    resultOnly.emit('close', 0);
    assert.equal((await startingResult).sessionId, 'native-4');
    assert.equal((await restarted.readDurable!('run-1', 'native-4')).kind, 'finished');
    let failedTerminated = false;
    const failed = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }) as ChildProcess;
    const failedRunner = createQoderRunner({ verified: true,
      launch() { return { process: failed, terminate: () => true, isTerminated: () => failedTerminated }; } }, directory);
    const startingFailed = failedRunner.start(request);
    failed.stdout?.emit('data', JSON.stringify({ type: 'assistant', session_id: 'native-failed' }) + '\n');
    await startingFailed;
    failed.stdout?.emit('data', JSON.stringify({ type: 'result', subtype: 'error_during_execution',
      session_id: 'native-failed', is_error: true,
      errors: ['Repeated tool execution was stopped. Change your prompt and continue.'] }) + '\n');
    assert.equal((await failedRunner.read('native-failed')).kind, 'running');
    const cancellingFailed = failedRunner.cancel('native-failed');
    failedTerminated = true;
    failed.emit('close', 1);
    assert.deepEqual(await cancellingFailed, { kind: 'accepted' });
    const failedSnapshot = await failedRunner.read('native-failed');
    assert.equal(failedSnapshot.kind, 'finished');
    assert.equal(failedSnapshot.kind === 'finished' && failedSnapshot.exitCode, -1);
    assert.equal(failedSnapshot.kind === 'finished' && failedSnapshot.error,
      'Repeated tool execution was stopped. Change your prompt and continue.');
    const orphan = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }) as ChildProcess;
    const orphanRunner = createQoderRunner({ verified: true,
      launch() { return { process: orphan, terminate: () => true, isTerminated: () => false }; } }, directory);
    const orphanRequest = { ...request, runId: 'run-orphan',
      input: { ...request.input, runId: 'run-orphan' }, execution: { ...request.execution, runId: 'run-orphan' } };
    const startingOrphan = orphanRunner.start(orphanRequest);
    orphan.stdout?.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'native-orphan' }) + '\n');
    orphan.stdout?.emit('data', JSON.stringify({ type: 'assistant', session_id: 'native-orphan',
      message: { content: [{ type: 'text', text: 'Starting' }] } }) + '\n');
    await startingOrphan;
    orphan.emit('close', 0);
    assert.equal((await orphanRunner.read('native-orphan')).kind, 'unknown');
    assert.deepEqual(await orphanRunner.cancel('native-orphan'), { kind: 'unsupported' });
    assert.equal((await orphanRunner.readDurable!('run-orphan', 'native-orphan')).kind, 'unknown');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});


test('Qoder durable credits include resumed sessions, preserve zero and ignore missing or invalid counters', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qoder-credits-'));
  try {
    const writeLog = (runId: string, sessionId: string, credits: unknown) => {
      const name = `${runId}-${createHash('sha256').update(sessionId).digest('hex')}.json`;
      writeFileSync(join(directory, name), JSON.stringify({ runId, nativeSessionId: sessionId,
        terminationConfirmed: true, closedAt: new Date().toISOString(), exitCode: 0,
        stdout: JSON.stringify({ type: 'result', subtype: 'success', session_id: sessionId,
          result: 'done', is_error: false, total_credits: credits, usage: { input_tokens: 0, output_tokens: 0 } }) + '\n' }));
    };
    writeLog('resumed', 'session-1', 1.25);
    writeLog('resumed', 'session-2', 2.5);
    writeLog('resumed', 'session-invalid', -10);
    writeLog('zero', 'session-zero', 0);
    writeLog('missing', 'session-missing', undefined);
    writeLog('invalid', 'session-invalid', '4.2');
    writeLog('foreign', 'session-foreign', 500);
    writeFileSync(join(directory, 'resumed-fake.json'), JSON.stringify({ nativeSessionId: 'session-1' }));
    const runner = createQoderRunner({ verified: true, launch() { throw new Error('Must not launch'); } }, directory);
    for (const session of ['session-1', 'session-2']) {
      const snapshot = await runner.readDurable!('resumed', session);
      assert.deepEqual(snapshot.kind !== 'unknown' && snapshot.usage, { kind: 'credits', credits: 3.75 });
    }
    const zero = await runner.readDurable!('zero', 'session-zero');
    assert.deepEqual(zero.kind !== 'unknown' && zero.usage, { kind: 'credits', credits: 0 });
    for (const id of ['missing', 'invalid']) {
      const snapshot = await runner.readDurable!(id, `session-${id}`);
      assert.equal(snapshot.kind !== 'unknown' && snapshot.usage, undefined);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('an explicit Skill selection provisions only its read-only tools in Qoder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qoder-selected-skill-'));
  const name = 'cloudbom-db-assistant:cloudbom-sql-assistant';
  const sourceSha = 'a'.repeat(40);
  try {
    const runner = createQoderRunner({ verified: true, launch(_command, args) {
      assert.equal(args[args.indexOf('--plugin-dir') + 1], '/trusted/cloudbom');
      assert.deepEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1]!), {
        mcpServers: { cloudbom_db: { command: 'python3', args: ['/trusted/cloudbom/server.py'] } },
      });
      assert.equal(args[args.indexOf('--allowed-tools') + 1], 'Read,Grep,Glob,Skill,mcp__cloudbom_db__*');
      assert.match(args[args.indexOf('--append-system-prompt') + 1]!, /invoke the native Skill tool.*read-only MCP tools/);
      assert.ok(args[args.indexOf('--append-system-prompt') + 1]!.includes(name));
      throw new Error('Launch arguments verified');
    } }, root, undefined, names => {
      assert.deepEqual(names, [name]);
      return { selected: [name], paths: [], pluginDirs: ['/trusted/cloudbom'], env: {},
        servers: { cloudbom_db: { command: 'python3', args: ['/trusted/cloudbom/server.py'] } } };
    });
    const request = { taskId: 'task', runId: 'run', stage: 'investigate', repoKey: 'repo',
      workspace: { repoKey: 'repo', path: root, baseSha: sourceSha }, selectedSkills: [name],
      execution: { verified: true, runId: 'run', repoKey: 'repo', workspacePath: root, mode: 'read' },
      input: { kind: 'task', runId: 'run', prompt: 'Read ontology', sourceEventIds: [] } } as Parameters<typeof runner.start>[0];
    await assert.rejects(runner.start(request), /Launch arguments verified/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('iWork MCP serves only bounded read operations for SIT and UAT', () => {
  const root = mkdtempSync(join(tmpdir(), 'qoder-iwork-tools-'));
  try {
    writeFileSync(join(root, 'k8s-log-fetch.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
    const request = (id: number, environment: string, keyword: string) => JSON.stringify({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'fetch_logs', arguments: { environment, service: 'bommgmt', keyword } },
    });
    const output = execFileSync(process.execPath, ['src/agent/worker/agents/qoder-iwork.mjs', root], {
      input: [request(1, 'sit', 'test error'), request(2, 'prod', 'test error'), request(3, 'sit', '${unsafe}')].join('\n') + '\n',
      env: { TMPDIR: root }, encoding: 'utf8',
    }).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(JSON.parse(output[0].result.content[0].text), ['sit', 'bommgmt', 'test error']);
    assert.equal(output[1].result.isError, true);
    assert.equal(output[2].result.isError, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
