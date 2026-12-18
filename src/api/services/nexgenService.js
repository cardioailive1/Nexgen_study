'use strict';

// NexGen model client.
//
// NexGen Study calls the NexGen Console API (lab/server.js in Nexgen_Lab), never the GPU endpoint directly.
// The Console API checks the key, applies safety screening, fits the prompt into the model's window,
// routes to the Pro endpoint and bills the Study organization's credit balance.
//
//   Study backend --nxr_sk_ key--> POST {NEXGEN_API_URL}/v1/console/chat/completions --> NexGen Pro
//
// One nxr_sk_ key, owned by a dedicated "NexGen Study" organization in the Console, serves every student.

// Accept the documented names first, then common alternatives (and the CORVERXIS_* names other NexGen apps use).
const URL_VARS = ['NEXGEN_API_URL', 'NEXGEN_BASE_URL', 'NEXGEN_API_BASE_URL', 'NEXGEN_URL', 'NEXGEN_CONSOLE_URL', 'CORVERXIS_API_BASE_URL'];
const KEY_VARS = ['NEXGEN_API_KEY', 'NEXGEN_KEY', 'NEXGEN_CONSOLE_API_KEY', 'NXR_API_KEY', 'CORVERXIS_API_KEY'];
function firstEnv(names) {
  for (const n of names) { const v = (process.env[n] || '').trim(); if (v) return { name: n, value: v }; }
  return { name: null, value: '' };
}
const urlVar = firstEnv(URL_VARS);
const keyVar = firstEnv(KEY_VARS);
// The base address only: drop a trailing slash and any /console, /v1 or /v1/console... path pasted from the Console.
const API_URL = urlVar.value.replace(/\/+$/, '').replace(/(\/console.*|\/v1.*)$/i, '').replace(/\/+$/, '');
const API_KEY = keyVar.value.replace(/^Bearer\s+/i, '');
console.log(`[nexgen] url ${urlVar.name ? `from ${urlVar.name}: ${API_URL}` : 'NOT SET'}; key ${keyVar.name ? `from ${keyVar.name} (${API_KEY.slice(0, 7)}...)` : 'NOT SET'}`);
const TIMEOUT   = Number(process.env.NEXGEN_TIMEOUT_MS) || 120000;

// Per-1M-token prices the Console charges (TIER_RATES_PER_1M in lab/server.js). Used only for Study's own cost tracking.
const RATES = {
  flash: { input: 0.30, output: 1.50 },
  pro:   { input: 1.50, output: 7.50 },
  ultra: { input: 6.00, output: 30.00 },
};

class NexGenError extends Error {
  constructor(message, { status = 502, code = null, retryAfter = null, userMessage = null } = {}) {
    super(message);
    this.name = 'NexGenError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.userMessage = userMessage;
  }
}

function isConfigured() {
  return Boolean(API_URL && API_KEY);
}

function tierOf(model, served) {
  if (served && RATES[served]) return served;
  const m = String(model || '').toLowerCase();
  return ['ultra', 'pro', 'flash'].find(t => m.includes(t)) || 'pro';
}

function costUsd(tier, inputTokens, outputTokens) {
  const r = RATES[tier] || RATES.pro;
  return +((inputTokens / 1e6) * r.input + (outputTokens / 1e6) * r.output).toFixed(6);
}

// Turns a Console error reply into something safe to show a student. Internal details stay in the log.
function mapError(status, data, retryAfter) {
  const msg  = (data && (typeof data.error === 'string' ? data.error : data.error?.message)) || `HTTP ${status}`;
  const code = data && data.code;

  if (code === 'context_too_long') {
    return new NexGenError(msg, { status: 400, code, userMessage: 'This request is too long for the model. Please shorten your text and try again.' });
  }
  if (status === 400 && (data?.category || /usage policy/i.test(msg))) {
    return new NexGenError(msg, { status: 400, code: 'policy_violation', userMessage: "This request can't be processed because it may violate the usage policy." });
  }
  if (status === 429) {
    return new NexGenError(msg, { status: 503, code: code || 'rate_limit', retryAfter, userMessage: 'NexGen is busy right now. Please try again in a moment.' });
  }
  // 401/402/403 are problems with Study's own key, credit or plan, never the student's fault.
  if (status === 401 || status === 402 || status === 403) {
    return new NexGenError(msg, { status: 503, code: code || 'provider_account', userMessage: 'AI service temporarily unavailable. Please try again shortly.' });
  }
  return new NexGenError(msg, { status: 503, code: code || 'provider_error', userMessage: 'AI service temporarily unavailable. Please try again in a moment.' });
}

/**
 * Calls the NexGen model. Returns { text, inputTokens, outputTokens, model, tier, costUsd }.
 * Throws NexGenError on any failure.
 */
async function generate({ model, system, prompt, maxTokens, temperature }) {
  if (!isConfigured()) {
    throw new NexGenError(`Missing ${[!API_URL && 'NEXGEN_API_URL', !API_KEY && 'NEXGEN_API_KEY'].filter(Boolean).join(' and ')} (also checked: ${[...URL_VARS, ...KEY_VARS].join(', ')})`, { status: 503, code: 'not_configured', userMessage: 'AI service is not configured. Please contact support.' });
  }

  const body = {
    model,
    system,
    messages: [{ role: 'user', content: prompt }],
    max_tokens: maxTokens,
  };
  if (temperature !== undefined) body.temperature = temperature;

  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
  let resp;
  try {
    resp = await fetch(`${API_URL}/v1/console/chat/completions`, {
      method: 'POST',
      // The key goes in both headers: fetch drops Authorization when a redirect changes the host or scheme
      // (e.g. http -> https, example.com -> www.example.com), but keeps x-api-key, which the Console checks first.
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}`, 'x-api-key': API_KEY },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    const timedOut = err && err.name === 'AbortError';
    throw new NexGenError(timedOut ? `NexGen request timed out after ${TIMEOUT} ms` : `NexGen unreachable: ${err.message}`,
      { status: 503, code: timedOut ? 'timeout' : 'unreachable', userMessage: 'AI service temporarily unavailable. Please try again in a moment.' });
  } finally {
    clearTimeout(timer);
  }

  if (resp.redirected) console.warn(`[nexgen] request was redirected to ${resp.url}; set the API address to that host to skip the redirect`);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw mapError(resp.status, data, resp.headers.get('retry-after'));

  // The Pro gateway returns both shapes: Lab-style content[] and OpenAI-style choices[].
  const text = data?.content?.[0]?.text ?? data?.choices?.[0]?.message?.content ?? '';
  const u = data.usage || {};
  const inputTokens  = u.input_tokens  ?? u.prompt_tokens     ?? 0;
  const outputTokens = u.output_tokens ?? u.completion_tokens ?? 0;
  const tier = tierOf(data.model || model, data.nexgen_tier);

  if (!text) throw new NexGenError('NexGen returned an empty reply', { status: 502, code: 'empty_reply', userMessage: 'The AI returned an empty response. Please try again.' });

  return {
    text,
    inputTokens,
    outputTokens,
    model: data.model || `nexgen-${tier}-v1`,
    tier,
    costUsd: costUsd(tier, inputTokens, outputTokens),
  };
}

module.exports = { generate, isConfigured, NexGenError };
