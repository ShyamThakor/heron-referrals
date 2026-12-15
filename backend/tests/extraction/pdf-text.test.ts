import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { extractPdfText } from '../../src/extraction/pdf-text.js';

describe('extractPdfText', () => {
  it('extracts text from a text-based PDF buffer', async () => {
    const samplePath = resolve(process.cwd(), '../samples/sample-1.pdf');
    const buffer = await readFile(samplePath);
    const text = await extractPdfText(buffer);

    assert.ok(text.includes('Felix Ombersley'));
    assert.ok(text.includes('HR-620044'));
  });
});

it('terminates the PDF worker on cancellation', async () => {
  const controller = new AbortController();
  const pending = extractPdfText(Buffer.from('%PDF-1.4'), controller.signal);
  controller.abort(new Error('Test cancellation'));
  await assert.rejects(pending, { message: 'Test cancellation' });
});
