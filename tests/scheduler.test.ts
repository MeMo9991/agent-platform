import { stringify } from 'yaml';
import { createConfigFixture } from './config-fixture.js';
import { readConfigDocuments } from '../src/configuration/documents.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startSchedules } from '../src/bootstrap/schedules/scheduler.js';

test('schedule file binds scans to project groups and rejects duplicate identities', () => {
  const config = scheduleConfig.parse({ tasks: createConfigFixture().schedules });
  assert.deepEqual(config.tasks.map(task => [task.id, task.kind, task.intervalSeconds]),
    [['devops-assigned', 'devops-defect-poll', 300], ['agent-platform-prs', 'github-pr-poll', 300]]);
  assert.equal(config.tasks[0]?.projectKey, 'devops-project-cloudbom');
  assert.throws(() => scheduleConfig.parse({ tasks: [config.tasks[0], config.tasks[0]] }), /Duplicate scheduled task ID/);
  assert.throws(() => startSchedules({ tasks: config.tasks.map(task => ({ ...task, enabled: true })) }, {}, () => {}), /No handler/);
});

test('startup rejects duplicate scans, invalid DevOps projects and unknown groups before timers start', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-schedule-'));
  const paths = { local: join(directory, 'local.yaml') };
  const platform = createConfigFixture().platform;
  const schedule = scheduleConfig.parse({ tasks: createConfigFixture().schedules });
  try {
    writeFileSync(paths.local, stringify({ platform, schedules: [schedule.tasks[0],
      { ...schedule.tasks[0], id: 'second-scan' }] }));
    assert.throws(() => readConfigDocuments(paths), /Duplicate scheduled scan for project group/);
    writeFileSync(paths.local, stringify({ platform, schedules: [{ ...schedule.tasks[0], businessProjectId: 0 }] }));
    assert.throws(() => readConfigDocuments(paths), /businessProjectId/);
    writeFileSync(paths.local, stringify({ platform, schedules: [{ ...schedule.tasks[0], projectKey: 'missing' }] }));
    assert.throws(() => readConfigDocuments(paths), /matching project group/);
    writeFileSync(paths.local, stringify({ platform, schedules: [{ ...schedule.tasks[0], id: 'manual:agent-platform' }] }));
    assert.throws(() => readConfigDocuments(paths), /reserved event source ID/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('one scheduler runs independent tasks, skips overlap, reports errors and waits on stop', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const errors: string[] = [];
  const [devops, github] = scheduleConfig.parse({ tasks: createConfigFixture().schedules }).tasks;
  const config = scheduleConfig.parse({ tasks: [
    { ...devops, id: 'slow', enabled: true, intervalSeconds: 1 },
    { ...github, id: 'failing', enabled: true, intervalSeconds: 1 },
    { ...devops, id: 'off', enabled: false, intervalSeconds: 1 },
  ] });
  const stop = startSchedules(config, {
    'devops-defect-poll': async task => { calls.push(task.id); await gate; },
    'github-pr-poll': async task => { calls.push(task.id); throw new Error('expected failure'); },
  }, (id, error) => { errors.push(`${id}: ${String(error)}`); });
  await delay(1100);
  assert.equal(calls.filter(call => call === 'slow').length, 1);
  assert.equal(calls.includes('off'), false);
  assert.equal(errors.some(error => error.includes('failing: Error: expected failure')), true);
  let stopped = false;
  const stopping = stop().then(() => { stopped = true; });
  await delay(0);
  assert.equal(stopped, false);
  release();
  await stopping;
  assert.equal(stopped, true);
});

import { scheduleConfig } from '../src/configuration/schedules.js';
