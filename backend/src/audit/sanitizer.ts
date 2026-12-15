const SENSITIVE_KEY_NAMES = new Set([
  'error',
  'originalfilename',
  'notetext',
  'password',
  'passwordhash',
  'currentpassword',
  'newpassword',
  'confirmpassword',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'jwt',
  'jwtsecret',
  'secret',
  'apikey',
  'authorization',
  'cookie',
  'cookies',
  'sessionid',
  'sessiontoken',
  'privatekey',
  'triagenote',
  'triagenotes',
  'clinicalnote',
  'clinicalnotes',
  'notebody',
]);

function normalizeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (SENSITIVE_KEY_NAMES.has(normalized)) {
    return true;
  }
  return (
    normalized.includes('password') ||
    normalized.includes('secret') ||
    normalized.includes('token') ||
    normalized.includes('triagenote') ||
    normalized.includes('clinicalnote') ||
    normalized.endsWith('apikey')
  );
}

function isSensitiveStringValue(value: string): boolean {
  const trimmed = value.trim();
  if (/^bearer\s+[a-z0-9\-_]+\.[a-z0-9\-_]+\.[a-z0-9\-_]+$/i.test(trimmed)) {
    return true;
  }
  if (/^scrypt\$\d+\$\d+\$\d+\$[a-f0-9]+\$[a-f0-9]+$/i.test(trimmed)) {
    return true;
  }
  return false;
}

function sanitizeValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return isSensitiveStringValue(value) ? undefined : value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeValue(item))
      .filter((item) => item !== undefined);
  }

  if (typeof value === 'object') {
    return sanitizeAuditDetails(value as Record<string, unknown>);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  return String(value);
}

export function sanitizeAuditDetails(
  details?: Record<string, unknown> | null,
): Record<string, unknown> {
  if (!details || typeof details !== 'object' || Array.isArray(details)) {
    return {};
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, rawValue] of Object.entries(details)) {
    if (isSensitiveKey(key) || rawValue === undefined) {
      continue;
    }
    const cleanValue = sanitizeValue(rawValue);
    if (cleanValue !== undefined) {
      sanitized[key] = cleanValue;
    }
  }

  return sanitized;
}
