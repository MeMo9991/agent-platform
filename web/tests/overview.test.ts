import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { OverviewPage, OverviewSummary, OverviewInbox, TaskResolutionHeatmap, overviewMonthRange } from '../src/pages/overview';
import { createElement, Fragment, type ComponentProps } from 'react';
import type { Task } from '../src/shared/types';
import { StatCards } from '../src/components/application/dashboard/stat-cards';

type Inbox = ComponentProps<typeof OverviewInbox>['inbox'];
const empty: Inbox = { events: [], requests: [], tasks: [] };
const task: Task = { id: 'task-1', title: '完成任务示例', scope: 'Test', repoKey: 'repo',
  state: 'closed', iteration: 1, priority: 0, version: 1, updatedAt: '2026-12-09T00:00:00Z',
  mandate: { goal: 'Test', allowedActions: [], policyVersion: 'p1', authority: { kind: 'trusted_rule' } } };
const render = (inbox: Inbox) => renderToStaticMarkup(createElement(Fragment, null,
  createElement(OverviewSummary, { inbox, month: new Date(2026, 11, 9) }),
  createElement(OverviewInbox, { inbox, projectByRepo: { repo: '项目' } })));

test('missing daily data is reported explicitly instead of drawing a false zero-usage chart', () => {
  const html = renderToStaticMarkup(createElement(OverviewSummary, { month: new Date(2026, 11, 9), inbox: {
    ...empty, workerUsage: [{ kind: 'qoder', credits: 183.7, totalRuns: 45, reportedRuns: 31 }],
  } }));
  assert.match(html, /每日用量暂不可用/);
  assert.match(html, /183.7/);
  assert.doesNotMatch(html, /repeat\(31, minmax\(0, 1fr\)\)/);
});

test('monthly resolution heatmap shows the total and never invents missing data', () => {
  const html = renderToStaticMarkup(createElement(TaskResolutionHeatmap, { month: new Date(2026, 11, 9),
    values: [{ day: 1, count: 2 }, { day: 4, count: 3 }] }));
  assert.match(html, /本月任务解决/);
  assert.match(html, /5<\/strong> 项/);
  assert.match(html, /2026年12月任务解决热力图/);
  assert.match(html, /w-heatmap/);
  for (let week = 1; week <= 5; week++) assert.match(html, new RegExp(`第${week}周`));
  assert.doesNotMatch(html, /第6周/);
  const missing = renderToStaticMarkup(createElement(TaskResolutionHeatmap, { month: new Date(2026, 11, 9) }));
  assert.match(missing, /正在读取本月解决记录/);
  assert.doesNotMatch(missing, /0<\/strong> 项/);
  const emptyMonth = renderToStaticMarkup(createElement(TaskResolutionHeatmap, { month: new Date(2028, 1, 9), values: [] }));
  assert.match(emptyMonth, /0<\/strong> 项/);
  assert.match(emptyMonth, /2028年2月任务解决热力图/);
  const sixWeeks = renderToStaticMarkup(createElement(TaskResolutionHeatmap, { month: new Date(2026, 7, 1), values: [] }));
  assert.match(sixWeeks, /第6周/);
});

test('daily bars use a zero baseline and keep the month total at rest', () => {
  const html = renderToStaticMarkup(createElement(StatCards, { stats: [
    { label: 'qoder', value: '30', delta: 'credits', deltaColor: 'neutral', series: [0, 10, 20] },
  ] }));
  for (const height of [0, 50, 100]) assert.match(html, new RegExp(`height:${height}%`));
  assert.match(html, />30<\/p>/);
});

test('summary shows the monthly resolution heatmap beside daily worker bars', () => {
  const html = renderToStaticMarkup(createElement(OverviewSummary, { month: new Date(2026, 11, 9), inbox: {
    ...empty, workerUsage: [{ kind: 'qoder', credits: 75, reportedRuns: 3, totalRuns: 4,
      daily: [{ day: 1, credits: 25 }, { day: 2, credits: null }, { day: 3, credits: 50 }] }],
  } }));
  assert.match(html, /data-worker-count="1"/);
  for (const label of ['本月任务解决', '本月用量 · qoder']) assert.match(html, new RegExp(label));
  assert.match(html, /repeat\(31, minmax\(0, 1fr\)\)/);
  assert.match(html, /12月1日：25 credits/);
  assert.match(html, /12月2日：尚未上报 credits/);
  assert.match(html, /12月31日：0 credits/);
  assert.match(html, />75<\/p>/);
  assert.match(html, /3\/4 次运行已上报/);
  assert.doesNotMatch(html, /role="meter"|NaN|Infinity/);
});

test('worker cards follow registration order and cap the dynamic grid at four', () => {
  for (const count of [0, 1, 2, 3, 4, 5]) {
    const workerUsage = Array.from({ length: count }, (_, i) => ({ kind: `worker-${i}`, credits: i ? null : 0,
      totalRuns: i ? 1 : 0, reportedRuns: 0, daily: [] }));
    const html = renderToStaticMarkup(createElement(OverviewSummary, { month: new Date(2028, 1, 9), inbox: { ...empty, workerUsage } }));
    assert.match(html, new RegExp(`data-worker-count="${Math.min(4, count)}"`));
    assert.equal((html.match(/本月用量 ·/g) ?? []).length, Math.min(4, count));
    if (count) assert.match(html, /repeat\(29, minmax\(0, 1fr\)\)/);
    assert.doesNotMatch(html, /worker-4|NaN|Infinity/);
  }
});

test('overview shows a board title above four task lanes', () => {
  const html = render(empty);
  assert.doesNotMatch(html, /overview-completed-heading|查看全部/);
  for (const label of ['待处理', '运行中', '已阻塞', '已完成']) assert.match(html, new RegExp(`暂无${label}`));
  assert.match(html, /<h2 id="task-board-title">任务看板<\/h2><div class="overview-task-panel"><div class="inbox-board"/);
  assert.equal((html.match(/class="inbox-lane"/g) ?? []).length, 4);
});

test('the completed lane keeps all returned cards and its keyboard-accessible scroll region', () => {
  const completed = Array.from({ length: 24 }, (_, i) => ({ ...task, id: `task-${i}`, title: `完成任务 ${i}` }));
  const html = render({ ...empty, completed });
  assert.equal((html.match(/class="inbox-card"/g) ?? []).length, 24);
  assert.match(html, />24</);
  assert.match(html, /完成任务 0/);
  assert.match(html, /完成任务 5/);
  assert.match(html, /完成任务 23/);
  assert.match(html, /role="region" aria-labelledby="[^"]+" tabindex="0"/);
  assert.match(html, /href="#\/tasks\/task-0"/);
  assert.ok(html.indexOf('完成任务 0') < html.indexOf('完成任务 5'));
  assert.equal(completed.length, 24);
});

test('summary and four-lane board stay together for every actionable inbox category', () => {
  const at = task.updatedAt;
  const active: Inbox[] = [
    { ...empty, events: [{ id: 'event', title: '待路由', body: '', status: 'needs_human', sourceId: 'source', receivedAt: at, attachments: [] }] },
    { ...empty, requests: [{ id: 'request', taskId: task.id, kind: 'question', at, taskUpdatedAt: at }] },
    { ...empty, notices: [{ id: 'notice', title: '未连接', detail: '连接提醒', checkedAt: at }] },
    { ...empty, running: [{ id: 'run', taskId: task.id, stage: 'develop', title: '运行任务', repoKey: 'repo', taskUpdatedAt: at }] },
    { ...empty, tasks: [{ ...task, state: 'blocked' }] },
  ];
  for (const inbox of [empty, ...active]) {
    const html = render(inbox);
    assert.match(html, /class="inbox-board"/);
    assert.match(html, /class="overview-summary"/);
    assert.equal((html.match(/class="inbox-lane"/g) ?? []).length, 4);
    assert.doesNotMatch(html, /overview-completed-heading|查看全部/);
  }
});


test('pending summary counts the same actionable items as the pending lane', () => {
  const at = task.updatedAt;
  const html = render({ ...empty,
    events: [{ id: 'event', title: '事件', body: '', status: 'needs_human', sourceId: 'source', receivedAt: at, attachments: [] }],
    requests: [{ id: 'question', taskId: task.id, kind: 'question', at, taskUpdatedAt: at }],
    notices: [{ id: 'notice', title: '提醒', detail: '连接提醒', checkedAt: at }],
    tasks: [{ ...task, state: 'blocked' }], completed: [task],
  });
  assert.match(html, /待解决 <strong>3<\/strong> 项/);
  assert.match(html, /待处理<\/h2><span>3<\/span>/);
  assert.doesNotMatch(html, /overview-heatmap-legend|新的任务会显示/);
});

test('all four lanes retain accessible scroll regions even when empty', () => {
  const html = render(empty);
  assert.equal((html.match(/class="inbox-scroll" role="region"/g) ?? []).length, 4);
  assert.equal((html.match(/tabindex="0"/g) ?? []).length, 4);
  assert.match(html, /待解决 <strong>0<\/strong> 项/);
  for (const hint of ['新任务将在这里显示', '任务启动后显示在这里', '需要介入的任务将在这里显示', '已完成的任务将在这里显示']) assert.ok(html.includes(hint));
  assert.match(html, /暂无运行中的任务/);
  assert.equal((html.match(/class="inbox-lane-empty"><svg/g) ?? []).length, 4);
});


test('overview header exposes month selection and the live update indicator without a submit action', () => {
  const html = renderToStaticMarkup(createElement(OverviewPage));
  assert.doesNotMatch(html, /查看任务进展与本月运行情况/);
  assert.match(html, /查看月份/);
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  assert.ok(html.includes(`${now.getFullYear()} 年 ${now.getMonth() + 1} 月`));
  assert.ok(!html.includes(`${next.getFullYear()} 年 ${next.getMonth() + 1} 月`));
  assert.doesNotMatch(html, /href="#\/new"|提交任务/);
  assert.match(html, /class="live-indicator">每 60 秒更新/);
  assert.equal((html.match(/持续发现任务中/g) ?? []).length, 1);
  assert.match(html, /class="overview-discovery"><span class="system-dot" aria-hidden="true"><\/span>持续发现任务中/);
});

test('selected month range uses local calendar boundaries across leap years and year rollover', () => {
  for (const [year, month, days] of [[2026, 11, 31], [2028, 1, 29], [2027, 1, 28]]) {
    const range = overviewMonthRange(new Date(year!, month!, 15));
    const start = new Date(range.get('from')!);
    const end = new Date(range.get('to')!);
    assert.equal(start.getFullYear(), year);
    assert.equal(start.getMonth(), month);
    assert.equal(start.getDate(), 1);
    assert.equal(start.getHours(), 0);
    assert.equal(end.getTime(), new Date(year!, month! + 1, 1).getTime());
    assert.equal(new Date(end.getTime() - 1).getDate(), days);
  }
});


test('today resolutions stays independent of the selected monthly total and preserves missing data', () => {
  for (const month of [new Date(2026, 11, 10), new Date(2026, 10, 1)]) {
    const html = renderToStaticMarkup(createElement(OverviewSummary, { month, inbox: {
      ...empty, taskResolutions: [{ day: 1, count: 6 }], todayResolved: 2,
    } }));
    assert.match(html, /6<\/strong> 项/);
    assert.match(html, /今天已解决<\/h3><p class="overview-resolution-total"><strong>2<\/strong> 项/);
  }
  const zero = renderToStaticMarkup(createElement(OverviewSummary, { month: new Date(), inbox: { ...empty, todayResolved: 0 } }));
  assert.match(zero, /今天已解决<\/h3><p class="overview-resolution-total"><strong>0<\/strong> 项/);
  const missing = renderToStaticMarkup(createElement(OverviewSummary, { month: new Date(), inbox: empty }));
  assert.match(missing, /今天已解决<\/h3><p class="overview-resolution-total">—/);
});
