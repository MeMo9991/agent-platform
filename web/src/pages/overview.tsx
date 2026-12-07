import { useEffect, useId, useState, type ReactNode } from 'react';
import { RiAlertLine, RiCheckboxCircleLine, RiFlashlightLine, RiInbox2Line } from '@remixicon/react';
import { Focusable, Link, Tooltip, TooltipTrigger } from 'react-aria-components';
import { Chip, type ChipColor } from '@/components/base/badges/chip';
import { Badge } from '@/components/ui';
import { api } from '../app/api';
import type { Event, RecordItem, Task } from '../shared/types';

type Overview = { pendingEvents: number; runningWorkers: number; enabledSources: number; workerCapacity: number | null };
type InboxNotice = { id: string; title: string; detail: string; checkedAt: string };
type InboxRun = { id: string; taskId: string; stage: string; title: string; repoKey: string };
type Inbox = { events: Event[]; requests: (RecordItem & { taskTitle?: string; repoKey?: string })[]; tasks: Task[];
  notices?: InboxNotice[]; running?: InboxRun[]; completed?: Task[]; taskCredits?: Record<string, number | null>;
  taskModels?: Record<string, string | null> };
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
  return <section className="inbox-lane" data-tone={tone} aria-labelledby={heading}>
    <header className="inbox-lane-heading"><Icon aria-hidden /><h2 id={heading}>{title}</h2><span>{count}</span></header>
    {count ? <ul role="list" className="inbox-cards">{children}</ul> : <p className="inbox-lane-empty">暂无{title}</p>}
  </section>;
}

function taskActionsUrl(id: string) {
  return `#/tasks/${encodeURIComponent(id)}/actions`;
}

function BoardCard({ title, meta, repoKey, projectKey, model, credits, showUsage = false, label, labelColor = 'yellow', href }: {
  title: string; meta?: string; repoKey?: string; projectKey?: string; model?: string | null; credits?: number | null;
  showUsage?: boolean; label?: string; labelColor?: ChipColor; href?: string;
}) {
  const content = <>
    <span className="inbox-card-project" dir="auto">
      {projectKey && <><span>{projectKey}</span><span aria-hidden> &gt; </span></>}{repoKey ?? meta ?? '系统'}
    </span>
    <span className="inbox-card-title" dir="auto">{title}</span>
    <span className="inbox-card-footer">
      {label && <Badge color={labelColor}>{label}</Badge>}
      {showUsage && <Chip color="gray" variant="caption" className="inbox-card-tokens"
        title={`${model ?? '未知模型'}：${credits == null ? 'Qoder 尚未上报 credits 用量' : `累计已上报 ${credits.toLocaleString('en-US', { maximumFractionDigits: 0 })} credits`}`}>
        <span className="truncate">{model ?? '未知模型'}{credits == null ? '' : `-${credits.toLocaleString('en-US', { maximumFractionDigits: 0 })}credits`}</span>
      </Chip>}
    </span>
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
  useEffect(() => { let live = true;
    const refresh = () => Promise.all([api<Overview>('/api/overview'), api<Inbox>('/api/inbox')])
      .then(([o, i]) => { if (live) { setOverview(o); setInbox(i); setError(''); } })
      .catch(cause => { if (live) setError(String(cause)); });
    void refresh(); const timer = setInterval(refresh, 5000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  return <div className="stack overview"><header className="page-heading"><div>
    <h1>待办总览</h1>
    {overview && <div className="system-strip">
      <span>来源 {overview.enabledSources} 个已启用</span>
      <span>待路由事件 {overview.pendingEvents} 条</span>
      <span>Worker 使用 {overview.runningWorkers} / {overview.workerCapacity ?? '—'}</span>
    </div>}</div><span className="live-indicator"><span /> 每 5 秒更新</span></header>
    {error && <p role="alert" className="error">{error}</p>}
    {!overview && !error && <p>正在加载工作台…</p>}
    {inbox && <div className="inbox-board">
      <BoardColumn title="待处理" count={inbox.events.length + inbox.requests.length + (inbox.notices?.length ?? 0)}
        tone="events" icon={RiInbox2Line}>
        {inbox.notices?.map(item => <BoardCard key={item.id} title={item.title} meta={item.detail} label="未连接" />)}
        {inbox.events.map(event => <BoardCard key={event.id} title={event.title} meta={event.sourceId} repoKey={event.repoKey}
          projectKey={projectByRepo[event.repoKey ?? '']} label="待路由"
          href={event.taskId ? taskActionsUrl(event.taskId) : `#/events/${encodeURIComponent(event.id)}`} />)}
        {inbox.requests.map(request => <BoardCard key={request.id}
          title={request.taskTitle ?? `任务 ${request.taskId.slice(0, 8)}`} meta={requestTitle(request)} repoKey={request.repoKey}
          projectKey={projectByRepo[request.repoKey ?? '']}
          label={request.kind === 'question' ? '待回答' : '待审批'}
          href={taskActionsUrl(request.taskId)} />)}
      </BoardColumn>
      <BoardColumn title="运行中" count={inbox.running?.length ?? 0} tone="running" icon={RiFlashlightLine}>
        {inbox.running?.map(run => <BoardCard key={run.id} title={run.title} meta={run.stage} repoKey={run.repoKey}
          projectKey={projectByRepo[run.repoKey]} credits={inbox.taskCredits?.[run.taskId]}
          showUsage model={inbox.taskModels?.[run.taskId]}
          label="running" labelColor="lime" href={`#/tasks/${encodeURIComponent(run.taskId)}`} />)}
      </BoardColumn>
      <BoardColumn title="已阻塞" count={inbox.tasks.length} tone="blocked" icon={RiAlertLine}>
        {inbox.tasks.map(task => <BoardCard key={task.id} title={task.title} repoKey={task.repoKey}
          projectKey={projectByRepo[task.repoKey]}
          label={task.state} labelColor="rose" href={taskActionsUrl(task.id)} />)}
      </BoardColumn>
      <BoardColumn title="已完成" count={inbox.completed?.length ?? 0} tone="completed" icon={RiCheckboxCircleLine}>
        {inbox.completed?.map(task => <BoardCard key={task.id} title={task.title} repoKey={task.repoKey}
          projectKey={projectByRepo[task.repoKey]} credits={inbox.taskCredits?.[task.id]}
          showUsage model={inbox.taskModels?.[task.id]}
          label={task.state} labelColor="blue" href={`#/tasks/${encodeURIComponent(task.id)}`} />)}
      </BoardColumn>
    </div>}
  </div>;
}
