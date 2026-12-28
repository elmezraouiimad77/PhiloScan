/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure fetch()-based notification delivery helpers compatible with Cloudflare Workers Free.
 * Intentionally excludes nodemailer/SMTP (raw TCP blocked on Workers) and fs JSON storage.
 */

export interface WorkerNotificationEnv {
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  WHATSAPP_CLOUD_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_API_VERSION?: string;
}

export interface HttpNotificationResult {
  ok: boolean;
  status: 'sent' | 'skipped' | 'failed';
  provider: 'resend' | 'whatsapp' | 'none';
  error?: string;
}

export function getHttpNotificationProviderStatus(env: WorkerNotificationEnv) {
  const resendKey = String(env.RESEND_API_KEY || '').trim();
  const resendConfigured = Boolean(resendKey && resendKey !== 'MY_RESEND_API_KEY');
  const waToken = String(env.WHATSAPP_CLOUD_TOKEN || '').trim();
  const waPhoneId = String(env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const whatsappConfigured = Boolean(waToken && waPhoneId);

  return {
    email: {
      configured: resendConfigured,
      activeProvider: resendConfigured ? ('resend' as const) : ('none' as const),
      smtpSupportedOnWorkers: false,
    },
    whatsapp: {
      configured: whatsappConfigured,
      apiVersion: String(env.WHATSAPP_API_VERSION || 'v21.0').trim() || 'v21.0',
    },
  };
}

export async function sendResendEmailHttp(
  params: {
    to: string;
    subject: string;
    html: string;
    text?: string;
  },
  env: WorkerNotificationEnv,
  fetchImpl: typeof fetch = fetch
): Promise<HttpNotificationResult> {
  const status = getHttpNotificationProviderStatus(env);
  if (!status.email.configured) {
    return {
      ok: false,
      status: 'skipped',
      provider: 'none',
      error: 'RESEND_API_KEY is not configured.',
    };
  }
  const from =
    String(env.RESEND_FROM_EMAIL || '').trim() || 'PhiloScan Alerts <onboarding@resend.dev>';
  try {
    const resp = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${String(env.RESEND_API_KEY).trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [params.to],
        subject: params.subject,
        html: params.html,
        ...(params.text ? { text: params.text } : {}),
      }),
    });
    if (!resp.ok) {
      const bodyText = await resp.text().catch(() => '');
      return {
        ok: false,
        status: 'failed',
        provider: 'resend',
        error: `Resend HTTP ${resp.status}: ${bodyText.slice(0, 200)}`,
      };
    }
    return { ok: true, status: 'sent', provider: 'resend' };
  } catch (err: any) {
    return {
      ok: false,
      status: 'failed',
      provider: 'resend',
      error: String(err?.message || 'Resend request failed'),
    };
  }
}

export async function sendWhatsAppMessageHttp(
  params: {
    e164Phone: string;
    bodyText: string;
  },
  env: WorkerNotificationEnv,
  fetchImpl: typeof fetch = fetch
): Promise<HttpNotificationResult> {
  const status = getHttpNotificationProviderStatus(env);
  if (!status.whatsapp.configured) {
    return {
      ok: false,
      status: 'skipped',
      provider: 'none',
      error: 'WHATSAPP_CLOUD_TOKEN or WHATSAPP_PHONE_NUMBER_ID is not configured.',
    };
  }
  const phoneId = String(env.WHATSAPP_PHONE_NUMBER_ID).trim();
  const url = `https://graph.facebook.com/${status.whatsapp.apiVersion}/${encodeURIComponent(phoneId)}/messages`;
  try {
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${String(env.WHATSAPP_CLOUD_TOKEN).trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: params.e164Phone.replace(/^\+/, ''),
        type: 'text',
        text: { body: params.bodyText.slice(0, 1024) },
      }),
    });
    if (!resp.ok) {
      const bodyText = await resp.text().catch(() => '');
      return {
        ok: false,
        status: 'failed',
        provider: 'whatsapp',
        error: `WhatsApp HTTP ${resp.status}: ${bodyText.slice(0, 200)}`,
      };
    }
    return { ok: true, status: 'sent', provider: 'whatsapp' };
  } catch (err: any) {
    return {
      ok: false,
      status: 'failed',
      provider: 'whatsapp',
      error: String(err?.message || 'WhatsApp request failed'),
    };
  }
}
