import { basename } from 'node:path';

export const MAX_REFERRAL_PDF_BYTES = 10 * 1024 * 1024;
export const PDF_MIME_TYPE = 'application/pdf';

const PDF_SIGNATURE = Buffer.from('%PDF-', 'ascii');

export interface UploadedFileInput {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export interface ValidatedPdfUpload {
  originalFilename: string;
  mimeType: typeof PDF_MIME_TYPE;
  fileSizeBytes: number;
  buffer: Buffer;
}

export class PdfValidationError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 413 | 415 = 400,
  ) {
    super(message);
    this.name = 'PdfValidationError';
  }
}

export function sanitizeOriginalFilename(rawName: string): string {
  const base = basename(rawName.replace(/\\/g, '/'));
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'referral.pdf';
  }
  return cleaned.slice(0, 255);
}

export function hasValidPdfSignature(buffer: Buffer): boolean {
  if (buffer.length < PDF_SIGNATURE.length) {
    return false;
  }

  let offset = 0;
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
  ) {
    offset = 3;
  }

  return buffer
    .subarray(offset, offset + PDF_SIGNATURE.length)
    .equals(PDF_SIGNATURE);
}

export function validatePdfUpload(
  file: UploadedFileInput | undefined,
): ValidatedPdfUpload {
  if (!file) {
    throw new PdfValidationError('A PDF file is required in the "file" field', 400);
  }

  if (file.size <= 0 || file.buffer.length <= 0) {
    throw new PdfValidationError('Uploaded PDF file must not be empty', 400);
  }

  if (
    file.size > MAX_REFERRAL_PDF_BYTES ||
    file.buffer.length > MAX_REFERRAL_PDF_BYTES
  ) {
    throw new PdfValidationError(
      'Uploaded PDF file exceeds the 10 MB maximum size',
      413,
    );
  }

  const normalizedMime = file.mimetype?.trim().toLowerCase();
  if (normalizedMime !== PDF_MIME_TYPE) {
    throw new PdfValidationError('Only application/pdf files are allowed', 415);
  }

  if (!hasValidPdfSignature(file.buffer)) {
    throw new PdfValidationError(
      'Uploaded file does not have a valid PDF signature',
      400,
    );
  }

  return {
    originalFilename: sanitizeOriginalFilename(file.originalname),
    mimeType: PDF_MIME_TYPE,
    fileSizeBytes: file.buffer.length,
    buffer: file.buffer,
  };
}
