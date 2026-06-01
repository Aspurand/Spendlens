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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return errJson(405, "method not allowed");

  // ── Content-Length cap: cheapest possible DoS guard. Reject obviously
  //    oversized bodies before we even parse them. We require the header
  //    to be present so we don't have to stream-count bytes.
  const contentLength = req.headers.get("content-length");
  if (!contentLength || Number(contentLength) > MAX_BODY_BYTES) {
    return errJson(413, "payload_too_large");
  }

  // ── Auth: only signed-in SpendLens users may call this function.
  const authHeader = req.headers.get("Authorization") || "";
  const jwt = authHeader.replace(/^Bearer\s+/i, "");
  if (!jwt) return errJson(401, "missing bearer token");
  const { data: { user }, error: authErr } = await supabase.auth.getUser(jwt);
  if (authErr || !user) return errJson(401, "invalid auth");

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
  let messages = body.messages as any[];
  if (messages.length > MAX_MESSAGES) {
    console.warn("[sage] messages length clamped:", messages.length, "->", MAX_MESSAGES);
    messages = messages.slice(messages.length - MAX_MESSAGES);
  }
  // Truncate oldest until under the JSON-size cap. Keep at least one
  // message — that's the latest user turn and we need to forward something.
  while (messages.length > 1 && JSON.stringify(messages).length > MAX_MESSAGES_JSON_BYTES) {
    console.warn("[sage] messages JSON size over cap, dropping oldest");
    messages = messages.slice(1);
  }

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
        return errJson(upstream.status, text);
      }
      return new Response(upstream.body, {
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

    return new Response(JSON.stringify(resp), {
      status: 200,
      headers: { ...cors, "content-type": "application/json" },
    });
  } catch (e: any) {
    console.error("[sage] anthropic error:", e?.status, e?.message);
    return errJson(e?.status || 500, e?.message || "anthropic error");
  }
});

function errJson(status: number, message: string) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...cors, "content-type": "application/json" },
  });
}
