import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { extractText } from 'unpdf';

async function parsePdf(bytes: Uint8Array): Promise<string> {
  const { text } = await extractText(bytes, { mergePages: true });
  return text.trim();
}

if (!isMainThread && workerData?.heronPdf instanceof Uint8Array && parentPort) {
  try {
    parentPort.postMessage({ text: await parsePdf(workerData.heronPdf) });
  } catch {
    parentPort.postMessage({ error: true });
  }
}

export async function extractPdfText(buffer: Buffer, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { heronPdf: new Uint8Array(buffer) },
  });

  const abort = () => { void worker.terminate(); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await new Promise<string>((resolve, reject) => {
      worker.once('message', (result: { text?: string }) => {
        if (signal?.aborted) reject(signal.reason);
        else if (typeof result.text === 'string') resolve(result.text);
        else reject(new Error('PDF parsing failed'));
      });
      worker.once('error', reject);
      worker.once('exit', () => reject(signal?.reason ?? new Error('PDF parser exited')));
    });
  } finally {
    signal?.removeEventListener('abort', abort);
    await worker.terminate();
  }
}
