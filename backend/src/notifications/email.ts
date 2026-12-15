import nodemailer from 'nodemailer';
import { DeliveryFailure } from './webhook-http.js';
import type { EmailEvent } from './types.js';

const copy: Record<EmailEvent, { title: string; message: string }> = {
  triage_requested: { title: 'Referral awaiting your triage', message: 'A referral is waiting for your triage decision.' },
  referral_on_hold: { title: 'Referral placed on hold', message: 'A referral you submitted has been placed on hold.' },
  referral_rejected: { title: 'Referral rejected', message: 'A referral you submitted has been rejected.' },
  referral_overdue: { title: 'Urgent referral past booking deadline', message: 'An urgent referral passed its booking deadline while unbooked.' },
};

const htmlReplacements: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};

export function renderNotificationEmail(event: EmailEvent, referralId: string) {
  const { title, message } = copy[event];
  const safeId = referralId.replace(/[&<>"']/g, (char) => htmlReplacements[char]);
  return {
    subject: 'Heron Referrals | ' + title,
    text: `${message}\n\nReferral ID: ${referralId}\nSign in to Heron Referrals to view it.`,
    html: `<!doctype html><html lang="en"><body><main><h1>Heron Referrals</h1><h2>${title}</h2><p>${message}</p><p>Referral ID: <code>${safeId}</code></p><p>Sign in to Heron Referrals to view it.</p></main></body></html>`,
  };
}

export function usableEmail(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 254) return false;
  const parts = value.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  return local.length <= 64
    && /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i.test(local)
    && /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(domain);
}

export type EmailDelivery = (to: string, type: EmailEvent, referralId: string, deliveryId: string) => Promise<void>;

export function createEmailDelivery(env: NodeJS.ProcessEnv = process.env): EmailDelivery {
  const from = env.SMTP_FROM ?? 'notifications@heron.example';
  const port = Number(env.SMTP_PORT ?? 1025);
  const user = env.SMTP_USER;
  const pass = env.SMTP_PASSWORD;
  if (!usableEmail(from) || !Number.isInteger(port) || port < 1 || port > 65535 || Boolean(user) !== Boolean(pass)) {
    throw new Error('Invalid SMTP configuration');
  }
  const transporter = nodemailer.createTransport({
    host: env.SMTP_HOST ?? 'mailpit',
    port,
    secure: env.SMTP_SECURE === 'true',
    requireTLS: Boolean(user) || env.SMTP_REQUIRE_TLS === 'true',
    auth: user && pass ? { user, pass } : undefined,
    connectionTimeout: 4000, greetingTimeout: 4000, socketTimeout: 8000,
    dnsTimeout: 3000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  return async (to, type, referralId, deliveryId) => {
    try {
      const result = await transporter.sendMail({
        ...renderNotificationEmail(type, referralId), from, to,
        messageId: '<' + deliveryId + '@' + from.split('@')[1] + '>',
      });
      if (!result.accepted.length) throw new DeliveryFailure('smtp_rejected', false);
    } catch (error) {
      if (error instanceof DeliveryFailure) throw error;
      const response = error && typeof error === 'object' && 'responseCode' in error ? Number(error.responseCode) : 0;
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      const permanent = response >= 500 || code === 'EAUTH' || code === 'EENVELOPE' && !(response >= 400 && response < 500);
      throw new DeliveryFailure(permanent ? 'smtp_rejected' : 'smtp_unavailable', !permanent);
    }
  };
}
