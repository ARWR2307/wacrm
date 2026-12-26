// ============================================================
// POST /api/public/lead — Public website form intake (no API key
// needed in the browser; protected by CORS + honeypot field).
//
// Accepts JSON or form-encoded POSTs from your website (e.g.
// https://spectra-sy.com/ar/index.html) and:
//   1. Finds or creates a Contact inside your CRM account.
//   2. If a `message` is included, opens/reopens a conversation and
//      inserts it so it shows up directly in wacrm → Inbox.
//
// Optional env vars:
//   WEBSITE_ACCOUNT_ID     target accounts.id (defaults to first account)
//   WEBSITE_ALLOWED_ORIGIN comma-separated origins (defaults to spectra-sy.com + *)
// ============================================================

import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { findOrCreateContact, resolveAuditUserId } from '@/lib/api/v1/contacts';
import { normalizeOpenWAPhone } from '@/lib/whatsapp/openwa';

function supabaseAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('origin') ?? '*';
  const configured = (process.env.WEBSITE_ALLOWED_ORIGIN ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const allowOrigin =
    configured.length === 0
      ? '*'
      : configured.includes(origin)
        ? origin
        : configured[0];

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

export async function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(request) });
}

async function resolveDefaultAccountId(
  db: ReturnType<typeof supabaseAdmin>
): Promise<string | null> {
  const explicit = (process.env.WEBSITE_ACCOUNT_ID ?? '').trim();
  if (explicit) return explicit;

  const { data } = await db
    .from('accounts')
    .select('id')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  return (data?.id as string | undefined) ?? null;
}

async function readBody(request: Request): Promise<Record<string, string>> {
  const contentType = request.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const json = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(json)) {
      if (typeof v === 'string') out[k] = v.trim();
      else if (typeof v === 'number') out[k] = String(v);
    }
    return out;
  }

  const form = await request.formData().catch(() => null);
  const out: Record<string, string> = {};
  if (form) {
    for (const [k, v] of form.entries()) {
      if (typeof v === 'string') out[k] = v.trim();
    }
  }
  return out;
}

export async function POST(request: Request) {
  const headers = corsHeaders(request);

  try {
    const body = await readBody(request);

    // Honeypot anti-spam field — silently succeed for bots.
    if (body._gotcha) {
      return NextResponse.json({ ok: true }, { status: 200, headers });
    }

    const name = body.name || body.full_name || '';
    const rawPhone = body.phone || body.whatsapp || body.mobile || '';
    const email = body.email || '';
    const company = body.company || '';
    const message = body.message || body.note || body.inquiry || '';
    const source = body.source || 'spectra-sy.com';

    const phone = normalizeOpenWAPhone(rawPhone);
    if (!phone && !email) {
      return NextResponse.json(
        { ok: false, error: 'Please provide a phone number or email.' },
        { status: 400, headers }
      );
    }

    // `contacts.phone` is NOT NULL in schema; if only email was given, use placeholder.
    const contactPhone = phone || `email-${Date.now()}`;

    const db = supabaseAdmin();
    const accountId = await resolveDefaultAccountId(db);
    if (!accountId) {
      return NextResponse.json(
        { ok: false, error: 'CRM account not found.' },
        { status: 500, headers }
      );
    }

    const auditUserId = await resolveAuditUserId(db, accountId);

    const { id: contactId, created } = await findOrCreateContact(
      db,
      accountId,
      auditUserId,
      {
        phone: contactPhone,
        name: name || undefined,
        email: email || undefined,
        company: company || undefined,
      }
    );

    if (message) {
      // Find existing conversation or open a new one for this contact.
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
      const text = `[Website: ${source}] ${message}`;

      if (!conversationId) {
        const { data: createdConv, error: convErr } = await db
          .from('conversations')
          .insert({
            account_id: accountId,
            user_id: auditUserId,
            contact_id: contactId,
            status: 'open',
            last_message_text: text,
            last_message_at: now,
            unread_count: 1,
          })
          .select('id')
          .single();

        if (!convErr && createdConv) {
          conversationId = createdConv.id as string;
        }
      } else {
        await db
          .from('conversations')
          .update({
            status: 'open',
            last_message_text: text,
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
          content_text: text,
          message_id: `web_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          status: 'delivered',
        });
      }
    }

    return NextResponse.json(
      { ok: true, contact_id: contactId, created },
      { status: created ? 201 : 200, headers }
    );
  } catch (err) {
    console.error('[api/public/lead] error:', err);
    return NextResponse.json(
      { ok: false, error: 'Failed to save lead.' },
      { status: 500, headers }
    );
  }
}
