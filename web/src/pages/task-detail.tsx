import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Diff, Hunk, parseDiff } from 'react-diff-view';
import 'react-diff-view/style/index.css';
import { RiCheckLine, RiCloseLine, RiEditLine, RiFileCopyLine, RiPauseLine, RiPlayLine, RiQuestionLine, RiRefreshLine, RiRestartLine, RiUserSmileLine } from '@remixicon/react';
import { api } from '../app/api';
import { Badge, Button, Card } from '../components/ui';
import { Input } from '@/components/base/input/input';
import { Chip } from '@/components/base/badges/chip';
import { Tab, TabList, TabPanel, Tabs } from '@/components/base/tabs/tabs';
import type { Detail, RecordItem, ReviewFinding, Run } from '../shared/types';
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

function ReviewFindingPublication({ taskId, version, review, index, onDone }: { taskId: string; version: number;
  review: RecordItem; index: number; onDone: () => void }) {
  const [finding, setFinding] = useState({ file: '', severity: '', evidence: '', impact: '', action: '', verificationMethod: '' });
  const [line, setLine] = useState('');
  const [loading, setLoading] = useState(false);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function importDraft() {
    setLoading(true); setError('');
    try {
      const draft = (await api<{ findings: ReviewFinding[] }>(`/api/tasks/${encodeURIComponent(taskId)}/reviews/${encodeURIComponent(review.id)}/draft-findings`)).findings[index];
      if (!draft) throw new Error('原始意见不存在');
      setFinding({ file: draft.file, severity: draft.severity, evidence: draft.evidence,
        impact: draft.impact, action: draft.action ?? '', verificationMethod: draft.verificationMethod ?? '' });
      setLine(draft.line ? String(draft.line) : ''); setKey(crypto.randomUUID());
    } catch (cause) { setError(String(cause)); }
    finally { setLoading(false); }
  }
  async function publish(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/review-findings`, { method: 'POST',
        body: { expectedVersion: version, reviewRecordId: review.id, findingIndex: index,
          subjectSha: review.subjectSha, ...finding, ...(line ? { line: Number(line) } : {}), idempotencyKey: key } });
      onDone();
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }
  return <form className="stack content-review" onSubmit={publish}>
    <p className="muted">请核对原生审查记录中意见 #{index + 1} 的文件、证据和影响，再发布供批准人处理。</p>
    <Button type="button" variant="secondary" disabled={loading} onClick={() => void importDraft()}>
      {loading ? '读取中…' : '导入 Agent 原始意见'}</Button>
    {(['file', 'severity', 'evidence', 'impact', 'action', 'verificationMethod'] as const).map(field =>
      <label key={field}>{({ file: '文件', severity: '严重度', evidence: '证据', impact: '影响', action: '建议处理',
        verificationMethod: '验证方法' })[field]}
        <textarea value={finding[field]} required={['file', 'severity', 'evidence', 'impact'].includes(field)}
          maxLength={field === 'file' ? 500 : field === 'severity' ? 40 : field === 'evidence' || field === 'impact' ? 4000 : 2000}
          onChange={event => { setFinding(value => ({ ...value, [field]: event.target.value })); setKey(crypto.randomUUID()); }} />
      </label>)}
    <label>行号（可选）<input type="number" min="1" step="1" value={line}
      onChange={event => { setLine(event.target.value); setKey(crypto.randomUUID()); }} /></label>
    <Button type="submit" variant="primary" disabled={busy || !finding.file.trim() || !finding.severity.trim() ||
      !finding.evidence.trim() || !finding.impact.trim()}>{busy ? '发布中…' : '发布这条意见'}</Button>
    {error && <p role="alert" className="error">{error}</p>}
  </form>;
}

function ReviewResolution({ taskId, version, review, index, onDone }: { taskId: string; version: number;
  review: RecordItem; index: number; onDone: () => void }) {
  const [disposition, setDisposition] = useState<'accept_risk' | 'false_positive'>('false_positive');
  const [reason, setReason] = useState('');
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/review-resolutions`, { method: 'POST',
        body: { expectedVersion: version, reviewRecordId: review.id, findingIndex: index,
          subjectSha: review.subjectSha, disposition, reason, idempotencyKey: key } });
      onDone();
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }
  return <form className="stack" onSubmit={submit}><label>处理决定<select value={disposition}
    onChange={event => { setDisposition(event.target.value as typeof disposition); setKey(crypto.randomUUID()); }}>
    <option value="false_positive">误报</option><option value="accept_risk">接受风险</option></select></label>
    <label>理由<textarea value={reason} onChange={event => { setReason(event.target.value); setKey(crypto.randomUUID()); }}
      required maxLength={2000} /></label><Button type="submit" disabled={busy || !reason.trim()}>记录处理决定</Button>
    {error && <p role="alert" className="error">{error}</p>}</form>;
}

function PublishedFinding({ finding }: { finding: RecordItem }) {
  return <dl className="task-run-meta">
    <div><dt>文件</dt><dd><code>{finding.file}{finding.line ? `:${finding.line}` : ''}</code></dd></div>
    <div><dt>严重度</dt><dd>{finding.severity}</dd></div>
    <div className="task-review-wide"><dt>证据</dt><dd><code>{finding.evidence}</code></dd></div>
    <div className="task-review-wide"><dt>影响</dt><dd><code>{finding.impact}</code></dd></div>
    {finding.action && <div className="task-review-wide"><dt>建议处理</dt><dd><code>{finding.action}</code></dd></div>}
    {finding.verificationMethod && <div className="task-review-wide"><dt>验证方法</dt><dd><code>{finding.verificationMethod}</code></dd></div>}
    <div><dt>人工核对</dt><dd>{finding.reviewer}</dd></div>
    <div><dt>受审 SHA</dt><dd><code>{finding.subjectSha}</code></dd></div>
  </dl>;
}

function WorkerConclusion({ taskId, runId }: { taskId: string; runId: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  async function load() {
    setLoading(true); setError('');
    try {
      const result = await api<{ content: string }>(
        `/api/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/conclusion`);
      setContent(result.content);
    } catch (cause) { setError(String(cause)); }
    finally { setLoading(false); }
  }
  return <><button type="button" className="task-development-toggle" aria-expanded={open} aria-controls={id}
    onClick={() => { setOpen(!open); if (!open && content === undefined && !loading) void load(); }}>输出结论</button>
    <div id={id} hidden={!open}>
      {loading && <p className="muted">读取中…</p>}
      {error && <p role="alert" className="error">{error}</p>}
      {content && <p className="task-worker-conclusion">{content}</p>}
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

function ReviewStageDetails({ review, records, nextRun, canInspect }: { review: RecordItem;
  records: RecordItem[]; nextRun?: Run; canInspect: boolean }) {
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
      const published = records.find(record => record.kind === 'review_finding_publication' &&
        record.reviewRecordId === review.id && record.findingIndex === index && record.subjectSha === review.subjectSha);
      const resolved = records.some(record => record.kind === 'review_resolution' &&
        record.reviewRecordId === review.id && record.findingIndex === index);
      return <details className="task-review-finding" key={index}
        onToggle={event => { if (event.currentTarget.open && !published && canInspect && !drafts && !loading) void inspect(); }}>
        <summary>意见 #{index + 1}</summary>
        {published ? <PublishedFinding finding={published} /> : drafts?.[index]
          ? <><p className="muted">Agent 原始意见，仅供人工核对；发布记录才是正式审查意见。</p><dl className="task-run-meta">
              <div><dt>文件</dt><dd><code>{drafts[index]!.file}{drafts[index]!.line ? `:${drafts[index]!.line}` : ''}</code></dd></div>
              <div><dt>严重度</dt><dd>{drafts[index]!.severity}</dd></div>
              <div className="task-review-wide"><dt>证据</dt><dd><code>{drafts[index]!.evidence}</code></dd></div>
              <div className="task-review-wide"><dt>影响</dt><dd><code>{drafts[index]!.impact}</code></dd></div>
              {drafts[index]!.action && <div className="task-review-wide"><dt>建议处理</dt><dd><code>{drafts[index]!.action}</code></dd></div>}
              {drafts[index]!.verificationMethod && <div className="task-review-wide"><dt>验证方法</dt><dd><code>{drafts[index]!.verificationMethod}</code></dd></div>}
            </dl></>
          : <p className="muted">{loading ? '读取中…' : '意见内容待人工核对'}</p>}
        {error && !published && <p role="alert" className="error">{error}</p>}
        {resolved && <p className="muted">已有结构化处理决定</p>}
      </details>;
    })}
    {review.verdict === 'block' && <p className="muted">{nextRun?.stage === 'develop'
      ? '已排队返回 develop 修复；后续 Run 显示在下方。'
      : review.findingCount === 0 ? '阻断意见为空，需在待处理页人工重试审查。'
        : '自动修复未继续时，请在待处理页查看人工操作。'}</p>}
  </details>;
}

function HumanAction({ taskId, version, record, onDone }: { taskId: string; version: number;
  record: RecordItem; onDone: () => void }) {
  const [content, setContent] = useState('');
  const [changeTitle, setChangeTitle] = useState('');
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
  const actionLabels: Record<string, string> = { open_pr: '提交 PR', merge: '合并',
    release: '发布', rollback: '回滚' };
  const action = record.request?.action;
  const actionText = action ? actionLabels[action] ?? action
    : record.request?.kind === 'edit_policy' ? '开始开发'
    : record.request?.kind === 'investigation' ? '开始调查'
      : record.request?.kind === 'functional_review' ? '跳过本次功能验收，进入 review'
      : record.request?.proposedMandate?.allowedActions.join('、');
  return <div className="run-row task-run task-decision">
    <div className="task-run-heading"><strong>{isQuestion ? '问题' : '审批'}</strong>
      <Badge tone="warn">{isQuestion ? '待回答' : '待审批'}</Badge>
      <Chip color="gray" variant="caption">{isQuestion ? 'Agent 提问'
        : record.request?.kind === 'action' ? '动作审批'
          : record.request?.kind === 'investigation' ? '开始调查审批'
          : record.request?.kind === 'edit_policy' ? '开发前策略审批'
          : record.request?.kind === 'continue' ? '继续验证审批'
            : record.request?.kind === 'functional_review' ? '功能验证异常审批'
            : record.request?.kind === 'manual_delivery' ? (record.request.verificationSkipped
              ? '未验证人工移交审批' : '人工交付审批') : '范围变更'}</Chip></div>
    {(record.request?.kind === 'edit_policy' || record.request?.kind === 'continue' || record.request?.kind === 'manual_delivery' ||
      record.request?.kind === 'functional_review' || record.request?.kind === 'investigation') && record.request.reason &&
      <p className="task-review-summary">{record.request.reason}</p>}
    {record.prompt && <p className="task-review-summary">{record.prompt}</p>}
    {record.request && <dl className="task-run-meta">
      {record.request.sourceSha && <div><dt>受审 SHA</dt><dd><code>{record.request.sourceSha}</code></dd></div>}
      <div><dt>拟议动作</dt><dd>{actionText ?? '—'}</dd></div>
      {record.request.targetBranch && <div><dt>目标分支</dt><dd>{record.request.targetBranch}</dd></div>}
      {record.request.targetSha && <div><dt>目标 SHA</dt><dd><code>{record.request.targetSha}</code></dd></div>}
      {record.request.changeRef && <div><dt>变更请求</dt><dd>{record.request.changeRef}</dd></div>}
      {record.request.reviewRecordId && <div><dt>审查记录</dt><dd>{record.request.reviewRecordId}</dd></div>}
      {record.request.proposedMandate?.maxAutoRisk && <div><dt>风险上限</dt><dd>{record.request.proposedMandate.maxAutoRisk}</dd></div>}
      {record.request.policyVersion && <div><dt>策略版本</dt><dd>{record.request.policyVersion}</dd></div>}
    </dl>}
    {record.request?.kind === 'action' && action === 'open_pr' && <Input className="task-pr-title" label="PR/MR 标题（可选）" type="text" tooltip
      size="small"
      placeholder="输入 PR/MR 标题" errorMessage="请输入不超过 200 字的标题。"
      leadingIcon={RiUserSmileLine} trailingIcon={RiQuestionLine}
      value={changeTitle} maxLength={200} isDisabled={busy}
      onChange={value => { setChangeTitle(value); setDecisionKey(crypto.randomUUID()); }} />}
    {isQuestion && !record.prompt && <QuestionReview taskId={taskId} version={version} targetId={record.id} onDone={onDone} />}
    {isQuestion ? record.prompt && <form onSubmit={submit} className="task-decision-form">
      <label>回答<textarea value={content} onChange={event => { setContent(event.target.value); setDecisionKey(crypto.randomUUID()); }} required /></label>
      <div className="actions"><Button type="submit" disabled={busy}>提交回答</Button></div></form>
      : <div className="actions">
        <Button variant="primary" disabled={busy} onClick={event => void submit(event, 'approve')}>批准</Button>
        <Button disabled={busy} onClick={event => void submit(event, 'reject')}>驳回</Button></div>}
    {error && <p role="alert" className="error">{error.includes('version') ? '任务已更新，请刷新后重新决定' : error}</p>}</div>;
}

function Commands({ detail, actorId, onDone }: { detail: Detail; actorId: string; onDone: () => void }) {
  const [expanded, setExpanded] = useState(false);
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
      const result = await api<{ version?: number }>(`/api/tasks/${encodeURIComponent(detail.task.id)}/commands`,
        { method: 'POST', body: { kind, expectedVersion: detail.task.version, idempotencyKey: key,
          ...(reason ? { reason } : {}) } });
      delete commandKeys.current[kind];
      if (result.version !== undefined) setReceipt(`命令已记录，任务版本 ${result.version}`);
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
  const commandStatus = (expanded && receipt) || stopStatus;
  return <div className="task-command-menu"><Button variant="secondary" size="xs" iconOnly leadingIcon={expanded ? RiCloseLine : RiEditLine}
    aria-label={expanded ? '收起任务操作' : '展开任务操作'} title={expanded ? '收起任务操作' : '展开任务操作'} aria-expanded={expanded}
    onClick={() => { setExpanded(value => !value); setError(''); setReceipt(''); }} />
    {expanded && <div className="task-command-actions">{([
      { kind: 'pause', label: '暂停', icon: RiPauseLine },
      { kind: 'resume', label: '恢复', icon: RiPlayLine },
      { kind: 'retry', label: '重试', icon: RiRestartLine },
      { kind: 'cancel', label: '取消', icon: RiCloseLine },
      { kind: 'complete', label: '标记完成', icon: RiCheckLine },
    ] as const).map(({ kind, label, icon }) =>
      <Button key={kind} variant="secondary" size="xs" leadingIcon={icon}
        title={kind === 'pause' && !canInterrupt ? '当前状态或待处理请求不允许中断任务' : undefined}
        disabled={busy || stopPending || !!detail.task.owner || (kind === 'pause' && !canInterrupt)}
        onClick={() => void command(kind)}>{label}</Button>)}
      {detail.runs.some(run => run.status === 'paused' && run.processTerminationUnconfirmed) &&
        <Button variant="secondary" size="xs" disabled={busy || stopPending || !!detail.task.owner}
          onClick={() => void command('confirm_termination')}>确认进程终止</Button>}
      </div>}
    {expanded && detail.task.state === 'paused' && detail.task.owner === actorId && <form onSubmit={finishTakeover} className="stack task-takeover-inline">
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
    {expanded && detail.task.owner && detail.task.owner !== actorId && <p className="muted">由 {detail.task.owner} 接管中</p>}
    {expanded && error && <p role="alert" className="error">{error.includes('version') ? '任务已更新，请刷新后重新决定' : error}</p>}
    {commandStatus && <p role="status">{commandStatus}</p>}
  </div>;
}

export function TaskDetailPage({ id, actorId, roles, stage5WritesEnabled, manualCloneRoot = '.runtime/clones',
  initialTab = 'overview' }: {
  id: string; actorId: string; roles: string[]; stage5WritesEnabled: boolean; manualCloneRoot?: string;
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
  const pendingReview = detail?.task.state === 'waiting_human' && latestReview?.verdict === 'block'
    ? latestReview : undefined;
  const pendingFindings = Array.from({ length: pendingReview?.findingCount ?? 0 }, (_, index) => index)
    .filter(index => !detail?.records.some(item => item.kind === 'review_resolution' &&
      item.reviewRecordId === pendingReview?.id && item.findingIndex === index));
  const pendingCount = openDecisions.length + pendingFindings.length;
  const prApproval = latestReview && detail?.records.filter(item => item.kind === 'approval_request' &&
    item.request?.action === 'open_pr' && item.request.reviewRecordId === latestReview.id).at(-1);
  const prEffect = latestReview && detail?.records.filter(item => item.kind === 'effect' &&
    item.action === 'open_pr' && item.subjectSha === latestReview.subjectSha).at(-1);
  const approvedPrTitle = detail?.records.find(item => item.kind === 'approval' &&
    item.requestId === prApproval?.id && item.decision === 'approve')?.changeTitle;
  const prScopeApproval = latestReview && openDecisions.find(item => item.request?.kind === 'scope_change' &&
    item.request.sourceSha === latestReview.subjectSha && item.request.proposedMandate?.allowedActions.includes('open_pr'));
  const manualPrReady = Boolean(detail && latestReview?.verdict === 'pass' && detail.task.state === 'ready_to_merge' &&
    detail.task.mandate.authority.kind !== 'auto_pr');
  const retryOpen = Boolean(detail?.task.state === 'ready_to_merge' && prEffect &&
    !prEffect.dispatchStatus && ['pending', 'uncertain'].includes(prEffect.status ?? ''));
  const canOpenChange = (manualPrReady || retryOpen) && roles.includes('command') && stage5WritesEnabled &&
    !prEffect?.receipt?.changeId && prEffect?.status !== 'done' && prApproval?.status !== 'open';
  const showPrApprovalStage = latestReview?.verdict === 'pass' &&
    (manualPrReady || prScopeApproval || detail?.task.mandate.authority.kind === 'auto_pr' || prApproval || prEffect || reviewedCi);
  const showPrDelivery = prApproval?.status === 'approved' || prEffect?.status === 'done';
  const preflight = detail?.deliveryWork;
  const preflightActive = preflight?.status === 'queued' || preflight?.status === 'running';
  const prStageStatus = prEffect?.status === 'done' ? 'PR 已提交'
    : prEffect?.dispatchStatus === 'queued' ? '等待提交 PR'
    : prEffect?.dispatchStatus === 'running' ? '正在提交 PR'
    : preflightActive ? '交付预检已受理'
    : preflight?.status === 'failed' && !prScopeApproval && prApproval?.status !== 'open' ? '交付预检失败'
    : prEffect?.status === 'uncertain' ? '提交结果待核实'
    : prEffect?.status === 'failed' ? '提交失败'
    : prEffect?.status === 'pending' ? '提交结果待核实'
    : prScopeApproval ? '等待范围审批'
    : prApproval?.status === 'approved' ? '已批准，等待提交'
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
    {detail && roles.includes('command') && <Commands detail={detail} actorId={actorId} onDone={() => setRevision(value => value + 1)} />}</div>
    {error && <p role="alert" className="error">{error}</p>}
    {(hostResult || ciRefreshStatus) && <div role="status">{hostResult || ciRefreshStatus}</div>}
    {!detail && !error && <p>正在加载…</p>}
    {detail && <><header className="detail-heading"><span className="eyebrow">任务 / {detail.task.id}</span>
      <h1 ref={heading} tabIndex={-1} title={detail.task.title}>{detail.task.title}</h1><div className="detail-meta"><Badge>{detail.task.state}</Badge>
      <span>{detail.task.repoKey}</span><span>第 {detail.task.iteration} 轮</span><span>版本 {detail.task.version}</span></div></header>
      <Tabs key={`${id}:${initialTab}`} defaultSelectedKey={initialTab}>
        <div className="task-tabs-scroll"><TabList aria-label="任务详情分组">
          <Tab id="overview">概览</Tab>
          <Tab id="actions" count={pendingCount}>待处理</Tab>
          <Tab id="execution">执行</Tab>
          <Tab id="timeline">时间线</Tab>
        </TabList></div>
        <TabPanel id="overview" shouldForceMount className="stack task-tab-panel">
      <Card className="task-summary"><div className="card-heading"><div><span className="eyebrow">任务边界</span><h2>当前范围与授权</h2></div></div>
        <div className="detail-grid"><div><small>任务范围</small><p>{detail.task.scope}</p></div><div><small>目标</small><p>{detail.task.mandate.goal}</p></div></div>
        <div className="detail-foot">许可动作：{detail.task.mandate.allowedActions.join('、')} <span>策略：{detail.task.mandate.policyVersion}</span></div></Card>
      <Card><h2>来源</h2>{detail.events.length ? detail.events.map(event => <div key={event.id}>
        <p><a href={`#/events/${encodeURIComponent(event.id)}`}>{event.title}</a> <Badge>{event.status}</Badge></p>
        {event.body && <p className="source-text">{event.body}</p>}</div>)
        : <p className="muted">尚无来源记录</p>}</Card>
        </TabPanel>
        <TabPanel id="actions" shouldForceMount className="stack task-tab-panel">
      <Card><h2>待决定事项</h2>{openDecisions.length
        ? openDecisions.map(item =>
          (item.kind === 'question' ? roles.includes('answer') : roles.includes('approve'))
            ? <HumanAction key={item.id} taskId={id} version={detail.task.version} record={item} onDone={() => setRevision(value => value + 1)} />
            : <p key={item.id}>{item.prompt ?? item.request?.kind} · 当前操作者无决定权限</p>)
        : <p className="muted">暂无待决定事项</p>}</Card>
      {handledApprovals.length > 0 && <Card><h2>已处理审批</h2>
        {handledApprovals.map(item => <div className="run-row task-run" key={item.id}>
          <div className="task-run-heading"><strong>{item.request?.kind === 'functional_review'
            ? '功能验证异常：是否进入 review'
            : item.request?.kind === 'investigation' ? '开始调查审批' : item.request?.kind ?? '审批请求'}</strong>
            <Badge>{item.status === 'approved' ? '已批准' : item.status === 'rejected' ? '已驳回' : '已失效'}</Badge></div>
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
      {pendingReview && pendingFindings.length > 0 && <Card><h2>审查意见待处理</h2>
        {pendingFindings.map(index => {
          const published = detail.records.find(record => record.kind === 'review_finding_publication' &&
            record.reviewRecordId === pendingReview.id && record.findingIndex === index &&
            record.subjectSha === pendingReview.subjectSha);
          return <div className="run-row" key={index}><h3>意见 #{index + 1}</h3>
            {published && <PublishedFinding finding={published} />}
            {published ? roles.includes('approve')
              ? <ReviewResolution taskId={id} version={detail.task.version} review={pendingReview} index={index}
                  onDone={() => setRevision(value => value + 1)} />
              : <p className="muted">等待有审批权限的人处理</p>
              : roles.includes('command')
                ? <ReviewFindingPublication taskId={id} version={detail.task.version} review={pendingReview} index={index}
                    onDone={() => setRevision(value => value + 1)} />
                : <p className="muted">意见内容待人工核对发布</p>}
          </div>;
        })}</Card>}
      {roles.includes('command') && (reviewedCi?.ready && detail.task.state === 'ready_to_merge' || pendingMergeReceipt || mergeWork) &&
        <Card><h2>人工合并</h2><div className="actions task-host-actions">
          {reviewedCi?.ready && detail.task.state === 'ready_to_merge' &&
            <Button disabled={hostBusy || mergeActive} onClick={() => void submitMerge('prepare')}>发起合并审批</Button>}
          {pendingMergeReceipt && <Button disabled={hostBusy || mergeActive} onClick={() => void submitMerge('observe')}>核验人工合并回执</Button>}
        </div><p role="status">{mergeStatus}</p></Card>}
        </TabPanel>
        <TabPanel id="execution" shouldForceMount className="stack task-tab-panel">
      <Card><h2>运行与会话</h2>{detail.runs.length ? detail.runs.map((run, index) => {
        const review = run.stage === 'review' ? detail.records.find(item => item.kind === 'review' && item.runId === run.id) : undefined;
        const development = run.stage === 'develop' ? detail.records.find(item => item.kind === 'development' && item.runId === run.id) : undefined;
        const failureReason = ['succeeded', 'completed'].includes(run.status) ? undefined : run.reason;
        return <div className="run-row task-run" key={run.id}>
        <div className="task-run-heading"><strong>{run.stage}</strong><Badge>{run.status}</Badge>
          <Chip color="gray" variant="caption">{run.agentKind ?? 'Agent 待定'}</Chip></div>
        {(run.sessionId || run.commitSha || failureReason) && <dl className="task-run-meta">
          {run.sessionId && <div><dt>Session</dt><dd><code>{run.sessionId}</code>
            <Button variant="secondary" size="xs" iconOnly leadingIcon={RiFileCopyLine} className="task-quiet-icon-button"
              aria-label={`复制 Session ${run.sessionId}`} title="复制 Session ID"
              onClick={() => void navigator.clipboard.writeText(run.sessionId!)} /></dd></div>}
          {run.commitSha && <div><dt>提交 SHA</dt><dd><code>{run.commitSha}</code></dd></div>}
          {failureReason && <div className="task-run-reason"><dt>原因</dt><dd title={failureReason}><code>{failureReason}</code></dd></div>}
        </dl>}
        <div className="task-run-outputs">
        {run.hasConclusion && ['investigate', 'develop'].includes(run.stage) && <WorkerConclusion taskId={id} runId={run.id} />}
        {development?.diff?.available && !development.diff.truncated &&
          (roles.includes('command') || roles.includes('approve')) && <DevelopmentDiff record={development} />}
        </div>
        {review && <ReviewStageDetails review={review} records={detail.records} nextRun={detail.runs[index + 1]}
          canInspect={roles.includes('command') || roles.includes('approve')} />}
      </div>; }) : <p className="muted">尚无运行</p>}
        {showPrApprovalStage && <div className="run-row task-run"><div className="task-run-heading task-pr-heading">
          <strong>提交 PR 审批</strong><span role="status"><Chip color={prEffect?.status === 'done' ? 'lime'
            : prApproval?.status === 'rejected' || prEffect?.status === 'failed' ? 'rose' : 'yellow'}
            variant="caption">{prStageStatus}</Chip></span>
          {canOpenChange && <Button disabled={hostBusy || preflightActive || !!prEffect?.dispatchStatus}
            onClick={() => void openChange(retryOpen || prApproval?.status === 'approved')}>
            {retryOpen ? '核对并继续交付' : prApproval?.status === 'approved' ? '创建 PR/MR' : '发起 PR/MR 审批'}
          </Button>}
          {showPrDelivery && roles.includes('command') && prEffect?.status === 'done' &&
            <Button variant="secondary" size="xs" iconOnly leadingIcon={RiRefreshLine} className="task-quiet-icon-button"
              aria-label="刷新平台检查" title="刷新平台检查"
              disabled={hostBusy || ciActive} onClick={() => void refreshCodeHost()} />}</div>
          <details className="task-stage-details">
            <summary>审批与提交详情 <span className="task-approval-status"><Chip color={prApproval?.status === 'approved' ? 'lime'
              : prApproval?.status === 'rejected' ? 'rose' : 'yellow'} variant="caption">
              {prApproval?.status === 'approved' ? '审批通过' : prApproval?.status === 'rejected' ? '审批未通过'
                : prApproval?.status === 'invalidated' ? '审批已失效'
                  : prApproval?.status === 'open' ? '待审批' : '尚未发起'}</Chip></span></summary>
          <p className="muted">审查通过后发起审批；批准后创建 PR，合并由人工操作。</p>
          <dl className="task-run-meta"><div><dt>源 SHA</dt><dd><code>{latestReview?.subjectSha}</code></dd></div>
            {prApproval && <div><dt>审批请求</dt><dd><code>{prApproval.id}</code></dd></div>}
            {prApproval?.status === 'approved' && <div><dt>PR/MR 标题</dt><dd>{approvedPrTitle ?? detail.task.title}</dd></div>}
            {prApproval?.request?.targetBranch && <div><dt>目标分支</dt><dd><code>{prApproval.request.targetBranch}</code></dd></div>}
            {prApproval?.request?.targetSha && <div><dt>目标 SHA</dt><dd><code>{prApproval.request.targetSha}</code></dd></div>}
            {prEffect?.receipt?.changeId && <div><dt>PR/MR</dt><dd><code>{prEffect.receipt.changeId}</code></dd></div>}
          </dl>
          {(prScopeApproval || prApproval?.status === 'open') && <p className="muted">请在「待处理」中决定。</p>}
          {prApproval?.status === 'rejected' && <p className="muted">审批已驳回，任务等待人工处理，不会自动返回 develop。</p>}
          </details>
          {showPrDelivery && <details className="task-stage-details task-pr-delivery"><summary>CI 与合并</summary>
            {reviewedCi ? <div className="run-row task-review"><div className="task-run-heading">
              <strong>变更请求 {reviewedCi.changeId}</strong><Badge>{reviewedCi.state}</Badge>
              <Chip color={reviewedCi.ready || reviewedCi.mergeVerified ? 'lime' : 'yellow'} variant="caption">
                {reviewedCi.state === 'merged' ? reviewedCi.mergeVerified ? '已合并' : '已合并，待核实'
                  : reviewedCi.state === 'closed' ? '已关闭' : `门禁${reviewedCi.ready ? '通过' : '未通过'}`}</Chip></div>
              <dl className="task-run-meta"><div><dt>源 SHA</dt><dd><code>{reviewedCi.subjectSha}</code></dd></div>
                <div><dt>目标 SHA</dt><dd><code>{reviewedCi.targetSha}</code></dd></div>
                <div><dt>平台状态</dt><dd>{reviewedCi.gate}</dd></div>
                <div><dt>最近观察</dt><dd><time dateTime={reviewedCi.observedAt}>
                  {new Date(reviewedCi.observedAt).toLocaleString()}</time></dd></div>
                <div><dt>必需检查</dt><dd>{reviewedCi.requiredChecks?.join('、') || '未配置（跳过）'}</dd></div></dl>
              {reviewedCi.checks?.length ? <div className="task-review-checks">{reviewedCi.checks.map((check, index) =>
                <div key={index}><strong>{check.name}</strong><Badge>{check.status}</Badge><span>{check.conclusion}</span>
                  <code>{check.commitSha}</code></div>)}</div> : null}
            </div> : <p className="muted">尚无平台检查或合并回执</p>}
            {mergedSha && <dl className="task-run-meta"><div className="task-review-wide"><dt>已核实合并提交</dt>
              <dd><code>{mergedSha}</code></dd></div></dl>}
          </details>}
        </div>}</Card>
      <Card><details className="task-evidence-details"><summary><strong>开发证据</strong>
        <span className="task-evidence-expand">展开全部</span><span className="task-evidence-collapse">收起全部</span></summary>
        {detail.records.some(item => ['development', 'check', 'group_verification'].includes(item.kind))
        ? detail.records.filter(item => ['development', 'check', 'group_verification'].includes(item.kind)).map(item =>
          <div className="run-row task-evidence-item" key={item.id}>{item.kind === 'group_verification' ? <>
            <strong>项目组构建输入 · {item.projectKey}</strong>
            <p>受审 SHA <code>{item.subjectSha}</code> · 构建文件 <code>{item.buildFile}</code> · SHA-256 <code>{item.buildFileSha256}</code>
              {item.buildFileEvidence?.available && <> · 已保存构建文件快照</>}</p>
            {item.changedModules?.length && <p>测试模块：{item.changedModules.map(module => <code key={module}>{module} </code>)}</p>}
            {item.inputs?.map(input => <p key={input.repoKey}><code>{input.repoKey}</code>（{input.directory}）<code>{input.sha}</code></p>)}
          </> : item.kind === 'development' ? <>
            <strong title={`提交 ${item.commitSha}`}>提交 {item.commitSha}</strong><p className="muted">基线 {item.baseSha} · 提交后复核：{item.postCheckVerified ? '通过' : item.postCheckError ?? '未通过'}</p>
            <p>Diff 记录 {item.diff?.recordId} · {item.diff?.sha256 ? `SHA-256 ${item.diff.sha256} · ${item.diff.bytes} 字节`
              : item.diff?.truncated ? '文件超过预览上限' : '文件暂不可读取'}</p>
          </> : <>
            <strong title={`检查 ${item.result} · ${[item.command, ...(item.args ?? [])].filter(Boolean).join(' ')}`}>
              检查 {item.result} · {[item.command, ...(item.args ?? [])].filter(Boolean).join(' ')}</strong>
            <p className="muted">受审 SHA {item.subjectSha} · 退出码 {item.exitCode ?? '未知'} · 终止确认：{item.terminationConfirmed ? '是' : '否'}</p>
            <p>日志记录 {item.log?.recordId} · {item.log?.sha256 ? `SHA-256 ${item.log.sha256} · ${item.log.bytes} 字节`
              : item.log?.truncated ? '文件超过预览上限' : '文件暂不可读取'}</p></>}</div>)
        : <p className="muted">尚无开发证据</p>}</details></Card>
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
