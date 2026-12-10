import { useEffect, useId, useState, type ReactNode } from 'react';
import { RiAlertLine, RiCheckboxCircleLine, RiFlashlightLine, RiInbox2Line, RiPlayCircleLine, RiCalendarLine } from '@remixicon/react';
import { Focusable, Link, Tooltip, TooltipTrigger } from 'react-aria-components';
import { Chip, type ChipColor } from '@/components/base/badges/chip';
import HeatMapExport from '@uiw/react-heat-map';
import { StatCards, type Stat } from '@/components/application/dashboard/stat-cards';
import { Badge } from '@/components/ui';
import { ScrollFade, useScrollFade } from '@/components/foundations/scroll-fade/scroll-fade';
import { api } from '../app/api';
import { Select, SelectItem } from '@/components/base/select/select';
import type { Event, RecordItem, Task } from '../shared/types';

// The package's CommonJS default export is nested when loaded directly by Node.
const HeatMap = (HeatMapExport as unknown as { default?: typeof HeatMapExport }).default ?? HeatMapExport;

type Overview = { pendingEvents: number; runningWorkers: number; enabledSources: number; workerCapacity: number | null };
type InboxNotice = { id: string; title: string; detail: string; checkedAt: string };
type InboxRun = { id: string; taskId: string; stage: string; title: string; repoKey: string; taskUpdatedAt: string };
type WorkerUsage = { kind: string; credits: number | null; totalRuns: number; reportedRuns: number; daily?: { day: number; credits: number | null }[] };
type Inbox = { events: Event[]; requests: (RecordItem & { taskTitle?: string; repoKey?: string; taskUpdatedAt: string })[]; tasks: Task[];
  notices?: InboxNotice[]; running?: InboxRun[]; completed?: Task[]; taskCredits?: Record<string, number | null>;
  todayResolved?: number; taskModels?: Record<string, string | null>; workerUsage?: WorkerUsage[]; taskResolutions?: { day: number; count: number }[] };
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

function pendingCount(inbox: Inbox) {
  return inbox.events.length + inbox.requests.length + (inbox.notices?.length ?? 0);
}

function BoardColumn({ title, count, tone, icon: Icon, emptyHint, children }: {
  title: string; count: number; tone: string; icon: typeof RiAlertLine; emptyHint: string; children: ReactNode;
}) {
  const heading = useId();
  const EmptyIcon = tone === 'running' ? RiPlayCircleLine : Icon;
  const { progress, onScroll, reset } = useScrollFade();
  useEffect(() => { if (!count) reset(); }, [count, reset]);
  return <section className="inbox-lane" data-tone={tone} aria-labelledby={heading}>
    <header className="inbox-lane-heading"><Icon aria-hidden /><h2 id={heading}>{title}</h2><span>{count}</span></header>
    <div className="inbox-scroll-wrap">
      <div className="inbox-scroll" role="region" aria-labelledby={heading} tabIndex={0} onScroll={onScroll}>
        {count ? <ul role="list" className="inbox-cards">{children}</ul>
          : <div className="inbox-lane-empty"><EmptyIcon aria-hidden />
            <span>暂无{title}{tone === 'running' ? '的' : ''}任务</span><p>{emptyHint}</p>
          </div>}
      </div>
      <ScrollFade progress={progress} surfaceClassName="from-background-primary-default" />
    </div>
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

export function overviewMonthRange(month: Date) {
  return new URLSearchParams({
    from: new Date(month.getFullYear(), month.getMonth(), 1).toISOString(),
    to: new Date(month.getFullYear(), month.getMonth() + 1, 1).toISOString(),
  });
}

export function OverviewPage({ projectGroups = [] }: { projectGroups?: { projectKey: string; repoKeys: string[] }[] }) {
  const projectByRepo = Object.fromEntries(projectGroups.flatMap(group => group.repoKeys.map(repoKey => [repoKey, group.projectKey])));
  const [overview, setOverview] = useState<Overview>();
  const [inbox, setInbox] = useState<Inbox>();
  const [error, setError] = useState('');
  const [month, setMonth] = useState(() => new Date());
  const monthKey = `${month.getFullYear()}-${month.getMonth() + 1}`;
  const monthLabel = `${month.getFullYear()} 年 ${month.getMonth() + 1} 月`;
  const months = Array.from({ length: 25 }, (_, offset) => {
    const date = new Date(month.getFullYear(), month.getMonth() + offset - 12, 1);
    return { id: `${date.getFullYear()}-${date.getMonth() + 1}`, label: `${date.getFullYear()} 年 ${date.getMonth() + 1} 月`, date };
  }).filter(item => item.date.getTime() <= Date.now());
  useEffect(() => { let live = true;
    const refresh = () => {
      const today = new Date();
      const sameMonth = month.getFullYear() === today.getFullYear() && month.getMonth() === today.getMonth();
      const todayRange = new URLSearchParams({
        from: new Date(today.getFullYear(), today.getMonth(), today.getDate()).toISOString(),
        to: new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).toISOString(),
      });
      return Promise.all([api<Overview>('/api/overview'), api<Inbox>(`/api/inbox?${overviewMonthRange(month)}`),
        sameMonth ? Promise.resolve(undefined) : api<Inbox>(`/api/inbox?${todayRange}`)])
        .then(([o, i, daily]) => { if (live) {
          const todayResolved = (daily ?? i).taskResolutions?.filter(item => item.day === today.getDate()).reduce((sum, item) => sum + item.count, 0);
          setOverview(o); setInbox({ ...i, todayResolved }); setError('');
        } })
        .catch(cause => { if (live) setError(String(cause)); });
    };
    void refresh(); const timer = setInterval(refresh, 60_000);
    return () => { live = false; clearInterval(timer); };
  }, [month]);
  return <div className="stack overview"><header className="page-heading overview-heading"><div>
    <h1>待办总览</h1>
    </div><div className="overview-heading-actions">
      <Select size="sm" aria-label="查看月份" selectedKey={monthKey} className="overview-month-select" popoverClassName="w-40"
        renderValue={<><RiCalendarLine aria-hidden /><span>{monthLabel}</span></>}
        onSelectionChange={key => {
          const selected = months.find(item => item.id === key);
          if (selected && selected.id !== monthKey) { setMonth(selected.date); setInbox(undefined); setError(''); }
        }}>
        {months.map(item => <SelectItem key={item.id} id={item.id} textValue={item.label}>{item.label}</SelectItem>)}
      </Select>
    </div></header>
    <div className="overview-status" role="group" aria-label="系统运行状态">
      <span className="overview-discovery"><span className="system-dot" aria-hidden />持续发现任务中</span>
      {overview && <div className="system-strip">
        <span>来源 {overview.enabledSources} 个已启用</span>
        <span>待路由事件 {overview.pendingEvents} 条</span>
        <span>Worker {overview.runningWorkers} / {overview.workerCapacity ?? '—'}</span>
      </div>}
      <span className="live-indicator">每 60 秒更新</span>
    </div>
    {error && <p role="alert" className="error">{error}</p>}
    {!inbox && !error && <p role="status">正在加载所选月份…</p>}
    {inbox && !error && <OverviewSummary inbox={inbox} month={month} />}
    {inbox && !error && <OverviewInbox inbox={inbox} projectByRepo={projectByRepo} />}
  </div>;
}

export function OverviewSummary({ inbox, month }: { inbox: Inbox; month: Date }) {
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
    return { label: `本月用量 · ${worker.kind}`,
      value: worker.credits == null ? '尚未上报' : format(worker.credits), delta: 'credits', deltaColor: 'neutral',
      series: hasDaily ? series : [], seriesLabels: labels, format: formatDay, caption: '每日用量暂不可用',
      hint: `${worker.kind}，${status}。${hasDaily ? labels.map((label, day) => `${label}：${formatDay(series[day])} credits`).join('；') : '每日用量暂不可用'}` };
  });
  return <div className="overview-summary" data-worker-count={workers.length}>
    <div className="overview-summary-cards">
    <TaskResolutionHeatmap month={month} values={inbox.taskResolutions} pending={pendingCount(inbox)} todayResolved={inbox.todayResolved} />
    {!!workers.length && <div className="overview-usage" aria-label="本月 Worker 每日用量" role="group">
      <StatCards stats={workers} columns={workers.length === 1 ? 1 : 2} className="overview-worker-cards" />
    </div>}
    </div>
  </div>;
}

export function TaskResolutionHeatmap({ month, values, pending, todayResolved }: { month: Date; values?: { day: number; count: number }[]; pending?: number; todayResolved?: number }) {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const last = new Date(month.getFullYear(), month.getMonth(), days);
  const weeks = Math.ceil((first.getDay() + days) / 7);
  const total = values?.reduce((sum, item) => sum + item.count, 0) ?? 0;
  const date = (day: number) => `${month.getFullYear()}/${month.getMonth() + 1}/${day}`;
  const palette = { 0: 'var(--color-background-tertiary-default)', 2: 'var(--color-accent-200)',
    4: 'var(--color-accent-400)', 8: 'var(--color-accent-600)', 9: 'var(--color-accent-800)' };
  return <section className="overview-resolutions" aria-labelledby="resolution-title">
    <div className="overview-resolution-copy overview-resolution-today"><h3>今天已解决</h3>
      <p className="overview-resolution-total">{todayResolved === undefined ? '—' : <><strong>{todayResolved}</strong> 项</>}</p>
      {pending !== undefined && <p className="overview-resolution-pending">待解决 <strong>{pending}</strong> 项</p>}
    </div>
    <div className="overview-resolution-copy overview-resolution-month"><h2 id="resolution-title">本月任务解决</h2>
      <p className="overview-resolution-total">{values ? <><strong>{total}</strong> 项</> : '加载中'}</p>
    </div>
    {values ? <div className="overview-heatmap-body">
      <div className="overview-heatmap-weeks" aria-hidden style={{ gridTemplateColumns: `repeat(${weeks}, minmax(0, 1fr))` }}>
        {Array.from({ length: weeks }, (_, week) => <span key={week}>第{week + 1}周</span>)}
      </div>
      <div className="overview-heatmap-weekdays" aria-hidden>{['日', '一', '二', '三', '四', '五', '六'].map(label => <span key={label}>{label}</span>)}</div>
      <HeatMap startDate={first} endDate={last} value={values.filter(item => item.count > 0).map(item => ({ date: date(item.day), count: item.count }))}
      width="100%" height={124} rectSize={16} space={1} monthLabels={false} legendCellSize={0}
      weekLabels={false} panelColors={palette} rectProps={{ rx: 2, style: { cursor: 'default' } }}
      aria-label={`${month.getFullYear()}年${month.getMonth() + 1}月任务解决热力图，共 ${total} 项`}
      rectRender={(props, item) => {
        const inMonth = item.date.startsWith(`${month.getFullYear()}/${month.getMonth() + 1}/`);
        const label = `${item.date}：解决 ${item.count ?? 0} 个任务`;
        // 左侧留 30px 给星期，右侧留 12px；每列间隔 6px，抵消组件内置 translate(5)。
        return <rect {...props} x={`calc(${item.column * 100 / weeks}% + ${25 - item.column * 36 / weeks}px)`}
          width={`calc(${100 / weeks}% - ${(42 + (weeks - 1) * 6) / weeks}px)`}
          visibility={inMonth ? undefined : 'hidden'} tabIndex={inMonth ? 0 : undefined}
          role="img" aria-label={label}><title>{label}</title></rect>;
      }} /></div> : <p className="muted">正在读取本月解决记录…</p>}
  </section>;
}

export function OverviewInbox({ inbox, projectByRepo = {} }: { inbox: Inbox; projectByRepo?: Record<string, string> }) {
  const pending = pendingCount(inbox);
  return <section className="overview-tasks" aria-labelledby="task-board-title"><h2 id="task-board-title">任务看板</h2>
    <div className="overview-task-panel"><div className="inbox-board">
      <BoardColumn title="待处理" count={pending}
        tone="events" icon={RiInbox2Line} emptyHint="新任务将在这里显示">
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
      <BoardColumn title="运行中" count={inbox.running?.length ?? 0} tone="running" icon={RiFlashlightLine} emptyHint="任务启动后显示在这里">
        {inbox.running?.map(run => <BoardCard key={run.id} title={run.title} meta={run.stage} repoKey={run.repoKey}
          projectKey={projectByRepo[run.repoKey]} credits={inbox.taskCredits?.[run.taskId]}
          showUsage model={inbox.taskModels?.[run.taskId]} updatedAt={run.taskUpdatedAt}
          label="running" labelColor="lime" href={`#/tasks/${encodeURIComponent(run.taskId)}`} />)}
      </BoardColumn>
      <BoardColumn title="已阻塞" count={inbox.tasks.length} tone="blocked" icon={RiAlertLine} emptyHint="需要介入的任务将在这里显示">
        {inbox.tasks.map(task => <BoardCard key={task.id} title={task.title} repoKey={task.repoKey}
          projectKey={projectByRepo[task.repoKey]} updatedAt={task.updatedAt}
          label={task.state} labelColor="rose" href={taskActionsUrl(task.id)} />)}
      </BoardColumn>
      <BoardColumn title="已完成" count={inbox.completed?.length ?? 0} tone="completed" icon={RiCheckboxCircleLine} emptyHint="已完成的任务将在这里显示">
        {inbox.completed?.map(task => <BoardCard key={task.id} title={task.title} repoKey={task.repoKey}
          projectKey={projectByRepo[task.repoKey]} credits={inbox.taskCredits?.[task.id]}
          showUsage model={inbox.taskModels?.[task.id]} updatedAt={task.updatedAt}
          label={task.state} labelColor="blue" href={`#/tasks/${encodeURIComponent(task.id)}`} />)}
      </BoardColumn>
    </div></div></section>;
}
