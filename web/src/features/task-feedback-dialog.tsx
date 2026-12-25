import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../app/api';
import { Button } from '@/components/ui';
import { Textarea } from '@/components/base/textarea/textarea';
import { canSubmitFeedback } from '../shared/task-command-availability';
import type { Detail } from '../shared/types';
import { appendTaskImages, encodeTaskImages } from './manual-submit-images';

export function TaskFeedbackDialog({ detail, onDone, renderTrigger }: { detail: Detail; onDone: () => void;
  renderTrigger: (available: boolean, open: () => void) => ReactNode }) {
  const { task, runs, stopCommand } = detail;
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const [version, setVersion] = useState(task.version);
  const [body, setBody] = useState('');
  const [images, setImages] = useState<File[]>([]);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const available = canSubmitFeedback(task.state) && !task.owner &&
    !runs.some(run => run.status === 'running') &&
    (!stopCommand || ['done', 'rejected', 'uncertain'].includes(stopCommand.status));
  const stale = version !== task.version;

  function addImages(incoming: File[]) {
    try { setImages(appendTaskImages(images, incoming)); setKey(crypto.randomUUID()); setError(''); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '添加图片失败'); }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!available || stale || busy || !body.trim()) return;
    setBusy(true); setError('');
    try {
      await api(`/api/tasks/${encodeURIComponent(task.id)}/reopen`, { method: 'POST',
        body: { repoKey: task.repoKey, body, images: await encodeTaskImages(images), expectedVersion: version, idempotencyKey: key } });
      setBody(''); setImages([]); setKey(crypto.randomUUID());
      dialog.current?.close(); onDone();
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }

  return <>
    {renderTrigger(available, () => { setVersion(task.version); setError(''); dialog.current?.showModal(); })}
    <dialog ref={dialog} className="task-feedback-dialog" aria-labelledby={titleId} aria-describedby={descriptionId}
      onCancel={event => { if (busy) event.preventDefault(); }}>
      <h1 id={titleId}>调查</h1>
      <p className="task-feedback-context" id={descriptionId}><strong>{task.title}</strong> <span>第 {task.iteration} 轮</span></p>
      <p className="task-feedback-instruction muted">{task.state === 'paused'
        ? '提交后基于当前修改重新调查。' : '提交后在原任务上开启新一轮调查。'}</p>
      <form aria-labelledby={titleId} onSubmit={submit}>
        <Textarea label="问题说明" name="body" rows={5} value={body} isDisabled={busy || !available} isRequired maxLength={20000}
          hint="可直接粘贴图片，最多 2 张，每张不超过 10 MB" resize="vertical"
          placeholder="哪里不符合预期，希望如何调整？或者询问些什么问题？"
          onChange={value => { setBody(value); setKey(crypto.randomUUID()); }}
          onPaste={event => {
            if (busy || !available) return;
            const pasted = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'));
            if (!pasted.length) return;
            if (!event.clipboardData.getData('text/plain')) event.preventDefault();
            addImages(pasted);
          }} />
        {images.length > 0 && <ul className="task-feedback-images" aria-label="已添加图片">
          {images.map((image, index) => <li key={`${image.name}:${index}`}>
            <span>{image.name}</span>
            <Button type="button" size="xs" variant="ghost" disabled={busy} aria-label={`移除 ${image.name}`}
              onClick={() => { setImages(images.filter((_, i) => i !== index)); setKey(crypto.randomUUID()); }}>移除</Button>
          </li>)}
        </ul>}
        {(!available || stale) && <p role="status" className="muted">{available
          ? '任务已更新，请关闭后重新打开对话框。草稿会保留。' : '当前任务无法提交补充问题，草稿会保留。'}</p>}
        {error && <p role="alert" className="error">{error}</p>}
        <div className="actions task-feedback-footer">
          <Button type="button" disabled={busy} onClick={() => dialog.current?.close()}>返回</Button>
          <Button type="submit" variant="primary" disabled={busy || !available || stale || !body.trim()}>
            {busy ? '提交中…' : '提交并重新调查'}
          </Button>
        </div>
      </form>
    </dialog>
  </>;
}
