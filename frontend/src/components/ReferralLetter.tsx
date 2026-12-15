import { useCallback, useEffect, useState } from 'react';
import type { Api } from '../app/api';
import type { ReferralDocument } from '../app/referral-detail-types';
import { useResource } from '../app/resource';

import { Loading, ReadError } from './ReadState';

export function ReferralLetter({ api, referralId, document }: {
  api: Api; referralId: string; document?: ReferralDocument | null;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);

  return <section className="panel referral-detail-section" aria-labelledby="referral-letter-heading">
    <h2 id="referral-letter-heading">Original referral letter</h2>
    {!document ? <p className="notice empty-state">No referral letter is attached.</p> : <>
      <div className="section-title">
        <p className="identifier">{document.originalFilename}</p>
        <button className="secondary" type="button" aria-expanded={previewOpen}
          onClick={() => setPreviewOpen(!previewOpen)}>{previewOpen ? 'Close preview' : 'Preview PDF'}</button>
      </div>
      {previewOpen && <LetterPreview key={document.id} api={api} referralId={referralId} documentId={document.id} />}
    </>}
  </section>;
}

function LetterPreview({ api, referralId, documentId }: { api: Api; referralId: string; documentId: string }) {
  const load = useCallback((signal: AbortSignal) => api.getReferralDocument(referralId, documentId, signal),
    [api, referralId, documentId]);
  const { result, reload } = useResource(load);
  const pdf = result.type === 'ready' ? result.value : null;
  const [url, setUrl] = useState('');

  useEffect(() => {
    if (!pdf) return;
    const objectUrl = URL.createObjectURL(pdf);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [pdf]);

  if (result.type === 'failed') return <ReadError message={result.message} retry={reload} />;
  if (!pdf || !url) return <Loading>Loading referral letter…</Loading>;
  return <>
    <div className="page-controls">
      <a className="button secondary" href={url} target="_blank" rel="noopener noreferrer">Open PDF</a>
      <a className="button secondary" href={url} download="referral.pdf">Download PDF</a>
    </div>
    <iframe className="referral-pdf-preview" title="Original referral PDF" src={`${url}#navpanes=0&view=FitH`} />
  </>;
}
