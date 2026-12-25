import { canSubmitFeedback } from '../shared/task-command-availability';
import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import { appendTaskImages, encodeTaskImages } from './manual-submit-images';
import { api } from '../app/api';
import { Button } from '@/components/base/buttons/button';
import { Select, SelectItem } from '@/components/base/select/select';
import { Textarea } from '@/components/base/textarea/textarea';
import { cx } from '@/utils/cx';
import type { Detail, Event, Task } from '../shared/types';
import { RiArrowRightLine, RiArrowUpLine, RiAttachmentLine, RiCloseLine, RiFolderLine, RiGitRepositoryLine } from '@remixicon/react';

// 回形针图标旋转 45°，与参考图的斜置附件图标一致
function AttachmentIcon({ className, ...rest }: { className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }) {
  return <RiAttachmentLine {...rest} className={cx(className, 'rotate-45')} />;
}

function ImageAttachment({ file, disabled, onRemove }: { file: File; disabled: boolean; onRemove: () => void }) {
  const preview = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    if (preview.current) preview.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <li className="relative w-24">
    <div className="h-20 overflow-hidden rounded-xl border border-border-button-default bg-background-secondary-default">
      <img ref={preview} alt={file.name} className="h-full w-full object-contain" />
    </div>
    <Button type="button" variant="secondary" size="xs" iconOnly leadingIcon={RiCloseLine}
      className="absolute -end-2 -top-2 rounded-full bg-background-primary-default shadow-none"
      aria-label={`删除图片 ${file.name}`} title={`删除图片 ${file.name}`} disabled={disabled} onClick={onRemove} />
    <span className="mt-1 block truncate text-caption-1-medium text-text-tertiary" title={file.name}>{file.name}</span>
  </li>;
}

type QoderSkill = { name: string; description: string; available: boolean };
type Receipt = { eventId: string; taskId?: string; status: string; duplicate: boolean };
export function ManualSubmit({ projectGroups, reopenTaskId }: { reopenTaskId?: string; projectGroups: {
  projectKey: string; repoKeys: string[]; defaultRepoKey?: string }[] }) {
  const [linkedTask, setLinkedTask] = useState<Task>();
  const [projectKey, setProjectKey] = useState(projectGroups[0]?.projectKey ?? '');
  const [repoKey, setRepoKey] = useState('');
  const group = projectGroups.find(item => item.projectKey === projectKey);
  const [body, setBody] = useState('');
  const [skills, setSkills] = useState<string[]>([]);
  const [inheritedSkills, setInheritedSkills] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<QoderSkill[]>();
  const [catalogError, setCatalogError] = useState('');
  const [dismissed, setDismissed] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const slash = !dismissed && body.match(/(?:^|\s)\/([\w.:-]*)$/);
  const matches = slash ? (catalog ?? []).filter(skill => skill.name.toLowerCase().includes(slash[1]!.toLowerCase()) &&
    !skills.includes(skill.name) && !inheritedSkills.includes(skill.name)) : [];
  const choices = matches.filter(skill => skill.available);
  useEffect(() => {
    if (!slash || catalog || catalogError) return;
    let active = true;
    void api<QoderSkill[]>('/api/qoder/skills').then(result => { if (active) setCatalog(result); })
      .catch(error => { if (active) setCatalogError(String(error)); });
    return () => { active = false; };
  }, [Boolean(slash), catalog, catalogError]);
  function chooseSkill(name: string) {
    setSkills(current => [...current, name]);
    setBody(current => current.replace(/\/([\w.:-]*)$/, ''));
    setSubmitKey(crypto.randomUUID()); setHighlight(0); setDismissed(false);
    descriptionInput.current?.focus();
  }
  const [files, setFiles] = useState<File[]>([]);
  const [receipt, setReceipt] = useState<Receipt>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [submitKey, setSubmitKey] = useState(() => crypto.randomUUID());
  const fileInput = useRef<HTMLInputElement>(null);
  const descriptionInput = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!reopenTaskId) return;
    let live = true;
    void api<Detail>(`/api/tasks/${encodeURIComponent(reopenTaskId)}`).then(detail => {
      if (!live) return;
      setLinkedTask(detail.task);
      setInheritedSkills([...new Set(detail.events.flatMap(event => event.skills ?? []))]);
      setRepoKey(detail.task.repoKey);
      const linkedGroup = projectGroups.find(item => item.repoKeys.includes(detail.task.repoKey));
      setProjectKey(linkedGroup?.projectKey ?? '');
      if (!linkedGroup) setError('原任务仓库不在当前项目配置中，请检查配置');
      else if (!canSubmitFeedback(detail.task.state))
        setError('任务当前状态不允许开启新一轮调查，请返回任务详情查看');
    }).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [reopenTaskId, projectGroups]);
  const eventId = receipt?.eventId;
  const taskId = receipt?.taskId;
  const status = receipt?.status;
  useEffect(() => {
    if (!eventId || taskId || status === 'ignored') return;
    let active = true;
    const refresh = () => { void api<Event>(`/api/events/${encodeURIComponent(eventId)}`)
      .then(event => { if (active) setReceipt(current => current?.eventId === event.id
        ? { ...current, status: event.status, taskId: event.taskId } : current); })
      .catch(() => { /* The receipt stays available while a transient refresh fails. */ }); };
    refresh();
    const timer = window.setInterval(refresh, 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, [eventId, taskId, status]);
  function pasteImages(event: ClipboardEvent<HTMLFormElement>) {
    if (!(event.target instanceof HTMLTextAreaElement)) return;
    const images = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'));
    if (!images.length) return;
    if (busy) { event.preventDefault(); return; }
    if (!event.clipboardData.getData('text/plain')) event.preventDefault();
    try {
      setFiles(appendTaskImages(files, images));
      setSubmitKey(crypto.randomUUID()); setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '粘贴图片失败'); }
  }
  function removeImage(index: number) {
    setFiles(current => current.filter((_, fileIndex) => fileIndex !== index));
    setSubmitKey(crypto.randomUUID()); setError('');
    descriptionInput.current?.focus();
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); setError(''); setBusy(true);
    try {
      const images = await encodeTaskImages(files);
      if (reopenTaskId && !linkedTask) throw new Error('正在读取关联任务，请稍候');
      const result = await api<Receipt>(reopenTaskId ? `/api/tasks/${encodeURIComponent(reopenTaskId)}/reopen` : '/api/events', { method: 'POST',
        body: { projectKey, ...(repoKey ? { repoKey } : {}), body, images, skills, idempotencyKey: submitKey,
          ...(linkedTask ? { expectedVersion: linkedTask.version } : {}) } });
      if (reopenTaskId) { location.hash = `#/tasks/${encodeURIComponent(reopenTaskId)}`; return; }
      setReceipt(result); setBody(''); setFiles([]); setSkills([]); setSubmitKey(crypto.randomUUID());
    } catch (cause) { setError(cause instanceof Error ? cause.message : '提交失败'); }
    finally { setBusy(false); }
  }
  return <div className="chat-submit-page">
    <div className="chat-submit-content">
      {!receipt ? <div className="chat-submit-intro"><span className="text-caption-1-medium text-text-tertiary">{reopenTaskId ? '补充问题' : '新任务'}</span>
        <h1 className="text-title-1-medium text-text-primary">{reopenTaskId ? '补充问题，开启新一轮调查' : '有什么任务需要处理？'}</h1>
        <p className="text-body-regular text-text-secondary">{reopenTaskId ? <>已关联任务 <a href={`#/tasks/${encodeURIComponent(reopenTaskId)}`}>{reopenTaskId}</a>{linkedTask && <> · {linkedTask.title}</>}</>
          : '描述目标或问题，提交后会返回受理结果。任务进展与结论可在任务详情查看。'}</p></div>
        : <div className="chat-submit-result" role="status"><span className="text-caption-1-medium text-text-tertiary">提交结果</span>
          <h1 className="text-title-2-medium text-text-primary">{receipt.duplicate ? '此前已受理' : '任务已受理'}</h1>
          <p className="text-body-regular text-text-secondary">{receipt.taskId ? '已关联任务，可前往任务详情查看结果。'
            : receipt.status === 'needs_human' ? '等待人工确认关联任务。'
              : receipt.status === 'ignored' ? '此事件无需建立任务。' : '正在关联任务，请稍候。'}</p>
          {receipt.taskId ? <a className="chat-submit-task-link" href={`#/tasks/${encodeURIComponent(receipt.taskId)}`}>
            查看对应任务 <RiArrowRightLine aria-hidden /></a>
            : <a className="chat-submit-event-link" href={`#/events/${encodeURIComponent(receipt.eventId)}`}>查看受理事件</a>}</div>}
    </div>
    <form onSubmit={submit} onPaste={pasteImages} className="chat-submit-composer">
      {files.length > 0 && <ul aria-label="已添加的图片" className="mb-3 flex list-none flex-wrap gap-3 p-0">
        {files.map((file, index) => <ImageAttachment key={`${file.name}-${file.lastModified}-${index}`} file={file}
          disabled={busy} onRemove={() => removeImage(index)} />)}
      </ul>}
      <p role="status" className="sr-only">已添加 {files.length} 张图片</p>
      {(inheritedSkills.length > 0 || skills.length > 0) && <div className="chat-skill-tags" aria-label="已选择的 Skill">
        {inheritedSkills.map(name => <span key={name} title="继承自原任务">/{name}</span>)}
        {skills.map(name => <span key={name}>/{name}<button type="button" aria-label={`移除 ${name}`} disabled={busy}
          onClick={() => { setSkills(previous => previous.filter(skill => skill !== name)); setSubmitKey(crypto.randomUUID()); }}><RiCloseLine /></button></span>)}
      </div>}
      <Textarea ref={descriptionInput} aria-label="任务描述" value={body} onChange={value => { setBody(value); setDismissed(false); setHighlight(0); setSubmitKey(crypto.randomUUID()); }}
        onKeyDown={event => {
          if (!slash) return;
          if (event.key === 'Escape') { event.preventDefault(); setDismissed(true); }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault(); setHighlight(current => choices.length
              ? (current + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length : 0);
          }
          if (event.key === 'Enter' && !event.shiftKey && choices[highlight]) {
            event.preventDefault(); chooseSkill(choices[highlight]!.name);
          }
        }}
        rows={3} autoResize maxRows={5} maxLength={20000} fieldClassName="bg-background-primary-default" isRequired
        placeholder={reopenTaskId ? `已关联任务 ${reopenTaskId}，请描述补充问题…` : '描述目标、现象、复现步骤或需要调查的问题…'} />
      {slash && <div className="chat-skill-menu" aria-label="Qoder Skill">
        {catalogError ? <p>无法加载 Qoder Skill：{catalogError}</p> : !catalog ? <p>正在加载 Qoder Skill…</p>
          : matches.length ? matches.map(skill => <button type="button" key={skill.name} disabled={busy || !skill.available}
            className={cx('chat-skill-option', choices[highlight]?.name === skill.name && 'chat-skill-active')}
            onClick={() => chooseSkill(skill.name)}>
            <strong>/{skill.name}</strong><small>{skill.available ? skill.description : '平台尚未接入执行能力'}</small>
          </button>) : <p>没有匹配的 Skill</p>}
      </div>}
      <div className="chat-submit-toolbar"><div className="chat-submit-options">
        <Select isDisabled={!!reopenTaskId} aria-label="项目组" className="chat-submit-repo" size="sm"
          triggerClassName="rounded-full border-border-button-default bg-background-secondary-default px-3 py-1.5 shadow-none hover:bg-background-secondary-hover"
          renderValue={<span className="flex min-w-0 items-center gap-2"><RiFolderLine aria-hidden className="size-4 shrink-0 text-foreground-icon-secondary" />
            <span className="truncate">{projectKey || '选择项目组'}</span></span>}
          selectedKey={projectKey} onSelectionChange={key => { setProjectKey(String(key ?? '')); setRepoKey(''); setSubmitKey(crypto.randomUUID()); }} isRequired>
          {projectGroups.map(item => <SelectItem key={item.projectKey} id={item.projectKey}>{item.projectKey}</SelectItem>)}</Select>
        <Select isDisabled={!!reopenTaskId} aria-label="代码仓库" className="chat-submit-repo" size="sm"
          triggerClassName="rounded-full border-border-button-default bg-background-secondary-default px-3 py-1.5 shadow-none hover:bg-background-secondary-hover"
          renderValue={<span className="flex min-w-0 items-center gap-2"><RiGitRepositoryLine aria-hidden className="size-4 shrink-0 text-foreground-icon-secondary" />
            <span className="truncate">{repoKey || '自动选择'}</span></span>}
          selectedKey={repoKey || 'auto'} onSelectionChange={key => { setRepoKey(key === 'auto' ? '' : String(key ?? '')); setSubmitKey(crypto.randomUUID()); }}>
          <SelectItem id="auto">自动选择</SelectItem>
          {group?.repoKeys.map(key => <SelectItem key={key} id={key}>{key}</SelectItem>)}</Select>
        <Button type="button" variant="secondary" size="medium" iconOnly leadingIcon={AttachmentIcon}
          className="rounded-full bg-background-secondary-default shadow-none hover:bg-background-secondary-hover"
          disabled={busy} aria-label="添加图片附件" title="添加图片附件（最多 2 张，每张不超过 10 MB）"
          onClick={() => fileInput.current?.click()} />
        <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden
          onChange={event => {
            const selected = Array.from(event.currentTarget.files ?? []);
            if (!selected.length || busy) { event.currentTarget.value = ''; return; }
            try { setFiles(appendTaskImages(files, selected)); setSubmitKey(crypto.randomUUID()); setError(''); }
            catch (cause) { setError(cause instanceof Error ? cause.message : '添加图片失败'); }
            event.currentTarget.value = '';
          }} />
      </div><Button type="submit" variant="primary" size="medium" iconOnly leadingIcon={RiArrowUpLine}
        className="rounded-full bg-text-primary text-background-primary-default shadow-none hover:bg-text-secondary disabled:bg-background-tertiary-default disabled:text-text-tertiary"
        aria-label={busy ? '提交中' : reopenTaskId ? '提交并重新调查' : '提交任务'} title={busy ? '提交中' : reopenTaskId ? '提交并重新调查' : '提交任务'}
        disabled={busy || !projectKey || !group?.repoKeys.length || (!!reopenTaskId && (!linkedTask || !canSubmitFeedback(linkedTask.state)))} /></div>
      {error && <p role="alert" className="error chat-submit-error">{error}</p>}
    </form>
    <p className="chat-submit-note text-caption-1-medium text-text-tertiary">输入 / 选择 Qoder Skill · 支持直接粘贴图片 · 图片最多 2 张，每张不超过 10 MB · 提交后不会在此展示执行过程</p>
  </div>;
}
