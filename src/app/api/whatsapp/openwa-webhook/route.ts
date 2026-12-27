// ============================================================
// POST /api/whatsapp/openwa-webhook — Inbound webhook bridge for
// self-hosted OpenWA (rmyndharis/OpenWA) using QR-code / Baileys.
//
// Features:
//   1. Saves incoming WhatsApp messages straight into wacrm Inbox
//      (creates/updates contact + conversation + message row).
//   2. Optional Admin Remote Control: if ADMIN_WHATSAPP_NUMBER is set
//      and matches the sender, runs simple CRM commands directly from
//      WhatsApp (/help, /leads, /add <phone> <name>, /find <query>).
//
// Optional env vars:
//   OPENWA_WEBHOOK_SECRET  if set, requests must match header
//                          `x-openwa-secret` or query `?secret=...`
//   OPENWA_BASE_URL        used to send replies to admin commands
//   OPENWA_ACCOUNT_ID      target accounts.id (defaults to first account)
//   ADMIN_WHATSAPP_NUMBER  digits-only phone allowed to run /commands
// ============================================================

import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { findOrCreateContact, resolveAuditUserId } from '@/lib/api/v1/contacts';
import {
  isOpenWAConfigured,
  normalizeOpenWAPhone,
  sendOpenWATextMessage,
} from '@/lib/whatsapp/openwa';

function supabaseAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

interface ParsedInbound {
  from: string;
  senderName: string;
  text: string;
  messageId: string;
  fromMe: boolean;
  isGroup: boolean;
  session: string;
}

function parseOpenWAPayload(payload: Record<string, unknown>): ParsedInbound | null {
  const data = (payload.data as Record<string, unknown> | undefined) ?? payload;
  const msg = (data.message as Record<string, unknown> | undefined) ?? data;
  const session =
    (typeof payload.session === 'string' && payload.session) ||
    (typeof payload.sessionId === 'string' && payload.sessionId) ||
    (typeof data.session === 'string' && data.session) ||
    (typeof data.sessionId === 'string' && data.sessionId) ||
    '';

  const fromMe = Boolean(data.fromMe ?? msg.fromMe ?? (data.key as Record<string, unknown> | undefined)?.fromMe);
  const rawFrom =
    (typeof data.from === 'string' && data.from) ||
    (typeof msg.from === 'string' && msg.from) ||
    (typeof (data.key as Record<string, unknown> | undefined)?.remoteJid === 'string' &&
      ((data.key as Record<string, unknown>).remoteJid as string)) ||
    (typeof data.chatId === 'string' && data.chatId) ||
    '';

  const isGroup = rawFrom.endsWith('@g.us') || rawFrom.includes('status@broadcast');
  const from = normalizeOpenWAPhone(rawFrom);

  const text =
    (typeof data.body === 'string' && data.body) ||
    (typeof msg.body === 'string' && msg.body) ||
    (typeof data.text === 'string' && data.text) ||
    (typeof (msg.conversation as string | undefined) === 'string' && (msg.conversation as string)) ||
    (typeof (msg.extendedTextMessage as Record<string, unknown> | undefined)?.text === 'string' &&
      ((msg.extendedTextMessage as Record<string, unknown>).text as string)) ||
    '';

  const senderName =
    (typeof data.pushName === 'string' && data.pushName) ||
    (typeof data.notifyName === 'string' && data.notifyName) ||
    (typeof (data.sender as Record<string, unknown> | undefined)?.pushname === 'string' &&
      ((data.sender as Record<string, unknown>).pushname as string)) ||
    (typeof (data.sender as Record<string, unknown> | undefined)?.name === 'string' &&
      ((data.sender as Record<string, unknown>).name as string)) ||
    '';

  const messageId =
    (typeof data.id === 'string' && data.id) ||
    (typeof (data.key as Record<string, unknown> | undefined)?.id === 'string' &&
      ((data.key as Record<string, unknown>).id as string)) ||
    `openwa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  if (!from || !text.trim()) return null;

  return {
    from,
    senderName: senderName.trim(),
    text: text.trim(),
    messageId,
    fromMe,
    isGroup,
    session: session.trim(),
  };
}

async function resolveDefaultAccountId(
  db: ReturnType<typeof supabaseAdmin>
): Promise<string | null> {
  const explicit = (process.env.OPENWA_ACCOUNT_ID ?? process.env.WEBSITE_ACCOUNT_ID ?? '').trim();
  if (explicit) return explicit;

  const { data } = await db
    .from('accounts')
    .select('id')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  return (data?.id as string | undefined) ?? null;
}

async function handleAdminCommand(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  auditUserId: string,
  text: string
): Promise<string | null> {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;

  const [cmdRaw, ...rest] = trimmed.split(/\s+/);
  const cmd = (cmdRaw ?? '').toLowerCase();
  const argStr = rest.join(' ').trim();

  if (cmd === '/help') {
    return [
      'Spectra CRM Commands:',
      '/stats — total contacts, open chats & deals',
      '/leads — latest 5 contacts',
      '/open — latest 5 open conversations',
      '/add <phone> <name> — add a contact',
      '/find <name or phone> — search contacts',
      '/note <phone> <text> — add a note to a contact',
      '/del <phone> — delete a contact',
    ].join('\n');
  }

  if (cmd === '/stats') {
    const [{ count: contactsCount }, { count: openChatsCount }, { count: dealsCount }] =
      await Promise.all([
        db
          .from('contacts')
          .select('*', { count: 'exact', head: true })
          .eq('account_id', accountId),
        db
          .from('conversations')
          .select('*', { count: 'exact', head: true })
          .eq('account_id', accountId)
          .eq('status', 'open'),
        db
          .from('deals')
          .select('*', { count: 'exact', head: true })
          .eq('account_id', accountId),
      ]);

    return [
      'Spectra CRM Stats:',
      `• Contacts: ${contactsCount ?? 0}`,
      `• Open chats: ${openChatsCount ?? 0}`,
      `• Deals: ${dealsCount ?? 0}`,
    ].join('\n');
  }

  if (cmd === '/open') {
    const { data } = await db
      .from('conversations')
      .select('last_message_text, unread_count, contact:contacts(name, phone)')
      .eq('account_id', accountId)
      .eq('status', 'open')
      .order('last_message_at', { ascending: false })
      .limit(5);

    if (!data || data.length === 0) return 'No open conversations right now.';
    const lines = data.map((c, i: number) => {
      const rawContact = c.contact as
        | { name?: string | null; phone?: string | null }
        | Array<{ name?: string | null; phone?: string | null }>
        | null;
      const contactObj = Array.isArray(rawContact) ? rawContact[0] : rawContact;
      const label = contactObj?.name || contactObj?.phone || 'Unknown';
      const preview = String(c.last_message_text || '').slice(0, 40);
      const unreadCount = Number(c.unread_count ?? 0);
      const unread = unreadCount > 0 ? ` [${unreadCount}]` : '';
      return `${i + 1}. ${label}${unread}: ${preview}`;
    });
    return `Open chats:\n${lines.join('\n')}`;
  }

  if (cmd === '/leads') {
    const { data } = await db
      .from('contacts')
      .select('name, phone, created_at')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(5);

    if (!data || data.length === 0) return 'No contacts yet.';
    const lines = data.map(
      (c: { name: string | null; phone: string }, i: number) =>
        `${i + 1}. ${c.name || 'Unnamed'} (${c.phone})`
    );
    return `Latest leads:\n${lines.join('\n')}`;
  }

  if (cmd === '/add') {
    const phone = normalizeOpenWAPhone(rest[0]);
    const name = rest.slice(1).join(' ').trim();
    if (!phone) return 'Usage: /add <phone> <name>';
    const { created } = await findOrCreateContact(db, accountId, auditUserId, {
      phone: `+${phone}`,
      name: name || undefined,
    });
    return created
      ? `Added contact: ${name || phone} (${phone})`
      : `Contact already exists: ${name || phone} (${phone})`;
  }

  if (cmd === '/find') {
    if (!argStr) return 'Usage: /find <name or phone>';
    const safe = argStr.replace(/[%,()]/g, '');
    const { data } = await db
      .from('contacts')
      .select('name, phone, email')
      .eq('account_id', accountId)
      .or(`name.ilike.%${safe}%,phone.ilike.%${safe}%`)
      .limit(5);

    if (!data || data.length === 0) return `No contacts matching "${argStr}".`;
    return data
      .map(
        (c: { name: string | null; phone: string; email: string | null }) =>
          `• ${c.name || 'Unnamed'} — ${c.phone}${c.email ? ` (${c.email})` : ''}`
      )
      .join('\n');
  }

  if (cmd === '/note') {
    const phone = normalizeOpenWAPhone(rest[0]);
    const noteText = rest.slice(1).join(' ').trim();
    if (!phone || !noteText) return 'Usage: /note <phone> <text>';

    const { data: contact } = await db
      .from('contacts')
      .select('id, name, phone')
      .eq('account_id', accountId)
      .ilike('phone', `%${phone}`)
      .limit(1)
      .maybeSingle();

    if (!contact) return `No contact found for ${phone}.`;

    const { error } = await db.from('contact_notes').insert({
      contact_id: contact.id,
      user_id: auditUserId,
      note_text: noteText,
    });
    if (error) return `Failed to save note: ${error.message}`;
    return `Saved note on ${contact.name || contact.phone}.`;
  }

  if (cmd === '/del') {
    const phone = normalizeOpenWAPhone(rest[0]);
    if (!phone) return 'Usage: /del <phone>';

    const { data: contact } = await db
      .from('contacts')
      .select('id, name, phone')
      .eq('account_id', accountId)
      .ilike('phone', `%${phone}`)
      .limit(1)
      .maybeSingle();

    if (!contact) return `No contact found for ${phone}.`;

    const { error } = await db
      .from('contacts')
      .delete()
      .eq('id', contact.id)
      .eq('account_id', accountId);

    if (error) return `Failed to delete contact: ${error.message}`;
    return `Deleted contact: ${contact.name || contact.phone} (${contact.phone}).`;
  }

  return null;
}

export async function GET() {
  return NextResponse.json({ ok: true, bridge: 'openwa-webhook' });
}

export async function POST(request: Request) {
  try {
    const expectedSecret = (process.env.OPENWA_WEBHOOK_SECRET ?? '').trim();
    if (expectedSecret) {
      const url = new URL(request.url);
      const got =
        request.headers.get('x-openwa-secret') ??
        url.searchParams.get('secret') ??
        '';
      if (got !== expectedSecret) {
        return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
      }
    }

    const payload = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!payload) {
      return NextResponse.json({ ok: false, error: 'Invalid JSON' }, { status: 400 });
    }

    const inbound = parseOpenWAPayload(payload);
    if (!inbound || inbound.isGroup) {
      return NextResponse.json({ ok: true, ignored: true });
    }

    const db = supabaseAdmin();
    const accountId = await resolveDefaultAccountId(db);
    if (!accountId) {
      return NextResponse.json({ ok: false, error: 'CRM account not found' }, { status: 500 });
    }
    const auditUserId = await resolveAuditUserId(db, accountId);

    // Allow Admin Remote Control slash-commands from:
    //  - your own WhatsApp (`fromMe: true` — "Message yourself"), OR
    //  - any number listed in ADMIN_WHATSAPP_NUMBER (comma-separated, e.g. "96391...,96392...").
    // Bot replies never start with '/', so there is no reply loop.
    const adminPhones = (process.env.ADMIN_WHATSAPP_NUMBER ?? '')
      .split(',')
      .map((p) => normalizeOpenWAPhone(p))
      .filter(Boolean);
    const isAdminSender =
      inbound.fromMe || adminPhones.includes(inbound.from);

    if (isAdminSender && inbound.text.startsWith('/')) {
      const reply = await handleAdminCommand(db, accountId, auditUserId, inbound.text);
      if (reply && isOpenWAConfigured()) {
        try {
          await sendOpenWATextMessage({
            to: inbound.from,
            text: reply,
            session: inbound.session || undefined,
          });
        } catch (sendErr) {
          const msg = sendErr instanceof Error ? sendErr.message : String(sendErr);
          console.error('[api/whatsapp/openwa-webhook] OpenWA reply failed:', msg);
          return NextResponse.json(
            { ok: false, command: true, error: `OpenWA reply failed: ${msg}` },
            { status: 502 }
          );
        }
      }
      return NextResponse.json({ ok: true, command: true, replied: Boolean(reply) });
    }

    // Ignore non-command outgoing echoes (`fromMe`) so we don't duplicate agent replies.
    if (inbound.fromMe) {
      return NextResponse.json({ ok: true, ignored: true });
    }

    const { id: contactId } = await findOrCreateContact(db, accountId, auditUserId, {
      phone: `+${inbound.from}`,
      name: inbound.senderName || undefined,
    });

    const { data: existingConv } = await db
      .from('conversations')
      .select('id, unread_count')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    let conversationId = existingConv?.id as string | undefined;
    const now = new Date().toISOString();

    if (!conversationId) {
      const { data: createdConv } = await db
        .from('conversations')
        .insert({
          account_id: accountId,
          user_id: auditUserId,
          contact_id: contactId,
          status: 'open',
          last_message_text: inbound.text,
          last_message_at: now,
          unread_count: 1,
        })
        .select('id')
        .single();
      conversationId = createdConv?.id as string | undefined;
    } else {
      await db
        .from('conversations')
        .update({
          status: 'open',
          last_message_text: inbound.text,
          last_message_at: now,
          unread_count: ((existingConv?.unread_count as number) ?? 0) + 1,
          updated_at: now,
        })
        .eq('id', conversationId)
        .eq('account_id', accountId);
    }

    if (conversationId) {
      await db.from('messages').insert({
        conversation_id: conversationId,
        sender_type: 'customer',
        content_type: 'text',
        content_text: inbound.text,
        message_id: inbound.messageId,
        status: 'delivered',
      });
    }

    return NextResponse.json({ ok: true, contact_id: contactId, conversation_id: conversationId });
  } catch (err) {
    console.error('[api/whatsapp/openwa-webhook] error:', err);
    return NextResponse.json({ ok: false, error: 'Webhook processing failed' }, { status: 500 });
  }
}
