import { Fragment, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Diff, Hunk, parseDiff } from 'react-diff-view';
import 'react-diff-view/style/index.css';
import { Focusable, Tooltip, TooltipTrigger } from 'react-aria-components';
import { RiChatNewLine, RiCheckLine, RiCloseLine, RiFileCopyLine, RiPauseLine, RiPlayLine, RiQuestionLine, RiRefreshLine, RiRestartLine, RiStopCircleLine, RiUserSmileLine } from '@remixicon/react';
import { api } from '../app/api';
import { Badge, Button, Card } from '../components/ui';
import { Input } from '@/components/base/input/input';
import { Textarea } from '@/components/base/textarea/textarea';
import { Chip } from '@/components/base/badges/chip';
import { Tab, TabList, TabPanel, Tabs } from '@/components/base/tabs/tabs';
import type { Detail, RecordItem, ReviewFinding, Run } from '../shared/types';
import { TaskFeedbackDialog } from '../features/task-feedback-dialog';
import { canInterruptTask } from '../shared/task-command-availability';

function QuestionReview({ taskId, version, targetId, onDone }: { taskId: string; version: number;
  targetId: string; onDone: () => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState(() => crypto.randomUUID());
  async function publish(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/content-reviews`, { method: 'POST',
        body: { expectedVersion: version, targetKind: 'question', targetId, text, idempotencyKey: key } });
      onDone();
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }
  return <form className="stack content-review" onSubmit={publish}>
    <p className="muted">Agent 问题待审查。请核对原生会话后，填写可在任务页展示的文字。</p>
    <label>审查后内容<textarea value={text} onChange={event => { setText(event.target.value); setKey(crypto.randomUUID()); }}
      required maxLength={8192} placeholder="填写已核对且不含凭据或本机路径的内容" /></label>
    <Button type="submit" variant="primary" disabled={busy || !text.trim()}>{busy ? '发布中…' : '发布待回答问题'}</Button>
    {error && <p role="alert" className="error">{error.includes('version') ? '任务已更新，请刷新后重试' : error}</p>}
  </form>;
}

function WorkerConclusion({ taskId, runId }: { taskId: string; runId: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  async function load() {
    setLoading(true); setError('');
    try {
      const result = await api<{ content: string }>(
        `/api/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/conclusion`);
      setContent(result.content);
    } catch (cause) { setError(String(cause)); }
    finally { setLoading(false); }
  }
  async function copyConclusion(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus('已复制');
    } catch {
      setCopyStatus('复制失败，请选中文本后手动复制');
    }
  }
  return <><button type="button" className="task-development-toggle" aria-expanded={open} aria-controls={id}
    onClick={() => { setOpen(!open); setCopyStatus(''); if (!open && content === undefined && !loading) void load(); }}>输出结论</button>
    <div id={id} hidden={!open}>
      {loading && <p className="muted">读取中…</p>}
      {error && <p role="alert" className="error">{error}</p>}
      {open && content && <div className="task-worker-conclusion">
        <div className="task-worker-conclusion-heading">
          <span id={`${id}-label`}>结论正文</span>
          <div className="task-worker-conclusion-copy">
            <span role="status">{copyStatus}</span>
            <Button type="button" size="xs" onClick={() => void copyConclusion(content)}>复制全文</Button>
          </div>
        </div>
        <Textarea aria-labelledby={`${id}-label`} value={content} isReadOnly rows={8} autoResize maxRows={20} />
      </div>}
    </div></>;
}

function DevelopmentDiff({ record }: { record: RecordItem }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<{ content: string; baseSha: string; commitSha: string }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  async function load() {
    setLoading(true); setError('');
    try {
      const result = await api<{ content: string; baseSha: string; commitSha: string }>(
        `/api/tasks/${encodeURIComponent(record.taskId)}/developments/${encodeURIComponent(record.id)}/diff`);
      setPreview(result);
    } catch (cause) { setError(String(cause)); }
    finally { setLoading(false); }
  }
  const files = preview ? parseDiff(preview.content) : [];
  return <><button type="button" className="task-development-toggle" aria-expanded={open}
    onClick={() => { setOpen(!open); if (!open && !preview && !loading) void load(); }}>代码改动</button>
    {open && <div className="task-development-diff">
    {loading && <p className="muted">读取中…</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {preview && <p className="muted">任务累计改动：<code>{preview.baseSha}</code> → <code>{preview.commitSha}</code></p>}
    {preview && (files.length ? files.map((file, index) => <section key={index}>
      <h4>{file.newPath === '/dev/null' ? file.oldPath : file.newPath}</h4>
      {file.hunks.length ? <Diff viewType="unified" diffType={file.type} hunks={file.hunks}>
        {hunks => hunks.map(hunk => <Hunk key={hunk.content} hunk={hunk} />)}
      </Diff> : <p className="muted">此文件没有可显示的文本行差异</p>}
    </section>) : <p className="muted">没有可显示的代码差异</p>)}
    </div>}</>;
}

function ReviewStageDetails({ review, nextRun }: { review: RecordItem; nextRun?: Run }) {
  const [drafts, setDrafts] = useState<ReviewFinding[]>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  async function inspect() {
    setLoading(true); setError('');
    try {
      const result = await api<{ findings: ReviewFinding[] }>(`/api/tasks/${encodeURIComponent(review.taskId)}/reviews/${encodeURIComponent(review.id)}/draft-findings`);
      setDrafts(result.findings);
    } catch (cause) { setError(String(cause)); }
    finally { setLoading(false); }
  }
  return <details className="task-stage-details" open={review.verdict === 'block'}>
    <summary>审查详情 · {review.verdict === 'pass' ? '通过' : '阻断'} · {review.findingCount ?? 0} 条意见</summary>
    <dl className="task-run-meta"><div><dt>受审 SHA</dt><dd><code>{review.subjectSha}</code></dd></div>
      <div><dt>审查记录</dt><dd><code>{review.id}</code></dd></div></dl>
    {review.summary && <p className="task-review-summary source-text">{review.summary}</p>}
    {Array.from({ length: review.findingCount ?? 0 }, (_, index) => {
      return <details className="task-review-finding" key={index}
        onToggle={event => { if (event.currentTarget.open && !drafts && !loading) void inspect(); }}>
        <summary>意见 #{index + 1}</summary>
        {drafts?.[index]
          ? <><p className="muted">Agent 审查意见。</p><dl className="task-run-meta">
              <div><dt>文件</dt><dd><code>{drafts[index]!.file}{drafts[index]!.line ? `:${drafts[index]!.line}` : ''}</code></dd></div>
              <div><dt>严重度</dt><dd>{drafts[index]!.severity}</dd></div>
              <div className="task-review-wide"><dt>证据</dt><dd><code>{drafts[index]!.evidence}</code></dd></div>
              <div className="task-review-wide"><dt>影响</dt><dd><code>{drafts[index]!.impact}</code></dd></div>
              {drafts[index]!.action && <div className="task-review-wide"><dt>建议处理</dt><dd><code>{drafts[index]!.action}</code></dd></div>}
              {drafts[index]!.verificationMethod && <div className="task-review-wide"><dt>验证方法</dt><dd><code>{drafts[index]!.verificationMethod}</code></dd></div>}
            </dl></>
          : <p className="muted">{loading ? '读取中…' : '意见内容待人工核对'}</p>}
        {error && <p role="alert" className="error">{error}</p>}
      </details>;
    })}
    {review.verdict === 'block' && <p className="muted">{nextRun?.stage === 'develop'
      ? '已排队返回 develop 修复；后续 Run 显示在下方。'
      : review.findingCount === 0 ? '阻断意见为空，需在待处理页人工重试审查。'
        : '自动修复未继续时，可通过任务操作暂停并人工接管。'}</p>}
  </details>;
}

function HumanAction({ taskId, version, record, onDone }: { taskId: string; version: number;
  record: RecordItem; onDone: () => void }) {
  const [content, setContent] = useState('');
  const [changeTitle, setChangeTitle] = useState(record.reapproval?.changeTitle ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [decisionKey, setDecisionKey] = useState(() => crypto.randomUUID());
  const isQuestion = record.kind === 'question';
  async function submit(event: FormEvent, approval?: 'approve' | 'reject') {
    event.preventDefault(); setError(''); setBusy(true);
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/${isQuestion ? 'answers' : 'approvals'}`,
        { method: 'POST', body: { expectedVersion: version, value: isQuestion
          ? { questionId: record.id, content, idempotencyKey: decisionKey }
          : { requestId: record.request?.id ?? record.id, decision: approval, idempotencyKey: decisionKey,
              ...(approval === 'approve' && record.request?.kind === 'action' && record.request.action === 'open_pr' && changeTitle.trim()
                ? { changeTitle: changeTitle.trim() } : {}) } } });
      onDone();
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }
  const actionLabels: Record<string, string> = { open_pr: '提交 PR/MR', merge: '合并',
    release: '发布', rollback: '回滚' };
  const action = record.request?.action;
  const actionText = action ? actionLabels[action] ?? action
    : record.request?.kind === 'edit_policy' ? '开始开发'
    : record.request?.kind === 'investigation' ? '开始调查'
      : record.request?.kind === 'functional_review' ? '跳过本次功能验收，进入 review'
      : record.request?.proposedMandate?.allowedActions.join('、');
  const nodeTitle = record.reapproval ? '提交 PR/MR 重新审批'
    : record.request?.kind === 'action' ? `${actionText ?? '动作'}审批`
      : record.request?.kind === 'investigation' ? '开始调查审批'
        : record.request?.kind === 'edit_policy' ? '开发前策略审批'
          : record.request?.kind === 'continue' ? '继续验证审批'
            : record.request?.kind === 'functional_review' ? '功能验证异常审批'
              : record.request?.kind === 'manual_delivery' ? (record.request.verificationSkipped
                ? '未验证人工移交审批' : '人工交付审批')
                : record.request?.proposedMandate?.allowedActions.includes('open_pr') ? 'PR/MR 交付范围审批' : '开发范围审批';
  return <div className="run-row task-run task-decision">
    <div className="task-run-heading"><strong>{isQuestion ? '问题' : nodeTitle}</strong>
      <Badge tone="warn">{isQuestion ? '待回答' : '待审批'}</Badge>
      {isQuestion && <Chip color="gray" variant="caption">Agent 提问</Chip>}</div>
    {(record.request?.kind === 'edit_policy' || record.request?.kind === 'continue' || record.request?.kind === 'manual_delivery' ||
      record.request?.kind === 'functional_review' || record.request?.kind === 'investigation') && record.request.reason &&
      <p className="task-review-summary">{record.request.reason}</p>}
    {record.prompt && <p className="task-review-summary">{record.prompt}</p>}
    {record.request?.kind === 'action' && record.request.proposedMandate && <p className="task-review-summary">
      本次审批同时授权 PR/MR 交付范围，并批准按下方源 SHA、目标分支和目标 SHA 提交 PR/MR。
    </p>}
    {record.reapproval && <p className="task-review-summary">
      目标分支 {record.request?.targetBranch} 已更新，需要重新确认创建 PR/MR。
      {record.reapproval.changeTitle && '已带入上次批准的标题，可直接保留或修改。'}
    </p>}
    {record.request && <dl className="task-run-meta">
      {record.request.sourceSha && <div><dt>受审 SHA</dt><dd><code>{record.request.sourceSha}</code></dd></div>}
      <div><dt>拟议动作</dt><dd>{actionText ?? '—'}</dd></div>
      {record.request.targetBranch && <div><dt>目标分支</dt><dd>{record.request.targetBranch}</dd></div>}
      {record.reapproval && <div><dt>上次审批目标 SHA</dt><dd><code>{record.reapproval.previousTargetSha}</code></dd></div>}
      {record.request.targetSha && <div><dt>目标 SHA</dt><dd><code>{record.request.targetSha}</code></dd></div>}
      {record.request.changeRef && <div><dt>变更请求</dt><dd>{record.request.changeRef}</dd></div>}
      {record.request.reviewRecordId && <div><dt>审查记录</dt><dd>{record.request.reviewRecordId}</dd></div>}
      {record.request.proposedMandate?.maxAutoRisk && <div><dt>风险上限</dt><dd>{record.request.proposedMandate.maxAutoRisk}</dd></div>}
      {record.request.policyVersion && <div><dt>策略版本</dt><dd>{record.request.policyVersion}</dd></div>}
    </dl>}
    {record.request?.kind === 'action' && action === 'open_pr' && <><Input className="task-pr-title" label="PR/MR 标题（可选）" type="text" tooltip
      size="small"
      placeholder="输入 PR/MR 标题" errorMessage="请输入不超过 200 字的标题。"
      leadingIcon={RiUserSmileLine} trailingIcon={RiQuestionLine}
      value={changeTitle} maxLength={200} isDisabled={busy}
      onChange={value => { setChangeTitle(value); setDecisionKey(crypto.randomUUID()); }} />
      <p className="muted">GitLab MR 合并时默认压缩为一个业务提交，提交信息使用此标题；留空使用任务标题。开发过程中的提交保留。</p></>}
    {isQuestion && !record.prompt && <QuestionReview taskId={taskId} version={version} targetId={record.id} onDone={onDone} />}
    {isQuestion ? record.prompt && <form onSubmit={submit} className="task-decision-form">
      <label>回答<textarea value={content} onChange={event => { setContent(event.target.value); setDecisionKey(crypto.randomUUID()); }} required /></label>
      <div className="actions"><Button type="submit" disabled={busy}>提交回答</Button></div></form>
      : <div className="actions">
        <Button variant="primary" disabled={busy} onClick={event => void submit(event, 'approve')}>批准</Button>
        <Button disabled={busy} onClick={event => void submit(event, 'reject')}>驳回</Button></div>}
    {error && <p role="alert" className="error">{error.includes('version') ? '任务已更新，请刷新后重新决定' : error}</p>}</div>;
}

function TaskCommandButton({ label, icon, disabled, onClick, hint }: {
  label: string; icon: typeof RiPauseLine; disabled: boolean; onClick: () => void; hint?: string;
}) {
  return <TooltipTrigger delay={150} closeDelay={0}>
    <Focusable><Button type="button" variant="secondary" size="small" iconOnly leadingIcon={icon}
      aria-label={label} aria-disabled={disabled} onClick={() => { if (!disabled) onClick(); }} /></Focusable>
    <Tooltip placement="top" className="text-preview-tooltip">{hint ?? label}</Tooltip>
  </TooltipTrigger>;
}

function Commands({ detail, actorId, onDone }: { detail: Detail; actorId: string; onDone: () => void }) {
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  const [busy, setBusy] = useState(false);
  const commandKeys = useRef<Record<string, string>>({});
  const [takeoverSummary, setTakeoverSummary] = useState('');
  const [takeoverDisposition, setTakeoverDisposition] = useState<'resume' | 'cancel'>('resume');
  const [codeChange, setCodeChange] = useState<'none' | 'committed'>('none');
  const [commitSha, setCommitSha] = useState('');
  const [takeoverKey, setTakeoverKey] = useState(() => crypto.randomUUID());
  async function command(kind: 'pause' | 'resume' | 'retry' | 'cancel' | 'confirm_termination' | 'complete', reason?: string) {
    setError(''); setReceipt(''); setBusy(true);
    try {
      const key = commandKeys.current[kind] ??= crypto.randomUUID();
      await api(`/api/tasks/${encodeURIComponent(detail.task.id)}/commands`,
        { method: 'POST', body: { kind, expectedVersion: detail.task.version, idempotencyKey: key,
          ...(reason ? { reason } : {}) } });
      delete commandKeys.current[kind];
      onDone();
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }
  async function finishTakeover(event: FormEvent) {
    event.preventDefault(); setError(''); setReceipt(''); setBusy(true);
    try {
      const result = await api<{ version: number }>(`/api/tasks/${encodeURIComponent(detail.task.id)}/takeover-result`,
        { method: 'POST', body: { expectedVersion: detail.task.version, summary: takeoverSummary,
          disposition: takeoverDisposition, codeChange: takeoverDisposition === 'cancel' ? 'none' : codeChange,
          ...(takeoverDisposition === 'resume' && codeChange === 'committed' ? { commitSha } : {}),
          idempotencyKey: takeoverKey } });
      setReceipt(`接管结果已记录，任务版本 ${result.version}`); setTakeoverSummary('');
      setCodeChange('none'); setCommitSha('');
      setTakeoverKey(crypto.randomUUID()); onDone();
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }
  const canInterrupt = canInterruptTask(detail);
  const stop = detail.stopCommand;
  const stopPending = Boolean(stop && !['done', 'rejected', 'uncertain'].includes(stop.status));
  const stopLabel = stop && { pause: '暂停', cancel: '取消', complete: '标记完成', takeover: '接管' }[stop.kind];
  const stopStatus = !stop || stop.status === 'done' ? ''
    : stop.status === 'rejected' ? `${stopLabel}请求未执行：${stop.reason?.includes('version') ? '任务已更新，请刷新后重新决定' : stop.reason ?? '当前状态不允许执行此请求'}`
    : stop.status === 'uncertain' ? `${stopLabel}结果待核对`
    : `${stopLabel}请求已接收，正在处理`;
  const commandStatus = receipt || stopStatus;
  const controlsDisabled = busy || stopPending || !!detail.task.owner;
  return <div className="task-command-menu">
    <h2>运行与会话</h2>
    <div className="task-command-actions" role="group" aria-label="任务操作">
      {([
        { kind: 'pause', label: '暂停', icon: RiPauseLine },
        { kind: 'resume', label: '恢复', icon: RiPlayLine },
        { kind: 'retry', label: '重试', icon: RiRestartLine },
        { kind: 'cancel', label: '取消', icon: RiCloseLine },
      ] as const).map(({ kind, label, icon }) =>
        <TaskCommandButton key={kind} label={label} icon={icon}
          hint={kind === 'pause' && !canInterrupt ? '暂停：当前状态或待处理请求不允许中断任务' : undefined}
          disabled={controlsDisabled || (kind === 'pause' && !canInterrupt)} onClick={() => void command(kind)} />)}
      <TaskFeedbackDialog detail={detail} onDone={() => { setReceipt('补充问题已提交'); onDone(); }}
        renderTrigger={(available, open) => <TaskCommandButton label="调查" icon={RiChatNewLine}
          hint={!available ? '任务暂停并停止运行后，或结束后可补充问题' : undefined}
          disabled={controlsDisabled || !available} onClick={open} />} />
      <TaskCommandButton label="标记完成" icon={RiCheckLine} disabled={controlsDisabled}
        onClick={() => void command('complete')} />
      {detail.runs.some(run => run.status === 'paused' && run.processTerminationUnconfirmed) &&
        <TaskCommandButton label="确认进程终止" icon={RiStopCircleLine} disabled={controlsDisabled}
          onClick={() => void command('confirm_termination')} />}
    </div>
    {detail.task.state === 'paused' && detail.task.owner === actorId && <form onSubmit={finishTakeover} className="stack task-takeover-inline">
      <h3>提交接管结果</h3><label>处理摘要<textarea value={takeoverSummary}
        onChange={event => { setTakeoverSummary(event.target.value); setTakeoverKey(crypto.randomUUID()); }} required maxLength={2000} /></label>
      <label>后续处理<select value={takeoverDisposition} onChange={event => {
        setTakeoverDisposition(event.target.value as 'resume' | 'cancel'); setTakeoverKey(crypto.randomUUID()); }}>
        <option value="resume">恢复 Agent</option><option value="cancel">取消任务</option></select></label>
      {takeoverDisposition === 'resume' && <><label>代码结果<select value={codeChange} onChange={event => {
        setCodeChange(event.target.value as 'none' | 'committed'); setTakeoverKey(crypto.randomUUID()); }}>
        <option value="none">未改代码，继续原阶段</option><option value="committed">已提交代码，核验后进入验证</option></select></label>
        {codeChange === 'committed' && <label>人工提交 SHA<input value={commitSha} onChange={event => {
          setCommitSha(event.target.value.trim()); setTakeoverKey(crypto.randomUUID()); }}
          required pattern="[a-f0-9]{40}" placeholder="40 位 Git 提交 SHA" /></label>}</>}
      <Button type="submit" disabled={busy}>记录结果</Button></form>}
    {detail.task.owner && detail.task.owner !== actorId && <p className="muted">由 {detail.task.owner} 接管中</p>}
    {detail.runs.some(run => run.processTerminationUnconfirmed && (run.iteration ?? detail.task.iteration) < detail.task.iteration) &&
      <p role="status">补充问题已保存，等待原执行停止。确认进程终止后继续调查。</p>}
    {error && <p role="alert" className="error">{error.includes('version') ? '任务已更新，请刷新后重新决定' : error}</p>}
    {commandStatus && <p role="status">{commandStatus}</p>}
  </div>;
}

export function TaskDetailPage({ id, actorId, writableRepoKeys, manualCloneRoot = '.runtime/clones',
  initialTab = 'overview' }: {
  id: string; actorId: string; writableRepoKeys: string[]; manualCloneRoot?: string;
  initialTab?: 'overview' | 'actions';
}) {
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [hostResult, setHostResult] = useState('');
  const [hostBusy, setHostBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const loaded = Boolean(detail);
  useEffect(() => {
    if (initialTab === 'actions' && loaded) heading.current?.focus();
  }, [initialTab, loaded]);
  async function openChange(create: boolean) {
    if (!detail) return;
    setHostBusy(true); setHostResult('');
    const path = `/api/tasks/${encodeURIComponent(id)}/open-change/${create ? 'execute' : 'prepare'}`;
    const request = { method: 'POST', body: { expectedVersion: detail.task.version } };
    try {
      await api<{ kind: 'queued'; requestId: string }>(path, request);
      setRevision(value => value + 1);
    } catch (cause) { setHostResult(String(cause)); }
    finally { setHostBusy(false); }
  }
  async function refreshCodeHost() {
    if (!detail) return;
    setHostBusy(true); setHostResult('');
    try {
      await api<{ kind: 'queued'; requestId: string }>(`/api/tasks/${encodeURIComponent(id)}/code-host/refresh`,
        { method: 'POST', body: { expectedVersion: detail.task.version } });
      setRevision(value => value + 1);
    } catch (cause) { setHostResult(String(cause)); }
    finally { setHostBusy(false); }
  }
  async function submitMerge(operation: 'prepare' | 'observe') {
    if (!detail) return;
    setHostBusy(true); setHostResult('');
    try {
      await api<{ kind: 'queued'; requestId: string }>(`/api/tasks/${encodeURIComponent(id)}/merge/${operation}`,
        { method: 'POST', body: { expectedVersion: detail.task.version } });
      setRevision(value => value + 1);
    } catch (cause) { setHostResult(String(cause)); }
    finally { setHostBusy(false); }
  }
  useEffect(() => { let live = true;
    const load = () => api<Detail>(`/api/tasks/${encodeURIComponent(id)}`).then(value => {
      if (live) { setDetail(value); setError(''); }
    }).catch(cause => { if (live) setError(String(cause)); });
    void load(); const timer = setInterval(load, 5000);
    return () => { live = false; clearInterval(timer); };
  }, [id, revision]);
  const openDecisions = detail?.records.filter(item => item.status === 'open' &&
    ['question', 'approval_request'].includes(item.kind)) ?? [];
  const handledApprovals = detail?.records.filter(item => item.kind === 'approval_request' &&
    item.status !== 'open') ?? [];
  const manualDelivery = detail?.records.filter(item => item.kind === 'approval_request' &&
    item.request?.kind === 'manual_delivery').at(-1);
  const manualSourceRun = detail?.runs.find(run => run.stage === 'develop' && run.status === 'succeeded' &&
    run.commitSha === manualDelivery?.request?.sourceSha);
  const manualClone = manualSourceRun && `${manualCloneRoot}/${manualSourceRun.id}`;
  const quotedManualClone = manualClone && "'" + manualClone.replaceAll("'", "'\\''") + "'";
  const latestReview = detail?.records.filter(item => item.kind === 'review').at(-1);
  const reviewedCi = detail?.ciStatus;
  const ciWork = detail?.ciWork;
  const ciActive = ciWork?.status === 'queued' || ciWork?.status === 'running';
  const ciRefreshStatus = ciActive ? '平台检查刷新已受理'
    : ciWork?.status === 'failed' ? '平台检查刷新失败' : '';
  const mergedSha = detail?.records.filter(item => item.kind === 'effect' && item.action === 'merge' &&
    item.receipt?.merged && item.receipt.observedSourceSha === latestReview?.subjectSha).at(-1)?.receipt?.mergedSha ??
    (reviewedCi?.mergeVerified ? reviewedCi.mergedSha : undefined);
  const prSource = detail?.openPrSource ?? (latestReview?.verdict === 'pass'
    ? { subjectSha: latestReview.subjectSha, reviewRecordId: latestReview.id, developmentRecordId: undefined } : undefined);
  const prApproval = prSource && detail?.records.filter(item => item.kind === 'approval_request' &&
    item.request?.action === 'open_pr' && item.request.reviewRecordId === prSource.reviewRecordId &&
    item.request.developmentRecordId === prSource.developmentRecordId &&
    (item.request.iteration === undefined || item.request.iteration === detail.task.iteration)).at(-1);
  const prEffect = prSource && detail?.records.filter(item => item.kind === 'effect' &&
    item.action === 'open_pr' && item.subjectSha === prSource.subjectSha).at(-1);
  const approvedPrTitle = detail?.records.find(item => item.kind === 'approval' &&
    item.requestId === prApproval?.id && item.decision === 'approve')?.changeTitle;
  const prScopeApproval = latestReview && openDecisions.find(item => item.request?.kind === 'scope_change' &&
    item.request.sourceSha === latestReview.subjectSha && item.request.proposedMandate?.allowedActions.includes('open_pr'));
  const manualPrPreflight = detail?.manualPrApprovalAvailable === true;
  const manualPrReady = Boolean(detail && prSource && (manualPrPreflight ||
    (detail.task.state === 'submitting_pr' && detail.task.mandate.authority.kind !== 'auto_pr')));
  const preflight = detail?.deliveryWork;
  const preflightActive = preflight?.status === 'queued' || preflight?.status === 'running';
  const retryOpen = detail?.task.state === 'submitting_pr' && prApproval?.status === 'approved' &&
    !prEffect?.dispatchStatus && (preflight?.status === 'failed' ||
      ['pending', 'uncertain', 'failed'].includes(prEffect?.status ?? ''));
  const canRequestPrApproval = manualPrReady && prApproval?.status !== 'open' && prApproval?.status !== 'approved';
  const canOpenChange = (canRequestPrApproval || retryOpen) && writableRepoKeys.includes(detail?.task.repoKey ?? '') &&
    !prEffect?.receipt?.changeId && prEffect?.status !== 'done';
  const showPrApprovalStage = prSource &&
    (manualPrReady || prScopeApproval || detail?.task.mandate.authority.kind === 'auto_pr' || prApproval || prEffect || reviewedCi);
  const showPrDelivery = prApproval?.status === 'approved' || prEffect?.status === 'done';
  const prStageStatus = prEffect?.status === 'done' ? 'PR 已提交'
    : prEffect?.dispatchStatus === 'queued' ? '等待提交 PR'
    : prEffect?.dispatchStatus === 'running' ? '正在提交 PR'
    : preflightActive ? prApproval?.status === 'approved' ? '已批准，正在准备提交 PR' : '交付预检已受理'
    : preflight?.status === 'failed' && !prScopeApproval && prApproval?.status !== 'open' ? '交付预检失败'
    : prEffect?.status === 'uncertain' ? '提交结果待核实'
    : prEffect?.status === 'failed' ? '提交失败'
    : prEffect?.status === 'pending' ? '提交结果待核实'
    : prScopeApproval ? '等待范围审批'
    : prApproval?.status === 'approved' ? '已批准，等待自动提交'
    : prApproval?.status === 'rejected' ? '已驳回'
    : prApproval?.status === 'invalidated' ? '审批已失效'
    : prApproval?.status === 'open' ? '等待用户审批'
    : manualPrReady ? '尚未发起审批'
    : detail?.task.state === 'waiting_human' ? '需要人工处理' : '准备审批中';
  const pendingMergeReceipt = detail?.records.some(item => item.kind === 'effect' && item.action === 'merge' &&
    ['pending', 'uncertain'].includes(item.status ?? ''));
  const mergeWork = detail?.mergeWork;
  const mergeActive = mergeWork?.status === 'queued' || mergeWork?.status === 'running';
  const mergeStatus = detail?.task.state === 'release_pending' ? '平台合并回执已核实，等待发布'
    : mergeActive ? '合并检查已受理'
    : mergeWork?.status === 'failed' ? '合并检查未通过'
    : mergeWork?.result === 'scope_request' ? '已请求合并范围审批'
    : mergeWork?.result === 'action_request' ? '已请求合并动作审批'
    : mergeWork?.result === 'manual_ready' ? `请在平台人工合并变更请求 ${mergeWork.changeId ?? ''}，并确认目标 SHA ${mergeWork.targetSha ?? ''}`
    : mergeWork?.result === 'pending' ? '平台尚未确认合并' : '';
  return <div className="stack detail-page"><div className="task-back-actions"><a className="back-link" href={initialTab === 'actions' ? '#/' : '#/tasks'}>
      {initialTab === 'actions' ? '← 返回待办总览' : '← 返回任务列表'}</a>
    </div>
    {error && <p role="alert" className="error">{error}</p>}
    {(hostResult || ciRefreshStatus) && <div role="status">{hostResult || ciRefreshStatus}</div>}
    {!detail && !error && <p>正在加载…</p>}
    {detail && <><header className="detail-heading"><span className="eyebrow">任务 / {detail.task.id}</span>
      <h1 ref={heading} tabIndex={-1} title={detail.task.title}>{detail.task.title}</h1>
      <div className="detail-meta"><Badge>{detail.task.state}</Badge>
        <span>{detail.task.repoKey}</span><span>第 {detail.task.iteration} 轮</span><span>版本 {detail.task.version}</span></div></header>
      <Tabs key={`${id}:${initialTab}`} defaultSelectedKey={initialTab}>
        <div className="task-tabs-scroll"><TabList aria-label="任务详情分组">
          <Tab id="overview">概览</Tab>
          <Tab id="actions" count={openDecisions.length}>待处理</Tab>
          <Tab id="execution">执行</Tab>
          <Tab id="timeline">时间线</Tab>
        </TabList></div>
        <TabPanel id="overview" shouldForceMount className="stack task-tab-panel task-overview-panel">
      <Card className="task-summary"><h2>当前范围与授权</h2>
        <p className="source-text">{detail.task.scope}</p>
        <div className="detail-foot">许可动作：{detail.task.mandate.allowedActions.join('、')} <span>策略：{detail.task.mandate.policyVersion}</span></div></Card>
      <Card><h2>来源</h2>{detail.events.length ? detail.events.map(event => <div key={event.id}>
        <p><a href={`#/events/${encodeURIComponent(event.id)}`}>{event.title}</a> <Badge>{event.status}</Badge></p>
        {event.body && <p className="source-text">{event.body}</p>}</div>)
        : <p className="muted">尚无来源记录</p>}</Card>
        </TabPanel>
        <TabPanel id="actions" shouldForceMount className="stack task-tab-panel">
      <Card><h2>待决定事项</h2>{openDecisions.length
        ? openDecisions.map(item =>
          <HumanAction key={item.id} taskId={id} version={detail.task.version} record={item} onDone={() => setRevision(value => value + 1)} />)
        : <p className="muted">暂无待决定事项</p>}</Card>
      {handledApprovals.length > 0 && <Card><h2>已处理审批</h2>
        {handledApprovals.map(item => <div className="run-row task-run" key={item.id}>
          <div className="task-run-heading"><strong>{item.request?.kind === 'functional_review'
            ? '功能验证异常：是否进入 review'
            : item.request?.kind === 'investigation' ? '开始调查审批' : item.request?.kind ?? '审批请求'}</strong>
            <Chip color={item.status === 'approved' ? 'lime' : item.status === 'rejected' ? 'rose' : 'yellow'} variant="caption">
              {item.status === 'approved' ? '已批准' : item.status === 'rejected' ? '已驳回' : '已失效'}</Chip></div>
          {item.request?.reason && <p className="task-review-summary">{item.request.reason}</p>}
          {item.request?.sourceSha && <p className="muted">固定 SHA：<code>{item.request.sourceSha}</code></p>}
        </div>)}</Card>}
      {manualDelivery?.status === 'approved' && <Card><h2>人工交付</h2>
        <p>{manualDelivery.request?.verificationSkipped
          ? '此提交未执行配置校验。请人工复核后推送并创建 PR/MR；平台不会自动推送。'
          : '本地构建与审查已通过。请人工推送并创建 PR/MR；平台不会自动推送。'}</p>
        <p>待交付 SHA：<code>{manualDelivery.request?.sourceSha}</code></p>
        {manualSourceRun && <p>提交所在工作区（相对 agent-platform 根目录）：
          <code>{manualClone}</code>。请先核对该目录的 HEAD 与上述 SHA，再推送到
          <code>agent-platform/{manualSourceRun.id}</code> 分支并在代码托管平台创建 PR/MR。</p>}
        {manualSourceRun && <pre><code>{`git -C ${quotedManualClone} rev-parse HEAD\ngit -C ${quotedManualClone} push origin ${manualDelivery.request?.sourceSha}:refs/heads/agent-platform/${manualSourceRun.id}`}</code></pre>}
        {!manualSourceRun && <p role="alert">开发工作区未找到，请从执行记录核对提交来源后再交付。</p>}
        <p className="muted">工作区会按保留策略清理；请及时保存需要交付的提交。</p>
        <p className="muted">完成代码托管平台操作后，可用任务操作中的“标记完成”记录处理结果。</p>
      </Card>}
      {(reviewedCi?.ready && detail.task.state === 'submitted' || pendingMergeReceipt || mergeWork) &&
        <Card><h2>人工合并</h2><div className="actions task-host-actions">
          {reviewedCi?.ready && detail.task.state === 'submitted' &&
            <Button disabled={hostBusy || mergeActive} onClick={() => void submitMerge('prepare')}>发起合并审批</Button>}
          {pendingMergeReceipt && <Button disabled={hostBusy || mergeActive} onClick={() => void submitMerge('observe')}>核验人工合并回执</Button>}
        </div><p role="status">{mergeStatus}</p></Card>}
        </TabPanel>
        <TabPanel id="execution" shouldForceMount className="stack task-tab-panel">
      <Card><Commands detail={detail} actorId={actorId} onDone={() => setRevision(value => value + 1)} />
        {detail.runs.length ? detail.runs.map((run, index) => {
        const review = run.stage === 'review' ? detail.records.find(item => item.kind === 'review' && item.runId === run.id) : undefined;
        const development = run.stage === 'develop' ? detail.records.find(item => item.kind === 'development' && item.runId === run.id) : undefined;
        const failureReason = ['succeeded', 'completed'].includes(run.status) ? undefined : run.reason;
        const reopen = run.stage === 'investigate' && run.iteration !== undefined
          ? detail.records.find(item => item.kind === 'manual_reopen' && item.nextIteration === run.iteration)
          : undefined;
        const feedback = reopen?.eventId ? detail.events.find(event => event.id === reopen.eventId)?.body : undefined;
        return <Fragment key={run.id}>
        {run.iteration !== undefined && run.iteration !== detail.runs[index - 1]?.iteration &&
          <h3 className="task-run-round">第 {run.iteration} 轮</h3>}
        <div className="run-row task-run">
        <div className="task-run-heading"><strong>{run.stage}</strong><Badge>{run.status}</Badge>
          <Chip color="gray" variant="caption">{run.agentKind ?? 'Agent 待定'}</Chip>
          {run.investigationVerdict === 'no_change_required' && run.status === 'succeeded' &&
            <Chip color="gray" variant="caption">本轮无需开发</Chip>}</div>
        {(run.sessionId || run.commitSha || failureReason || feedback) && <dl className="task-run-meta">
          {run.sessionId && <div><dt>Session</dt><dd><code>{run.sessionId}</code>
            <Button variant="secondary" size="xs" iconOnly leadingIcon={RiFileCopyLine} className="task-quiet-icon-button"
              aria-label={`复制 Session ${run.sessionId}`} title="复制 Session ID"
              onClick={() => void navigator.clipboard.writeText(run.sessionId!)} /></dd></div>}
          {run.commitSha && <div><dt>提交 SHA</dt><dd><code>{run.commitSha}</code></dd></div>}
          {failureReason && <div className="task-run-reason"><dt>原因</dt><dd title={failureReason}><code>{failureReason}</code></dd></div>}
          {feedback && <div className="task-run-feedback"><dt>补充问题</dt><dd>{feedback}</dd></div>}
        </dl>}
        <div className="task-run-outputs">
        {run.hasConclusion && ['investigate', 'develop'].includes(run.stage) && <WorkerConclusion taskId={id} runId={run.id} />}
        {development?.diff?.available && !development.diff.truncated &&
          <DevelopmentDiff record={development} />}
        </div>
        {review && <ReviewStageDetails review={review} nextRun={detail.runs[index + 1]} />}
      </div></Fragment>; }) : <p className="muted">尚无运行</p>}
        {showPrApprovalStage && <>
          <hr className="task-pr-divider" />
          <div className="run-row task-run"><div className="task-run-heading task-pr-heading">
          <strong>提交 PR 审批</strong><span role="status"><Chip color={prEffect?.status === 'done' ? 'lime'
            : prApproval?.status === 'rejected' || prEffect?.status === 'failed' ? 'rose' : 'yellow'}
            variant="caption">{prStageStatus}</Chip></span>
          {canOpenChange && <Button disabled={hostBusy || preflightActive || !!prEffect?.dispatchStatus}
            onClick={() => void openChange(Boolean(retryOpen))}>
            {retryOpen ? '重试提交 PR/MR' : manualPrPreflight ? '手动提交审批' : '发起 PR/MR 审批'}
          </Button>}
          {showPrDelivery && prEffect?.status === 'done' &&
            <Button variant="secondary" size="xs" iconOnly leadingIcon={RiRefreshLine} className="task-quiet-icon-button"
              aria-label="刷新平台检查" title="刷新平台检查"
              disabled={hostBusy || ciActive} onClick={() => void refreshCodeHost()} />}</div>
          <details className="task-stage-details">
            <summary>审批与提交详情 <span className="task-approval-status"><Chip color={prApproval?.status === 'approved' ? 'lime'
              : prApproval?.status === 'rejected' ? 'rose' : 'yellow'} variant="caption">
              {prApproval?.status === 'approved' ? '审批通过' : prApproval?.status === 'rejected' ? '审批未通过'
                : prApproval?.status === 'invalidated' ? '审批已失效'
                  : prApproval?.status === 'open' ? '待审批' : '尚未发起'}</Chip></span></summary>
          <dl className="task-run-meta"><div><dt>源 SHA</dt><dd><code>{prSource?.subjectSha}</code></dd></div>
            {prApproval && <div><dt>审批请求</dt><dd><code>{prApproval.id}</code></dd></div>}
            {prApproval?.status === 'approved' && <div><dt>PR/MR 标题</dt><dd>{approvedPrTitle ?? detail.task.title}</dd></div>}
            {prApproval?.request?.targetBranch && <div><dt>目标分支</dt><dd><code>{prApproval.request.targetBranch}</code></dd></div>}
            {prApproval?.request?.targetSha && <div><dt>目标 SHA</dt><dd><code>{prApproval.request.targetSha}</code></dd></div>}
            {prEffect?.receipt?.changeId && <div><dt>PR/MR</dt><dd><code>{prEffect.receipt.changeId}</code></dd></div>}
          </dl>
          {(prScopeApproval || prApproval?.status === 'open') && <p className="muted">请在「待处理」中决定。</p>}
          {prApproval?.status === 'rejected' && <p className="muted">审批已驳回，任务等待人工处理，不会自动返回 develop。</p>}
          </details>
          {showPrDelivery && <details className="task-stage-details task-pr-delivery"><summary>变更状态与合并</summary>
            {reviewedCi ? <div className="run-row task-review"><div className="task-run-heading">
              <strong>变更请求 {reviewedCi.changeId}</strong><Badge>{reviewedCi.state}</Badge>
              <Chip color={reviewedCi.ready || reviewedCi.mergeVerified ? 'lime' : 'yellow'} variant="caption">
                {reviewedCi.state === 'merged' ? reviewedCi.mergeVerified ? '已合并' : '已合并，待核实'
                  : reviewedCi.state === 'closed' ? '已关闭' : `门禁${reviewedCi.ready ? '通过' : '未通过'}`}</Chip></div>
              <dl className="task-run-meta"><div><dt>源 SHA</dt><dd><code>{reviewedCi.subjectSha}</code></dd></div>
                <div><dt>目标 SHA</dt><dd><code>{reviewedCi.targetSha}</code></dd></div>
                <div><dt>平台状态</dt><dd>{reviewedCi.gate}</dd></div>
                <div><dt>最近观察</dt><dd><time dateTime={reviewedCi.observedAt}>
                  {new Date(reviewedCi.observedAt).toLocaleString()}</time></dd></div></dl>
            </div> : <p className="muted">尚无变更状态或合并回执</p>}
            {mergedSha && <dl className="task-run-meta"><div className="task-review-wide"><dt>已核实合并提交</dt>
              <dd><code>{mergedSha}</code></dd></div></dl>}
          </details>}
          </div>
        </>}</Card>
        </TabPanel>
        <TabPanel id="timeline" shouldForceMount className="stack task-tab-panel">
      <Card><h2>事实时间线</h2>{detail.records.length ? <ol className="timeline">{detail.records.map(item =>
        <li key={item.id}><time>{new Date(item.at).toLocaleString()}</time> <Badge>{item.kind}</Badge>
          <p>{item.prompt ?? item.summary ?? item.reason ?? item.content ?? item.result ?? item.status ?? item.decision ?? item.commitSha ?? item.id}</p>
          {item.kind === 'human_result' && item.commitSha && <p className="muted">人工提交 SHA {item.commitSha} · 开发证据记录 {item.developmentRecordId}</p>}
          {item.subjectSha && <p className="muted">SHA {item.subjectSha}</p>}</li>)}</ol>
        : <p className="muted">尚无记录</p>}</Card>
        </TabPanel>
      </Tabs>
    </>}
  </div>;
}
