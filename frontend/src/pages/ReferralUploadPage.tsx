import { useRef, useState, type FormEvent } from 'react';
import { errorMessage, type Api } from '../app/api';
import { useFormRequest } from '../app/resource';
import { Icon } from '../components/Icon';
import { PageHeader } from '../components/PageHeader';

const maxPdfBytes = 10 * 1024 * 1024;

export function ReferralUploadPage({ api }: { api: Api }) {
  const [file, setFile] = useState<File>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number>();
  const [dragging, setDragging] = useState(false);
  const lock = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const begin = useFormRequest();

  function choose(files: FileList | null) {
    if (lock.current || !files?.length) return;
    const selected = files[0];
    const problem = files.length > 1 ? 'Choose one referral letter.'
      : selected.type !== 'application/pdf' && (selected.type || !/\.pdf$/i.test(selected.name)) ? 'Only PDF files are allowed.'
      : selected.size > maxPdfBytes ? 'Choose a PDF no larger than 10 MB.'
      : !selected.size ? 'The PDF is empty.' : '';
    setError(problem);
    setFile(problem ? undefined : selected);
    if (input.current) input.current.value = '';
  }

  async function upload(event: FormEvent) {
    event.preventDefault();
    if (lock.current || !file) return;
    lock.current = true;
    setBusy(true);
    setProgress(undefined);
    setError('');
    const signal = begin();
    try {
      const { referral } = await api.uploadReferral(file, signal, setProgress);
      if (!signal.aborted) window.location.hash = `/referrals/${encodeURIComponent(referral.id)}/review?uploaded=1`;
    } catch (failure) {
      if (!signal.aborted) setError(errorMessage(failure));
    } finally {
      lock.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }

  return <>
    <PageHeader title="New referral" description="Upload one referral letter to start intake.">
      <a className="button secondary" href="#/referrals">Back to referrals</a>
    </PageHeader>
    <form className="panel form-stack intake-upload" onSubmit={(event) => void upload(event)}>
      <div className={`intake-drop${dragging ? ' intake-drop-active' : ''}`}
        onDragOver={(event) => { event.preventDefault(); if (!lock.current) setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => { event.preventDefault(); setDragging(false); choose(event.dataTransfer.files); }}>
        <Icon name="referrals" />
        <strong>Drop a referral PDF here</strong>
        <p className="field-help">One PDF, up to 10 MB</p>
        <input ref={input} type="file" accept=".pdf,application/pdf" hidden disabled={busy} onChange={(event) => choose(event.target.files)} />
        <button type="button" className="secondary" disabled={busy} onClick={() => input.current?.click()}>
          {file ? 'Replace PDF' : 'Choose PDF'}
        </button>
      </div>
      {file && <div className="section-title intake-file">
        <div><strong>{file.name}</strong><p className="field-help">{file.size >= 1024 * 1024
          ? `${(file.size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(file.size / 1024))} KB`}</p></div>
        <button type="button" className="secondary" disabled={busy} onClick={() => { setFile(undefined); setError(''); }}>Remove</button>
      </div>}
      {busy && <div className="form-stack" role="status">
        <label>{progress === 1 ? 'Creating the referral…' : 'Uploading PDF…'}
          <progress max={1} value={progress} /></label>
      </div>}
      {error && <p className="notice error" role="alert">{error}</p>}
      <button type="submit" disabled={!file || busy}>{busy ? 'Uploading…' : 'Upload referral'}</button>
    </form>
  </>;
}
