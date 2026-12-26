// ============================================================
// Minimal OpenWA (rmyndharis/OpenWA) transport helper.
//
// Lets wacrm send outbound replies and receive inbound chats via a
// self-hosted OpenWA gateway (QR code / Baileys) without requiring a
// Meta Developer account.
//
// Env vars:
//   OPENWA_BASE_URL       e.g. https://your-openwa.onrender.com (no trailing slash)
//   OPENWA_API_KEY        optional API key / X-API-Key header for OpenWA
//   OPENWA_SESSION        optional session id (default: "default")
//   OPENWA_WEBHOOK_SECRET optional shared secret checked on inbound webhooks
//   ADMIN_WHATSAPP_NUMBER optional digits-only phone allowed to run /commands
// ============================================================

export function getOpenWAConfig() {
  const baseUrl = (process.env.OPENWA_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const apiKey = (process.env.OPENWA_API_KEY ?? '').trim();
  const session = (process.env.OPENWA_SESSION ?? 'default').trim() || 'default';
  return { baseUrl, apiKey, session };
}

export function isOpenWAConfigured(): boolean {
  return getOpenWAConfig().baseUrl.length > 0;
}

/**
 * Strip WhatsApp JID suffixes (`@c.us`, `@s.whatsapp.net`, `@lid`) and
 * non-digits, returning a normalized E.164-style digits string.
 */
export function normalizeOpenWAPhone(raw: string | null | undefined): string {
  if (!raw) return '';
  const withoutJid = raw.split('@')[0] ?? '';
  return withoutJid.replace(/\D/g, '');
}

/**
 * Send a text message through OpenWA.
 * Supports OpenWA's `/api/messages/send-text` endpoint (and falls back to
 * `/api/sessions/:session/messages/text` if the gateway uses session-scoped routes).
 */
export async function sendOpenWATextMessage(opts: {
  to: string;
  text: string;
}): Promise<{ messageId: string }> {
  const { baseUrl, apiKey, session } = getOpenWAConfig();
  if (!baseUrl) {
    throw new Error('OPENWA_BASE_URL is not configured');
  }

  const digits = normalizeOpenWAPhone(opts.to);
  if (!digits) {
    throw new Error('Invalid recipient phone number for OpenWA');
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  const chatId = `${digits}@c.us`;
  const endpoints: Array<{ url: string; body: Record<string, unknown> }> = [
    {
      url: `${baseUrl}/api/sessions/${encodeURIComponent(session)}/messages/send-text`,
      body: { chatId, to: digits, text: opts.text, message: opts.text },
    },
    {
      url: `${baseUrl}/api/messages/send-text`,
      body: { session, chatId, to: digits, text: opts.text, message: opts.text },
    },
    {
      url: `${baseUrl}/sendText`,
      body: { session, chatId, text: opts.text },
    },
  ];

  let lastError = 'Unknown OpenWA error';
  for (const ep of endpoints) {
    try {
      const res = await fetch(ep.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(ep.body),
      });
      if (res.status === 404 || res.status === 405) {
        lastError = `OpenWA endpoint ${ep.url} returned ${res.status}`;
        continue;
      }
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        throw new Error(
          typeof data.message === 'string'
            ? data.message
            : typeof data.error === 'string'
              ? data.error
              : `OpenWA HTTP ${res.status}`
        );
      }
      const id =
        (typeof data.id === 'string' && data.id) ||
        (typeof data.messageId === 'string' && data.messageId) ||
        (typeof (data.data as Record<string, unknown> | undefined)?.id === 'string' &&
          ((data.data as Record<string, unknown>).id as string)) ||
        `openwa_${Date.now()}`;
      return { messageId: id };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (!lastError.includes('returned 404') && !lastError.includes('returned 405')) {
        throw new Error(lastError);
      }
    }
  }

  throw new Error(lastError);
}
