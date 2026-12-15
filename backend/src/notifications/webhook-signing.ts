import type { Selectable } from 'kysely';
import type { WebhookSubscriptionsTable } from './types.js';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

export class WebhookSecrets {
  private readonly key: Buffer;

  constructor(material: string) {
    if (material.length < 32) throw new Error('Webhook encryption key must be at least 32 characters');
    this.key = createHmac('sha256', material).update('heron/webhook-secret/aes-256-gcm/v1').digest();
  }

  generate(organisationId: string, id: string) {
    const signingSecret = 'hrw_' + randomBytes(32).toString('base64url');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify([organisationId, id])));
    const encrypted = Buffer.concat([cipher.update(signingSecret), cipher.final()]);
    return { signingSecret, encryptedSecret: Buffer.concat([nonce, cipher.getAuthTag(), encrypted]) };
  }

  decrypt(blob: Buffer, organisationId: string, id: string): string {
    const decipher = createDecipheriv('aes-256-gcm', this.key, blob.subarray(0, 12));
    decipher.setAAD(Buffer.from(JSON.stringify([organisationId, id])));
    decipher.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString('utf8');
  }
}

export function signWebhook(body: Buffer, secret: string, timestamp: number) {
  const signature = createHmac('sha256', secret).update(String(timestamp)).update('.').update(body).digest('hex');
  return {
    'Content-Type': 'application/json',
    'X-Heron-Timestamp': String(timestamp),
    'X-Heron-Signature': 'v1=' + signature,
  };
}

export function activeWebhookSecret(hook: Pick<Selectable<WebhookSubscriptionsTable>,
  'encrypted_secret' | 'previous_encrypted_secret' | 'secret_activates_at'>, at: Date): Buffer {
  if (hook.secret_activates_at && hook.secret_activates_at > at && hook.previous_encrypted_secret) {
    return hook.previous_encrypted_secret;
  }
  return hook.encrypted_secret;
}
