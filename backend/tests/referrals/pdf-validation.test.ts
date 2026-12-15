import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_REFERRAL_PDF_BYTES,
  PdfValidationError,
  sanitizeOriginalFilename,
  validatePdfUpload,
} from '../../src/referrals/pdf-validation.js';

describe('PDF upload validation', () => {
  it('accepts a valid PDF and sanitizes its original filename', () => {
    const buffer = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
    const result = validatePdfUpload({
      originalname: '../../evil/path/referral-letter.pdf',
      mimetype: 'application/pdf',
      size: buffer.length,
      buffer,
    });

    assert.equal(result.originalFilename, 'referral-letter.pdf');
    assert.equal(result.mimeType, 'application/pdf');
    assert.equal(result.fileSizeBytes, buffer.length);
  });

  it('rejects missing or empty files', () => {
    assert.throws(
      () => validatePdfUpload(undefined),
      (err) => err instanceof PdfValidationError && err.statusCode === 400,
    );
    assert.throws(
      () =>
        validatePdfUpload({
          originalname: 'empty.pdf',
          mimetype: 'application/pdf',
          size: 0,
          buffer: Buffer.alloc(0),
        }),
      (err) => err instanceof PdfValidationError && err.statusCode === 400,
    );
  });

  it('rejects non-PDF MIME types and invalid PDF signatures', () => {
    const pngBytes = Buffer.from('\x89PNG\r\n\x1a\nfake-png');
    assert.throws(
      () =>
        validatePdfUpload({
          originalname: 'image.png',
          mimetype: 'image/png',
          size: pngBytes.length,
          buffer: pngBytes,
        }),
      (err) => err instanceof PdfValidationError && err.statusCode === 415,
    );

    const disguised = Buffer.from('not really a pdf');
    assert.throws(
      () =>
        validatePdfUpload({
          originalname: 'fake.pdf',
          mimetype: 'application/pdf',
          size: disguised.length,
          buffer: disguised,
        }),
      (err) => err instanceof PdfValidationError && err.statusCode === 400,
    );
  });

  it('rejects files exceeding 10 MB', () => {
    const oversized = Buffer.concat([
      Buffer.from('%PDF-1.4\n'),
      Buffer.alloc(MAX_REFERRAL_PDF_BYTES),
    ]);
    assert.throws(
      () =>
        validatePdfUpload({
          originalname: 'large.pdf',
          mimetype: 'application/pdf',
          size: oversized.length,
          buffer: oversized,
        }),
      (err) => err instanceof PdfValidationError && err.statusCode === 413,
    );
  });

  it('sanitizes control characters and path traversal from filenames', () => {
    assert.equal(sanitizeOriginalFilename('C:\\fakepath\\letter\u0000.pdf'), 'letter.pdf');
    assert.equal(sanitizeOriginalFilename('..'), 'referral.pdf');
  });
});
