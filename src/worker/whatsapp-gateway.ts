/**
 * WhatsApp for kursim, through the shared wa-gateway container.
 *
 * The gateway holds ONE WhatsApp number for all of Nir's apps; this worker no
 * longer runs Baileys or per-tenant sessions. The Redis contract with the app
 * (src/lib/whatsapp.ts) is unchanged:
 *   wa:out   -> each job is sent through the gateway API, and its
 *               WhatsappMessage row is marked sent / failed
 *   wa:cmd   -> ignored: the shared number is paired at the gateway, not per school
 *   wa:status:shared  <- mirrored from the gateway every few seconds
 *
 * Inbound: the gateway's event stream (SSE). A message from a recognized student
 * goes to the course mentor of their school; anyone else gets silence (same as
 * a school number before). The lead-scheduling bot ran on the platform number,
 * which is no longer separate, so it is not wired here.
 *
 * Env: WA_GATEWAY_URL (http://wa-gateway:3000), WA_GATEWAY_KEY, WA_GATEWAY_NUMBER (main).
 */
import { getRedis, createSubscriber } from '@/lib/redis';
import { asSuperAdmin, forTenant } from '@/lib/tenant/scoped-prisma';
import { WA_OUT_KEY, WA_CMD_KEY, WA_SHARED_STATUS_KEY, type WaStatus } from '@/lib/whatsapp';
import { handleMentorMessage } from '@/lib/mentor';

const SEND_WAIT_SECONDS = 60;
const MIRROR_EVERY_MS = 5000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function config() {
  const url = process.env.WA_GATEWAY_URL?.replace(/\/$/, '');
  const key = process.env.WA_GATEWAY_KEY;
  const number = process.env.WA_GATEWAY_NUMBER;
  return url && key && number ? { url, key, number } : null;
}

async function call<T>(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
  const cfg = config();
  if (!cfg) throw new Error('WA_GATEWAY_* not set');
  const res = await fetch(cfg.url + path, {
    method,
    headers: {
      authorization: `Bearer ${cfg.key}`,
      'x-wa-number': cfg.number,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = (await res.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
  if (!res.ok) throw new Error(json?.error?.message ?? `wa-gateway HTTP ${res.status}`);
  return json as T;
}

let connected = false;

async function mirrorLoop(): Promise<void> {
  for (;;) {
    let status: WaStatus = 'disconnected';
    let phone: string | null = null;
    try {
      const n = await call<{ status: string; me: { phone: string } | null }>(
        'GET',
        `/v1/numbers/${encodeURIComponent(config()!.number)}`,
      );
      connected = n.status === 'open';
      status = connected ? 'connected' : n.status === 'logged_out' ? 'logged_out' : 'disconnected';
      phone = n.me?.phone ?? null;
    } catch (e) {
      connected = false;
      console.error(`[wa] gateway status failed: ${e instanceof Error ? e.message : e}`);
    }
    await getRedis()
      .set(WA_SHARED_STATUS_KEY, JSON.stringify({ status, phone, at: Date.now() }))
      .catch(() => {});
    await sleep(MIRROR_EVERY_MS);
  }
}

async function markMessage(tenantId: string, messageId: string, ok: boolean, error?: string): Promise<void> {
  if (!messageId) return;
  try {
    await forTenant(tenantId).whatsappMessage.update({
      where: { id: messageId },
      data: { status: ok ? 'sent' : 'failed', sentAt: ok ? new Date() : null, error: ok ? null : error ?? 'send_failed' },
    });
  } catch {
    /* log update is best-effort */
  }
}

/** Sends one text; resolves to null when sent, else the error. */
async function sendText(to: string, text: string, idempotencyKey?: string): Promise<string | null> {
  const { messages } = await call<{ messages: { id: string; status: string; error: string | null }[] }>(
    'POST',
    `/v1/messages?wait=${SEND_WAIT_SECONDS}`,
    { to, text, ...(idempotencyKey && { idempotencyKey }) },
    (SEND_WAIT_SECONDS + 5) * 1000,
  );
  const m = messages[0];
  if (m && ['sent', 'delivered', 'read'].includes(m.status)) return null;
  return m?.error ?? m?.status ?? 'no_result';
}

async function outboundLoop(): Promise<void> {
  const sub = createSubscriber();
  for (;;) {
    try {
      const res = await sub.brpop(WA_OUT_KEY, 5);
      if (!res) continue;
      const job = JSON.parse(res[1]) as { tenantId: string; messageId: string; to: string; text: string };
      if (!connected) {
        // number not ready: put it back and breathe so we don't hot-loop (same as before)
        await getRedis().lpush(WA_OUT_KEY, res[1]);
        await sleep(3000);
        continue;
      }
      const to = job.to.includes('@') ? job.to : job.to.replace(/\D/g, '');
      try {
        const err = await sendText(to, job.text, job.messageId ? `kursim:${job.messageId}` : undefined);
        await markMessage(job.tenantId, job.messageId, !err, err ?? undefined);
      } catch (e) {
        await markMessage(job.tenantId, job.messageId, false, e instanceof Error ? e.message.slice(0, 200) : 'send_failed');
      }
    } catch (e) {
      console.error(`[wa] outbound loop error: ${e instanceof Error ? e.message : e}`);
      await sleep(2000);
    }
  }
}

/** Pairing is done once at the gateway; per-school connect/logout commands are drained and ignored. */
async function commandLoop(): Promise<void> {
  const sub = createSubscriber();
  for (;;) {
    try {
      const res = await sub.brpop(WA_CMD_KEY, 10);
      if (res) console.log(`[wa] ignoring command (shared gateway number): ${res[1].slice(0, 120)}`);
    } catch {
      await sleep(2000);
    }
  }
}

/** Which school a student's message belongs to: the one that last messaged them, else their first enrollment. */
async function tenantForStudent(phone: string): Promise<string | null> {
  const db = asSuperAdmin();
  const tail = phone.slice(-9);
  const users = await db.user.findMany({
    where: { role: 'STUDENT', status: 'ACTIVE', phone: { endsWith: tail }, tenantId: { not: null } },
    select: { tenantId: true },
    orderBy: { createdAt: 'asc' },
  });
  const tenants = [...new Set(users.map((u) => u.tenantId!))];
  if (tenants.length <= 1) return tenants[0] ?? null;
  const last = await db.whatsappMessage.findFirst({
    where: { tenantId: { in: tenants }, toPhone: { endsWith: tail } },
    orderBy: { createdAt: 'desc' },
    select: { tenantId: true },
  });
  return last?.tenantId ?? tenants[0];
}

interface InboundEvent {
  event: string;
  data: {
    fromMe: boolean;
    type: string;
    text?: string;
    chat: { type: string; phone: string | null };
  };
}

async function onInbound(env: InboundEvent): Promise<void> {
  const m = env.data;
  if (env.event !== 'message.received' || m.fromMe || m.chat.type !== 'private') return;
  const text = (m.text ?? '').trim();
  const phone = m.chat.phone;
  if (!text || !phone) return;
  const tenantId = await tenantForStudent(phone);
  if (!tenantId) return; // not a student: stay silent
  const reply = await handleMentorMessage(tenantId, phone, text);
  console.log(`[wa:${tenantId}] mentor ${reply ? 'replied' : 'silent'} for …${phone.slice(-4)}`);
  if (reply) {
    const err = await sendText(phone, reply);
    if (err) console.error(`[wa:${tenantId}] mentor reply failed: ${err}`);
  }
}

/** Gateway event stream (SSE), reconnecting forever. */
async function inboundLoop(): Promise<void> {
  const cfg = config()!;
  for (;;) {
    try {
      const res = await fetch(`${cfg.url}/v1/events?events=message.received`, {
        headers: { authorization: `Bearer ${cfg.key}`, accept: 'text/event-stream' },
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      console.log('[wa] listening for inbound messages');
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block
            .split('\n')
            .filter((l) => l.startsWith('data: '))
            .map((l) => l.slice(6))
            .join('\n');
          if (!data) continue;
          try {
            const env = JSON.parse(data) as InboundEvent;
            if (env.event) await onInbound(env);
          } catch (e) {
            console.error(`[wa] inbound error: ${e instanceof Error ? e.message : e}`);
          }
        }
      }
    } catch (e) {
      console.error(`[wa] event stream dropped: ${e instanceof Error ? e.message : e}`);
    }
    await sleep(3000);
  }
}

/** Start the WhatsApp bridge. Safe to call once at worker boot; never throws. */
export async function startWhatsappGateway(): Promise<void> {
  if (!config()) {
    console.error('[wa] WA_GATEWAY_URL / WA_GATEWAY_KEY / WA_GATEWAY_NUMBER not set — WhatsApp disabled');
    return;
  }
  void mirrorLoop();
  void outboundLoop();
  void commandLoop();
  void inboundLoop();
  console.log('[wa] using the shared wa-gateway number');
}
