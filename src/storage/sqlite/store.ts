import type { NormalizedEvent } from '../../event/message.js';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { businessFacts, EventRevisionConflict } from '../../event/facts.js';
import { associationFor, normalizedSourceEvent, validateMetadataFields, type EventRepository, type MetadataFields, type NormalizedSourceEvent } from '../../event/model.js';
import { sourceEvent, sourceEventMessage, type SourceEvent } from '../../agent/kernel/source-event.js';
import { task, taskRecord, type Task, type TaskRecord } from '../../agent/task/model.js';
import { subscription, type Subscription } from '../../agent/task/model.js';
import { routeDecision } from '../../agent/router/model.js';
import { continuationReopenStates, transitionTask } from '../../agent/task/transition.js';
import { isBlockingReview } from '../../agent/task/workflow.js';
import { latestEligibleReview, openPrSource, canPrepareManualPr, prReviewSource, carriedPrVerificationChecks } from '../../agent/task/delivery-eligibility.js';
import type { TaskTransitionResult } from '../../agent/task/transition.js';
import type { z } from 'zod';
import type { actorRef } from '../../shared/model.js';
import type { TaskState } from '../../agent/task/model.js';
import { run, type Run } from '../../agent/worker/model.js';
import { schemaVersion, initialSchema } from './migrations/001.js';
import { migration2 } from './migrations/002.js';
import { migration3 } from './migrations/003.js';
import { migration4 } from './migrations/004.js';
import { migration5 } from './migrations/005.js';
import { migrateSourceRevisions } from './migrations/006.js';
import { migrateEventAssociations } from './migrations/007.js';
import { migration8 } from './migrations/008.js';
import { migration9 } from './migrations/009.js';
import { migration10 } from './migrations/010.js';
import { migration11 } from './migrations/011.js';
import { migration12 } from './migrations/012.js';
import { migration13 } from './migrations/013.js';
import { migration14 } from './migrations/014.js';
import { migration15 } from './migrations/015.js';
import { migratePrSubmissionStates } from './migrations/016.js';
import { workerOutputReceipt, type WorkerOutputReceipt } from '../../agent/worker/output-ingress.js';
import { stopWork, type StopWork } from '../../agent/kernel/stop-work.js';
import { inputEntry, type InputEntry } from '../../agent/kernel/input-inbox.js';
import { approvalRequest, answer } from '../../interaction/model.js';
import { validateApprovalRequest, type ApprovalPlan } from '../../authorization/human-approval.js';
import type { routeReviewDecision } from '../../interaction/model.js';
import type { RoutePlan } from '../../agent/kernel/task-loop.js';
import { linkedEventStage, taskIntakeTransitions } from '../../agent/kernel/task-lifecycle.js';
import { deliveryDispatch, deliveryFactKind, type DeliveryDispatch } from '../../agent/kernel/delivery-input.js';
import type { CandidateRow } from '../../agent/router/candidate-finder.js';
import type { DeliveryWork, DeliveryWorkResult } from '../../authorization/delivery-work.js';

type EffectRecord = Extract<TaskRecord, { kind: 'effect' }>;

export class SqliteStore implements EventRepository {
  readonly db: DatabaseSync;
  private transactionDepth = 0;
  constructor(path: string, private readonly allowedMetaDataFields: MetadataFields = {}) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA journal_mode=WAL');
      this.db.exec('PRAGMA foreign_keys=ON');
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
      if (version > schemaVersion) throw new Error(`Unsupported future database version ${version}`);
      if (version < schemaVersion) this.transaction(() => {
        if (version < 1) this.db.exec(initialSchema);
        if (version < 2) this.db.exec(migration2);
        if (version < 3) this.db.exec(migration3);
        if (version < 4) this.db.exec(migration4);
        if (version < 5) this.db.exec(migration5);
        if (version < 6) migrateSourceRevisions(this.db, id => this.get(id));
        if (version < 7) migrateEventAssociations(this.db, id => this.get(id));
        if (version < 8) this.db.exec(migration8);
        if (version < 9) this.db.exec(migration9);
        if (version < 10) this.db.exec(migration10);
        if (version < 11) this.db.exec(migration11);
        if (version < 12) this.db.exec(migration12);
        if (version < 13) this.db.exec(migration13);
        if (version < 14) this.db.exec(migration14);
        if (version < 15) this.db.exec(migration15);
        if (version < 16) migratePrSubmissionStates(this.db);
        this.db.exec(`PRAGMA user_version=${schemaVersion}`);
      });
    } catch (error) { this.db.close(); throw error; }
  }
  transaction<T>(action: () => T): T {
    const outer = this.transactionDepth === 0;
    const savepoint = `nested_${this.transactionDepth}`;
    this.db.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
    this.transactionDepth++;
    try {
      const value = action();
      this.db.exec(outer ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
      return value;
    } catch (error) {
      if (outer) this.db.exec('ROLLBACK');
      else this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
      throw error;
    } finally { this.transactionDepth--; }
  }
  accept(input: NormalizedSourceEvent): { eventId: string; duplicate: boolean } {
    const value = normalizedSourceEvent.parse(input);
    validateMetadataFields(value, this.allowedMetaDataFields);
    return this.transaction(() => {
      const source = this.db.prepare('SELECT enabled,kind FROM event_source WHERE id=?').get(value.sourceId);
      if (source?.enabled !== 1) throw new Error(`Source ${value.sourceId} is not registered or enabled`);
      const eventId = randomUUID();
      delete value.metaData.associationCycle;
      const association = associationFor(value);
      if (association) value.metaData.association = association;
      if (association?.continueTask && value.objectKey) {
        const previous = this.db.prepare(`SELECT id FROM source_event
          WHERE source_id=? AND external_id=? AND object_key=? AND json_extract(meta_data,'$.association.scope')=?
          ORDER BY rowid DESC LIMIT 1`).get(value.sourceId, value.externalId, value.objectKey, association.scope);
        const prior = previous ? this.get(String(previous.id)) : undefined;
        const cycle = prior && associationFor(prior)?.phase === association.phase && prior.associationCycleId;
        value.metaData.associationCycle = typeof cycle === 'string' ? cycle : eventId;
        value.revision = `${value.metaData.associationCycle}:${value.revision}`;
      }
      const existing = this.db.prepare('SELECT id FROM source_event WHERE source_id=? AND external_id=? AND revision=?')
        .get(value.sourceId, value.externalId, value.revision);
      if (existing) {
        const eventId = String(existing.id);
        const stored = this.get(eventId)!;
        if (!isDeepStrictEqual(businessFacts(stored, String(source.kind)), businessFacts(value, String(source.kind))))
          throw new EventRevisionConflict(eventId, value.sourceId, value.externalId, input.revision);
        // Manual retries remove their newly allocated files after accepting the duplicate.
        if (source.kind !== 'manual') {
          const attachments = JSON.stringify(value.attachments);
          this.db.prepare('UPDATE source_event SET attachments_json=? WHERE id=? AND attachments_json<>?')
            .run(attachments, eventId, attachments);
        }
        if (source.kind === 'devops-defect') this.coalesceUnroutedDevopsEvents(value.sourceId, value.externalId);
        return { eventId, duplicate: true };
      }
      this.db.prepare(`INSERT INTO source_event
        (id,source_id,external_id,revision,kind,title,body,thread_key,object_key,repo_key,url,occurred_at,attachments_json,meta_data,status,received_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(eventId, value.sourceId, value.externalId, value.revision,
        value.kind, value.title, value.body, value.threadKey ?? null, value.objectKey ?? null, value.repoKey ?? null,
        value.url ?? null, value.occurredAt ?? null, JSON.stringify(value.attachments), JSON.stringify(value.metaData),
        'pending', new Date().toISOString());
      if (source.kind === 'devops-defect') this.coalesceUnroutedDevopsEvents(value.sourceId, value.externalId);
      this.enqueueInput(sourceEventMessage.create({ eventId }, value.sourceId));
      return { eventId, duplicate: false };
    });
  }
  coalesceUnroutedDevopsEvents(sourceId?: string, externalId?: string): number {
    return this.transaction(() => {
      const rows = this.db.prepare(`SELECT e.id FROM source_event e JOIN event_source s ON s.id=e.source_id
        WHERE s.kind='devops-defect' AND e.status IN ('pending','routing','needs_human')
          AND (? IS NULL OR e.source_id=?) AND (? IS NULL OR e.external_id=?)
          AND json_extract(e.routing_data,'$.taskId') IS NULL
          AND NOT EXISTS (SELECT 1 FROM task t WHERE t.origin_event_id=e.id)
          AND NOT EXISTS (SELECT 1 FROM task_record r WHERE r.event_id=e.id AND r.kind='event_link')
        ORDER BY COALESCE(julianday(json_extract(e.meta_data,'$.gmtModified')),julianday(e.received_at)) DESC,
          e.received_at DESC,e.rowid DESC`).all(sourceId ?? null, sourceId ?? null, externalId ?? null, externalId ?? null);
      const latest = new Map<string, string>();
      let superseded = 0;
      for (const row of rows) {
        const event = this.get(String(row.id))!;
        const project = associationFor(event)?.scope ?? event.metaData.businessProjectId;
        if (project === undefined) continue;
        const key = JSON.stringify([event.sourceId, String(project), event.externalId]);
        const newer = latest.get(key);
        if (!newer) { latest.set(key, event.id); continue; }
        this.db.prepare("UPDATE source_event SET status='done',lease_until=NULL,routing_data=? WHERE id=?")
          .run(JSON.stringify({ ...event.routingData, kind: 'ignored', supersededBy: newer,
            reason: 'DevOps work item updated; route the latest snapshot' }), event.id);
        superseded++;
      }
      return superseded;
    });
  }
  get(id: string): SourceEvent | undefined {
    const row = this.db.prepare('SELECT * FROM source_event WHERE id=?').get(id);
    if (!row) return undefined;
    const metaData = JSON.parse(String(row.meta_data)) as Record<string, unknown>;
    return sourceEvent.parse({ id: row.id, sourceId: row.source_id, externalId: row.external_id, revision: row.revision,
      kind: row.kind, title: row.title, body: row.body, threadKey: row.thread_key ?? undefined,
      objectKey: row.object_key ?? undefined, repoKey: row.repo_key ?? undefined, url: row.url ?? undefined,
      occurredAt: row.occurred_at ?? undefined, attachments: JSON.parse(String(row.attachments_json)),
      metaData, association: associationFor({ metaData }), associationCycleId: metaData.associationCycle,
      status: row.status, receivedAt: row.received_at,
      leaseUntil: row.lease_until ?? undefined, routingData: row.routing_data ? JSON.parse(String(row.routing_data)) : undefined });
  }
  listPending(limit: number): SourceEvent[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Pending event limit must be 1..100');
    return this.db.prepare("SELECT id FROM source_event WHERE status='pending' ORDER BY received_at,id LIMIT ?")
      .all(limit).map(row => this.get(String(row.id))!);
  }
  claimEvent(at: string, leaseUntil: string, eventId?: string): SourceEvent | undefined {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT id FROM source_event WHERE (status='pending'
        OR (status='routing' AND lease_until<?)) AND (? IS NULL OR id=?) ORDER BY received_at,id LIMIT 1`)
        .get(at, eventId ?? null, eventId ?? null);
      if (!row) return undefined;
      this.db.prepare("UPDATE source_event SET status='routing',lease_until=? WHERE id=?")
        .run(leaseUntil, row.id);
      return this.get(String(row.id));
    });
  }
  subscriptionMatches(event: SourceEvent): Array<{ subscription: Subscription; task: Task }> {
    const keys: Array<[string, 'object' | 'thread']> = [];
    if (event.objectKey) keys.push([event.objectKey, 'object']);
    if (event.threadKey) keys.push([event.threadKey, 'thread']);
    return keys.flatMap(([key, kind]) => this.db.prepare(`SELECT s.*,t.payload_json FROM subscription s
      JOIN task t ON t.id=s.task_id WHERE s.source_id=? AND s.target_kind=? AND s.target_key=?`)
      .all(event.sourceId, kind, key).map(row => ({
        subscription: subscription.parse({ taskId: row.task_id, sourceId: row.source_id,
          targetKind: row.target_kind, targetKey: row.target_key, mode: row.mode }),
        task: task.parse(JSON.parse(String(row.payload_json))),
      }))).filter(match => !event.associationCycleId ||
        Boolean(this.db.prepare(`SELECT 1 FROM task_record r JOIN source_event e ON e.id=r.event_id
          WHERE r.task_id=? AND r.kind='event_link' AND json_extract(r.payload_json,'$.mode')='handle'
          AND e.source_id=? AND e.external_id=? AND e.object_key=?
          AND json_extract(e.meta_data,'$.association.scope')=? LIMIT 1`)
          .get(match.task.id, event.sourceId, event.externalId, event.objectKey ?? '', associationFor(event)?.scope ?? '')));
  }
  candidateRows(repoKey: string, excludedTaskId: string, limit: number): CandidateRow[] {
    return this.db.prepare(`SELECT t.id,substr(t.title,1,2049) AS title,
      e.id AS eventId,substr(e.title,1,2049) AS eventTitle,substr(e.body,1,2049) AS eventBody,
      length(t.title) AS titleLength,length(t.scope) AS scopeLength,
      length(e.title) AS eventTitleLength,length(e.body) AS eventBodyLength FROM task t
      LEFT JOIN source_event e ON e.id IN (SELECT t.origin_event_id UNION
        SELECT r.event_id FROM task_record r WHERE r.task_id=t.id
        AND r.kind='event_link' AND json_extract(r.payload_json,'$.mode')='handle')
      WHERE t.repo_key=? AND t.id<>? ORDER BY t.updated_at DESC,t.id,e.rowid DESC LIMIT ?`)
      .all(repoKey, excludedTaskId, limit) as CandidateRow[];
  }
  hasBusyRun(taskId: string, iteration: number): boolean {
    return this.db.prepare("SELECT 1 FROM run WHERE task_id=? AND iteration=? AND status IN ('queued','running','waiting_human') LIMIT 1")
      .get(taskId, iteration) !== undefined;
  }
  hasActiveRun(taskId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM run WHERE task_id=? AND
      (status IN ('queued','running','waiting_human') OR
       (status='paused' AND json_extract(payload_json,'$.processTerminationUnconfirmed')=1)) LIMIT 1`)
      .get(taskId) !== undefined;
  }
  hasOpenHumanRequest(taskId: string): boolean {
    return this.db.prepare("SELECT 1 FROM task_record WHERE task_id=? AND kind IN ('question','approval_request') AND status='open' LIMIT 1")
      .get(taskId) !== undefined;
  }
  functionalReviewReady(taskId: string, runId: string, iteration: number, sha: string): boolean {
    const run = this.getRun(runId);
    const latest = this.db.prepare('SELECT id FROM run WHERE task_id=? ORDER BY created_at DESC,id DESC LIMIT 1').get(taskId);
    if (run && run.iteration < iteration)
      return run.commitSha === sha && this.getTask(taskId)?.iteration === iteration &&
        this.prReviewSource(taskId)?.id === runId;
    return run?.taskId === taskId && run.iteration === iteration && run.stage === 'functional_verify' &&
      (['paused', 'failed'].includes(run.status) || (run.status === 'succeeded' && Boolean(this.db.prepare(`
        SELECT 1 FROM task_record WHERE run_id=? AND kind='functional_verification' AND subject_sha=?
        AND json_extract(payload_json,'$.verdict') IN ('unverifiable','fail') LIMIT 1`).get(runId, sha)))) &&
      !run.processTerminationUnconfirmed &&
      run.commitSha === sha && latest?.id === runId && Boolean(this.db.prepare(`SELECT 1 FROM run
        WHERE task_id=? AND iteration=? AND stage='verify' AND status='succeeded' AND commit_sha=? LIMIT 1`)
        .get(taskId, iteration, sha));
  }
  commitRoute(eventId: string, plan: RoutePlan, at: string): string | undefined {
    const decision = routeDecision.parse(plan.decision);
    return this.transaction(() => {
      const event = this.get(eventId);
      if (!event || event.status !== 'routing') throw new Error(`Event ${eventId} is not claimed for routing`);
      if (decision.kind === 'needs_human') {
        this.db.prepare("UPDATE source_event SET status='needs_human',lease_until=NULL,routing_data=? WHERE id=?")
          .run(JSON.stringify(decision), eventId);
        return undefined;
      }
      if (decision.kind === 'ignored') {
        this.db.prepare("UPDATE source_event SET status='done',lease_until=NULL,routing_data=? WHERE id=?")
          .run(JSON.stringify(decision), eventId);
        return undefined;
      }
      let taskId: string;
      if (decision.kind === 'new_task') {
        if (decision.mandate.sourceEventId !== eventId || decision.mandate.repoKey !== decision.repoKey ||
            (decision.mandate.authority.kind !== 'trusted_rule' &&
              decision.mandate.authority.kind !== 'auto_pr')) throw new Error('Invalid intake Mandate');
        const expectedSteps = taskIntakeTransitions(Boolean(plan.investigationApproval));
        if (!plan.task || plan.taskId !== plan.task.id ||
            plan.task.repoKey !== decision.repoKey || plan.task.mandate.sourceEventId !== eventId ||
            plan.task.parentTaskId !== decision.parentTaskId ||
            JSON.stringify(plan.task.mandate) !== JSON.stringify(decision.mandate) ||
            plan.task.state !== 'new' || plan.task.iteration !== 1 || plan.task.title !== event.title ||
            plan.transitions?.length !== expectedSteps.length ||
            expectedSteps.some(({ state, reason }, index) =>
              plan.transitions?.[index]?.state !== state || plan.transitions?.[index]?.reason !== reason) ||
            (plan.investigationApproval ? Boolean(plan.run) : !plan.run || plan.run.taskId !== plan.task.id ||
              plan.run.stage !== 'investigate' || plan.run.iteration !== plan.task.iteration || plan.run.status !== 'queued' ||
              plan.run.requestKey !== `${plan.task.id}:1:investigate:${eventId}`))
          throw new Error('Invalid new Task route plan');
        if (decision.parentTaskId) {
          const related = this.getTask(decision.parentTaskId);
          if (!related || related.repoKey !== decision.repoKey) throw new Error('Related Task repository mismatch');
        }
        taskId = plan.task.id;
        const existingOrigin = this.db.prepare('SELECT id FROM task WHERE origin_event_id=?').get(eventId);
        if (decision.mandate.authority.kind === 'auto_pr' &&
            (existingOrigin || event.repoKey !== decision.repoKey || decision.mandate.goal !== event.title))
          throw new Error('Automatic Mandate does not match the claimed intake event');
        const initial: Task = { ...plan.task, originEventId: existingOrigin ? undefined : eventId };
        this.insertTask(initial);
        if (plan.policyDecision) {
          if (plan.policyDecision.taskId !== taskId || plan.policyDecision.kind !== 'policy_decision')
            throw new Error('Policy decision does not belong to the intake Task');
          this.saveRecord(plan.policyDecision);
        }
        for (const item of plan.transitions!) this.saveTransition(taskId, item.state, item.reason,
          at, randomUUID(),
          { kind: 'system', id: 'router' }, 'source_accepted');
        for (const item of plan.subscriptions ?? []) {
          if (item.taskId !== taskId || item.sourceId !== event.sourceId || item.mode !== 'handle' ||
              (item.targetKind === 'object' ? item.targetKey !== event.objectKey : item.targetKey !== event.threadKey))
            throw new Error('Invalid route subscription');
          this.saveSubscription(item);
        }
        if (plan.investigationApproval) {
          if (plan.investigationApproval.kind !== 'investigation' ||
              plan.investigationApproval.taskId !== taskId || plan.investigationApproval.eventId !== eventId)
            throw new Error('Investigation approval does not belong to this route');
          this.saveApprovalRequest(plan.investigationApproval);
        } else if (plan.run) this.saveRun(plan.run);
      } else {
        const owner = this.getTask(decision.taskId);
        if (!owner) throw new Error('Route owner task was not found');
        if (!owner.mandate.allowedActions.includes('investigate'))
          throw new Error('Route owner task does not allow investigation');
        if (event.repoKey && owner.repoKey !== event.repoKey)
          throw new Error('Route owner task belongs to another repository');
        if (plan.continuation) {
          const { policyVersion, reopen } = plan.continuation;
          const shouldReopen = event.associationCycleId === event.id && continuationReopenStates.has(owner.state);
          const owners = new Set(this.subscriptionMatches(event)
            .filter(match => match.subscription.mode === 'handle').map(match => match.task.id));
          if (!event.associationCycleId || owners.size !== 1 ||
              !owners.has(owner.id) || owner.state === 'cancelled' ||
              owner.mandate.policyVersion !== policyVersion)
            throw new Error('Continuation event owner or policy changed');
          if (shouldReopen !== Boolean(reopen)) throw new Error('Continuation reopen plan is stale');
          if (reopen) {
            if (this.hasActiveRun(owner.id) || this.hasOpenHumanRequest(owner.id))
              throw new Error('Continuation event cannot reopen a busy Task');
            const { previous, next, run } = reopen;
            if (JSON.stringify(previous) !== JSON.stringify(owner) || next.id !== owner.id || next.repoKey !== owner.repoKey ||
                next.iteration !== owner.iteration + 1 || next.state !== 'queued' || next.baseRef !== undefined ||
                next.mandate.sourceEventId !== eventId || next.mandate.policyVersion !== policyVersion ||
                next.mandate.authority.kind !== 'trusted_rule' || next.mandate.allowedActions.join(',') !== 'investigate' ||
                run.taskId !== next.id || run.iteration !== next.iteration || run.stage !== 'investigate' ||
                run.status !== 'queued' || run.requestKey !== `${owner.id}:${next.iteration}:investigate:${eventId}`)
              throw new Error('Invalid continuation reopen plan');
            const changed = this.db.prepare(`UPDATE task SET state=?,iteration=?,mandate=?,base_ref=NULL,updated_at=?,payload_json=?
              WHERE id=? AND state=? AND iteration=? AND updated_at=?`)
              .run(next.state, next.iteration, JSON.stringify(next.mandate), at, JSON.stringify(task.parse(next)),
                owner.id, owner.state, owner.iteration, owner.updatedAt);
            if (changed.changes !== 1) throw new Error('Task changed before reopening from source feedback');
            this.saveRecord({ id: randomUUID(), taskId: owner.id, kind: 'state_change', eventId: event.id, from: owner.state,
              to: 'queued', reason: '来源反馈重新启动调查', lifecycleAction: 'source_continued',
              actor: { kind: 'system', id: event.sourceId }, at });
            this.saveRun(run);
          }
        } else if (['released', 'closed', 'cancelled'].includes(owner.state))
          throw new Error('Route owner task is closed or cancelled');
        if (plan.taskId !== owner.id || plan.task) throw new Error('Route plan owner changed');
        taskId = owner.id;
      }
      this.saveRecord({ id: randomUUID(), taskId, eventId, kind: 'event_link', mode: 'handle', status: 'pending', at });
      if (decision.kind === 'existing_task') {
        const owner = this.getTask(taskId)!;
        if (plan.run) {
          const stage = linkedEventStage(owner, this.hasBusyRun(owner.id, owner.iteration));
          if (plan.run.stage !== stage || plan.run.taskId !== owner.id ||
              plan.run.iteration !== owner.iteration || plan.run.status !== 'queued' ||
              plan.run.requestKey !== `${owner.id}:${owner.iteration}:${plan.run.stage}:${eventId}`)
            throw new Error('Route wake plan is stale');
          this.saveRun(plan.run);
        }
      }
      for (const contextId of decision.contextTaskIds) {
        if (contextId === taskId) continue;
        const context = this.getTask(contextId);
        if (!context || context.repoKey !== (decision.kind === 'new_task' ? decision.repoKey : this.getTask(taskId)!.repoKey))
          throw new Error('Invalid context task');
        this.saveRecord({ id: randomUUID(), taskId: contextId, eventId, kind: 'event_link', mode: 'context', status: 'recorded', at });
      }
      this.db.prepare("UPDATE source_event SET status='done',lease_until=NULL,routing_data=? WHERE id=?")
        .run(JSON.stringify(decision), eventId);
      return taskId;
    });
  }
  saveSubscription(input: Subscription): void {
    const value = subscription.parse(input);
    this.db.prepare(`INSERT OR IGNORE INTO subscription(task_id,source_id,target_kind,target_key,mode)
      VALUES (?,?,?,?,?)`).run(value.taskId, value.sourceId, value.targetKind, value.targetKey, value.mode);
  }
  claimHumanRoute(eventId: string): void {
    const changed = this.db.prepare("UPDATE source_event SET status='routing',lease_until=? WHERE id=? AND status='needs_human'")
      .run(new Date(Date.now() + 60_000).toISOString(), eventId);
    if (changed.changes !== 1) throw new Error('Route review is no longer open');
  }
  auditHumanRoute(eventId: string, decision: ReturnType<typeof routeDecision.parse>,
    value: z.infer<typeof routeReviewDecision>, taskId: string | undefined): void {
    if (decision.kind === 'existing_task') {
      const event = this.get(eventId)!;
      if (event.objectKey) this.db.prepare(`INSERT INTO subscription(task_id,source_id,target_kind,target_key,mode)
        VALUES (?,?,'object',?,'handle') ON CONFLICT(task_id,source_id,target_kind,target_key)
        DO UPDATE SET mode='handle'`).run(decision.taskId, event.sourceId, event.objectKey);
    }
    this.db.prepare('UPDATE source_event SET routing_data=? WHERE id=?')
      .run(JSON.stringify({ decision, humanDecision: value, taskId }), eventId);
  }
  registerSource(id: string, kind: string, configRef: string, enabled: boolean): void {
    if (![id, kind, configRef].every(value => typeof value === 'string' && value.trim())) throw new Error('Invalid source registration');
    this.db.prepare(`INSERT INTO event_source(id,kind,config_ref,enabled) VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,config_ref=excluded.config_ref,enabled=excluded.enabled`)
      .run(id, kind, configRef, enabled ? 1 : 0);
  }
  saveTask(input: Task): void {
    if (input.mandate.authority.kind !== 'trusted_rule')
      throw new Error('Task Mandate requires a verified authorization service or intake route');
    this.insertTask(input);
  }
  private insertTask(input: Task): void {
    const value = task.parse(input);
    this.db.prepare(`INSERT INTO task
      (id,origin_event_id,repo_key,title,scope,mandate,state,iteration,priority,owner,base_ref,parent_task_id,created_at,updated_at,payload_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(value.id, value.originEventId ?? null, value.repoKey, value.title,
      value.scope, JSON.stringify(value.mandate), value.state, value.iteration, value.priority, value.owner ?? null,
      value.baseRef ?? null, value.parentTaskId ?? null, value.createdAt, value.updatedAt, JSON.stringify(value));
  }
  getTask(id: string): Task | undefined {
    const row = this.db.prepare('SELECT payload_json FROM task WHERE id=?').get(id);
    return row ? task.parse(JSON.parse(String(row.payload_json))) : undefined;
  }
  taskVersion(id: string): number | undefined {
    const row = this.db.prepare('SELECT version FROM task WHERE id=?').get(id);
    return row ? Number(row.version) : undefined;
  }
  taskCommandReceipt(key: string) {
    const row = this.db.prepare('SELECT * FROM dashboard_command WHERE idempotency_key=?').get(key);
    return row && { taskId: String(row.task_id), actorId: String(row.actor_id), kind: String(row.kind),
      reason: String(row.reason), version: Number(row.task_version) };
  }
  enqueueStopWork(message: StopWork): void {
    const value = stopWork.parse(message);
    this.db.prepare('INSERT INTO task_stop_work(id,task_id,idempotency_key,status,payload_json) VALUES (?,?,?,?,?)')
      .run(value.id, value.command.taskId, value.command.idempotencyKey, value.status, JSON.stringify(value));
  }
  stopWorkByKey(key: string): StopWork | undefined {
    const row = this.db.prepare('SELECT payload_json FROM task_stop_work WHERE idempotency_key=?').get(key);
    return row ? stopWork.parse(JSON.parse(String(row.payload_json))) : undefined;
  }
  getStopWork(id: string): StopWork | undefined {
    const row = this.db.prepare('SELECT payload_json FROM task_stop_work WHERE id=?').get(id);
    return row ? stopWork.parse(JSON.parse(String(row.payload_json))) : undefined;
  }
  interruptedStopIds(): string[] {
    return this.db.prepare("SELECT id FROM task_stop_work WHERE status='stopping' ORDER BY rowid")
      .all().map(row => String(row.id));
  }
  latestStopCommand(taskId: string): StopWork | undefined {
    const row = this.db.prepare('SELECT payload_json FROM task_stop_work WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(taskId);
    return row ? stopWork.parse(JSON.parse(String(row.payload_json))) : undefined;
  }
  nextStopWork(statuses: readonly StopWork['status'][], excludedTaskIds: readonly string[] = []): StopWork | undefined {
    const row = this.db.prepare(`SELECT payload_json FROM task_stop_work WHERE status IN (${statuses.map(() => '?').join(',')})
      AND task_id NOT IN (SELECT value FROM json_each(?)) ORDER BY rowid LIMIT 1`).get(...statuses, JSON.stringify(excludedTaskIds));
    return row ? stopWork.parse(JSON.parse(String(row.payload_json))) : undefined;
  }
  replaceStopWork(message: StopWork, expected: StopWork['status']): void {
    const value = stopWork.parse(message);
    if (this.db.prepare('UPDATE task_stop_work SET status=?,payload_json=? WHERE id=? AND status=?')
      .run(value.status, JSON.stringify(value), value.id, expected).changes !== 1)
      throw new Error('Task stop work state changed');
  }
  hasInFlightStop(taskId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM task_stop_work WHERE task_id=? AND
      status IN ('pending','stop_requested','stopping','stop_confirmed','stop_unconfirmed') LIMIT 1`).get(taskId));
  }
  getWorkerOutput(id: string): WorkerOutputReceipt | undefined {
    const row = this.db.prepare('SELECT payload_json FROM worker_output WHERE id=?').get(id);
    return row ? workerOutputReceipt.parse(JSON.parse(String(row.payload_json))) : undefined;
  }
  saveWorkerOutput(receipt: WorkerOutputReceipt): void {
    const value = workerOutputReceipt.parse(receipt);
    this.transaction(() => {
      const previous = this.getWorkerOutput(value.id);
      if (previous) {
        if (previous.rawDigest !== value.rawDigest || previous.resultRef !== value.resultRef)
          throw new Error('Worker final output conflicts with its previously recorded result');
        return;
      }
      this.db.prepare('INSERT INTO worker_output(id,run_id,payload_json) VALUES (?,?,?)')
        .run(value.id, value.runId, JSON.stringify(value));
    });
  }
  enqueueInput(event: NormalizedEvent): void {
    const value = inputEntry.parse({ event, status: 'pending' });
    this.db.prepare("INSERT INTO kernel_inbox(id,task_id,idempotency_key,status,payload_json,kind) VALUES (?,'',?,'pending',?,?)")
      .run(value.event.id, value.event.idempotencyKey, JSON.stringify(value), value.event.kind);
  }
  private readKernelInput(row: { payload_json: unknown; idempotency_key: unknown; kind: unknown }): InputEntry {
    const value = JSON.parse(String(row.payload_json));
    if (value.event) return inputEntry.parse(value);
    const { id, input, status, reason } = value;
    return inputEntry.parse({
      event: { id, payload: input, kind: row.kind, source: 'legacy', schemaVersion: 1,
        receivedAt: null, idempotencyKey: row.idempotency_key },
      status, reason,
    });
  }
  getKernelInput(id: string): InputEntry | undefined {
    const row = this.db.prepare('SELECT payload_json,idempotency_key,kind FROM kernel_inbox WHERE id=?').get(id);
    return row ? this.readKernelInput(row as Parameters<SqliteStore['readKernelInput']>[0]) : undefined;
  }
  nextKernelInput(kind?: string): InputEntry | undefined {
    const row = this.db.prepare(`SELECT inbox.payload_json,inbox.idempotency_key,inbox.kind FROM kernel_inbox inbox
      LEFT JOIN source_event event ON inbox.kind='source_event'
        AND event.id=coalesce(json_extract(inbox.payload_json,'$.event.payload.eventId'),
          json_extract(inbox.payload_json,'$.input.eventId'))
      WHERE inbox.status='pending' AND (? IS NULL OR inbox.kind=?)
        AND NOT coalesce(event.status='routing' AND event.lease_until>=?,0)
      ORDER BY inbox.rowid LIMIT 1`).get(kind ?? null, kind ?? null, new Date().toISOString());
    return row ? this.readKernelInput(row as Parameters<SqliteStore['readKernelInput']>[0]) : undefined;
  }
  settleKernelInput(id: string, status: 'done' | 'rejected', reason?: string, compensationError?: string): void {
    const current = this.getKernelInput(id);
    if (!current || current.status !== 'pending' ||
        this.db.prepare("UPDATE kernel_inbox SET status=?,payload_json=? WHERE id=? AND status='pending'")
          .run(status, JSON.stringify({ ...current, status, reason, compensationError }), id).changes !== 1)
      throw new Error('Kernel input is no longer pending');
  }
  saveTaskCommandReceipt(key: string, actorId: string, taskId: string, kind: string, reason: string): number {
    const version = this.taskVersion(taskId);
    if (version === undefined) throw new Error('Task not found while recording command');
    this.db.prepare('INSERT INTO dashboard_command(idempotency_key,actor_id,task_id,kind,reason,task_version) VALUES (?,?,?,?,?,?)')
      .run(key, actorId, taskId, kind, reason, version);
    return version;
  }
  latestTaskRun(taskId: string) {
    const row = this.db.prepare('SELECT id FROM run WHERE task_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(taskId);
    return row && this.getRun(String(row.id));
  }
  activeTaskRun(taskId: string) {
    const row = this.db.prepare(`SELECT id FROM run WHERE task_id=? AND status IN ('running','queued','waiting_human')
      ORDER BY created_at DESC LIMIT 1`).get(taskId);
    return row && this.getRun(String(row.id));
  }
  taskRunAwaitingTermination(taskId: string) {
    const row = this.db.prepare(`SELECT id FROM run WHERE task_id=? AND status='paused'
      AND json_extract(payload_json,'$.processTerminationUnconfirmed')=1 ORDER BY created_at DESC LIMIT 1`).get(taskId);
    return row && this.getRun(String(row.id));
  }
  hasRetryableFunctionalResult(taskId: string, runId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM task_record WHERE task_id=? AND run_id=? AND kind='functional_verification'
      AND json_extract(payload_json,'$.verdict') IN ('unverifiable','fail')`).get(taskId, runId));
  }
  hasSuccessfulRun(taskId: string, stage: Run['stage'], sha: string, runId?: string, iteration?: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM run WHERE task_id=? AND stage=? AND status='succeeded'
      AND commit_sha=? AND (? IS NULL OR id=?) AND (? IS NULL OR iteration=?) LIMIT 1`)
      .get(taskId, stage, sha, runId ?? null, runId ?? null, iteration ?? null, iteration ?? null));
  }
  hasRunRecord(taskId: string, runId: string, kind: TaskRecord['kind']): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM task_record WHERE task_id=? AND run_id=? AND kind=? LIMIT 1')
      .get(taskId, runId, kind));
  }
  closeHumanRequests(taskId: string): void {
    for (const row of this.db.prepare(`SELECT id,payload_json,kind FROM task_record WHERE task_id=?
      AND kind IN ('question','approval_request') AND status='open'`).all(taskId)) {
      const record = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
      const status = row.kind === 'question' ? 'dismissed' : 'invalidated';
      this.db.prepare("UPDATE task_record SET status=?,payload_json=? WHERE id=? AND status='open'")
        .run(status, JSON.stringify({ ...record, status }), row.id);
    }
  }
  setTaskOwner(taskId: string, expectedOwner: string | undefined, owner: string | undefined): void {
    const current = this.getTask(taskId);
    if (!current || current.owner !== expectedOwner) throw new Error('Task owner changed');
    if (this.db.prepare('UPDATE task SET owner=?,payload_json=? WHERE id=? AND owner IS ?')
      .run(owner ?? null, JSON.stringify({ ...current, owner }), taskId, expectedOwner ?? null).changes !== 1)
      throw new Error('Task owner changed');
  }
  hasPolicyWarning(taskId: string, ruleId: string, gate: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM task_record WHERE task_id=? AND kind='policy_warning'
      AND json_extract(payload_json,'$.ruleId')=? AND json_extract(payload_json,'$.gate')=?`).get(taskId, ruleId, gate));
  }
  workspaceBaseRef(run: Pick<Run, 'taskId' | 'stage' | 'commitSha'>): string | undefined {
    const baseRef = this.getTask(run.taskId)?.baseRef;
    // A follow-up investigation can leave the Task base at the PR source SHA.
    return run.stage === 'verify' && run.commitSha && baseRef === run.commitSha
      ? this.firstDevelopmentBase(run.taskId) : baseRef;
  }
  firstDevelopmentBase(taskId: string) {
    const sha = this.db.prepare(`SELECT json_extract(payload_json,'$.baseSha') AS sha FROM task_record
      WHERE task_id=? AND kind='development'
      AND rowid>COALESCE((SELECT max(feedback.rowid) FROM task_record feedback
        WHERE feedback.task_id=task_record.task_id AND feedback.kind='manual_reopen' AND json_extract(feedback.payload_json,'$.previousState')<>'paused'),0) ORDER BY at,id LIMIT 1`).get(taskId)?.sha;
    return sha == null ? undefined : String(sha);
  }
  recoverableRunIds(workerId: string) {
    return this.db.prepare(`SELECT id FROM run WHERE (status='running' AND (worker_id IS NULL OR worker_id<>?)) OR
      (status='paused' AND json_extract(payload_json,'$.processTerminationUnconfirmed')=1)`)
      .all(workerId).map(row => String(row.id));
  }
  functionalReviewRecoveryCandidates() {
    return this.db.prepare(`SELECT run.id, task.repo_key AS repoKey,
      COALESCE((SELECT json_extract(evidence.payload_json,'$.reason') FROM task_record evidence
        WHERE evidence.run_id=run.id AND evidence.kind='functional_verification'
          AND evidence.subject_sha=run.commit_sha ORDER BY evidence.at DESC,evidence.id DESC LIMIT 1),
        (SELECT json_extract(record.payload_json,'$.summary') FROM task_record AS record
        WHERE record.run_id=run.id AND record.kind='agent_report' AND record.status='failed'
        ORDER BY record.at DESC,record.id DESC LIMIT 1)) AS reason
      FROM run JOIN task ON task.id=run.task_id
      WHERE run.stage='functional_verify' AND (run.status IN ('paused','failed') OR
        (run.status='succeeded' AND EXISTS (SELECT 1 FROM task_record evidence
          WHERE evidence.run_id=run.id AND evidence.kind='functional_verification'
          AND evidence.subject_sha=run.commit_sha
          AND json_extract(evidence.payload_json,'$.verdict') IN ('unverifiable','fail'))))
        AND task.state IN ('blocked','failed','paused','waiting_human')
        AND run.id=(SELECT id FROM run AS latest WHERE latest.task_id=task.id
          ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1)`).all()
      .map(row => ({ runId: String(row.id), repoKey: String(row.repoKey),
        reason: row.reason == null ? undefined : String(row.reason) }));
  }
  feedbackSourceRun(taskId: string, iteration: number): Run | undefined {
    const row = this.db.prepare(`SELECT id FROM run WHERE task_id=? AND iteration=? AND workspace_ref IS NOT NULL
      AND stage IN ('develop','investigate') ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(taskId, iteration);
    if (row) return this.getRun(String(row.id));
    return this.pausedFeedbackSource(taskId, iteration);
  }
  manualFeedbackForIteration(taskId: string, iteration: number): Extract<TaskRecord, { kind: 'manual_reopen' }> | undefined {
    const row = this.db.prepare(`SELECT id FROM task_record WHERE task_id=? AND kind='manual_reopen'
      AND json_extract(payload_json,'$.nextIteration')=?`).get(taskId, iteration);
    const record = row && this.getRecord(String(row.id));
    return record?.kind === 'manual_reopen' ? record : undefined;
  }
  pausedFeedbackSource(taskId: string, iteration: number): Run | undefined {
    const feedback = this.manualFeedbackForIteration(taskId, iteration);
    return feedback?.previousState === 'paused' && feedback.sourceRunId ? this.getRun(feedback.sourceRunId) : undefined;
  }
  investigationWorkspace(taskId: string, iteration: number): string | undefined {
    const row = this.db.prepare(`SELECT workspace_ref FROM run WHERE task_id=? AND iteration=?
      AND stage='investigate' AND status='succeeded' AND workspace_ref IS NOT NULL
      ORDER BY ended_at DESC LIMIT 1`).get(taskId, iteration);
    return row?.workspace_ref ? String(row.workspace_ref) : undefined;
  }
  runningRunIds(workerId: string) {
    return this.db.prepare("SELECT id FROM run WHERE status='running' AND worker_id=?")
      .all(workerId).map(row => String(row.id));
  }
  usageRecoveryRunIds(): string[] {
    return this.db.prepare('SELECT id FROM run WHERE session_id IS NOT NULL')
      .all().map(row => String(row.id));
  }
  workerEventLinks(taskId: string) {
    return this.db.prepare(`WITH cycle AS (
      SELECT rowid,event_id FROM task_record WHERE task_id=? AND kind='manual_reopen' AND json_extract(payload_json,'$.previousState')<>'paused' ORDER BY rowid DESC LIMIT 1
    ) SELECT event_id,status,CASE WHEN (SELECT rowid FROM cycle) IS NULL
      OR rowid>(SELECT rowid FROM cycle) OR event_id=(SELECT event_id FROM cycle) THEN 1 ELSE 0 END AS includeAttachments
      FROM task_record WHERE task_id=? AND kind='event_link'
      AND status IN ('pending','delivered','handled') ORDER BY at,id`).all(taskId, taskId)
      .map(row => ({ eventId: String(row.event_id), status: String(row.status), includeAttachments: Boolean(row.includeAttachments) }));
  }
  eventLinkStatus(taskId: string, eventId: string) {
    const status = this.db.prepare("SELECT status FROM task_record WHERE task_id=? AND kind='event_link' AND event_id=?")
      .get(taskId, eventId)?.status;
    return status == null ? undefined : String(status);
  }
  pendingRunAnswers(runId: string) {
    return this.db.prepare("SELECT id FROM task_record WHERE run_id=? AND kind='answer' AND status='pending' ORDER BY at,id")
      .all(runId).map(row => this.getRecord(String(row.id))).filter(record => record?.kind === 'answer');
  }
  workerAnswers(taskId: string) {
    return this.db.prepare("SELECT id FROM task_record WHERE task_id=? AND kind='answer' AND status IN ('pending','delivered') ORDER BY at,id")
      .all(taskId).map(row => this.getRecord(String(row.id))).filter(record => record?.kind === 'answer');
  }
  recentSuccessfulRunIds(taskId: string, excludedRunId: string) {
    return this.db.prepare(`SELECT id FROM run WHERE task_id=? AND id<>? AND status='succeeded' AND result_ref IS NOT NULL
      ORDER BY ended_at DESC LIMIT 5`).all(taskId, excludedRunId).map(row => String(row.id));
  }
  recentDevelopmentIds(taskId: string) {
    return this.db.prepare("SELECT id FROM task_record WHERE task_id=? AND kind='development' ORDER BY at DESC,id LIMIT 5")
      .all(taskId).map(row => String(row.id));
  }
  reopenRecordId(taskId: string, iteration: number) {
    const row = this.db.prepare(`SELECT id FROM task_record WHERE task_id=? AND kind='reopen'
      AND json_extract(payload_json,'$.nextIteration')=? ORDER BY at DESC,id DESC LIMIT 1`).get(taskId, iteration);
    return row && String(row.id);
  }
  checksForSubject(taskId: string, sha: string) {
    return this.db.prepare("SELECT id FROM task_record WHERE task_id=? AND kind='check' AND subject_sha=? ORDER BY at,id")
      .all(taskId, sha).map(row => this.getRecord(String(row.id))).filter(record => record?.kind === 'check');
  }
  verifiedDevelopment(taskId: string, sha: string) {
    const row = this.db.prepare(`SELECT id FROM task_record WHERE task_id=? AND kind='development'
      AND json_extract(payload_json,'$.commitSha')=? AND json_extract(payload_json,'$.postCheckVerified')=1
      ORDER BY at DESC,id DESC LIMIT 1`).get(taskId, sha);
    const record = row && this.getRecord(String(row.id));
    return record?.kind === 'development' ? record : undefined;
  }
  verificationChecks(taskId: string, iteration: number, sha: string) {
    return this.db.prepare(`SELECT record.id FROM task_record AS record JOIN run ON run.id=record.run_id
      WHERE record.task_id=? AND record.kind='check' AND run.stage='verify' AND run.status='succeeded'
      AND run.iteration=? AND json_extract(record.payload_json,'$.subjectSha')=?`).all(taskId, iteration, sha)
      .map(row => this.getRecord(String(row.id))).filter(record => record?.kind === 'check');
  }
  latestDeliveryEffect(taskId: string, action: 'open_pr' | 'merge', doneOnly = false) {
    const row = this.db.prepare(`SELECT id FROM task_record WHERE task_id=? AND kind='effect'
      AND json_extract(payload_json,'$.action')=? AND (?=0 OR status='done')
      AND rowid>COALESCE((SELECT max(feedback.rowid) FROM task_record feedback
        WHERE feedback.task_id=task_record.task_id AND feedback.kind='manual_reopen' AND json_extract(feedback.payload_json,'$.previousState')<>'paused'),0)
      ORDER BY at DESC,id DESC LIMIT 1`).get(taskId, action, Number(doneOnly));
    const record = row && this.getRecord(String(row.id));
    return record?.kind === 'effect' ? record : undefined;
  }
  hasOpenedChange(repoKey: string, changeId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM task_record WHERE kind='effect' AND status='done'
      AND json_extract(payload_json,'$.action')='open_pr'
      AND json_extract(payload_json,'$.request.repoKey')=?
      AND json_extract(payload_json,'$.receipt.changeId')=? LIMIT 1`).get(repoKey, changeId));
  }
  latestCi(taskId: string, changeId?: string) {
    const row = this.db.prepare(`SELECT id FROM task_record WHERE task_id=? AND kind='ci'
      AND (? IS NULL OR json_extract(payload_json,'$.changeId')=?)
      ORDER BY at DESC,rowid DESC LIMIT 1`).get(taskId, changeId ?? null, changeId ?? null);
    const record = row && this.getRecord(String(row.id));
    return record?.kind === 'ci' ? record : undefined;
  }
  refreshCiObservedAt(id: string, at: string): void {
    this.db.prepare("UPDATE task_record SET at=?,payload_json=json_set(payload_json,'$.at',?) WHERE id=? AND kind='ci'")
      .run(at, at, id);
  }
  deliveryCandidates() {
    return this.db.prepare(`SELECT task.id,task.version,task.state,task.repo_key,
      json_extract(task.mandate,'$.authority.kind') AS authority,
      EXISTS (SELECT 1 FROM task_record AS effect WHERE effect.task_id=task.id AND effect.kind='effect'
        AND effect.status='done' AND json_extract(effect.payload_json,'$.action')='open_pr') AS opened
      FROM task WHERE task.state IN ('submitting_pr', 'submitted', 'waiting_human')`).all()
      .map(row => ({ taskId: String(row.id),
        version: Number(row.version), repoKey: String(row.repo_key), authority: String(row.authority),
        opened: Boolean(row.opened), readyToDeliver: row.state === 'submitting_pr' || row.state === 'waiting_human' }));
  }
  enqueueApprovedPr(taskId: string, expectedVersion: number): string | undefined {
    return this.transaction(() => {
      // A fresh approval can arrive while the old preflight is still reporting its result.
      this.db.prepare(`UPDATE delivery_work SET status='done',result='superseded'
        WHERE task_id=? AND operation='open' AND expected_version<? AND status IN ('queued','running')`)
        .run(taskId, expectedVersion);
      const effectId = this.latestDeliveryEffect(taskId, 'open_pr')?.id;
      return this.enqueueDeliveryWork({ id: randomUUID(), taskId, expectedVersion, operation: 'open', effectId });
    });
  }
  hasActiveOpenDeliveryWork(taskId: string, version: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM delivery_work WHERE task_id=? AND expected_version=?
      AND operation='open' AND status IN ('queued','running') LIMIT 1`).get(taskId, version));
  }
  enqueueDeliveryWork(work: DeliveryWork): string | undefined {
    const prior = this.db.prepare(`SELECT id,expected_version,effect_id FROM delivery_work WHERE task_id=? AND operation=?
      AND status IN ('queued','running')`).get(work.taskId, work.operation);
    const effectId = work.effectId ?? null;
    if (prior) return prior.expected_version === work.expectedVersion && prior.effect_id === effectId
      ? String(prior.id) : undefined;
    this.db.prepare(`INSERT INTO delivery_work(id,task_id,operation,expected_version,effect_id,status)
      VALUES (?,?,?,?,?,'queued')`).run(work.id, work.taskId, work.operation, work.expectedVersion, effectId);
    return work.id;
  }
  claimDeliveryWork(): DeliveryWork | undefined {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT id,task_id,operation,expected_version,effect_id FROM delivery_work
        WHERE status='queued' ORDER BY rowid LIMIT 1`).get();
      if (!row) return undefined;
      this.db.prepare("UPDATE delivery_work SET status='running' WHERE id=?").run(String(row.id));
      return { id: String(row.id), taskId: String(row.task_id), expectedVersion: Number(row.expected_version),
        operation: row.operation as DeliveryWork['operation'], effectId: row.effect_id == null ? undefined : String(row.effect_id) };
    });
  }
  settleDeliveryWork(id: string, result: DeliveryWorkResult): DeliveryWork | undefined {
    const row = this.db.prepare(`UPDATE delivery_work SET status=?,result=? WHERE id=? AND status='running'
      RETURNING task_id,operation,expected_version,effect_id`).get(result === 'failed' ? 'failed' : 'done', result, id);
    if (!row) {
      const prior = this.db.prepare("SELECT result FROM delivery_work WHERE id=? AND status IN ('done','failed')").get(id);
      if (prior?.result === result || prior?.result === 'superseded') return;
      throw new Error('Delivery work is no longer running or has a different result');
    }
    return { id, taskId: String(row.task_id), expectedVersion: Number(row.expected_version),
      operation: row.operation as DeliveryWork['operation'], effectId: row.effect_id == null ? undefined : String(row.effect_id) };
  }
  recoverDeliveryWork(): void {
    this.db.prepare(`UPDATE delivery_work SET status='queued' WHERE status='running'
      AND NOT EXISTS (
        SELECT 1 FROM kernel_inbox WHERE kind='delivery_work_result' AND status='pending'
          AND json_extract(payload_json,'$.event.payload.workId')=delivery_work.id
      )`).run();
  }
  latestDeliveryWork(taskId: string, category: 'delivery' | 'merge' | 'ci' = 'delivery') {
    const row = this.db.prepare(`SELECT id,status,result FROM delivery_work
      WHERE task_id=? AND operation<>'observe'
      AND expected_version>COALESCE((SELECT max(CAST(json_extract(feedback.payload_json,'$.expectedVersion') AS INTEGER))
        FROM task_record feedback WHERE feedback.task_id=delivery_work.task_id AND feedback.kind='manual_reopen'),0) AND CASE
        WHEN operation='ci_refresh' THEN 'ci'
        WHEN operation IN ('merge_prepare','merge_observe') THEN 'merge'
        ELSE 'delivery' END=?
      ORDER BY rowid DESC LIMIT 1`).get(taskId, category);
    return row && { id: String(row.id), status: String(row.status), result: row.result ?? undefined };
  }
  scheduledApprovalOutstanding(taskId: string, reviewId: string, sourceSha: string): boolean {
    const request = this.db.prepare(`SELECT status FROM task_record WHERE task_id=? AND kind='approval_request'
      AND status IN ('open','approved','rejected') AND json_extract(payload_json,'$.request.action')='open_pr'
      AND json_extract(payload_json,'$.request.reviewRecordId')=? ORDER BY at DESC,rowid DESC LIMIT 1`).get(taskId, reviewId);
    return request?.status !== 'rejected' && !this.db.prepare(`SELECT 1 FROM task_record WHERE task_id=? AND kind='effect'
      AND subject_sha=? AND status IN ('pending','uncertain','done')
      AND json_extract(payload_json,'$.action')='open_pr' LIMIT 1`).get(taskId, sourceSha);
  }
  hasPendingMerge(taskId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM task_record WHERE task_id=? AND kind='effect'
      AND status IN ('pending','uncertain') AND json_extract(payload_json,'$.action')='merge' LIMIT 1`).get(taskId));
  }
  publishedContentReview(taskId: string, targetKind: string, targetId: string) {
    const row = this.db.prepare(`SELECT id FROM task_record WHERE kind='content_review' AND task_id=?
      AND json_extract(payload_json,'$.targetKind')=? AND json_extract(payload_json,'$.targetId')=? LIMIT 1`)
      .get(taskId, targetKind, targetId);
    const record = row && this.getRecord(String(row.id));
    return record?.kind === 'content_review' ? record : undefined;
  }
  deleteInactiveTask(id: string): boolean {
    return this.transaction(() => {
      if (!this.getTask(id)) return false;
      if (this.hasInFlightStop(id)) throw new Error('Task stop command is still processing');
      if (this.hasActiveRun(id) || this.hasOpenHumanRequest(id))
        throw new Error('Cancel the active Run or close open requests before deleting this Task');
      if (this.db.prepare("SELECT 1 FROM task_record WHERE task_id=? AND kind IN ('effect','ci','release') LIMIT 1").get(id))
        throw new Error('Tasks with delivery records cannot be deleted');
      this.db.prepare('DELETE FROM dashboard_command WHERE task_id=?').run(id);
      this.db.prepare(`DELETE FROM kernel_inbox WHERE kind IN ('content_review_published','review_finding_published')
        AND json_extract(payload_json,'$.event.payload.record.taskId')=?`).run(id);
      this.db.prepare('DELETE FROM subscription WHERE task_id=?').run(id);
      this.db.prepare("DELETE FROM task_record WHERE task_id=?").run(id);
      this.db.prepare("DELETE FROM run WHERE task_id=?").run(id);
      this.db.prepare("DELETE FROM task WHERE id=?").run(id);
      return true;
    });
  }
  latestTaskFeedback(taskId: string): Extract<TaskRecord, { kind: 'manual_reopen' }> | undefined {
    const row = this.db.prepare("SELECT id FROM task_record WHERE task_id=? AND kind='manual_reopen' AND json_extract(payload_json,'$.previousState')<>'paused' ORDER BY rowid DESC LIMIT 1").get(taskId);
    const record = row && this.getRecord(String(row.id));
    return record?.kind === 'manual_reopen' ? record : undefined;
  }
  getTaskFeedbackByKey(key: string): Extract<TaskRecord, { kind: 'manual_reopen' }> | undefined {
    const row = this.db.prepare("SELECT id FROM task_record WHERE kind='manual_reopen' AND idempotency_key=?").get(key);
    const record = row && this.getRecord(String(row.id));
    return record?.kind === 'manual_reopen' ? record : undefined;
  }
  hasPendingTaskDelivery(taskId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM delivery_work WHERE task_id=? AND status IN ('queued','running')
      UNION ALL SELECT 1 FROM task_record WHERE task_id=? AND kind IN ('effect','external_approval')
      AND status IN ('pending','uncertain') LIMIT 1`).get(taskId, taskId));
  }
  saveTaskFeedbackEvent(eventId: string, input: NormalizedSourceEvent, taskId: string, at: string): void {
    const value = normalizedSourceEvent.parse(input);
    const owner = this.getTask(taskId);
    const source = this.db.prepare("SELECT kind FROM event_source WHERE id=?").get(value.sourceId);
    validateMetadataFields(value, { [value.sourceId]: ['contentDigest', 'skills'] });
    if (!owner || owner.repoKey !== value.repoKey || value.sourceId !== `manual:${owner.repoKey}` || source?.kind !== 'manual')
      throw new Error('Manual feedback source does not match the Task');
    this.db.prepare(`INSERT INTO source_event
      (id,source_id,external_id,revision,kind,title,body,repo_key,attachments_json,meta_data,status,received_at,routing_data)
      VALUES (?,?,?,?,?,?,?,?,?,?,'done',?,?)`).run(eventId, value.sourceId, value.externalId, value.revision,
      value.kind, value.title, value.body, value.repoKey, JSON.stringify(value.attachments), JSON.stringify(value.metaData), at,
      JSON.stringify({ kind: 'existing_task', taskId, reason: '人工指定原任务，补充问题并重新调查' }));
    this.saveRecord({ id: randomUUID(), taskId, eventId, kind: 'event_link', mode: 'handle', status: 'pending', at });
  }
  saveManualReopenedTask(previous: Task, next: Task, recordId: string): void {
    const value = task.parse(next);
    const record = this.getRecord(recordId);
    const event = record?.eventId && this.get(record.eventId);
    const paused = previous.state === 'paused';
    const source = paused ? this.feedbackSourceRun(previous.id, previous.iteration) : undefined;
    if (record?.kind !== 'manual_reopen' || record.taskId !== previous.id || !event ||
        record.previousState !== previous.state || record.previousIteration !== previous.iteration ||
        record.nextIteration !== value.iteration || this.taskVersion(previous.id) !== record.expectedVersion ||
        (!paused && !continuationReopenStates.has(previous.state)) || !['queued','waiting_human'].includes(value.state) ||
        previous.owner || this.activeTaskRun(previous.id) || this.hasInFlightStop(previous.id) ||
        this.hasOpenHumanRequest(previous.id) || (!paused && this.taskRunAwaitingTermination(previous.id)) || this.hasPendingTaskDelivery(previous.id) ||
        value.iteration !== previous.iteration + 1 ||
        record.sourceRunId !== source?.id || value.baseRef !== (paused ? source?.commitSha ?? previous.baseRef : undefined) ||
        value.id !== previous.id || value.repoKey !== previous.repoKey || value.originEventId !== previous.originEventId ||
        value.title !== previous.title || value.scope !== previous.scope || value.createdAt !== previous.createdAt ||
        value.parentTaskId !== previous.parentTaskId || value.priority !== previous.priority || value.owner !== previous.owner ||
        event.repoKey !== previous.repoKey || value.mandate.sourceEventId !== event.id ||
        value.mandate.goal !== previous.mandate.goal || value.mandate.policyVersion !== previous.mandate.policyVersion ||
        value.mandate.allowedActions.join(',') !== 'investigate' || value.mandate.maxAutoRisk !== 'low' ||
        value.mandate.authority.kind !== 'human_approval' || value.mandate.authority.approvalRef !== recordId)
      throw new Error('Invalid manual Task reopen plan');
    const changed = this.db.prepare(`UPDATE task SET state=?,iteration=?,mandate=?,base_ref=?,updated_at=?,payload_json=?
      WHERE id=? AND state=? AND iteration=? AND version=?`).run(value.state, value.iteration,
        JSON.stringify(value.mandate), value.baseRef ?? null, value.updatedAt, JSON.stringify(value), previous.id, previous.state,
        previous.iteration, record.expectedVersion);
    if (changed.changes !== 1) throw new Error('Task changed before reopening');
  }
  getReopenByKey(key: string): Extract<TaskRecord, { kind: 'reopen' }> | undefined {
    const row = this.db.prepare("SELECT id FROM task_record WHERE kind='reopen' AND idempotency_key=?").get(key);
    const record = row ? this.getRecord(String(row.id)) : undefined;
    return record?.kind === 'reopen' ? record : undefined;
  }
  saveReopenedTask(previous: Task, next: Task, reopeningRecordId: string): void {
    const value = task.parse(next);
    const record = this.getRecord(reopeningRecordId);
    if (record?.kind !== 'reopen' || record.taskId !== previous.id ||
        record.previousIteration !== previous.iteration || record.nextIteration !== value.iteration ||
        record.previousUpdatedAt !== previous.updatedAt || record.previousState !== previous.state ||
        record.previousBaseSha !== previous.baseRef ||
        value.id !== previous.id || value.repoKey !== previous.repoKey ||
        value.originEventId !== previous.originEventId || value.parentTaskId !== previous.parentTaskId ||
        !['released', 'closed'].includes(previous.state) || value.state !== 'queued' ||
        value.iteration !== previous.iteration + 1 || value.baseRef !== undefined ||
        value.mandate.sourceEventId !== previous.mandate.sourceEventId ||
        value.mandate.policyVersion !== previous.mandate.policyVersion ||
        value.mandate.goal !== previous.mandate.goal || value.mandate.maxAutoRisk !== 'low' ||
        value.mandate.allowedActions.join(',') !== 'investigate' ||
        value.mandate.authority.kind !== 'human_approval' ||
        value.mandate.authority.approvalRef !== reopeningRecordId)
      throw new Error('Invalid Task reopen plan');
    const changed = this.db.prepare(`UPDATE task SET state=?,iteration=?,mandate=?,base_ref=NULL,updated_at=?,payload_json=?
      WHERE id=? AND state=? AND iteration=? AND updated_at=?`)
      .run(value.state, value.iteration, JSON.stringify(value.mandate), value.updatedAt, JSON.stringify(value),
        previous.id, previous.state, previous.iteration, previous.updatedAt);
    if (changed.changes !== 1) throw new Error('Task changed before reopening');
  }
  transferInvestigation(relatedTaskId: string, targetTaskId: string, at: string): void {
    const related = this.getTask(relatedTaskId);
    const target = this.getTask(targetTaskId);
    if (!related || !target || related.parentTaskId !== target.id || related.repoKey !== target.repoKey ||
        related.state !== 'cancelled' || target.state !== 'queued')
      throw new Error('Investigation transfer does not match reopened Task');
    if (this.db.prepare("SELECT 1 FROM task_record WHERE task_id=? AND kind='event_link' AND status IN ('pending','uncertain') LIMIT 1")
      .get(relatedTaskId)) throw new Error('Investigation has unresolved event delivery');
    for (const row of this.db.prepare("SELECT event_id FROM task_record WHERE task_id=? AND kind='event_link' AND status IN ('delivered','handled') AND json_extract(payload_json,'$.mode')='handle'")
      .all(relatedTaskId)) {
      const eventId = String(row.event_id);
      if (!this.db.prepare("SELECT 1 FROM task_record WHERE task_id=? AND event_id=? AND kind='event_link'")
        .get(targetTaskId, eventId))
        this.saveRecord({ id: randomUUID(), taskId: targetTaskId, eventId,
          kind: 'event_link', mode: 'handle', status: 'pending', at });
    }
    for (const row of this.db.prepare("SELECT source_id,target_kind,target_key FROM subscription WHERE task_id=? AND mode='handle'")
      .all(relatedTaskId)) {
      this.db.prepare(`INSERT INTO subscription(task_id,source_id,target_kind,target_key,mode) VALUES (?,?,?,?, 'handle')
        ON CONFLICT(task_id,source_id,target_kind,target_key) DO UPDATE SET mode='handle'`)
        .run(targetTaskId, row.source_id, row.target_kind, row.target_key);
    }
    this.db.prepare("UPDATE subscription SET mode='context' WHERE task_id=? AND mode='handle'").run(relatedTaskId);
  }
  setTaskBaseRef(taskId: string, sha: string): void {
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Expected a full Git commit SHA');
    this.transaction(() => {
      const current = this.getTask(taskId);
      if (!current || (current.baseRef && current.baseRef !== sha)) throw new Error('Task base SHA changed');
      if (current.baseRef) return;
      const next = task.parse({ ...current, baseRef: sha });
      this.db.prepare('UPDATE task SET base_ref=?,payload_json=? WHERE id=? AND base_ref IS NULL')
        .run(sha, JSON.stringify(next), taskId);
    });
  }
  saveApprovalRequest(input: z.infer<typeof approvalRequest>): void {
    const request = approvalRequest.parse(input);
    this.transaction(() => {
      validateApprovalRequest(this, request);
      this.saveRecord({ id: request.id, taskId: request.taskId, kind: 'approval_request', request, status: 'open',
        at: new Date().toISOString() });
    });
  }
  latestReviewRecord(taskId: string): Extract<TaskRecord, { kind: 'review' }> | undefined {
    const row = this.db.prepare(`SELECT payload_json FROM task_record WHERE task_id=? AND kind='review'
      ORDER BY at DESC,rowid DESC LIMIT 1`).get(taskId);
    const record = row && taskRecord.parse(JSON.parse(String(row.payload_json)));
    return record?.kind === 'review' ? record : undefined;
  }
  runsForIteration(taskId: string, iteration: number): Run[] {
    return this.db.prepare(`SELECT payload_json FROM run WHERE task_id=? AND iteration=?
      ORDER BY created_at DESC,rowid DESC`).all(taskId, iteration)
      .map(row => run.parse(JSON.parse(String(row.payload_json))));
  }
  openHumanRequests(taskId: string) {
    return this.db.prepare(`SELECT kind, json_extract(payload_json,'$.request.kind') AS requestKind,
      json_extract(payload_json,'$.request.sourceSha') AS sourceSha FROM task_record
      WHERE task_id=? AND kind IN ('question','approval_request') AND status='open'`).all(taskId)
      .map(row => ({ kind: String(row.kind), requestKind: row.requestKind, sourceSha: row.sourceSha }));
  }
  functionalVerificationRecords(taskId: string, runId: string, sha: string) {
    return this.db.prepare(`SELECT id FROM task_record WHERE task_id=? AND run_id=?
      AND kind='functional_verification' AND subject_sha=?`).all(taskId, runId, sha)
      .map(row => this.getRecord(String(row.id))).filter(record => record?.kind === 'functional_verification');
  }
  latestReview(taskId: string, iteration?: number) {
    return latestEligibleReview(this, taskId, iteration);
  }
  openPrSource(taskId: string) {
    return openPrSource(this, taskId);
  }
  canPrepareManualPr(taskId: string): boolean {
    return canPrepareManualPr(this, taskId);
  }
  closeFunctionalReviewForPr(taskId: string, sourceSha: string): void {
    this.db.prepare(`UPDATE task_record SET status='invalidated', payload_json=json_set(payload_json,'$.status','invalidated')
      WHERE task_id=? AND kind='approval_request' AND status='open'
        AND json_extract(payload_json,'$.request.kind')='functional_review'
        AND json_extract(payload_json,'$.request.sourceSha')=?`).run(taskId, sourceSha);
  }
  prReviewSource(taskId: string): Run | undefined {
    return prReviewSource(this, taskId);
  }
  carriedPrVerificationChecks(review: Run) {
    return carriedPrVerificationChecks(this, review);
  }
  latestReviewedSha(taskId: string): string | undefined {
    const review = this.latestReview(taskId);
    return review && !isBlockingReview(review) ? review.subjectSha : undefined;
  }
  approvedPolicyEvidence(taskId: string): import('../../authorization/policy/model.js').PolicyApproval[] {
    return this.db.prepare(`SELECT r.payload_json FROM task_record r WHERE r.task_id=?
      AND r.kind='approval_request' AND r.status='approved' AND EXISTS (
        SELECT 1 FROM task_record a WHERE a.task_id=r.task_id AND a.kind='approval'
        AND json_extract(a.payload_json,'$.requestId')=r.id
        AND json_extract(a.payload_json,'$.decision')='approve')`).all(taskId).flatMap(row => {
      const record = taskRecord.parse(JSON.parse(String(row.payload_json)));
      if (record.kind !== 'approval_request') return [];
      const request = approvalRequest.parse(record.request);
      if (request.kind === 'action' && (request.action === 'open_pr' || request.action === 'merge') &&
          (!request.targetBranch || !request.targetSha || !this.hasActionApproval({ taskId, action: request.action,
            sourceSha: request.sourceSha, targetBranch: request.targetBranch, targetSha: request.targetSha,
            changeRef: request.changeRef, policyVersion: request.policyVersion }))) return [];
      return 'policy' in request && request.policy ? [request.policy] : [];
    });
  }
  actionApproval(input: { taskId: string; action: 'open_pr' | 'merge'; sourceSha: string;
    targetBranch: string; targetSha: string; changeRef?: string; policyVersion: string }): Extract<TaskRecord, { kind: 'approval' }> | undefined {
    const current = this.getTask(input.taskId);
    const review = input.action === 'merge' ? this.latestReview(input.taskId) : undefined;
    const source = input.action === 'open_pr' ? this.openPrSource(input.taskId)
      : review && !isBlockingReview(review) ? { reviewRecordId: review.id, developmentRecordId: undefined, subjectSha: review.subjectSha } : undefined;
    if (!current || (input.action === 'merge' ? current.state !== 'submitted' : !['submitting_pr', 'submitted'].includes(current.state)) || !source ||
        current.mandate.policyVersion !== input.policyVersion ||
        !current.mandate.allowedActions.includes(input.action) || source.subjectSha !== input.sourceSha) return undefined;
    const abandonedAt = input.action === 'open_pr' && this.db.prepare(`SELECT MAX(json_extract(payload_json,'$.resolution.at')) AS at
      FROM task_record WHERE task_id=? AND kind='effect' AND status='abandoned'
      AND json_extract(payload_json,'$.action')='open_pr'`).get(input.taskId)?.at;
    const rows = this.db.prepare(`SELECT payload_json FROM task_record WHERE task_id=?
      AND kind='approval_request' AND status='approved' ORDER BY at DESC,id DESC`).all(input.taskId);
    for (const row of rows) {
      const record = taskRecord.parse(JSON.parse(String(row.payload_json)));
      if (record.kind !== 'approval_request') continue;
      const request = approvalRequest.parse(record.request);
      if (request.kind !== 'action' || request.action !== input.action ||
          (request.iteration !== undefined && request.iteration !== current.iteration) ||
          request.sourceSha !== input.sourceSha || request.reviewRecordId !== source.reviewRecordId ||
          request.developmentRecordId !== source.developmentRecordId ||
          request.targetBranch !== input.targetBranch ||
          request.targetSha !== input.targetSha || request.changeRef !== input.changeRef ||
          request.policyVersion !== input.policyVersion) continue;
      const approval = this.db.prepare(`SELECT payload_json FROM task_record WHERE task_id=?
        AND kind='approval' AND json_extract(payload_json,'$.requestId')=? LIMIT 1`)
        .get(input.taskId, request.id);
      if (!approval) continue;
      const decision = taskRecord.parse(JSON.parse(String(approval.payload_json)));
      if (decision.kind === 'approval' && decision.decision === 'approve' &&
          (typeof abandonedAt !== 'string' || Date.parse(decision.at) > Date.parse(abandonedAt))) return decision;
    }
  }
  hasActionApproval(input: Parameters<SqliteStore['actionApproval']>[0]): boolean {
    return Boolean(this.actionApproval(input));
  }
  invalidateOpenApprovals(taskId: string, reopeningRecordId: string): void {
    const reopening = this.getRecord(reopeningRecordId);
    if (reopening?.kind !== 'reopen' || reopening.relatedTaskId !== taskId)
      throw new Error('Approval invalidation does not match the investigation transfer');
    for (const row of this.db.prepare("SELECT id FROM task_record WHERE task_id=? AND kind='approval_request' AND status='open'")
      .all(taskId)) {
      const record = this.getRecord(String(row.id));
      if (record?.kind !== 'approval_request' || record.status !== 'open')
        throw new Error('Open approval request changed');
      const changed = this.db.prepare("UPDATE task_record SET status='invalidated',payload_json=? WHERE id=? AND status='open'")
        .run(JSON.stringify({ ...record, status: 'invalidated', invalidatedByReopenId: reopeningRecordId }), record.id);
      if (changed.changes !== 1) throw new Error('Open approval request changed');
    }
  }
  approvalByKey(key: string): TaskRecord | undefined {
    const row = this.db.prepare("SELECT id FROM task_record WHERE kind='approval' AND idempotency_key=?").get(key);
    return row ? this.getRecord(String(row.id)) : undefined;
  }
  commitApproval({ approval, status, nextMandate }: ApprovalPlan): void {
    this.transaction(() => {
      const request = this.getRecord(approval.requestId);
      const current = this.getTask(approval.taskId);
      if (request?.kind !== 'approval_request' || request.status !== 'open' ||
          request.taskId !== approval.taskId || current?.state !== 'waiting_human' ||
          current.mandate.policyVersion !== approval.policyVersion)
        throw new Error('Approval request or Task changed');
      const expectedStatus = approval.decision === 'approve' ? 'approved' : 'rejected';
      const approvedRequest = approvalRequest.parse(request.request);
      const expectedMandate = expectedStatus === 'approved' && (approvedRequest.kind === 'scope_change' || approvedRequest.kind === 'action')
        ? approvedRequest.proposedMandate : undefined;
      if (status !== expectedStatus || JSON.stringify(nextMandate) !== JSON.stringify(expectedMandate))
        throw new Error('Approval plan differs from the stored request');
      this.saveRecord(approval);
      if (this.db.prepare("UPDATE task_record SET status=?,payload_json=? WHERE id=? AND status='open'")
        .run(status, JSON.stringify({ ...request, status }), request.id).changes !== 1)
        throw new Error('Approval request changed');
      if (nextMandate) {
        const next = task.parse({ ...current, mandate: nextMandate });
        if (this.db.prepare('UPDATE task SET mandate=?,payload_json=? WHERE id=? AND state=?')
          .run(JSON.stringify(next.mandate), JSON.stringify(next), current.id, current.state).changes !== 1)
          throw new Error('Approval Task state changed');
      }
    });
  }
  recordAnswer(value: z.infer<typeof answer>): { task: Task; run: Run } | undefined {
    value = answer.parse(value);
    return this.transaction(() => {
      const duplicate = this.db.prepare("SELECT payload_json FROM task_record WHERE kind='answer' AND idempotency_key=?")
        .get(value.idempotencyKey);
      if (duplicate) {
        const record = taskRecord.parse(JSON.parse(String(duplicate.payload_json)));
        if (record.kind === 'answer' && record.questionId === value.questionId &&
            record.content === value.content && record.actor.id === value.actor.id) return undefined;
        throw new Error('Idempotency key conflicts with another answer');
      }
      const row = this.db.prepare("SELECT payload_json FROM task_record WHERE id=? AND kind='question'").get(value.questionId);
      if (!row) throw new Error('Question is missing');
      const question = taskRecord.parse(JSON.parse(String(row.payload_json)));
      if (question.kind !== 'question' || question.status !== 'open' || !question.runId) throw new Error('Question is closed');
      const current = this.getTask(question.taskId);
      const currentRun = this.getRun(question.runId);
      if (!current || current.state !== 'waiting_human' || !currentRun ||
          currentRun.status !== 'waiting_human' || !currentRun.questionTerminationVerified ||
          currentRun.iteration !== current.iteration)
        throw new Error('Question does not match current Task and Run');
      this.saveRecord({ id: randomUUID(), taskId: current.id, runId: currentRun.id, kind: 'answer',
        questionId: question.id, content: value.content, idempotencyKey: value.idempotencyKey,
        actor: value.actor, status: 'pending', at: new Date().toISOString() });
      this.db.prepare('UPDATE task_record SET status=?,payload_json=? WHERE id=? AND status=?')
        .run('answered', JSON.stringify({ ...question, status: 'answered' }), question.id, 'open');
      return { task: current, run: currentRun };
    });
  }
  setAnswerStatus(recordId: string, from: 'pending', to: 'delivered' | 'uncertain'): void {
    this.transaction(() => {
      const record = this.getRecord(recordId);
      if (!record || record.kind !== 'answer' || record.status !== from) throw new Error('Answer delivery state changed');
      const changed = this.db.prepare('UPDATE task_record SET status=?,payload_json=? WHERE id=? AND status=?')
        .run(to, JSON.stringify({ ...record, status: to }), recordId, from);
      if (changed.changes !== 1) throw new Error('Answer delivery state changed');
    });
  }
  saveTransition(taskId: string, to: TaskState, reason: string, at: string, recordId: string,
    actor: z.infer<typeof actorRef>, lifecycleAction?: string): TaskTransitionResult {
    return this.transaction(() => {
      const current = this.getTask(taskId);
      if (!current) throw new Error(`Task ${taskId} is missing`);
      const result = transitionTask(current, to, reason, at, recordId, actor, lifecycleAction);
      const next = task.parse(result.task);
      const changed = this.db.prepare('UPDATE task SET state=?, updated_at=?, payload_json=? WHERE id=? AND state=?')
        .run(next.state, next.updatedAt, JSON.stringify(next), next.id, current.state);
      if (changed.changes !== 1) throw new Error('Task state changed or task is missing');
      this.saveRecord(result.record);
      return result;
    });
  }
  saveRun(input: Run): void {
    const value = run.parse(input);
    this.db.prepare(`INSERT INTO run (id,task_id,iteration,stage,status,request_key,priority,attempt,lease_until,agent_kind,model,session_id,
      workspace_ref,skill_ref,commit_sha,usage,result_ref,created_at,ended_at,payload_json,worker_id,queue_class)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(value.id, value.taskId, value.iteration, value.stage, value.status, value.requestKey ?? null, value.priority,
        value.attempt, value.leaseUntil ?? null, value.agentKind ?? null, value.model ?? null, value.sessionId ?? null,
        value.workspaceRef ?? null, value.skillRef ? JSON.stringify(value.skillRef) : null, value.commitSha ?? null, value.usage ? JSON.stringify(value.usage) : null,
        value.resultRef ?? null, value.createdAt, value.endedAt ?? null, JSON.stringify(value), value.workerId ?? null, value.queueClass ?? 'normal');
  }
  getRun(id: string): Run | undefined {
    const row = this.db.prepare('SELECT payload_json FROM run WHERE id=?').get(id);
    return row ? run.parse(JSON.parse(String(row.payload_json))) : undefined;
  }
  countReviewBlocks(taskId: string, iteration: number): number {
    const rows = this.db.prepare(`SELECT record.payload_json FROM task_record AS record
      JOIN run ON run.id=record.run_id WHERE record.task_id=? AND run.iteration=?
      AND run.stage='review' AND record.kind='review'`).all(taskId, iteration);
    return rows.filter(row => {
      const record = taskRecord.parse(JSON.parse(String(row.payload_json)));
      return record.kind === 'review' && isBlockingReview(record);
    }).length;
  }
  countFunctionalFailures(taskId: string, iteration: number): number {
    return Number(this.db.prepare(`SELECT count(*) AS n FROM task_record AS record
      JOIN run ON run.id=record.run_id WHERE record.task_id=? AND run.iteration=?
      AND run.stage='functional_verify' AND record.kind='functional_verification'
      AND json_extract(record.payload_json,'$.verdict')='fail'`).get(taskId, iteration)?.n ?? 0);
  }
  setRepairBaseRef(taskId: string, sourceSha: string): void {
    const current = this.getTask(taskId);
    if (!current || current.state !== 'developing' || !/^[a-f0-9]{40}$/.test(sourceSha))
      throw new Error('Repair base does not match a developing Task');
    const next = task.parse({ ...current, baseRef: sourceSha });
    this.db.prepare('UPDATE task SET base_ref=?,payload_json=? WHERE id=? AND state=?')
      .run(sourceSha, JSON.stringify(next), taskId, 'developing');
  }
  replaceRun(input: Run, expectedStatus: Run['status']): void {
    const value = run.parse(input);
    const current = this.getRun(value.id);
    if (!current || current.status !== expectedStatus || current.taskId !== value.taskId ||
        current.iteration !== value.iteration || current.stage !== value.stage)
      throw new Error('Run changed or is missing');
    const result = this.db.prepare(`UPDATE run SET status=?,attempt=?,lease_until=?,agent_kind=?,model=?,session_id=?,workspace_ref=?,
      skill_ref=?,commit_sha=?,usage=?,result_ref=?,ended_at=?,payload_json=?,worker_id=?,queue_class=? WHERE id=? AND status=?`)
      .run(value.status, value.attempt, value.leaseUntil ?? null, value.agentKind ?? null, value.model ?? null, value.sessionId ?? null,
        value.workspaceRef ?? null, value.skillRef ? JSON.stringify(value.skillRef) : null, value.commitSha ?? null,
        value.usage ? JSON.stringify(value.usage) : null, value.resultRef ?? null, value.endedAt ?? null,
        JSON.stringify(value), value.workerId ?? null, value.queueClass ?? 'normal', value.id, expectedStatus);
    if (result.changes !== 1) throw new Error('Run changed or is missing');
  }
  claimRun(workerId: string, at: string, leaseUntil: string, limits: {
    maxConcurrentRuns: number; perRepoConcurrentRuns: number; perAgentConcurrentRuns: number; reservedHumanResume: number;
  }, agentKinds: readonly string[], stages: readonly Run['stage'][] = ['investigate', 'develop'],
  stageFilter?: (run: Run, task: Task) => boolean): Run | undefined {
    return this.transaction(() => {
      if (this.db.prepare(`SELECT 1 FROM run WHERE status='paused'
        AND json_extract(payload_json,'$.processTerminationUnconfirmed')=1 LIMIT 1`).get()) return undefined;
      const active = this.db.prepare(`SELECT r.task_id,r.session_id,r.agent_kind,r.queue_class,t.repo_key FROM run r
        JOIN task t ON t.id=r.task_id WHERE r.status='running'`).all();
      const queued = this.db.prepare(`SELECT r.id,t.repo_key FROM run r JOIN task t ON t.id=r.task_id
        WHERE r.status='queued'
        ORDER BY (r.queue_class='human_resume') DESC,r.priority DESC,r.created_at,r.id`).all();
      for (const row of queued) {
        const candidate = this.getRun(String(row.id))!;
        if (!stages.includes(candidate.stage)) continue;
        const task = this.getTask(candidate.taskId);
        if (task?.state === 'waiting_human' || this.hasInFlightStop(candidate.taskId)) continue;
        if (task && stageFilter && !stageFilter(candidate, task)) continue;
        if (!candidate.agentKind || !agentKinds.includes(candidate.agentKind) ||
            active.length >= limits.maxConcurrentRuns ||
            ((candidate.queueClass ?? 'normal') === 'normal' && active.filter(item => item.queue_class === 'normal').length >=
              limits.maxConcurrentRuns - limits.reservedHumanResume) ||
            active.filter(item => item.repo_key === row.repo_key).length >= limits.perRepoConcurrentRuns ||
            active.filter(item => item.agent_kind === candidate.agentKind).length >= limits.perAgentConcurrentRuns ||
            active.some(item => item.task_id === candidate.taskId ||
              (candidate.sessionId && item.session_id === candidate.sessionId))) continue;
        const claimed = run.parse({ ...candidate, status: 'running', workerId, attempt: candidate.attempt + 1,
          startedAt: at, leaseUntil, questionTerminationVerified: false });
        this.replaceRun(claimed, 'queued');
        return claimed;
      }
      return undefined;
    });
  }
  renewRunLease(runId: string, workerId: string, leaseUntil: string): void {
    this.transaction(() => {
      const current = this.getRun(runId);
      if (!current || current.status !== 'running' || current.workerId !== workerId) throw new Error('Run lease owner changed');
      this.replaceRun({ ...current, leaseUntil }, 'running');
    });
  }
  saveRecord(input: TaskRecord): void {
    const value = taskRecord.parse(input);
    this.db.prepare('INSERT INTO task_record (id,task_id,run_id,event_id,kind,status,subject_sha,idempotency_key,actor,payload_json,at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(value.id, value.taskId, value.runId ?? null, value.eventId ?? null, value.kind,
        'status' in value ? value.status ?? null : null, 'subjectSha' in value ? value.subjectSha ?? null : null,
        'idempotencyKey' in value ? value.idempotencyKey ?? null : null,
        'actor' in value ? JSON.stringify(value.actor) : null, JSON.stringify(value), value.at);
  }
  saveEffectIntent(input: Extract<TaskRecord, { kind: 'effect' }> & { request: NonNullable<Extract<TaskRecord,
    { kind: 'effect' }>['request']> }): Extract<TaskRecord, { kind: 'effect' }> {
    const value = taskRecord.parse(input);
    if (value.kind !== 'effect' || !value.request) throw new Error('Effect intent is missing its request');
    return this.transaction(() => {
      const prior = this.db.prepare("SELECT payload_json FROM task_record WHERE kind='effect' AND idempotency_key=?")
        .get(input.idempotencyKey);
      if (prior) {
        const record = taskRecord.parse(JSON.parse(String(prior.payload_json)));
        if (record.kind !== 'effect' || record.taskId !== input.taskId || record.action !== input.action ||
            JSON.stringify(record.request) !== JSON.stringify(value.request))
          throw new Error('Effect idempotency key conflicts with another request');
        return record;
      }
      if (input.status !== 'pending' || input.subjectSha !== input.request.sourceSha)
        throw new Error('Effect intent must bind its source SHA');
      const owner = this.getTask(input.taskId);
      if (!owner || input.request.repoKey !== owner.repoKey ||
          !owner.mandate.allowedActions.includes(input.action) ||
          owner.mandate.policyVersion !== input.request.policyVersion)
        throw new Error('Effect intent is outside the current Task Mandate');
      this.saveRecord(input);
      return input;
    });
  }
  rearmOpenEffect(id: string): void {
    this.transaction(() => {
      const record = this.getRecord(id);
      if (record?.kind !== 'effect' || record.action !== 'open_pr' || !['uncertain','failed'].includes(record.status) ||
          !record.request || record.receipt) throw new Error('Effect is not eligible for recovery');
      const next = taskRecord.parse({ ...record, status: 'pending' });
      const changed = this.db.prepare('UPDATE task_record SET status=?,payload_json=? WHERE id=? AND status=?')
        .run('pending', JSON.stringify(next), id, record.status);
      if (changed.changes !== 1) throw new Error('Effect changed before recovery');
    });
  }
  abandonOpenEffect(id: string, expectedVersion: number, resolution: NonNullable<EffectRecord['resolution']>): void {
    this.transaction(() => {
      const effect = this.getRecord(id);
      if (effect?.kind !== 'effect' || effect.action !== 'open_pr' ||
          !['pending','uncertain'].includes(effect.status) || effect.receipt || this.getDeliveryDispatch(id))
        throw new Error('PR/MR intent is not idle and unresolved');
      if (this.db.prepare(`SELECT 1 FROM kernel_inbox WHERE kind IN ('delivery',?) AND status='pending'
        AND json_extract(payload_json,'$.event.payload.value.effectId')=?
        AND json_extract(payload_json,'$.event.payload.value.kind') IN ('open_observed','open_reconciled') LIMIT 1`)
        .get(deliveryFactKind, id)) throw new Error('PR/MR receipt is waiting to be applied');
      if (this.db.prepare('UPDATE task SET version=version+1 WHERE id=? AND version=?')
        .run(effect.taskId, expectedVersion).changes !== 1) throw new Error('Task version changed before resolving delivery');
      const next = taskRecord.parse({ ...effect, status: 'abandoned', resolution });
      this.db.prepare("UPDATE task_record SET status='abandoned', payload_json=? WHERE id=?")
        .run(JSON.stringify(next), id);
    });
  }
  private readDeliveryDispatch(row: { record_id: unknown; kind: unknown; status: unknown; payload_json: unknown }): DeliveryDispatch {
    return deliveryDispatch.parse({ ...JSON.parse(String(row.payload_json)),
      recordId: row.record_id, kind: row.kind, status: row.status });
  }
  getDeliveryDispatch(recordId: string): DeliveryDispatch | undefined {
    const row = this.db.prepare('SELECT record_id,kind,status,payload_json FROM delivery_dispatch WHERE record_id=?').get(recordId);
    return row ? this.readDeliveryDispatch(row as Parameters<SqliteStore['readDeliveryDispatch']>[0]) : undefined;
  }
  enqueueDeliveryDispatch(input: DeliveryDispatch): void {
    const { recordId, kind, status, ...work } = deliveryDispatch.parse(input);
    const record = this.getRecord(recordId);
    if (status !== 'queued' || (kind === 'open_pr'
      ? record?.kind !== 'effect' || record.action !== 'open_pr' || !['pending', 'uncertain'].includes(record.status)
      : record?.kind !== 'external_approval' || record.status !== 'pending'))
      throw new Error('Delivery work does not match an executable intent');
    this.db.prepare('INSERT INTO delivery_dispatch(record_id,kind,status,payload_json) VALUES (?,?,?,?)')
      .run(recordId, kind, status, JSON.stringify(work));
  }
  nextDeliveryDispatch(kind: DeliveryDispatch['kind'], status: DeliveryDispatch['status']): DeliveryDispatch | undefined {
    const row = this.db.prepare(`SELECT d.record_id,d.kind,d.status,d.payload_json FROM delivery_dispatch d
      WHERE d.kind=? AND d.status=? AND (d.status='queued' OR NOT EXISTS (
        SELECT 1 FROM kernel_inbox i WHERE i.kind IN ('delivery',?) AND i.status='pending' AND (
          (d.kind='open_pr' AND json_extract(i.payload_json,'$.event.payload.value.kind') IN ('open_observed','open_uncertain','open_not_started')
            AND json_extract(i.payload_json,'$.event.payload.value.effectId')=d.record_id)
          OR (d.kind='external_approval' AND json_extract(i.payload_json,'$.event.payload.value.kind')='external_approval_result'
            AND json_extract(i.payload_json,'$.event.payload.value.approvalId')=d.record_id)
        )
      )) ORDER BY d.rowid LIMIT 1`).get(kind, status, deliveryFactKind);
    return row ? this.readDeliveryDispatch(row as Parameters<SqliteStore['readDeliveryDispatch']>[0]) : undefined;
  }
  claimDeliveryDispatch(kind: DeliveryDispatch['kind']): DeliveryDispatch | undefined {
    return this.transaction(() => {
      const work = this.nextDeliveryDispatch(kind, 'queued');
      if (!work) return undefined;
      if (this.db.prepare("UPDATE delivery_dispatch SET status='running' WHERE record_id=? AND status='queued'")
        .run(work.recordId).changes !== 1) throw new Error('Delivery work changed before claim');
      return { ...work, status: 'running' };
    });
  }
  settleExternalApproval(id: string, status: 'confirmed' | 'uncertain' | 'skipped'): void {
    this.transaction(() => {
      const record = this.getRecord(id);
      if (record?.kind !== 'external_approval' || record.status !== 'pending' ||
          this.db.prepare("UPDATE task_record SET status=?,payload_json=? WHERE id=? AND status='pending'")
            .run(status, JSON.stringify({ ...record, status }), id).changes !== 1)
        throw new Error('External approval intent is not pending');
      this.db.prepare('DELETE FROM delivery_dispatch WHERE record_id=?').run(id);
    });
  }
  settleEffect(id: string, status: 'done' | 'uncertain' | 'failed',
    receipt?: Extract<TaskRecord, { kind: 'effect' }>['receipt']): void {
    this.transaction(() => {
      const record = this.getRecord(id);
      if (record?.kind !== 'effect' || !['pending', 'uncertain'].includes(record.status) ||
          (status === 'done' && !receipt) || (status !== 'done' && receipt))
        throw new Error('Effect intent cannot be settled with this receipt');
      if (receipt && (!record.request || receipt.observedSourceSha !== record.request.sourceSha ||
          receipt.observedTargetSha !== record.request.targetSha ||
          (record.action === 'merge' && (!receipt.merged || !receipt.mergedSha ||
            receipt.changeId !== record.request.changeId))))
        throw new Error('Effect receipt does not match the intent');
      const next = taskRecord.parse({ ...record, status, receipt });
      const changed = this.db.prepare('UPDATE task_record SET status=?,payload_json=? WHERE id=? AND status=?')
        .run(status, JSON.stringify(next), id, record.status);
      if (changed.changes !== 1) throw new Error('Effect intent changed before settlement');
      this.db.prepare('DELETE FROM delivery_dispatch WHERE record_id=?').run(id);
    });
  }
  setEventLinkStatus(taskId: string, eventId: string, from: 'pending' | 'delivered' | 'uncertain',
    to: 'delivered' | 'handled' | 'uncertain' | 'handback'): void {
    const allowed: Record<typeof from, readonly typeof to[]> = {
      pending: ['delivered', 'uncertain', 'handback'], delivered: ['handled', 'uncertain', 'handback'],
      uncertain: ['handback'],
    };
    if (!allowed[from].includes(to)) throw new Error(`Invalid event delivery transition ${from} -> ${to}`);
    this.transaction(() => {
      const row = this.db.prepare("SELECT id,payload_json FROM task_record WHERE task_id=? AND event_id=? AND kind='event_link'")
        .get(taskId, eventId);
      if (!row) throw new Error('Event link is missing');
      const record = taskRecord.parse(JSON.parse(String(row.payload_json)));
      if (record.kind !== 'event_link' || record.status !== from) throw new Error('Event link status changed');
      const next = { ...record, status: to };
      const result = this.db.prepare('UPDATE task_record SET status=?,payload_json=? WHERE id=? AND status=?')
        .run(to, JSON.stringify(next), row.id, from);
      if (result.changes !== 1) throw new Error('Event link status changed');
    });
  }
  handbackEvent(taskId: string, eventId: string, reason: string): void {
    this.transaction(() => {
      const row = this.db.prepare("SELECT status FROM task_record WHERE task_id=? AND event_id=? AND kind='event_link'")
        .get(taskId, eventId);
      if (!row || !['pending', 'delivered', 'uncertain'].includes(String(row.status))) throw new Error('Event cannot be handed back again');
      this.setEventLinkStatus(taskId, eventId, row.status as 'pending' | 'delivered' | 'uncertain', 'handback');
      const changed = this.db.prepare("UPDATE source_event SET status='pending',routing_data=?,lease_until=NULL WHERE id=? AND status='done'")
        .run(JSON.stringify({ excludedTaskId: taskId, handbackReason: reason }), eventId);
      if (changed.changes !== 1) throw new Error('Event was not routed');
      this.enqueueInput(sourceEventMessage.create({ eventId }, 'event-handback'));
    });
  }
  getRecord(id: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT payload_json FROM task_record WHERE id=?').get(id);
    return row ? taskRecord.parse(JSON.parse(String(row.payload_json))) : undefined;
  }
  openQuestionForRun(runId: string): TaskRecord | undefined {
    const row = this.db.prepare("SELECT id FROM task_record WHERE run_id=? AND kind='question' AND status='open' ORDER BY at,id LIMIT 1")
      .get(runId);
    return row ? this.getRecord(String(row.id)) : undefined;
  }
  hasPendingInput(taskId: string): boolean {
    return this.db.prepare("SELECT 1 FROM task_record WHERE task_id=? AND kind='event_link' AND status='pending' LIMIT 1")
      .get(taskId) !== undefined;
  }
  close(): void { this.db.close(); }
}
