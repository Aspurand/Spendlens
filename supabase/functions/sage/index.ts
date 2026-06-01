// SpendLens · Sage — thin proxy to Anthropic API
//
// Why a proxy: the Anthropic API key never leaves the server. Browsers call
// this function with their Supabase JWT; the function verifies the JWT (so
// only signed-in users can call) and forwards to Anthropic with the key.
//
// Deploy:
//   supabase functions deploy sage
// Secret:
//   supabase secrets set ANTHROPIC_KEY=sk-ant-...
// Test locally:
//   supabase functions serve sage --env-file ./supabase/.env.local

import Anthropic from "npm:@anthropic-ai/sdk@0.40.1";
import { createClient } from "npm:@supabase/supabase-js@2";

const ANTHROPIC_KEY = Deno.env.get("ANTHROPIC_KEY");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY");

if (!ANTHROPIC_KEY) console.error("[sage] ANTHROPIC_KEY is not set");
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) console.error("[sage] Supabase env vars missing (auto-injected at runtime)");

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const anthropic = new Anthropic({ apiKey: ANTHROPIC_KEY! });
const supabase = createClient(SUPABASE_URL!, SUPABASE_ANON_KEY!);

// Service-role client for writing to sage_usage. SERVICE_ROLE bypasses
// RLS, which is intentional — the sage_usage table has no row-level
// policies, only the function (running as service role) writes there.
// SUPABASE_SERVICE_ROLE_KEY is auto-injected by the Supabase Edge runtime
// alongside SUPABASE_URL and SUPABASE_ANON_KEY.
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const supabaseAdmin = SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY)
  : null;
if (!supabaseAdmin) console.warn("[sage] SUPABASE_SERVICE_ROLE_KEY missing — rate limiting disabled");

// ── Input clamps (Sec-P0-002) ─────────────────────────────────────────
// All limits are picked to be 2x+ what the real client at index.html
// actually sends today, so they cap runaway/abusive requests without
// rejecting any legitimate user. Numbers below come from grepping the
// askSage() callsites in index.html (verified 2026-06-01).
//
// Content-Length: 256 KB. The QA flow stuffs the full user context
// (accounts, cards, last 30 tx, schedules, budgets, etc.) into a single
// user message as JSON. Power users with rich data can push tens of KB
// before encoding. 64 KB is too tight; 256 KB still stops the obvious
// DoS shapes (1 MB blobs of garbage).
const MAX_BODY_BYTES = 256 * 1024;

// max_tokens ceiling. The client uses 128, 256, 512, 1024, 2048, 4096
// today (4096 only on the QA Sonnet path). 8192 = 2x headroom for
// future flows without changing this constant.
const MAX_TOKENS_CEILING = 8192;
const MAX_TOKENS_DEFAULT = 1024;

// messages[] caps. Sage is a chat — recent context matters most, so
// truncation drops the OLDEST messages when over cap. 50 messages is
// well above the longest natural conversation in the client (chat
// resets each session). 128 KB on the JSON-encoded array is generous
// enough for the QA context blob.
const MAX_MESSAGES = 50;
const MAX_MESSAGES_JSON_BYTES = 128 * 1024;

// system cap. Client sends `system` as an array of {type:'text', text}
// content blocks with cache_control. The longest SAGE_*_SYSTEM string
// in index.html is well under 4 KB; 16 KB per text block plus 32 KB
// total system size is plenty of headroom.
const MAX_SYSTEM_TEXT_BLOCK_BYTES = 16 * 1024;
const MAX_SYSTEM_TOTAL_BYTES = 32 * 1024;

// Model allow-list. These are the IDs the client at index.html requests
// today. If a client somehow sends an unknown model (stale build, typo),
// we silently downgrade to FALLBACK_MODEL rather than reject — the brief
// is explicit that the function should not break clients with a bad model
// name, just neutralize the request.
const ALLOWED_MODELS = new Set<string>([
  "claude-haiku-4-5",
  "claude-sonnet-4-6",
]);
const FALLBACK_MODEL = "claude-haiku-4-5";

// Top-level keys forwarded to Anthropic. Everything else in the request
// body is dropped. This is defence-in-depth against future client bugs
// that might add a key Anthropic interprets in a surprising way (e.g.
// metadata, beta flags, mcp_servers).
const FORWARDED_KEYS = ["model", "max_tokens", "system", "messages", "output_config", "thinking", "cache_control"] as const;

// ── Daily rate limits (Sec-P0-001) ────────────────────────────────────
// Per-user, per-day caps. Goal: cap runaway abuse without throttling
// normal use. Numbers are deliberately generous — a typical user's
// daily Sage use is well under 20 requests; the cap kicks in for
// pathological loops only.
const DAILY_REQUEST_LIMIT = 100;
const DAILY_INPUT_TOKEN_LIMIT = 200_000;
const DAILY_OUTPUT_TOKEN_LIMIT = 200_000;

// Day key in America/Los_Angeles, matching the rest of the app's
// day-bucketing (ptDateStr() in index.html, apply_schedule RPC).
function dayKey(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
}

// Pre-flight cap check. Returns null if the user has headroom, or an
// error response if any cap is exceeded. Returns null and logs on any
// table-access failure — the function must remain usable if the
// sage_usage migration hasn't been applied yet.
async function checkDailyLimit(userId: string, day: string): Promise<Response | null> {
  if (!supabaseAdmin) return null;
  try {
    const { data, error } = await supabaseAdmin
      .from("sage_usage")
      .select("requests, tokens_in, tokens_out")
      .eq("user_id", userId)
      .eq("day", day)
      .maybeSingle();
    if (error) {
      // Most likely cause in staging: relation does not exist. Don't fail
      // the request; just log and let it through. Once the migration is
      // applied this branch goes silent.
      console.warn("[sage] sage_usage select failed (cap check skipped):", error.message);
      return null;
    }
    if (!data) return null;
    if (data.requests >= DAILY_REQUEST_LIMIT) {
      return errLimit("requests", DAILY_REQUEST_LIMIT, data.requests);
    }
    if (Number(data.tokens_in) >= DAILY_INPUT_TOKEN_LIMIT) {
      return errLimit("tokens_in", DAILY_INPUT_TOKEN_LIMIT, Number(data.tokens_in));
    }
    if (Number(data.tokens_out) >= DAILY_OUTPUT_TOKEN_LIMIT) {
      return errLimit("tokens_out", DAILY_OUTPUT_TOKEN_LIMIT, Number(data.tokens_out));
    }
    return null;
  } catch (e: any) {
    console.warn("[sage] cap check threw (skipped):", e?.message);
    return null;
  }
}

function errLimit(metric: string, limit: number, used: number): Response {
  return new Response(
    JSON.stringify({ error: "daily_limit_exceeded", metric, limit, used }),
    { status: 429, headers: { ...cors, "content-type": "application/json" } },
  );
}

// Post-call accounting. Increments requests by 1 and adds the token
// counts from this turn. Safe to call with zero tokens (records the
// request even if Anthropic returned an error before tokens were
// reported). Failures are swallowed — rate-limit accounting is
// best-effort; we never want to fail a successful Anthropic call
// because the accounting table is unavailable.
//
// Implementation note: this is a read-then-upsert pattern, not an
// atomic increment. Two concurrent requests from the same user can
// race and one of the increments can be lost. The window is small
// (single user, sub-second) and the cap is generous, so a few lost
// increments per day don't materially affect abuse defence. A future
// migration could add a SECURITY DEFINER RPC for atomic increment
// if the race becomes visible in practice.
async function recordUsage(userId: string, day: string, tokensIn: number, tokensOut: number): Promise<void> {
  if (!supabaseAdmin) return;
  try {
    const { data: existing, error: selErr } = await supabaseAdmin
      .from("sage_usage")
      .select("requests, tokens_in, tokens_out")
      .eq("user_id", userId)
      .eq("day", day)
      .maybeSingle();
    if (selErr) {
      console.warn("[sage] sage_usage select failed (accounting skipped):", selErr.message);
      return;
    }
    const next = {
      user_id: userId,
      day,
      requests: (existing?.requests ?? 0) + 1,
      tokens_in: Number(existing?.tokens_in ?? 0) + tokensIn,
      tokens_out: Number(existing?.tokens_out ?? 0) + tokensOut,
      updated_at: new Date().toISOString(),
    };
    const { error: upErr } = await supabaseAdmin
      .from("sage_usage")
      .upsert(next, { onConflict: "user_id,day" });
    if (upErr) console.warn("[sage] sage_usage upsert failed:", upErr.message);
  } catch (e: any) {
    console.warn("[sage] recordUsage threw:", e?.message);
  }
}

// Wraps an Anthropic SSE stream so we can pass the bytes through
// unchanged while peeking at message_start (input_tokens) and
// message_delta (output_tokens) events. When the stream ends we
// post-account against sage_usage. If anything goes wrong in the
// peek, we still forward the original bytes — usage accounting is
// best-effort.
function teeSseForUsage(
  upstream: ReadableStream<Uint8Array>,
  userId: string,
  day: string,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let buffer = "";
  let tokensIn = 0;
  let tokensOut = 0;
  let accounted = false;
  // Hoisted so cancel() can abort the upstream read when the consumer
  // disconnects. Without this the upstream fetch keeps streaming (and
  // billing for) tokens nobody is listening to.
  let upstreamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const finish = () => {
    if (accounted) return;
    accounted = true;
    // Fire-and-forget; the response has already been delivered.
    recordUsage(userId, day, tokensIn, tokensOut).catch(() => {});
  };

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      upstreamReader = upstream.getReader();
      try {
        while (true) {
          const { value, done } = await upstreamReader.read();
          if (done) break;
          // Forward bytes immediately.
          controller.enqueue(value);
          // Peek: parse SSE events out of a rolling buffer.
          try {
            buffer += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf("\n\n")) !== -1) {
              const chunk = buffer.slice(0, nl);
              buffer = buffer.slice(nl + 2);
              const dataLine = chunk.split("\n").find((l) => l.startsWith("data: "));
              if (!dataLine) continue;
              const payload = dataLine.slice(6).trim();
              if (!payload || payload === "[DONE]") continue;
              try {
                const evt = JSON.parse(payload);
                if (evt.type === "message_start" && evt.message?.usage) {
                  tokensIn = Number(evt.message.usage.input_tokens || 0);
                  tokensOut = Number(evt.message.usage.output_tokens || 0);
                } else if (evt.type === "message_delta" && evt.usage) {
                  // message_delta carries the running output_tokens.
                  tokensOut = Number(evt.usage.output_tokens || tokensOut);
                }
              } catch { /* malformed event — ignore for accounting */ }
            }
          } catch { /* peek errors must never break the passthrough */ }
        }
        controller.close();
      } catch (e) {
        // A consumer-side cancel surfaces here as a read error on the next
        // iteration after upstreamReader.cancel() — that's expected, just
        // fall through to finish().
        controller.error(e);
      } finally {
        finish();
      }
    },
    cancel() {
      // Client disconnected mid-stream. Abort the upstream fetch (propagated
      // via reader.cancel) so we stop receiving — and stop being billed for —
      // tokens nobody is consuming. Still record what we saw so the user
      // doesn't get free tokens by closing the tab.
      if (upstreamReader) {
        upstreamReader.cancel().catch(() => {});
      }
      finish();
    },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return errJson(405, "method not allowed");

  // ── Content-Length cap: cheapest possible DoS guard. Reject obviously
  //    oversized bodies before we even parse them. We require the header
  //    to be present so we don't have to stream-count bytes.
  const contentLength = req.headers.get("content-length");
  const declaredBytes = Number(contentLength);
  if (!contentLength || !Number.isFinite(declaredBytes) || declaredBytes <= 0 || declaredBytes > MAX_BODY_BYTES) {
    return errJson(413, "payload_too_large");
  }

  // ── Auth: only signed-in SpendLens users may call this function.
  const authHeader = req.headers.get("Authorization") || "";
  const jwt = authHeader.replace(/^Bearer\s+/i, "");
  if (!jwt) return errJson(401, "missing bearer token");
  const { data: { user }, error: authErr } = await supabase.auth.getUser(jwt);
  if (authErr || !user) return errJson(401, "invalid auth");

  // ── Daily cap pre-check. Cheap (one indexed PK lookup) and short-circuits
  //    any further work if the user is already over. Safe to call when the
  //    sage_usage table is absent — returns null in that case.
  const day = dayKey();
  const overLimit = await checkDailyLimit(user.id, day);
  if (overLimit) return overLimit;

  // ── Parse body
  let body: any;
  try { body = await req.json(); } catch { return errJson(400, "invalid JSON"); }

  // ── Sanitize / clamp inputs. Order matters: validate shape first so
  //    we can return crisp 400s, then clamp sizes (which only warn).
  const rawModel = typeof body.model === "string" ? body.model : FALLBACK_MODEL;
  const model = ALLOWED_MODELS.has(rawModel) ? rawModel : FALLBACK_MODEL;
  if (model !== rawModel) {
    console.warn("[sage] unknown model downgraded:", rawModel, "->", model);
  }

  let max_tokens = Number(body.max_tokens);
  if (!Number.isFinite(max_tokens) || max_tokens <= 0) max_tokens = MAX_TOKENS_DEFAULT;
  if (max_tokens > MAX_TOKENS_CEILING) {
    console.warn("[sage] max_tokens clamped:", max_tokens, "->", MAX_TOKENS_CEILING);
    max_tokens = MAX_TOKENS_CEILING;
  }
  max_tokens = Math.floor(max_tokens);

  // system can be:
  //   - undefined
  //   - a string (slice if too long)
  //   - an array of content blocks: [{type:'text', text:string, cache_control?}]
  //     which is what the real client at index.html sends.
  let system = body.system;
  if (system !== undefined) {
    if (typeof system === "string") {
      if (system.length > MAX_SYSTEM_TOTAL_BYTES) {
        console.warn("[sage] system string sliced from", system.length, "to", MAX_SYSTEM_TOTAL_BYTES);
        system = system.slice(0, MAX_SYSTEM_TOTAL_BYTES);
      }
    } else if (Array.isArray(system)) {
      let total = 0;
      const cleaned: any[] = [];
      for (const block of system) {
        if (!block || typeof block !== "object" || block.type !== "text" || typeof block.text !== "string") {
          return errJson(400, "invalid system block");
        }
        let text = block.text;
        if (text.length > MAX_SYSTEM_TEXT_BLOCK_BYTES) {
          console.warn("[sage] system block sliced from", text.length, "to", MAX_SYSTEM_TEXT_BLOCK_BYTES);
          text = text.slice(0, MAX_SYSTEM_TEXT_BLOCK_BYTES);
        }
        total += text.length;
        if (total > MAX_SYSTEM_TOTAL_BYTES) {
          console.warn("[sage] system total exceeded, dropping trailing blocks at", total);
          break;
        }
        cleaned.push({ ...block, text });
      }
      system = cleaned;
    } else {
      return errJson(400, "invalid system");
    }
  }

  // messages[]: shape-check every entry, then truncate from the OLDEST
  // end if over the count or byte caps. Sage chats are short-lived
  // (in-memory only, reset each session), so heavy truncation here is
  // very rare in normal use.
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return errJson(400, "messages[] required");
  }
  for (const m of body.messages) {
    if (!m || typeof m !== "object") return errJson(400, "invalid message");
    if (m.role !== "user" && m.role !== "assistant") return errJson(400, "invalid message role");
    if (typeof m.content === "string") continue;
    if (Array.isArray(m.content)) {
      for (const block of m.content) {
        if (!block || typeof block !== "object" || block.type !== "text" || typeof block.text !== "string") {
          return errJson(400, "invalid message content block");
        }
      }
      continue;
    }
    return errJson(400, "invalid message content");
  }
  // Anthropic requires messages[0].role === 'user' and strictly alternating
  // roles. Validate up-front so a buggy client gets a clear 400 instead of
  // an opaque Anthropic-side rejection (or worse, broken truncation later).
  if (body.messages[0].role !== "user") {
    return errJson(400, "messages must start with a user message");
  }
  for (let i = 1; i < body.messages.length; i++) {
    if (body.messages[i].role === body.messages[i - 1].role) {
      return errJson(400, "messages must alternate user/assistant roles");
    }
  }
  let messages = body.messages as any[];
  if (messages.length > MAX_MESSAGES) {
    console.warn("[sage] messages length clamped:", messages.length, "->", MAX_MESSAGES);
    messages = messages.slice(messages.length - MAX_MESSAGES);
    // Truncation can leave an assistant message at index 0 (Anthropic rejects
    // that). Drop leading assistant turns until messages[0] is a user turn
    // (or the array is exhausted — caller sent only assistant turns somehow).
    while (messages.length > 0 && messages[0].role !== "user") {
      messages.shift();
    }
    if (messages.length === 0) return errJson(400, "no valid user message");
  }
  // Truncate oldest until under the JSON-size cap. Keep at least one
  // message — that's the latest user turn and we need to forward something.
  while (messages.length > 1 && JSON.stringify(messages).length > MAX_MESSAGES_JSON_BYTES) {
    console.warn("[sage] messages JSON size over cap, dropping oldest");
    messages = messages.slice(1);
  }
  // Same parity guard after the byte-cap loop: dropping the oldest can
  // expose a leading assistant turn.
  while (messages.length > 0 && messages[0].role !== "user") {
    messages.shift();
  }
  if (messages.length === 0) return errJson(400, "no valid user message");

  // Validate optional pass-through keys.
  const output_config = body.output_config; // SDK validates the shape upstream
  const thinking = body.thinking;
  const cache_control = body.cache_control;
  const stream = body.stream === true;

  // Build the upstream payload from a known whitelist of fields. Anything
  // the client sent that isn't in FORWARDED_KEYS (e.g. a stray metadata
  // blob, future SDK fields, hostile keys) is dropped here.
  const forwarded: Record<string, unknown> = {
    model,
    max_tokens,
    messages,
  };
  if (system !== undefined) forwarded.system = system;
  if (output_config !== undefined) forwarded.output_config = output_config;
  if (thinking !== undefined) forwarded.thinking = thinking;
  if (cache_control !== undefined) forwarded.cache_control = cache_control;
  // (FORWARDED_KEYS is the authoritative list; the explicit assigns above
  //  mirror it. Touching that constant is a reminder to update both.)
  void FORWARDED_KEYS;

  try {
    if (stream) {
      // Stream passthrough — pipe Anthropic SSE straight to the browser.
      // Using raw fetch here so we can hand off the readable stream as-is
      // without buffering the full response.
      const upstream = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": ANTHROPIC_KEY!,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...forwarded, stream: true }),
      });
      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text();
        // Still record the request — the user consumed quota by triggering an
        // upstream call, even if Anthropic rejected it. Tokens default to 0.
        recordUsage(user.id, day, 0, 0).catch(() => {});
        return errJson(upstream.status, text);
      }
      return new Response(teeSseForUsage(upstream.body, user.id, day), {
        status: 200,
        headers: {
          ...cors,
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "connection": "keep-alive",
        },
      });
    }

    // Non-streaming: use the SDK for typed errors and easier debugging.
    const resp = await anthropic.messages.create(forwarded as any);
    const usage = (resp as any)?.usage;
    const tokensIn = Number(usage?.input_tokens || 0);
    const tokensOut = Number(usage?.output_tokens || 0);
    // Best-effort accounting — never let an upsert error fail a real response.
    recordUsage(user.id, day, tokensIn, tokensOut).catch(() => {});

    return new Response(JSON.stringify(resp), {
      status: 200,
      headers: { ...cors, "content-type": "application/json" },
    });
  } catch (e: any) {
    console.error("[sage] anthropic error:", e?.status, e?.message);
    // Still count the request — user consumed quota with the attempt.
    recordUsage(user.id, day, 0, 0).catch(() => {});
    return errJson(e?.status || 500, e?.message || "anthropic error");
  }
});

function errJson(status: number, message: string) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...cors, "content-type": "application/json" },
  });
}
