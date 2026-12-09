import { useEffect, useId, useState, type ReactNode } from 'react';
import { RiAlertLine, RiCheckboxCircleLine, RiFlashlightLine, RiInbox2Line, RiCoinsLine } from '@remixicon/react';
import { Focusable, Link, Tooltip, TooltipTrigger } from 'react-aria-components';
import { Chip, type ChipColor } from '@/components/base/badges/chip';
import HeatMapExport from '@uiw/react-heat-map';
import { StatCards, type Stat } from '@/components/application/dashboard/stat-cards';
import { Badge } from '@/components/ui';
import { ScrollFade, useScrollFade } from '@/components/foundations/scroll-fade/scroll-fade';
import { api } from '../app/api';
import type { Event, RecordItem, Task } from '../shared/types';

// The package's CommonJS default export is nested when loaded directly by Node.
const HeatMap = (HeatMapExport as unknown as { default?: typeof HeatMapExport }).default ?? HeatMapExport;

type Overview = { pendingEvents: number; runningWorkers: number; enabledSources: number; workerCapacity: number | null };
type InboxNotice = { id: string; title: string; detail: string; checkedAt: string };
type InboxRun = { id: string; taskId: string; stage: string; title: string; repoKey: string; taskUpdatedAt: string };
type WorkerUsage = { kind: string; credits: number | null; totalRuns: number; reportedRuns: number; daily?: { day: number; credits: number | null }[] };
type Inbox = { events: Event[]; requests: (RecordItem & { taskTitle?: string; repoKey?: string; taskUpdatedAt: string })[]; tasks: Task[];
  notices?: InboxNotice[]; running?: InboxRun[]; completed?: Task[]; taskCredits?: Record<string, number | null>;
  taskModels?: Record<string, string | null>; workerUsage?: WorkerUsage[]; taskResolutions?: { day: number; count: number }[] };
const approvalTitles: Record<string, string> = {
  edit_policy: '开发前策略审批', investigation: '开始调查审批', continue: '继续验证审批', functional_review: '功能验证异常审批', manual_delivery: '人工交付审批',
};
const actions: Record<string, string> = { open_pr: '提交 PR', merge: '合并', release: '发布', rollback: '回滚' };
function requestTitle(request: RecordItem) {
  const proposal = request.request;
  if (request.kind === 'question') return 'Agent 提问';
  if (request.reapproval) return '目标分支已更新，需重新审批 PR/MR';
  if (proposal?.action) return `${actions[proposal.action] ?? proposal.action}审批`;
  return approvalTitles[proposal?.kind ?? ''] ?? '范围变更审批';
}

function BoardColumn({ title, count, tone, icon: Icon, children }: {
  title: string; count: number; tone: string; icon: typeof RiAlertLine; children: ReactNode;
}) {
  const heading = useId();
  const { progress, onScroll, reset } = useScrollFade();
  useEffect(() => { if (!count) reset(); }, [count, reset]);
  return <section className="inbox-lane" data-tone={tone} aria-labelledby={heading}>
    <header className="inbox-lane-heading"><Icon aria-hidden /><h2 id={heading}>{title}</h2><span>{count}</span></header>
    {count ? <div className="inbox-scroll-wrap">
      <div className="inbox-scroll" role="region" aria-labelledby={heading} tabIndex={0} onScroll={onScroll}>
        <ul role="list" className="inbox-cards">{children}</ul>
      </div>
      <ScrollFade progress={progress} surfaceClassName="from-background-secondary-default" />
    </div> : <p className="inbox-lane-empty"><span>暂无{title}</span></p>}
  </section>;
}

function taskActionsUrl(id: string) {
  return `#/tasks/${encodeURIComponent(id)}/actions`;
}

function BoardCard({ title, meta, repoKey, projectKey, model, credits, showUsage = false, updatedAt, label, labelColor = 'yellow', href }: {
  title: string; meta?: string; repoKey?: string; projectKey?: string; model?: string | null; credits?: number | null;
  showUsage?: boolean; updatedAt?: string; label?: string; labelColor?: ChipColor; href?: string;
}) {
  const usage = showUsage && <Chip color="gray" variant="caption" className="inbox-card-tokens"
    title={`${model ?? '未知模型'}：${credits == null ? 'Qoder 尚未上报 credits 用量' : `累计已上报 ${credits.toLocaleString('en-US', { maximumFractionDigits: 0 })} credits`}`}>
    <span className="truncate">{model ?? '未知模型'}{credits == null ? '' : `-${credits.toLocaleString('en-US', { maximumFractionDigits: 0 })}credits`}</span>
  </Chip>;
  const content = <>
    <span className="inbox-card-heading">
      <span className="inbox-card-project" dir="auto">
        {projectKey && <><span>{projectKey}</span><span aria-hidden> &gt; </span></>}{repoKey ?? meta ?? '系统'}
      </span>
      {updatedAt && <time dateTime={updatedAt} className="inbox-card-date" title="更新时间">
        {new Date(updatedAt).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })}
      </time>}
    </span>
    <span className="inbox-card-title" dir="auto">{title}</span>
    {(label || usage) && <span className="inbox-card-footer">
      {label && <span className="inbox-card-status"><Badge color={labelColor}>{label}</Badge></span>}
      {usage}
    </span>}
  </>;
  return <li className="inbox-card">
    <TooltipTrigger>
      {href ? <Link href={href} className="inbox-card-action">{content}</Link>
        : <Focusable><div className="inbox-card-content">{content}</div></Focusable>}
      <Tooltip className="text-preview-tooltip">
        <div dir="auto" aria-hidden>{title}</div>
        {meta && <div className="inbox-card-tooltip-meta" dir="auto">{meta}</div>}
        {repoKey && <div className="inbox-card-tooltip-meta" dir="auto">{projectKey ? `${projectKey} > ${repoKey}` : repoKey}</div>}
        {showUsage && credits == null && <div className="inbox-card-tooltip-meta">Qoder 尚未上报 credits 用量</div>}
      </Tooltip>
    </TooltipTrigger>
  </li>;
}

export function OverviewPage({ projectGroups = [] }: { projectGroups?: { projectKey: string; repoKeys: string[] }[] }) {
  const projectByRepo = Object.fromEntries(projectGroups.flatMap(group => group.repoKeys.map(repoKey => [repoKey, group.projectKey])));
  const [overview, setOverview] = useState<Overview>();
  const [inbox, setInbox] = useState<Inbox>();
  const [error, setError] = useState('');
  const [month, setMonth] = useState(() => new Date());
  useEffect(() => { let live = true;
    const refresh = () => {
      const now = new Date();
      const period = new URLSearchParams({
        from: new Date(now.getFullYear(), now.getMonth(), 1).toISOString(),
        to: new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString(),
      });
      return Promise.all([api<Overview>('/api/overview'), api<Inbox>(`/api/inbox?${period}`)])
        .then(([o, i]) => { if (live) { setOverview(o); setInbox(i); setMonth(now); setError(''); } })
        .catch(cause => { if (live) setError(String(cause)); });
    };
    void refresh(); const timer = setInterval(refresh, 60_000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  return <div className="stack overview"><header className="page-heading"><div>
    <h1>待办总览</h1>
    {overview && <div className="system-strip">
      <span>来源 {overview.enabledSources} 个已启用</span>
      <span>待路由事件 {overview.pendingEvents} 条</span>
      <span>Worker 使用 {overview.runningWorkers} / {overview.workerCapacity ?? '—'}</span>
    </div>}</div><span className="live-indicator"><span /> 每 60 秒更新 · {month.getFullYear()} 年 {month.getMonth() + 1} 月</span></header>
    {error && <p role="alert" className="error">{error}</p>}
    {!overview && !error && <p>正在加载工作台…</p>}
    {inbox && !error && <OverviewSummary inbox={inbox} month={month} />}
    {inbox && !error && <OverviewInbox inbox={inbox} projectByRepo={projectByRepo} />}
  </div>;
}

export function OverviewSummary({ inbox, month }: { inbox: Inbox; month: Date }) {
  const idle = !inbox.events.length && !inbox.requests.length && !(inbox.notices?.length ?? 0)
    && !(inbox.running?.length ?? 0) && !inbox.tasks.length;
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const labels = Array.from({ length: days }, (_, day) => `${month.getMonth() + 1}月${day + 1}日`);
  const format = (value: number) => value.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  const workers: Stat[] = (inbox.workerUsage ?? []).slice(0, 4).map(worker => {
    const hasDaily = Array.isArray(worker.daily);
    const daily = new Map(worker.daily?.map(item => [item.day, item.credits]));
    const series = labels.map((_, day) => daily.has(day + 1) ? daily.get(day + 1) ?? -1 : 0);
    const formatDay = (value: number) => value < 0 ? '尚未上报' : format(value);
    const status = !worker.totalRuns ? '本月暂无运行记录'
      : worker.credits == null ? '本月尚未上报 credits'
      : `${worker.reportedRuns}/${worker.totalRuns} 次运行已上报`;
    return { label: `本月用量 · ${worker.kind}`, icon: RiCoinsLine,
      value: worker.credits == null ? '尚未上报' : format(worker.credits), delta: 'credits', deltaColor: 'neutral',
      series: hasDaily ? series : [], seriesLabels: labels, format: formatDay, caption: '每日用量暂不可用',
      hint: `${worker.kind}，${status}。${hasDaily ? labels.map((label, day) => `${label}：${formatDay(series[day])} credits`).join('；') : '每日用量暂不可用'}` };
  });
  return <div className="overview-summary" data-worker-count={workers.length}>
    <div className="overview-summary-description"><RiCheckboxCircleLine aria-hidden />
      <div><h2>🐝 持续发现任务中...</h2>
        <p>{idle ? '新的任务会显示在下方看板。' : '查看待处理事项、运行进展与阻塞原因。'}</p></div>
    </div>
    <div className="overview-summary-cards">
    <TaskResolutionHeatmap month={month} values={inbox.taskResolutions} />
    {!!workers.length && <div className="overview-usage" aria-label="本月 Worker 每日用量" role="group">
      <StatCards stats={workers} variant="sparkline" chart="bars" columns={workers.length === 1 ? 1 : 2} className="overview-worker-cards" />
    </div>}
    </div>
  </div>;
}

export function TaskResolutionHeatmap({ month, values }: { month: Date; values?: { day: number; count: number }[] }) {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const last = new Date(month.getFullYear(), month.getMonth(), days);
  const weeks = Math.ceil((first.getDay() + days) / 7);
  const total = values?.reduce((sum, item) => sum + item.count, 0) ?? 0;
  const date = (day: number) => `${month.getFullYear()}/${month.getMonth() + 1}/${day}`;
  const palette = { 0: 'var(--color-background-tertiary-default)', 2: 'var(--color-accent-200)',
    4: 'var(--color-accent-400)', 8: 'var(--color-accent-600)', 9: 'var(--color-accent-800)' };
  return <section className="overview-resolutions" aria-labelledby="resolution-title">
    <header><h2 id="resolution-title">本月任务解决</h2><span>{values ? `${total} 项` : '加载中'}</span></header>
    {values ? <div className="overview-heatmap-body">
      <div className="overview-heatmap-weekdays" aria-hidden>{['日', '一', '二', '三', '四', '五', '六'].map(label => <span key={label}>{label}</span>)}</div>
      <HeatMap startDate={first} endDate={last} value={values.filter(item => item.count > 0).map(item => ({ date: date(item.day), count: item.count }))}
      width="100%" height={124} rectSize={16} space={1} monthLabels={false} legendCellSize={0}
      weekLabels={false} panelColors={palette} rectProps={{ rx: 2, style: { cursor: 'default' } }}
      aria-label={`${month.getFullYear()}年${month.getMonth() + 1}月任务解决热力图，共 ${total} 项`}
      rectRender={(props, item) => {
        const inMonth = item.date.startsWith(`${month.getFullYear()}/${month.getMonth() + 1}/`);
        const label = `${item.date}：解决 ${item.count ?? 0} 个任务`;
        // 首列距 body 左缘 30px（与星期列留空隙），末列距右缘 12px；-5 抵消组件内置 translate(5)
        const ratio = item.column / (weeks - 1);
        return <rect {...props} x={`calc(${ratio * 100}% + ${25 - ratio * 58}px)`}
          visibility={inMonth ? undefined : 'hidden'} tabIndex={inMonth ? 0 : undefined}
          role="img" aria-label={label}><title>{label}</title></rect>;
      }} /></div> : <p className="muted">正在读取本月解决记录…</p>}
    <div className="overview-heatmap-legend" aria-label="颜色越深，解决任务越多"><span>少</span>
      {Object.entries(palette).map(([level, color]) => <i key={level} style={{ background: color }} aria-hidden />)}<span>多</span>
    </div>
  </section>;
}

export function OverviewInbox({ inbox, projectByRepo = {} }: { inbox: Inbox; projectByRepo?: Record<string, string> }) {
  const pending = inbox.events.length + inbox.requests.length + (inbox.notices?.length ?? 0);
  return <section className="overview-tasks" aria-labelledby="task-board-title"><h2 id="task-board-title">任务看板</h2>
    <div className="overview-task-panel"><div className="inbox-board">
      <BoardColumn title="待处理" count={pending}
        tone="events" icon={RiInbox2Line}>
        {inbox.notices?.map(item => <BoardCard key={item.id} title={item.title} meta={item.detail} updatedAt={item.checkedAt} label="未连接" />)}
        {inbox.events.map(event => <BoardCard key={event.id} title={event.title} meta={event.sourceId} repoKey={event.repoKey}
          projectKey={projectByRepo[event.repoKey ?? '']} updatedAt={event.receivedAt} label="待路由"
          href={event.taskId ? taskActionsUrl(event.taskId) : `#/events/${encodeURIComponent(event.id)}`} />)}
        {inbox.requests.map(request => <BoardCard key={request.id}
          title={request.taskTitle ?? `任务 ${request.taskId.slice(0, 8)}`} meta={requestTitle(request)} repoKey={request.repoKey}
          projectKey={projectByRepo[request.repoKey ?? '']} updatedAt={request.taskUpdatedAt}
          label={request.kind === 'question' ? '待回答' : '待审批'}
          href={taskActionsUrl(request.taskId)} />)}
      </BoardColumn>
      <BoardColumn title="运行中" count={inbox.running?.length ?? 0} tone="running" icon={RiFlashlightLine}>
        {inbox.running?.map(run => <BoardCard key={run.id} title={run.title} meta={run.stage} repoKey={run.repoKey}
          projectKey={projectByRepo[run.repoKey]} credits={inbox.taskCredits?.[run.taskId]}
          showUsage model={inbox.taskModels?.[run.taskId]} updatedAt={run.taskUpdatedAt}
          label="running" labelColor="lime" href={`#/tasks/${encodeURIComponent(run.taskId)}`} />)}
      </BoardColumn>
      <BoardColumn title="已阻塞" count={inbox.tasks.length} tone="blocked" icon={RiAlertLine}>
        {inbox.tasks.map(task => <BoardCard key={task.id} title={task.title} repoKey={task.repoKey}
          projectKey={projectByRepo[task.repoKey]} updatedAt={task.updatedAt}
          label={task.state} labelColor="rose" href={taskActionsUrl(task.id)} />)}
      </BoardColumn>
      <BoardColumn title="已完成" count={inbox.completed?.length ?? 0} tone="completed" icon={RiCheckboxCircleLine}>
        {inbox.completed?.map(task => <BoardCard key={task.id} title={task.title} repoKey={task.repoKey}
          projectKey={projectByRepo[task.repoKey]} credits={inbox.taskCredits?.[task.id]}
          showUsage model={inbox.taskModels?.[task.id]} updatedAt={task.updatedAt}
          label={task.state} labelColor="blue" href={`#/tasks/${encodeURIComponent(task.id)}`} />)}
      </BoardColumn>
    </div></div></section>;
}
