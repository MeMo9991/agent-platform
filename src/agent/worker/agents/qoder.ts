import type { ChildProcess } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { agentModel, type AgentRunner } from '../model.js';
import type { z } from 'zod';
import type { runRequest } from '../model.js';
import type { executionAttestation } from '../model.js';
import { selectedQoderSkills } from './qoder-skills.js';
import { buildQoderSystemPrompt } from './qoder/system-prompt.js';

export interface IsolatedProcessLauncher {
  readonly verified: boolean;
  launch(command: string, args: string[], cwd: string, proof: z.infer<typeof executionAttestation>):
    { process: ChildProcess; terminate(): boolean; isTerminated?(): boolean };
}
export const unavailableQoderLauncher: IsolatedProcessLauncher = {
  verified: false,
  launch() { throw new Error('Qoder OS isolation has not passed the real-process probe'); },
};

export function createQoderRunner(launcher: IsolatedProcessLauncher, logDirectory: string, model?: string, resolveSkills = selectedQoderSkills): AgentRunner {
  const logPath = (runId: string, sessionId: string) => {
    if (!/^[A-Za-z0-9_-]+$/.test(runId) || !sessionId) throw new Error('Invalid Qoder log identity');
    return resolve(logDirectory, `${runId}-${createHash('sha256').update(sessionId).digest('hex')}.json`);
  };
  const readLog = (runId: string, sessionId: string) => {
    const path = logPath(runId, sessionId);
    let parsed: unknown;
    try {
      const entry = lstatSync(path);
      if (!entry.isFile() || entry.size > 12 * 1024 * 1024) return undefined;
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch { return undefined; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const log = parsed as Record<string, unknown>;
    if (log.runId !== runId || log.nativeSessionId !== sessionId ||
        !Number.isInteger(log.exitCode) || typeof log.closedAt !== 'string' ||
        !Number.isFinite(Date.parse(log.closedAt)) || log.terminationConfirmed !== true ||
        typeof log.stdout !== 'string' || log.stdout.length > 10 * 1024 * 1024 ||
        (log.error !== undefined && (typeof log.error !== 'string' || log.error.length > 2048)))
      return undefined;
    return { path, exitCode: log.exitCode as number, stdout: log.stdout,
      ...(typeof log.error === 'string' ? { error: log.error } : {}) };
  };
  const finalText = (stdout: string, sessionId: string) => {
    let result: string | undefined;
    for (const line of stdout.split('\n')) {
      let event: Record<string, unknown>;
      try { event = JSON.parse(line); } catch { continue; }
      if (event?.type === 'result' && event.session_id === sessionId &&
          event.subtype === 'success' && event.is_error === false &&
          typeof event.result === 'string' && event.result.trim()) result = event.result.trim();
    }
    return result;
  };
  const creditsFromOutput = (stdout: string, sessionId: string): number | undefined => {
    const requests = new Map<string, number>();
    let total: number | undefined;
    const valid = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
    for (const line of stdout.split('\n')) {
      let event: Record<string, unknown>;
      try { event = JSON.parse(line); } catch { continue; }
      if (!event || event.session_id !== sessionId) continue;
      if (event.type === 'result' && valid(event.total_credits)) total = event.total_credits;
      if (event.type !== 'assistant') continue;
      const message = event.message as { id?: unknown; usage?: { request_id?: unknown; credits?: unknown } } | undefined;
      const key = message?.usage?.request_id ?? message?.id;
      if (typeof key === 'string' && key && valid(message?.usage?.credits)) requests.set(key, message.usage.credits);
    }
    return total ?? (requests.size ? [...requests.values()].reduce((sum, credits) => sum + credits, 0) : undefined);
  };
  const loggedCredits = (runId: string): number | undefined => {
    let total: number | undefined;
    for (const name of readdirSync(logDirectory)) {
      if (!name.startsWith(`${runId}-`) || !name.endsWith('.json')) continue;
      try {
        const path = resolve(logDirectory, name);
        const info = lstatSync(path);
        if (!info.isFile() || info.size > 12 * 1024 * 1024) continue;
        const identity = JSON.parse(readFileSync(path, 'utf8')) as { nativeSessionId?: unknown };
        if (typeof identity.nativeSessionId !== 'string' || logPath(runId, identity.nativeSessionId) !== path) continue;
        const log = readLog(runId, identity.nativeSessionId);
        const credits = log && creditsFromOutput(log.stdout, identity.nativeSessionId);
        if (credits !== undefined) total = (total ?? 0) + credits;
      } catch { /* Incomplete or invalid logs cannot establish usage. */ }
    }
    return total;
  };
  const sessions = new Map<string, { runId: string; process: ChildProcess; terminate(): boolean;
    isTerminated?(): boolean;
    closed: boolean; exitCode?: number; stdout: string; stderr: string;
    resultRef?: string; error?: string; previousCredits?: number }>();
  return {
    outputProtocol: 1,
    capabilities() { return { start: launcher.verified ? 'supported' : 'unverified',
      resume: 'unsupported', send: 'unsupported', cancel: launcher.verified ? 'supported' : 'unverified',
      attachments: launcher.verified ? 'supported' : 'unverified', usage: 'supported' }; },
    async start(request: z.infer<typeof runRequest>) {
      if (!launcher.verified) throw new Error('Qoder OS isolation has not been verified');
      if (!/^[A-Za-z0-9_-]+$/.test(request.runId))
        throw new Error('Qoder Run ID is not a safe log name');
      if (request.execution.runId !== request.runId || request.execution.repoKey !== request.repoKey ||
          request.execution.workspacePath !== request.workspace.path ||
          request.execution.mode !== (request.stage === 'develop' ? 'write' : 'read'))
        throw new Error('Execution proof does not match the Qoder process request');
      mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
      const previousCredits = loggedCredits(request.runId);
      const prompt = JSON.stringify(request.input);
      const inputDirectory = request.attachmentPaths?.length
        ? realpathSync(resolve(request.workspace.path, '.git', 'agent-input')) : undefined;
      const attachments = (request.attachmentPaths ?? []).map(path => {
        const canonical = realpathSync(path);
        if (!inputDirectory || !canonical.startsWith(`${inputDirectory}/`) || !statSync(canonical).isFile() ||
            statSync(canonical).size > 10 * 1024 * 1024)
          throw new Error('Qoder attachment is outside the Run input directory or exceeds size limit');
        return canonical;
      });
      const skills = resolveSkills(request.selectedSkills ?? []);
      if (skills.selected.length && request.stage !== 'investigate') throw new Error('Selected Qoder Skills require investigate');
      const args = ['-p', '--input-format', 'text', '--output-format', 'stream-json', '--cwd', request.workspace.path,
        '--permission-mode', request.stage === 'develop' ? 'bypass_permissions' : 'dont_ask',
        '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: skills.servers }),
        ...skills.pluginDirs.flatMap(directory => ['--plugin-dir', directory]),
        '--setting-sources', 'user', ...(model === undefined ? [] : ['--model', model]),
        '--append-system-prompt', buildQoderSystemPrompt(request),
        ...(request.stage === 'investigate' ? ['--tools', 'Read', 'Grep', 'Glob',
          ...(skills.selected.length ? ['Skill'] : []), '--allowed-tools',
          ['Read', 'Grep', 'Glob', ...(skills.selected.length ? ['Skill'] : []),
            ...Object.keys(skills.servers).map(name => `mcp__${name}__*`)].join(',')] : []),
        ...(['verify', 'review'].includes(request.stage) ? ['--tools', 'Read', 'Grep', 'Glob', 'Skill',
          '--allowed-tools', 'Read,Grep,Glob,Skill'] : []),
        ...(request.stage === 'functional_verify' ? ['--tools', 'Read', 'Grep', 'Glob', 'Bash', 'Skill',
          '--allowed-tools', 'Read,Grep,Glob,Bash,Skill'] : []),
        ...(request.stage === 'develop' ? ['--tools', 'Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash', 'Skill',
          '--allowed-tools', 'Read,Grep,Glob,Edit,Write,Bash,Skill'] : []),
        ...attachments.flatMap(path => ['--attachment', path]), prompt];
      const launched = launcher.launch('qoderclicn', args, request.workspace.path, request.execution);
      const child = launched.process;
      const state = { runId: request.runId, process: child, terminate: launched.terminate,
        isTerminated: launched.isTerminated,
        closed: false, stdout: '', stderr: '', exitCode: undefined as number | undefined,
        resultRef: undefined as string | undefined, error: undefined as string | undefined, previousCredits };
      let sessionId: string | undefined;
      let reportedModel: string | undefined;
      let pending = '';
      let sawValidResult = false;
      let settled = false;
      let closed = false;
      let resolveClosed!: () => void;
      const closedProcess = new Promise<void>(resolve => { resolveClosed = resolve; });
      type StartResult = Awaited<ReturnType<AgentRunner['start']>>;
      let resolveStart!: (value: StartResult) => void;
      let rejectStart!: (error: Error) => void;
      const started = new Promise<StartResult>((resolve, reject) => {
        resolveStart = resolve; rejectStart = reject;
      });
      const reject = (reason: string) => {
        if (!settled) { settled = true; rejectStart(new Error(reason)); }
      };
      const accept = () => {
        if (sessionId && !settled) {
          settled = true;
          resolveStart({ sessionId, ...(reportedModel ? { model: reportedModel } : {}) });
        }
      };
      const parseLine = (line: string) => {
        let event: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          event = parsed as Record<string, unknown>;
        }
        catch { return; }
        if (typeof event.session_id === 'string' && event.session_id && !sessionId) {
          sessionId = event.session_id;
          sessions.set(sessionId, state);
        }
        if (sessionId && event.session_id === sessionId && event.type === 'system' && event.subtype === 'init')
          reportedModel = agentModel.safeParse(event.model).data;
        if (event.type === 'assistant') accept();
        if (event.type === 'result') {
          if (event.session_id === sessionId && event.subtype === 'success' && event.is_error === false &&
              typeof event.result === 'string' && event.result.trim()) {
            sawValidResult = true;
            accept();
          } else {
            state.exitCode = -1;
            const errors = Array.isArray(event.errors)
              ? event.errors.filter((item): item is string => typeof item === 'string').join('; ') : '';
            const fallback = typeof event.error_code === 'string' ? event.error_code
              : typeof event.terminal_reason === 'string' ? event.terminal_reason : '';
            state.error = (errors || fallback).trim().slice(0, 2048) || undefined;
          }
        }
      };
      child.stdout?.on('data', chunk => {
        const text = String(chunk);
        state.stdout += text;
        pending += text;
        if (state.stdout.length > 10 * 1024 * 1024) {
          reject('Qoder output exceeded the log limit');
          launched.terminate();
          return;
        }
        let newline: number;
        while ((newline = pending.indexOf('\n')) >= 0) {
          parseLine(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
        }
      });
      child.stderr?.on('data', chunk => {
        state.stderr = (state.stderr + String(chunk)).slice(0, 1024 * 1024);
      });
      child.on('error', error => {
        state.stderr += String(error); state.exitCode = -1; reject('Qoder process failed to start');
      });
      child.on('close', code => {
        state.closed = true;
        closed = true;
        resolveClosed();
        if (pending) parseLine(pending);
        state.exitCode ??= code ?? -1;
        const terminationConfirmed = launched.isTerminated?.() === true;
        const logRef = sessionId ? logPath(request.runId, sessionId) : undefined;
        if (state.exitCode === 0 && sawValidResult && terminationConfirmed && logRef) state.resultRef = logRef;
        else state.exitCode = -1;
        try {
          if (!logRef) throw new Error('Qoder Session ID is missing');
          writeFileSync(logRef, JSON.stringify({ runId: request.runId, stdout: state.stdout, stderr: state.stderr,
            exitCode: state.exitCode, nativeSessionId: sessionId, closedAt: new Date().toISOString(),
            terminationConfirmed, error: state.error }), { mode: 0o600, flag: 'wx' });
        } catch {
          state.exitCode = -1;
          state.resultRef = undefined;
        }
        reject('Qoder exited before confirming the input');
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([started, new Promise<never>((_, fail) => {
          timer = setTimeout(() => fail(new Error('Qoder input confirmation timed out')),
            Math.min(request.timeoutMs, 15_000));
        })]);
      } catch (error) {
        if (!closed) {
          if (!launched.terminate()) throw new Error('Qoder termination is unconfirmed after input failure');
          let stopTimer: ReturnType<typeof setTimeout> | undefined;
          try { await Promise.race([closedProcess, new Promise(resolve => {
            stopTimer = setTimeout(resolve, 5000);
          })]); }
          finally { if (stopTimer) clearTimeout(stopTimer); }
          if (!closed) throw new Error('Qoder termination is unconfirmed after input failure');
        }
        if (error instanceof Error && launched.isTerminated?.() === true)
          Object.assign(error, { terminationConfirmed: true });
        throw error;
      }
      finally { if (timer) clearTimeout(timer); }
    },
    async resume() { return { kind: 'unsupported' as const }; },
    async send() { return { kind: 'unsupported' as const }; },
    async read(sessionId) {
      const state = sessions.get(sessionId);
      if (!state) return { kind: 'unknown' as const, runId: sessionId };
      const currentCredits = creditsFromOutput(state.stdout, sessionId);
      const usage = currentCredits !== undefined || state.previousCredits !== undefined
        ? { kind: 'credits' as const, credits: (currentCredits ?? 0) + (state.previousCredits ?? 0) } : undefined;
      if (!state.closed) return { kind: 'running' as const, runId: state.runId, ...(usage ? { usage } : {}) };
      if (state.exitCode === undefined || state.isTerminated?.() !== true)
        return { kind: 'unknown' as const, runId: state.runId };
      return { kind: 'finished' as const, runId: state.runId, exitCode: state.exitCode,
        resultRef: state.resultRef, error: state.error, ...(usage ? { usage } : {}) };
    },
    async readDurable(runId, sessionId) {
      const log = readLog(runId, sessionId);
      if (!log) return { kind: 'unknown' as const, runId };
      const credits = loggedCredits(runId);
      return { kind: 'finished' as const, runId, exitCode: log.exitCode,
        resultRef: log.exitCode === 0 && finalText(log.stdout, sessionId) ? log.path : undefined,
        error: log.error, ...(credits !== undefined ? { usage: { kind: 'credits' as const, credits } } : {}) };
    },
    async resultSummary(runId, sessionId, resultRef) {
      const log = readLog(runId, sessionId);
      if (!log || log.path !== resolve(resultRef) || log.exitCode !== 0)
        throw new Error('Previous Qoder result is unavailable or mismatched');
      const result = finalText(log.stdout, sessionId);
      if (!result || Buffer.byteLength(result, 'utf8') > 65_536)
        throw new Error('Previous Qoder conclusion is missing or exceeds 64 KiB');
      return result;
    },
    async cancel(sessionId) {
      const state = sessions.get(sessionId);
      if (!state) return { kind: 'unsupported' as const };
      if (state.closed) return { kind: state.isTerminated?.() === true
        ? 'accepted' as const : 'unsupported' as const };
      const closed = new Promise<boolean>(resolve => state.process.once('close', () => resolve(state.isTerminated?.() === true)));
      if (!state.terminate()) return { kind: 'unsupported' as const };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return { kind: await Promise.race([closed, new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), 5000);
        })]) ? 'accepted' as const : 'unsupported' as const };
      } finally { if (timer) clearTimeout(timer); }
    },
  };
}
