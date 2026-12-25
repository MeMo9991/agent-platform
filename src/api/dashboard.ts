import { selectedSkills } from '../event/model.js';
import type { QoderSkill } from '../agent/worker/agents/qoder-skills.js';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { SqliteStore } from '../storage/sqlite/store.js';
import type { KernelCoordinator } from '../agent/kernel/model.js';
import type { DeliveryRequestOperation } from '../authorization/delivery-work.js';
import type { AttachmentReader } from '../event/model.js';
import { createEventIngress } from '../event/ingress.js';
import { submitStopCommand } from '../agent/kernel/stop-inbox.js';
import { submitTaskFeedback } from '../agent/kernel/task-feedback.js';
import { submitLocalTaskCommand } from '../agent/kernel/task-control.js';
import { deleteTask } from '../agent/kernel/task-decisions.js';
import { answer, approvalDecision, routeReviewDecision } from '../interaction/model.js';
import type { AgentLinkStatus, Run } from '../agent/worker/model.js';
import { isBlockingReview } from '../agent/task/workflow.js';
import { id } from '../shared/model.js';
import { resolveOpenRequest, submitDeliveryCommand } from '../agent/kernel/delivery-input.js';
import { completeTakeover, type TakeoverEvidencePorts } from '../interaction/task-use-cases.js';
import { contentReviewRequest, publishContentReview } from '../agent/kernel/review-publication.js';
import { taskCommand } from '../interaction/task-command.js';
import { readSettings, saveSettings, settingsGroup, type SettingsPaths, type SettingsSnapshot } from './settings.js';
import { readWorkerUsage } from './worker-usage.js';
import { readTaskResolutions } from './task-resolutions.js';

const submit = z.object({ projectKey: z.string().min(1).optional(), repoKey: z.string().min(1).optional(),
  body: z.string().trim().min(1).max(20_000),
  idempotencyKey: z.string().min(1).max(200), skills: selectedSkills.default([]), images: z.array(z.object({ data: z.string(), mimeType: z.string() })).max(2).default([]) }).strict();
const decision = z.object({ expectedVersion: z.number().int().positive(), value: z.record(z.string(), z.unknown()) }).strict();
const allowedImageTypes: Record<string, string> = { 'image/png': '89504e470d0a1a0a',
  'image/jpeg': 'ffd8ff', 'image/gif': '47494638', 'image/webp': '52494646' };

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}
async function readBody(request: IncomingMessage, maximum = 28 * 1024 * 1024): Promise<unknown> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += bytes.length;
    if (size > maximum) throw new Error('Request body too large');
    parts.push(bytes);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}
function page(url: URL): { limit: number; offset: number } {
  const limit = Number(url.searchParams.get('limit') ?? 25);
  const offset = Number(url.searchParams.get('offset') ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0)
    throw new Error('Invalid pagination');
  return { limit, offset };
}
function safeTask(store: SqliteStore, taskId: string) {
  const version = store.taskVersion(taskId);
  const task = store.getTask(taskId);
  return version !== undefined && task ? { id: task.id, title: task.title, scope: task.scope, repoKey: task.repoKey,
    originEventId: task.originEventId, state: task.state, iteration: task.iteration, priority: task.priority,
    owner: task.owner, parentTaskId: task.parentTaskId, createdAt: task.createdAt, updatedAt: task.updatedAt,
    mandate: task.mandate, version } : undefined;
}
function safeText(value: string, limit = 8192): string {
  return value.slice(0, limit)
    .replace(/file:\/\/\/[^\s"'`<>)]*/gi, '[本机路径]')
    .replace(/(^|[\s"'`(=:])\/(?!\/)[^\s"'`<>)]{2,}/gm, '$1[本机路径]')
    .replace(/\b(authorization|api[_-]?key|token|password)\s*[:=][^\r\n]*/gi, '$1=[已隐藏]');
}
function reviewedText(store: SqliteStore, targetKind: 'question' | 'review', targetId: string): string | undefined {
  const row = store.db.prepare(`SELECT payload_json FROM task_record WHERE kind='content_review'
    AND json_extract(payload_json,'$.targetKind')=? AND json_extract(payload_json,'$.targetId')=?
    ORDER BY at DESC,id DESC LIMIT 1`).get(targetKind, targetId);
  return row ? (JSON.parse(String(row.payload_json)) as { text: string }).text : undefined;
}
function evidenceFile(path: unknown, root: string, recordId: unknown, allowed: readonly string[]) {
  const reference = { recordId };
  if (typeof path !== 'string' || !path.startsWith('/')) return { ...reference, available: false };
  try {
    const canonical = realpathSync(path);
    const directory = realpathSync(root);
    const info = lstatSync(path);
    if (!allowed.some(name => canonical.startsWith(`${resolve(directory, name)}/`)) ||
        !info.isFile() || (info.mode & 0o077) !== 0 ||
        info.uid !== process.getuid?.()) return { ...reference, available: false };
    if (info.size > 2 * 1024 * 1024) return { ...reference, available: true, bytes: info.size, truncated: true };
    const bytes = readFileSync(path);
    if (bytes.length > 2 * 1024 * 1024) return { ...reference, available: true, bytes: bytes.length, truncated: true };
    return { ...reference, available: true, bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch { return { ...reference, available: false }; }
}
function safeRun(run: Record<string, unknown>) {
  const { workspaceRef, resultRef, execution, groupManifest, ...publicRun } = run;
  void groupManifest;
  return publicRun;
}
function safeRecord(record: Record<string, unknown>, evidenceRoot: string, store: SqliteStore) {
  const selected: Record<string, unknown> = {};
  for (const key of ['id', 'taskId', 'runId', 'eventId', 'kind', 'at', 'status', 'content',
    'from', 'to', 'decision', 'requestId', 'changeTitle', 'subjectSha', 'questionId', 'policyVersion', 'reviewedSha',
    'baseSha', 'commitSha', 'developmentRecordId', 'codeChange', 'postCheckVerified', 'postCheckError',
    'projectKey', 'buildFile', 'buildFileSha256', 'changedModules', 'inputs',
    'command', 'args', 'exitCode', 'terminationConfirmed', 'timeoutMs', 'startedAt', 'endedAt',
    'reviewRecordId', 'disposition', 'reason', 'targetSha', 'changeId', 'ready',
    'gate', 'ruleId', 'effect', 'mergedSha', 'preMergeTargetSha', 'mergeVerified'])
    if (record[key] !== undefined && !(record.kind === 'functional_verification' && key === 'reason'))
      selected[key] = key === 'args' && Array.isArray(record[key])
      ? (record[key] as unknown[]).map(value => typeof value === 'string' ? safeText(value) : '')
      : ['content', 'command', 'postCheckError', 'reason', 'changeTitle'].includes(key) && typeof record[key] === 'string'
        ? safeText(record[key] as string) : record[key];
  if (record.kind === 'manual_reopen' && typeof record.nextIteration === 'number')
    selected.nextIteration = record.nextIteration;
  if (record.kind === 'approval_request' && record.request && typeof record.request === 'object') {
    const request = record.request as Record<string, unknown>;
    const proposed = request.proposedMandate as Record<string, unknown> | undefined;
    selected.request = { id: request.id, kind: request.kind, runId: request.runId, sourceSha: request.sourceSha,
      iteration: request.iteration, verificationSkipped: request.verificationSkipped,
      action: request.action, targetBranch: request.targetBranch, targetSha: request.targetSha,
      changeRef: request.changeRef, reviewRecordId: request.reviewRecordId, developmentRecordId: request.developmentRecordId, policyVersion: request.policyVersion,
      reason: typeof request.reason === 'string' ? safeText(request.reason) : undefined,
      proposedMandate: proposed ? { allowedActions: proposed.allowedActions, maxAutoRisk: proposed.maxAutoRisk } : undefined };
    if (record.status === 'open' && request.kind === 'action' && request.action === 'open_pr') {
      const previous = store.db.prepare(`SELECT json_extract(r.payload_json,'$.request.targetSha') AS targetSha,
        json_extract(a.payload_json,'$.changeTitle') AS changeTitle
        FROM task_record r JOIN task_record a ON a.task_id=r.task_id AND a.kind='approval'
          AND json_extract(a.payload_json,'$.requestId')=r.id
        WHERE r.task_id=? AND r.kind='approval_request' AND r.status='approved'
          AND json_extract(r.payload_json,'$.request.kind')='action'
          AND json_extract(r.payload_json,'$.request.action')='open_pr'
          AND json_extract(a.payload_json,'$.decision')='approve' AND a.at<=?
          AND json_extract(r.payload_json,'$.request.sourceSha') IS ?
          AND json_extract(r.payload_json,'$.request.reviewRecordId') IS ?
          AND json_extract(r.payload_json,'$.request.developmentRecordId') IS ?
          AND json_extract(r.payload_json,'$.request.iteration') IS ?
          AND json_extract(r.payload_json,'$.request.policyVersion') IS ?
          AND json_extract(r.payload_json,'$.request.targetBranch') IS ?
          AND json_extract(r.payload_json,'$.request.targetSha')<>?
        ORDER BY a.at DESC,a.id DESC LIMIT 1`).get(String(record.taskId), String(record.at),
          request.sourceSha as string, request.reviewRecordId as string ?? null, request.developmentRecordId as string ?? null,
          request.iteration as number ?? null, request.policyVersion as string,
          request.targetBranch as string, request.targetSha as string);
      if (previous && typeof previous.targetSha === 'string') selected.reapproval = {
        previousTargetSha: previous.targetSha,
        ...(typeof previous.changeTitle === 'string' ? { changeTitle: safeText(previous.changeTitle, 200) } : {}),
      };
    }
  }
  if (record.kind === 'check') {
    selected.result = record.result;
    selected.log = evidenceFile(record.logRef, evidenceRoot, record.id, ['check-logs', 'sandbox-profiles']);
  }
  if (record.kind === 'development') selected.diff = evidenceFile(record.diffRef, evidenceRoot, record.id, ['evidence']);
  if (record.kind === 'group_verification') selected.buildFileEvidence = evidenceFile(record.buildFileRef,
    evidenceRoot, record.id, ['evidence']);
  if (record.kind === 'effect') {
    selected.action = record.action;
    if (record.action === 'open_pr' && typeof record.id === 'string')
      selected.dispatchStatus = store.getDeliveryDispatch(record.id)?.status;
    const receipt = record.receipt as Record<string, unknown> | undefined;
    if (receipt) selected.receipt = { changeId: receipt.changeId, merged: receipt.merged,
      mergedSha: receipt.mergedSha, observedSourceSha: receipt.observedSourceSha,
      observedTargetSha: receipt.observedTargetSha };
    const resolution = record.resolution as Record<string, unknown> | undefined;
    if (resolution) selected.resolution = { actorId: resolution.actorId, at: resolution.at,
      reason: safeText(String(resolution.reason)), evidence: safeText(String(resolution.evidence)) };
  }
  if (record.kind === 'ci') {
    selected.state = record.state;
    selected.gate = record.gate;
  }
  if (record.kind === 'review') {
    selected.verdict = !Array.isArray(record.findings) || isBlockingReview(record as {
      verdict: 'pass' | 'block'; findings: { severity: string }[] })
      ? 'block' : record.verdict;
    selected.findingCount = Array.isArray(record.findings) ? record.findings.length : 0;
    selected.summary = reviewedText(store, 'review', String(record.id));
  }
  if (typeof record.summary === 'string') selected.summary = record.kind === 'human_result'
    ? safeText(record.summary) : 'Agent 记录待审查';
  if (record.kind === 'question') {
    const prompt = reviewedText(store, 'question', String(record.id)) ?? record.prompt;
    if (typeof prompt === 'string') selected.prompt = safeText(prompt);
  }
  if (record.kind === 'content_review') {
    selected.targetKind = record.targetKind;
    selected.targetId = record.targetId;
    if (record.targetKind !== 'result') selected.summary = record.text;
    selected.reviewer = (record.actor as { id?: string } | undefined)?.id;
  }
  return selected;
}
function readCiStatus(store: SqliteStore, task: NonNullable<ReturnType<typeof safeTask>>) {
  const effect = store.latestDeliveryEffect(task.id, 'open_pr', true);
  if (effect?.request?.repoKey !== task.repoKey || !effect.receipt) return undefined;
  const ci = store.latestCi(task.id, effect.receipt.changeId);
  if (!ci) return undefined;
  return { ...safeRecord(ci, '', store), observedAt: ci.at,
    ready: ci.ready && ci.subjectSha === effect.request.sourceSha && ci.targetSha === effect.request.targetSha &&
      store.latestReviewedSha(task.id) === ci.subjectSha && task.mandate.policyVersion === effect.request.policyVersion };
}
function linkedTaskId(store: SqliteStore, eventId: string): string | undefined {
  const row = store.db.prepare(`SELECT record.task_id FROM task_record AS record
    JOIN task ON task.id=record.task_id
    WHERE record.event_id=? AND record.kind='event_link' AND record.status<>'handback'
      AND json_extract(record.payload_json,'$.mode')='handle'
    ORDER BY CASE WHEN record.status IN ('pending','delivered','uncertain') THEN 0 ELSE 1 END,
      record.at DESC, record.id DESC LIMIT 1`).get(eventId);
  return row ? String(row.task_id) : undefined;
}
function safeEvent(store: SqliteStore, id: string, sourceRepoKeys: Readonly<Record<string, readonly string[]>> = {}) {
  const event = store.get(id);
  if (!event) return undefined;
  const { metaData, routingData, attachments, ...publicEvent } = event;
  const routing = routingData && typeof routingData === 'object' ? routingData as Record<string, unknown> : {};
  const route = routing.decision && typeof routing.decision === 'object' ? routing.decision as Record<string, unknown> : routing;
  let supersededBy = event.routingData?.supersededBy;
  const seen = new Set([id]);
  while (supersededBy && !seen.has(supersededBy)) {
    seen.add(supersededBy);
    const next = store.get(supersededBy)?.routingData?.supersededBy;
    if (!next) break;
    supersededBy = next;
  }
  return { ...publicEvent, supersededBy, allowedRepoKeys: sourceRepoKeys[event.sourceId],
    skills: selectedSkills.safeParse(metaData.skills).data,
    repositorySelection: ['repository-name', 'file-name', 'default'].includes(String(metaData.repositorySelection))
      ? metaData.repositorySelection : undefined,
    taskId: linkedTaskId(store, id), attachments: attachments.map(item => ({ id: item.id, kind: item.kind,
    mimeType: item.mimeType, imageUrl: `/api/events/${encodeURIComponent(id)}/images/${encodeURIComponent(item.id)}` })),
    routing: { reason: typeof route.reason === 'string' ? route.reason : undefined,
      candidates: Array.isArray(route.candidates) ? route.candidates : [] } };
}
function checkVersion(store: SqliteStore, taskId: string, expectedVersion: number): void {
  if (safeTask(store, taskId)?.version !== expectedVersion) throw new Error('Task version changed; reload before deciding');
}
function imageBytes(data: string, mimeType: string): Buffer {
  if (!allowedImageTypes[mimeType] || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
    throw new Error('Unsupported image');
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length > 10 * 1024 * 1024 || detectImageType(bytes) !== mimeType)
    throw new Error('Invalid image contents or size');
  return bytes;
}
function detectImageType(bytes: Buffer): string | undefined {
  const prefix = bytes.toString('hex', 0, 8);
  if (prefix.startsWith(allowedImageTypes['image/png']!)) return 'image/png';
  if (prefix.startsWith(allowedImageTypes['image/jpeg']!)) return 'image/jpeg';
  if (prefix.startsWith(allowedImageTypes['image/gif']!)) return 'image/gif';
  if (prefix.startsWith(allowedImageTypes['image/webp']!) && bytes.toString('ascii', 8, 12) === 'WEBP')
    return 'image/webp';
  return undefined;
}
function protectedDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.() ||
      !statSync(realpathSync(path)).isDirectory())
    throw new Error('Manual image directory must be private and owned by the service user');
  return path;
}

export type DashboardOptions = { actorId: string; repoKeys: readonly string[];
  unverifiedRepoKeys?: readonly string[];
  projectGroups?: Readonly<Record<string, { repoKeys: readonly string[]; defaultRepoKey?: string }>>;
  selectRepositoryByGroup?: Readonly<Record<string, (title: string, body: string) => { repoKey: string } | undefined>>;
  sourceRepoKeys?: Readonly<Record<string, readonly string[]>>;
  investigationApprovalSources?: ReadonlySet<string>;
  imageDirectory: string; attachmentReaders: Readonly<Record<string, AttachmentReader>>;
  workerCapacity?: number;
  qoderSkills?: () => Promise<QoderSkill[]>;
  workerKinds?: readonly string[];
  evidenceRoot?: string; takeoverEvidence?: TakeoverEvidencePorts; settingsPaths?: SettingsPaths;
  settingsSnapshot?: SettingsSnapshot;
  externalDevopsAuth?: boolean;
  manualCloneRoot?: string;
  agentLinks?: readonly AgentLinkStatus[];
  readWorkerConclusion?: (run: Run) => Promise<string>;
  requestDelivery?: (taskId: string, expectedVersion: number, operation: DeliveryRequestOperation, actorId: string) => string;
  writableRepoKeys?: readonly string[] };

export async function handleDashboard(request: IncomingMessage, response: ServerResponse, store: SqliteStore,
  coordinator: KernelCoordinator, options: DashboardOptions): Promise<boolean> {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const path = url.pathname;
  if (!path.startsWith('/api/')) return false;
  try {
    if (request.method === 'GET' && path === '/api/config') {
      send(response, 200, { actorId: options.actorId, repoKeys: options.repoKeys,
        unverifiedRepoKeys: options.unverifiedRepoKeys ?? [],
        projectGroups: Object.entries(options.projectGroups ?? {}).map(([projectKey, group]) =>
          ({ projectKey, repoKeys: group.repoKeys, defaultRepoKey: group.defaultRepoKey })),
        manualCloneRoot: options.manualCloneRoot,
        writableRepoKeys: options.writableRepoKeys ?? [] }); return true;
    }
    if (request.method === 'GET' && path === '/api/qoder/skills') {
      send(response, 200, await options.qoderSkills?.() ?? []); return true;
    }
    if (path === '/api/settings' && request.method === 'GET') {
      if (!options.settingsPaths) throw new Error('Settings are unavailable');
      send(response, 200, readSettings(options.settingsPaths, { active: options.settingsSnapshot,
        externalDevopsAuth: options.externalDevopsAuth })); return true;
    }
    const settingMatch = /^\/api\/settings\/([^/]+)$/.exec(path);
    if (settingMatch && request.method === 'PUT') {
      if (!options.settingsPaths) throw new Error('Settings are unavailable');
      const group = settingsGroup.safeParse(settingMatch[1]);
      if (!group.success) {
        send(response, 405, { error: 'Edit the local configuration files and restart the service' }); return true;
      }
      const input = z.object({ expectedRevision: z.string().length(64), value: z.unknown() }).strict()
        .parse(await readBody(request, 1024 * 1024));
      send(response, 200, saveSettings(options.settingsPaths, group.data, input.expectedRevision, input.value,
        { active: options.settingsSnapshot, externalDevopsAuth: options.externalDevopsAuth })); return true;
    }
    if (request.method === 'GET' && path === '/api/overview') {
      const count = (sql: string) => Number(store.db.prepare(sql).get()?.n ?? 0);
      send(response, 200, { pendingEvents: count("SELECT count(*) AS n FROM source_event WHERE status IN ('pending','routing')"),
        humanEvents: count("SELECT count(*) AS n FROM source_event WHERE status='needs_human'"),
        openRequests: count("SELECT count(*) AS n FROM task_record WHERE kind IN ('question','approval_request') AND status='open'"),
        failedTasks: count("SELECT count(*) AS n FROM task WHERE state IN ('failed','blocked','paused')"),
        runningWorkers: count("SELECT count(*) AS n FROM run WHERE status='running'"),
        queuedRuns: count("SELECT count(*) AS n FROM run WHERE status='queued'"),
        enabledSources: count('SELECT count(*) AS n FROM event_source WHERE enabled=1'),
        workerCapacity: options.workerCapacity ?? null }); return true;
    }
    if (request.method === 'GET' && path === '/api/inbox') {
      const { limit, offset } = page(url);
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      const dates = [from, to].filter(value => value !== null);
      if (dates.length && (dates.length !== 2 || dates.some(value => !Number.isFinite(Date.parse(value)))
        || Date.parse(from!) >= Date.parse(to!))) throw new Error('Invalid date filter');
      const range = dates.map(value => new Date(value).toISOString());
      const inPeriod = (column: string) => range.length ? ` AND ${column}>=? AND ${column}<?` : '';
      const taskPeriod = `COALESCE((SELECT max(feedback.at) FROM task_record feedback WHERE feedback.task_id=t.id AND feedback.kind='manual_reopen'),t.created_at)`;
      const events = store.db.prepare(`SELECT id FROM source_event WHERE status='needs_human'${inPeriod('received_at')} ORDER BY received_at,id LIMIT ? OFFSET ?`)
        .all(...range, limit, offset).map(row => safeEvent(store, String(row.id), options.sourceRepoKeys));
      const requests = store.db.prepare(`SELECT r.payload_json, r.task_id AS taskId, t.title AS taskTitle, t.repo_key AS repoKey, t.updated_at AS taskUpdatedAt FROM task_record r
        JOIN task t ON t.id=r.task_id WHERE r.kind IN ('question','approval_request') AND r.status='open'${inPeriod(taskPeriod)}
        ORDER BY r.at,r.id LIMIT ? OFFSET ?`).all(...range, limit, offset).map(row => ({
          ...safeRecord(JSON.parse(String(row.payload_json)), options.evidenceRoot ?? '', store),
          taskTitle: row.taskTitle,
          taskUpdatedAt: row.taskUpdatedAt,
          repoKey: row.repoKey,
          taskId: String(row.taskId),
        }));
      const tasks = store.db.prepare(`SELECT t.id FROM task t WHERE
        (t.state IN ('failed','blocked') OR (t.state IN ('paused','waiting_human') AND EXISTS (
          SELECT 1 FROM run r WHERE r.id=(
            SELECT latest.id FROM run latest WHERE latest.task_id=t.id AND latest.iteration=t.iteration
            ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1
          ) AND (r.status='failed' OR (r.status='paused' AND (
            json_extract(r.payload_json,'$.processTerminationUnconfirmed')=1 OR EXISTS (
              SELECT 1 FROM task_record failure WHERE failure.run_id=r.id
              AND failure.kind='agent_report' AND failure.status='failed'
            )
          )))
        ))) AND NOT EXISTS (
          SELECT 1 FROM task_record request WHERE request.task_id=t.id AND request.status='open'
          AND request.kind IN ('question','approval_request')
        ) AND NOT EXISTS (
          SELECT 1 FROM run active WHERE active.task_id=t.id AND active.status IN ('queued','running')
        )${inPeriod(taskPeriod)} ORDER BY t.updated_at DESC,t.id LIMIT ? OFFSET ?`)
        .all(...range, limit, offset).map(row => safeTask(store, String(row.id)));
      const activeRuns = store.db.prepare(`SELECT r.id, r.task_id AS taskId, r.stage, t.title, t.repo_key AS repoKey, t.updated_at AS taskUpdatedAt
        FROM run r JOIN task t ON t.id=r.task_id AND t.iteration=r.iteration WHERE r.status=?${inPeriod(taskPeriod)}
        ORDER BY r.priority DESC,r.created_at,r.id LIMIT ? OFFSET ?`);
      const completed = store.db.prepare(`SELECT t.id FROM task t WHERE state IN ('submitted','closed','merged','released')${inPeriod(taskPeriod)}
        ORDER BY updated_at DESC,id LIMIT ? OFFSET ?`)
        .all(...range, limit, offset).map(row => safeTask(store, String(row.id)));
      const notices = (options.agentLinks ?? []).filter(agent => !agent.linked && (!range.length
        || (Date.parse(agent.checkedAt) >= Date.parse(range[0]!) && Date.parse(agent.checkedAt) < Date.parse(range[1]!)))).map(agent => ({
        id: `agent-link:${agent.kind}`, kind: 'agent', title: `智能体 ${agent.kind} 未连接`,
        detail: agent.detail, checkedAt: agent.checkedAt }));
      const running = activeRuns.all('running', ...range, limit, offset);
      const queued = activeRuns.all('queued', ...range, limit, offset);
      const taskIds = new Set([...events.map(event => event?.taskId), ...requests.map(request => String(request.taskId)),
        ...tasks.map(task => task?.id), ...completed.map(task => task?.id), ...running.map(run => String(run.taskId))]
        .filter((id): id is string => !!id));
      const usage = store.db.prepare(`SELECT replace(group_concat(DISTINCT COALESCE(model,json_extract(payload_json,'$.model'))), ',', '/') AS model,
        CASE WHEN COUNT(*) = COUNT(CASE WHEN json_extract(usage,'$.kind')='actual' THEN 1 END)
        THEN SUM(json_extract(usage,'$.inputTokens') + json_extract(usage,'$.outputTokens')) END AS tokens,
        SUM(CASE WHEN json_extract(usage,'$.kind')='credits' THEN json_extract(usage,'$.credits') END) AS credits
        FROM run WHERE task_id=?`);
      const taskUsage = [...taskIds].map(id => {
        const row = usage.get(id);
        return { id, tokens: row?.tokens, credits: row?.credits, model: row?.model };
      });
      const taskTokens = Object.fromEntries(taskUsage.map(row => [row.id, row.tokens ?? null]));
      const taskModels = Object.fromEntries(taskUsage.map(row => [row.id, row.model ?? null]));
      const taskCredits = Object.fromEntries(taskUsage.map(row => [row.id, row.credits ?? null]));
      const workerUsage = readWorkerUsage(store, options.workerKinds ?? [], range);
      const taskResolutions = readTaskResolutions(store, range);
      send(response, 200, { events, requests, tasks, notices, completed, running, queued, taskTokens, taskCredits, taskModels, workerUsage, taskResolutions }); return true;
    }
    if (request.method === 'GET' && path === '/api/tasks') {
      const { limit, offset } = page(url);
      const clauses: string[] = [];
      const args: string[] = [];
      for (const [query, column] of [['state', 'state'], ['repoKey', 'repo_key']] as const) {
        const value = url.searchParams.get(query);
        if (value) { clauses.push(`${column}=?`); args.push(value); }
      }
      if (url.searchParams.get('sourceId')) {
        clauses.push('origin_event_id IN (SELECT id FROM source_event WHERE source_id=?)');
        args.push(url.searchParams.get('sourceId')!);
      }
      for (const [query, operator] of [['from', '>='], ['to', '<=']] as const) {
        const value = url.searchParams.get(query);
        if (value) { if (!Number.isFinite(Date.parse(value))) throw new Error('Invalid date filter');
          clauses.push(`created_at${operator}?`); args.push(value); }
      }
      const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
      const total = Number(store.db.prepare(`SELECT count(*) AS n FROM task${where}`).get(...args)?.n ?? 0);
      const items = store.db.prepare(`SELECT id FROM task${where} ORDER BY updated_at DESC,id LIMIT ? OFFSET ?`)
        .all(...args, limit, offset).map(row => safeTask(store, String(row.id)));
      send(response, 200, { items, total, limit, offset }); return true;
    }
    const reviewDraftMatch = /^\/api\/tasks\/([^/]+)\/reviews\/([^/]+)\/draft-findings$/.exec(path);
    if (request.method === 'GET' && reviewDraftMatch) {
      const taskId = decodeURIComponent(reviewDraftMatch[1]!);
      const review = store.getRecord(decodeURIComponent(reviewDraftMatch[2]!));
      if (!review || review.kind !== 'review' || review.taskId !== taskId) {
        send(response, 404, { error: 'Review is unavailable' }); return true;
      }
      const field = (value: string | undefined, max: number) => value ? safeText(value).slice(0, max) : undefined;
      send(response, 200, { findings: review.findings.map(finding => ({
        file: field(finding.file, 500), line: finding.line,
        severity: field(finding.severity, 40), evidence: field(finding.evidence, 4000),
        impact: field(finding.impact, 4000), action: field(finding.action, 2000),
        verificationMethod: field(finding.verificationMethod, 2000),
      })) }); return true;
    }
    const developmentDiffMatch = /^\/api\/tasks\/([^/]+)\/developments\/([^/]+)\/diff$/.exec(path);
    if (request.method === 'GET' && developmentDiffMatch) {
      const taskId = decodeURIComponent(developmentDiffMatch[1]!);
      const record = store.getRecord(decodeURIComponent(developmentDiffMatch[2]!));
      if (!record || record.kind !== 'development' || record.taskId !== taskId) {
        send(response, 404, { error: 'Development diff is unavailable' }); return true;
      }
      const first = store.db.prepare(`SELECT json_extract(payload_json,'$.baseSha') AS sha
        FROM task_record WHERE task_id=? AND kind='development' ORDER BY at,id LIMIT 1`).get(taskId);
      const baseSha = String(first?.sha ?? '');
      if (!/^[a-f0-9]{40}$/.test(baseSha) || !/^[a-f0-9]{40}$/.test(record.commitSha)) {
        send(response, 404, { error: 'Development diff base is unavailable' }); return true;
      }
      let bytes: Buffer;
      if (!record.cumulativeDiffRef && baseSha !== record.baseSha) {
        const run = store.getRun(record.runId);
        try {
          const clones = realpathSync(resolve(options.evidenceRoot ?? '', 'clones'));
          if (!run?.workspaceRef || run.taskId !== taskId || run.commitSha !== record.commitSha ||
              !/^[A-Za-z0-9_-]+$/.test(run.id) ||
              realpathSync(run.workspaceRef) !== resolve(clones, run.id)) throw new Error('Clone identity changed');
          const head = execFileSync('git', ['rev-parse', 'HEAD'],
            { cwd: run.workspaceRef, encoding: 'utf8', timeout: 10_000 }).trim();
          if (head !== record.commitSha) throw new Error('Clone HEAD changed');
          execFileSync('git', ['merge-base', '--is-ancestor', baseSha, record.commitSha],
            { cwd: run.workspaceRef, timeout: 10_000 });
          bytes = execFileSync('git', ['diff', '--binary', baseSha, record.commitSha],
            { cwd: run.workspaceRef, timeout: 10_000, maxBuffer: 10 * 1024 * 1024 });
        } catch {
          send(response, 404, { error: 'Cumulative diff is unavailable; development workspace was removed or changed' });
          return true;
        }
      } else {
        const ref = record.cumulativeDiffRef ?? record.diffRef;
        const evidence = evidenceFile(ref, options.evidenceRoot ?? '', record.id, ['evidence']);
        if (!('sha256' in evidence)) {
          send(response, evidence.available ? 413 : 404,
            { error: evidence.available ? 'Development diff exceeds preview limit' : 'Development diff is unavailable' });
          return true;
        }
        bytes = readFileSync(ref);
        if (createHash('sha256').update(bytes).digest('hex') !== evidence.sha256) {
          send(response, 409, { error: 'Development diff changed during reading' }); return true;
        }
      }
      if (bytes.length > 2 * 1024 * 1024) {
        send(response, 413, { error: 'Development diff exceeds preview limit' }); return true;
      }
      send(response, 200, { content: bytes.toString('utf8'), baseSha, commitSha: record.commitSha,
        sha256: createHash('sha256').update(bytes).digest('hex') }); return true;
    }
    const conclusionMatch = /^\/api\/tasks\/([^/]+)\/runs\/([^/]+)\/conclusion$/.exec(path);
    if (request.method === 'GET' && conclusionMatch) {
      const taskId = decodeURIComponent(conclusionMatch[1]!);
      const run = store.getRun(decodeURIComponent(conclusionMatch[2]!));
      if (!run || run.taskId !== taskId || !['investigate', 'develop'].includes(run.stage) ||
          run.status !== 'succeeded' || !run.sessionId || !run.resultRef || !options.readWorkerConclusion) {
        send(response, 404, { error: 'Worker conclusion is unavailable' }); return true;
      }
      const content = await options.readWorkerConclusion(run);
      if (!content.trim() || Buffer.byteLength(content, 'utf8') > 65_536)
        throw new Error('Worker conclusion is empty or exceeds 64 KiB');
      send(response, 200, { runId: run.id, stage: run.stage, content: safeText(content, 65_536) }); return true;
    }
    const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(path);
    if (request.method === 'DELETE' && taskMatch) {
      const deleted = deleteTask(store, coordinator.submitInput, decodeURIComponent(taskMatch[1]!), options.actorId);
      send(response, deleted ? 200 : 404, deleted ? { ok: true } : { error: 'Task not found' }); return true;
    }
    if (request.method === 'GET' && taskMatch) {
      const id = decodeURIComponent(taskMatch[1]!);
      const task = safeTask(store, id);
      if (!task) { send(response, 404, { error: 'Task not found' }); return true; }
      const rawRuns = store.db.prepare('SELECT payload_json FROM run WHERE task_id=? ORDER BY created_at,id').all(id)
        .map(row => JSON.parse(String(row.payload_json)) as Record<string, unknown>);
      const failureReasons = new Map<string, string>();
      for (const row of store.db.prepare(`SELECT payload_json FROM task_record WHERE task_id=? AND kind='agent_report'
        AND json_extract(payload_json,'$.status')='failed' ORDER BY at,id`).all(id)) {
        const record = JSON.parse(String(row.payload_json)) as { runId?: unknown; summary?: unknown };
        if (typeof record.runId === 'string' && typeof record.summary === 'string' && record.summary)
          failureReasons.set(record.runId, safeText(record.summary));
      }
      const records = store.db.prepare('SELECT payload_json FROM task_record WHERE task_id=? ORDER BY at,id').all(id)
        .map(row => safeRecord(JSON.parse(String(row.payload_json)), options.evidenceRoot ?? '', store));
      const runs = rawRuns.map(run => {
        let reason = failureReasons.get(String(run.id));
        if (reason === 'Fixed-SHA verification lacks passing command evidence') {
          const failed = records.find(record => record.kind === 'check' && record.runId === run.id &&
            record.result !== 'passed');
          if (failed) reason = `Fixed-SHA check ${failed.command} ${failed.result} ` +
            `(exit ${failed.exitCode ?? 'unknown'}); inspect its check log`;
        }
        const hasConclusion = Boolean(options.readWorkerConclusion &&
          ['investigate', 'develop'].includes(String(run.stage)) && run.status === 'succeeded' && run.sessionId && run.resultRef);
        return { ...safeRun(run), reason, ...(hasConclusion ? { hasConclusion: true } : {}) };
      });
      const events = store.db.prepare('SELECT DISTINCT event_id FROM task_record WHERE task_id=? AND event_id IS NOT NULL UNION SELECT origin_event_id FROM task WHERE id=? AND origin_event_id IS NOT NULL')
        .all(id, id).map(row => safeEvent(store, String(row.event_id ?? row.origin_event_id), options.sourceRepoKeys));
      const stop = store.latestStopCommand(id);
      const deliveryWork = store.latestDeliveryWork(id);
      const merge = store.latestDeliveryWork(id, 'merge');
      const ciWork = store.latestDeliveryWork(id, 'ci');
      const mergeIntent = merge?.result === 'manual_ready' ? store.latestDeliveryEffect(id, 'merge')?.request : undefined;
      const mergeWork = merge && { ...merge, changeId: mergeIntent?.changeId, targetSha: mergeIntent?.targetSha };
      const openPrSource = store.openPrSource(id);
      send(response, 200, { task, runs, records, events, deliveryWork, mergeWork, ciWork,
        openPrSource, manualPrApprovalAvailable: store.canPrepareManualPr(id),
        ciStatus: readCiStatus(store, task), stopCommand: stop && {
        id: stop.id, kind: stop.command.kind, status: stop.status, reason: stop.reason, version: stop.version } }); return true;
    }
    const eventMatch = /^\/api\/events\/([^/]+)$/.exec(path);
    if (request.method === 'GET' && eventMatch) {
      const event = safeEvent(store, decodeURIComponent(eventMatch[1]!), options.sourceRepoKeys);
      send(response, event ? 200 : 404, event ? { ...event,
        investigationApprovalRequired: options.investigationApprovalSources?.has(event.sourceId) ?? false,
      } : { error: 'Event not found' }); return true;
    }
    const reviewMatch = /^\/api\/tasks\/([^/]+)\/content-reviews$/.exec(path);
    if (request.method === 'POST' && reviewMatch) {
      const taskId = decodeURIComponent(reviewMatch[1]!);
      const input = contentReviewRequest.parse(await readBody(request, 16_384));
      const duplicate = publishContentReview(coordinator.submitInput, { ...input, taskId, actor: { kind: 'human', id: options.actorId } });
      send(response, 200, { ok: true, duplicate }); return true;
    }
    const routeMatch = /^\/api\/events\/([^/]+)\/routes$/.exec(path);
    if (request.method === 'POST' && routeMatch) {
      const eventId = decodeURIComponent(routeMatch[1]!);
      const value = routeReviewDecision.parse({ ...(await readBody(request, 65_536) as Record<string, unknown>),
        eventId, actor: { kind: 'human', id: options.actorId }, at: new Date().toISOString() });
      await coordinator.onSignal({ kind: 'human_response', response: { kind: 'route_decision', value } });
      const event = safeEvent(store, eventId, options.sourceRepoKeys);
      send(response, 200, { ok: true, event, taskId: event?.taskId });
      return true;
    }
    if (request.method === 'POST' && path === '/api/events/ignore') {
      const input = z.object({ eventIds: z.array(id).min(1).max(100),
        reason: z.string().trim().min(1).max(500), batchKey: id }).strict()
        .parse(await readBody(request, 65_536));
      const at = new Date().toISOString();
      const actor = { kind: 'human' as const, id: options.actorId };
      const ignored: string[] = [];
      const failed: { eventId: string; error: string }[] = [];
      for (const eventId of [...new Set(input.eventIds)]) {
        try {
          await coordinator.onSignal({ kind: 'human_response', response: { kind: 'route_decision',
            value: { choice: 'ignored', eventId, actor, at, reason: input.reason,
              idempotencyKey: `${input.batchKey}:${eventId}` } } });
          ignored.push(eventId);
        } catch (error) {
          failed.push({ eventId, error: error instanceof Error ? error.message : 'Ignore failed' });
        }
      }
      send(response, 200, { ok: failed.length === 0, ignored, failed }); return true;
    }
    const imageMatch = /^\/api\/events\/([^/]+)\/images\/([^/]+)$/.exec(path);
    if (request.method === 'GET' && imageMatch) {
      const event = store.get(decodeURIComponent(imageMatch[1]!));
      const ref = event?.attachments.find(item => item.id === decodeURIComponent(imageMatch[2]!));
      const reader = event && options.attachmentReaders[event.sourceId];
      if (!event || !ref || !reader || ref.kind !== 'image')
        throw new Error('Image unavailable');
      const stream = await reader.open(event.sourceId, ref);
      const parts: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of stream) { size += chunk.byteLength; if (size > 10 * 1024 * 1024) throw new Error('Image too large'); parts.push(chunk); }
      const bytes = Buffer.concat(parts);
      const mimeType = detectImageType(bytes);
      if (!mimeType) throw new Error('Image format unsupported');
      response.writeHead(200, { 'content-type': mimeType,
        'content-security-policy': "default-src 'none'; sandbox", 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
      response.end(bytes); return true;
    }
    const feedbackMatch = /^\/api\/tasks\/([^/]+)\/reopen$/.exec(path);
    if (request.method === 'POST' && (path === '/api/events' || feedbackMatch)) {
      const rawInput = await readBody(request);
      const feedbackInput = feedbackMatch ? submit.extend({ expectedVersion: z.number().int().positive() }).parse(rawInput) : undefined;
      const input = feedbackInput ?? submit.parse(rawInput);
      const skills = [...new Set(input.skills)];
      if (skills.length) {
        const available = await options.qoderSkills?.() ?? [];
        if (skills.some(name => !available.some(skill => skill.name === name && skill.available)))
          throw new Error('Selected Qoder Skill is unavailable');
      }
      const feedbackTask = feedbackMatch ? store.getTask(decodeURIComponent(feedbackMatch[1]!)) : undefined;
      if (feedbackMatch && !feedbackTask) { send(response, 404, { error: 'Task not found' }); return true; }
      if (feedbackTask && input.repoKey !== feedbackTask.repoKey) throw new Error('Feedback repository must match the original Task');
      const group = input.projectKey ? options.projectGroups?.[input.projectKey] : undefined;
      if (input.projectKey && !group) throw new Error('Project group is not authorized');
      const repoKey = input.repoKey ?? (group?.repoKeys.length === 1 ? group.repoKeys[0]
        : input.projectKey ? options.selectRepositoryByGroup?.[input.projectKey]?.(input.body.split('\n')[0]!, input.body)?.repoKey : undefined);
      if (!repoKey || !options.repoKeys.includes(repoKey) || (group && !group.repoKeys.includes(repoKey)))
        throw new Error('Select a repository in the project group');
      const sourceId = `manual:${repoKey}`;
      const directory = protectedDirectory(resolve(options.imageDirectory));
      const created: string[] = [];
      try {
        const images = input.images.map(image => ({ bytes: imageBytes(image.data, image.mimeType), mimeType: image.mimeType }));
        const digest = createHash('sha256').update(JSON.stringify([...(feedbackTask ? [feedbackTask.id] : []), repoKey, input.body, ...(skills.length ? [skills] : []),
          images.map(image => [image.mimeType, createHash('sha256').update(image.bytes).digest('hex')])])).digest('hex');
        const attachments = images.map(image => {
          const bytes = image.bytes;
          const id = randomUUID();
          const path = resolve(directory, id);
          writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
          created.push(path);
          return { id, kind: 'image' as const, sourceRef: `manual/${id}`, mimeType: image.mimeType };
        });
        if (feedbackTask && feedbackInput) {
          const result = submitTaskFeedback(coordinator.submitInput, { taskId: feedbackTask.id,
            expectedVersion: feedbackInput.expectedVersion,
            actorId: options.actorId, idempotencyKey: input.idempotencyKey,
            event: { sourceId, externalId: `${options.actorId}:${input.idempotencyKey}`, revision: '1',
              kind: 'manual_task_feedback', title: input.body.split('\n')[0]!.slice(0, 200), body: input.body,
              repoKey, attachments, metaData: { contentDigest: digest, ...(skills.length ? { skills } : {}) } } });
          if (result.duplicate) for (const path of created) rmSync(path, { force: true });
          send(response, 200, { ...result, status: 'done' }); return true;
        }
        const result = await createEventIngress(store, { [sourceId]: ['contentDigest', 'skills'] }).accept({ sourceId,
          externalId: `${options.actorId}:${input.idempotencyKey}`, revision: '1', kind: 'manual_task',
          title: input.body.split('\n')[0]!.slice(0, 200), body: input.body, repoKey,
          attachments, metaData: { contentDigest: digest, ...(skills.length ? { skills } : {}) } });
        if (result.duplicate && store.get(result.eventId)?.metaData.contentDigest !== digest)
          throw new Error('Idempotency key belongs to another submission');
        if (result.duplicate) for (const path of created) rmSync(path, { force: true });
        const event = store.get(result.eventId)!;
        send(response, 202, { eventId: result.eventId, duplicate: result.duplicate, status: event.status,
          taskId: linkedTaskId(store, result.eventId) });
      } catch (error) { for (const path of created) rmSync(path, { force: true }); throw error; }
      return true;
    }
    const actionMatch = /^\/api\/tasks\/([^/]+)\/(answers|approvals)$/.exec(path);
    if (request.method === 'POST' && actionMatch) {
      const taskId = decodeURIComponent(actionMatch[1]!);
      const input = decision.parse(await readBody(request, 65_536));
      const actor = { kind: 'human' as const, id: options.actorId };
      const key = typeof input.value.idempotencyKey === 'string' ? input.value.idempotencyKey : undefined;
      if (key) {
        const prior = store.db.prepare('SELECT id FROM task_record WHERE kind=? AND idempotency_key=?')
          .get(actionMatch[2] === 'answers' ? 'answer' : 'approval', key);
        const record = prior ? store.getRecord(String(prior.id)) : undefined;
        if (record && record.taskId === taskId && 'actor' in record && record.actor.id === actor.id &&
            (record.kind === 'answer' && record.questionId === input.value.questionId && record.content === input.value.content ||
             record.kind === 'approval' && record.requestId === input.value.requestId && record.decision === input.value.decision &&
              record.changeTitle === approvalDecision.shape.changeTitle.parse(input.value.changeTitle))) {
          send(response, 200, { ok: true, duplicate: true, task: safeTask(store, taskId) }); return true;
        }
        if (record) throw new Error('Idempotency key belongs to another decision');
      }
      checkVersion(store, taskId, input.expectedVersion);
        if (actionMatch[2] === 'answers') await coordinator.onSignal({ kind: 'human_response', taskId,
          response: { kind: 'answer', value: answer.parse({ ...input.value, actor }) } });
        else await coordinator.onSignal({ kind: 'human_response', taskId,
          response: { kind: 'approval_decision', value: approvalDecision.parse({ ...input.value, actor, at: new Date().toISOString() }) } });
      send(response, 200, { ok: true, task: safeTask(store, taskId) }); return true;
    }
    const openChangeMatch = /^\/api\/tasks\/([^/]+)\/open-change\/prepare$/.exec(path);
    if (request.method === 'POST' && openChangeMatch) {
      if (!options.requestDelivery)
        throw new Error('Code-host action is unavailable');
      const taskId = decodeURIComponent(openChangeMatch[1]!);
      const input = z.object({ expectedVersion: z.number().int().positive() }).strict()
        .parse(await readBody(request, 65_536));
      const requestId = options.requestDelivery(taskId, input.expectedVersion, 'prepare', options.actorId);
      send(response, 202, { kind: 'queued', requestId }); return true;
    }
    const openResolveMatch = /^\/api\/tasks\/([^/]+)\/open-change\/abandon$/.exec(path);
    if (request.method === 'POST' && openResolveMatch) {
      const taskId = decodeURIComponent(openResolveMatch[1]!);
      const input = resolveOpenRequest.parse(await readBody(request, 65_536));
      submitDeliveryCommand(coordinator.submitInput, { ...input, kind: 'open_abandon', taskId,
        actorId: options.actorId, at: new Date().toISOString() });
      send(response, 200, { effectId: input.effectId, status: 'abandoned', task: safeTask(store, taskId) }); return true;
    }
    const openExecuteMatch = /^\/api\/tasks\/([^/]+)\/open-change\/(execute|reconcile)$/.exec(path);
    if (request.method === 'POST' && openExecuteMatch) {
      const operation = openExecuteMatch[2] === 'execute' ? 'open' : 'open_reconcile';
      if (!options.requestDelivery)
        throw new Error('Code-host action is unavailable');
      const taskId = decodeURIComponent(openExecuteMatch[1]!);
      if (operation === 'open' && !options.writableRepoKeys?.includes(store.getTask(taskId)?.repoKey ?? ''))
        throw new Error('External code-host writes are not available for this repository');
      const input = z.object({ expectedVersion: z.number().int().positive() }).strict()
        .parse(await readBody(request, 65_536));
      const requestId = options.requestDelivery(taskId, input.expectedVersion, operation, options.actorId);
      send(response, 202, { kind: 'queued', requestId }); return true;
    }
    const hostStatusMatch = /^\/api\/tasks\/([^/]+)\/code-host\/status$/.exec(path);
    if (request.method === 'GET' && hostStatusMatch) {
      const task = safeTask(store, decodeURIComponent(hostStatusMatch[1]!));
      if (!task) { send(response, 404, { error: 'Task not found' }); return true; }
      const status = readCiStatus(store, task) ?? { state: 'unknown', ready: false, observedAt: null };
      send(response, 200, { ...status, task }); return true;
    }
    const hostRefreshMatch = /^\/api\/tasks\/([^/]+)\/code-host\/refresh$/.exec(path);
    if (request.method === 'POST' && hostRefreshMatch) {
      if (!options.requestDelivery)
        throw new Error('Code-host refresh is unavailable');
      const taskId = decodeURIComponent(hostRefreshMatch[1]!);
      const input = z.object({ expectedVersion: z.number().int().positive() }).strict()
        .parse(await readBody(request, 65_536));
      const requestId = options.requestDelivery(taskId, input.expectedVersion, 'ci_refresh', options.actorId);
      send(response, 202, { kind: 'queued', requestId }); return true;
    }
    const mergePrepareMatch = /^\/api\/tasks\/([^/]+)\/merge\/prepare$/.exec(path);
    if (request.method === 'POST' && mergePrepareMatch) {
      if (!options.requestDelivery)
        throw new Error('Merge preflight is unavailable');
      const taskId = decodeURIComponent(mergePrepareMatch[1]!);
      const input = z.object({ expectedVersion: z.number().int().positive() }).strict()
        .parse(await readBody(request, 65_536));
      const requestId = options.requestDelivery(taskId, input.expectedVersion, 'merge_prepare', options.actorId);
      send(response, 202, { kind: 'queued', requestId }); return true;
    }
    const mergeReceiptMatch = /^\/api\/tasks\/([^/]+)\/merge\/observe$/.exec(path);
    if (request.method === 'POST' && mergeReceiptMatch) {
      if (!options.requestDelivery)
        throw new Error('Merge receipt observation is unavailable');
      const taskId = decodeURIComponent(mergeReceiptMatch[1]!);
      const input = z.object({ expectedVersion: z.number().int().positive() }).strict()
        .parse(await readBody(request, 65_536));
      const requestId = options.requestDelivery(taskId, input.expectedVersion, 'merge_observe', options.actorId);
      send(response, 202, { kind: 'queued', requestId }); return true;
    }
    const commandMatch = /^\/api\/tasks\/([^/]+)\/commands$/.exec(path);
    if (request.method === 'POST' && commandMatch) {
      const input = taskCommand.parse({ ...(await readBody(request, 65_536) as Record<string, unknown>),
        taskId: decodeURIComponent(commandMatch[1]!) });
      if (input.kind === 'takeover') { send(response, 410, { error: 'Human takeover is no longer available' }); return true; }
      if (input.kind === 'split' || input.kind === 'takeover_result') throw new Error('Use the dedicated command endpoint');
      if (input.kind === 'pause' || input.kind === 'cancel' || input.kind === 'complete') {
        const message = submitStopCommand(store, { ...input, actorId: options.actorId });
        send(response, ['done', 'rejected', 'uncertain'].includes(message.status) ? 200 : 202,
          { commandId: message.id, status: message.status, version: message.version, reason: message.reason });
        return true;
      }
      const result = submitLocalTaskCommand(coordinator.submitInput, { ...input, actorId: options.actorId });
      send(response, 200, { ok: true, ...result }); return true;
    }
    const takeoverMatch = /^\/api\/tasks\/([^/]+)\/takeover-result$/.exec(path);
    if (request.method === 'POST' && takeoverMatch) {
      const input = taskCommand.parse({ ...(await readBody(request, 65_536) as Record<string, unknown>),
        kind: 'takeover_result', taskId: decodeURIComponent(takeoverMatch[1]!) });
      if (input.kind !== 'takeover_result') throw new Error('Invalid takeover command');
      const result = await completeTakeover(store, coordinator.submitInput, options.actorId, input, options.takeoverEvidence);
      send(response, 200, { ok: true, ...result }); return true;
    }
    const splitMatch = /^\/api\/tasks\/([^/]+)\/split$/.exec(path);
    if (request.method === 'POST' && splitMatch) {
      send(response, 410, { error: 'Task splitting is no longer available' }); return true;
    }
    send(response, 404, { error: 'Unknown endpoint' }); return true;
  } catch (error) {
    if (error instanceof z.ZodError) {
      send(response, 400, { error: error.issues
        .map(issue => `${issue.path.join('.') || 'value'}: ${issue.message}`).join('; ') });
      return true;
    }
    send(response, 409, { error: error instanceof Error ? error.message : 'Request rejected' });
    return true;
  }
}
