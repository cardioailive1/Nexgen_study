'use strict';

const express   = require('express');
const Anthropic  = require('@anthropic-ai/sdk');
const { requireAuth, requirePlan } = require('../middleware/requireAuth');
const { checkDailyLimit, incrementDailyUsage } = require('../services/usageService');
const { auditLog } = require('../services/auditService');
const { body, validationResult } = require('express-validator');

const nexgen = require('../services/nexgenService');

const router = express.Router();

// ── Provider ─────────────────────────────────────────────────────
// AI_PROVIDER=nexgen (default): NexGen Pro through the NexGen Console API.
// AI_PROVIDER=anthropic: the previous Claude setup.
// AI_FALLBACK_ANTHROPIC=true: if NexGen is down or busy, retry the request on Claude
// (never for a policy block or a too-long prompt).
const PROVIDER = (process.env.AI_PROVIDER || 'nexgen').toLowerCase();
const FALLBACK = process.env.AI_FALLBACK_ANTHROPIC === 'true';

// NexGen models. Both default to Pro; set NEXGEN_MODEL_FAST=nexgen-flash-v1 once Flash is deployed.
const NEXGEN_MODELS = {
  main: process.env.NEXGEN_MODEL      || 'nexgen-pro-v1',
  fast: process.env.NEXGEN_MODEL_FAST || process.env.NEXGEN_MODEL || 'nexgen-pro-v1',
};
// The Console caps replies at 4,096 tokens on every plan.
const NEXGEN_MAX_TOKENS = Number(process.env.NEXGEN_MAX_TOKENS) || 4096;

// Claude models (used when AI_PROVIDER=anthropic, or as fallback).
const MODELS = {
  sonnet: process.env.ANTHROPIC_MODEL_SONNET || 'claude-sonnet-4-6',
  haiku:  process.env.ANTHROPIC_MODEL_HAIKU  || 'claude-haiku-4-5-20251001',
};
const COST = {
  [MODELS.sonnet]: { input: 3.00 / 1e6, output: 15.00 / 1e6 },
  [MODELS.haiku]:  { input: 1.00 / 1e6, output:  5.00 / 1e6 },
};
let anthropic = null;
function getAnthropic() {
  if (!anthropic && process.env.ANTHROPIC_API_KEY) anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return anthropic;
}

// Tools that use the cheaper model
const FAST_TOOLS = ['notes', 'flash', 'cite'];

async function callAnthropic({ fast, system, prompt, maxTokens }) {
  const client = getAnthropic();
  if (!client) throw Object.assign(new Error('ANTHROPIC_API_KEY is not set'), { status: 503 });
  const model = fast ? MODELS.haiku : MODELS.sonnet;
  const response = await client.messages.create({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: prompt }] });
  const text  = response.content?.[0]?.text || '';
  const usage = response.usage || { input_tokens: 0, output_tokens: 0 };
  const rate  = COST[model] || COST[MODELS.sonnet];
  return {
    text, model,
    inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
    costUsd: usage.input_tokens * rate.input + usage.output_tokens * rate.output,
  };
}

async function callModel({ fast, system, prompt, maxTokens }) {
  if (PROVIDER === 'anthropic') return { ...(await callAnthropic({ fast, system, prompt, maxTokens })), provider: 'anthropic' };
  try {
    const r = await nexgen.generate({
      model: fast ? NEXGEN_MODELS.fast : NEXGEN_MODELS.main,
      system, prompt,
      maxTokens: Math.min(maxTokens, NEXGEN_MAX_TOKENS),
    });
    return { ...r, provider: 'nexgen' };
  } catch (err) {
    const canFallBack = FALLBACK && err instanceof nexgen.NexGenError && err.status >= 500 && getAnthropic();
    if (!canFallBack) throw err;
    console.warn(`[ai] NexGen failed (${err.code}: ${err.message}); falling back to Claude`);
    return { ...(await callAnthropic({ fast, system, prompt, maxTokens })), provider: 'anthropic-fallback' };
  }
}

// Validate and sanitize AI requests
const validateAiRequest = [
  body('tool').isIn(['notes','essay','lecture','research','slides','flash','cite','stem','notebook','clinical']),
  body('subTool').isString().trim().isLength({ max: 50 }),
  body('prompt').isString().trim().isLength({ min: 1, max: 20000 }),
  body('system').isString().trim().isLength({ min: 1, max: 8000 }),
  body('label').optional().isString().trim().isLength({ max: 120 }),
  body('inputs').optional().isObject(),
];

// ── Prompt history ───────────────────────────────────────────────
// Clinical prompts carry patient details, so they are never saved. Everything else is kept until the user deletes it.
const NO_HISTORY_TOOLS = ['clinical'];
const MAX_INPUTS_BYTES = 60000;

// Only plain string fields, so nothing unexpected is stored.
function cleanInputs(inputs) {
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return null;
  const out = {};
  for (const [k, v] of Object.entries(inputs).slice(0, 30)) {
    if (/^[\w-]{1,40}$/.test(k) && typeof v === 'string') out[k] = v;
  }
  if (!Object.keys(out).length || Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_INPUTS_BYTES) return null;
  return out;
}

// A short line to recognise the item by: the first filled-in field, else the start of the prompt.
function historyTitle(inputs, prompt) {
  const first = inputs ? Object.values(inputs).find(v => v && v.trim()) : null;
  return String(first || prompt || 'Untitled').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Untitled';
}

async function saveHistory(prisma, { userId, tool, subTool, label, inputs, prompt, output, model }) {
  if (NO_HISTORY_TOOLS.includes(tool)) return null;
  const clean = cleanInputs(inputs);
  try {
    const row = await prisma.historyItem.create({
      data: {
        userId, tool, subTool, model,
        label:  label ? String(label).slice(0, 120) : null,
        title:  historyTitle(clean, prompt),
        inputs: clean || undefined,
        output,
      },
      select: { id: true },
    });
    return row.id;
  } catch (err) {
    console.warn('[history] save failed:', err.message);   // never fail a generation because history could not be saved
    return null;
  }
}

// Tools the free trial can't use.
const PAID_ONLY_TOOLS = ['stem', 'clinical'];

// ── POST /api/ai/generate ─────────────────────────────────────────
router.post('/generate', requireAuth, validateAiRequest, async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const { tool, subTool, prompt, system, label, inputs } = req.body;
    const prisma = req.prisma;
    // Read the plan from the database, not the login token: most sign-in paths issue tokens without a plan,
    // and a token would also keep an old plan after an upgrade.
    const dbUser = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, plan: true, trialEndsAt: true },
    });
    if (!dbUser) return res.status(401).json({ error: 'Account not found. Please sign in again.' });
    const user = dbUser;

    // Plan gating
    const planLimits = {
      TRIAL:      { allowed: true,  maxTokens: 2048 },
      SCHOLAR:    { allowed: true,  maxTokens: 4096 },
      RESEARCHER: { allowed: true,  maxTokens: 8192 },
      ADMIN:      { allowed: true,  maxTokens: 8192 },
    };

    const planLimit = planLimits[user.plan] || { allowed: false };
    if (!planLimit.allowed) {
      return res.status(403).json({ error: 'Please upgrade your plan to use this feature.' });
    }

    // NexGen Notebook — Researcher only
    if (tool === 'notebook' && !['RESEARCHER', 'ADMIN'].includes(user.plan)) {
      return res.status(403).json({
        error: 'NexGen Notebook is available on the Researcher plan.',
        upgrade: 'researcher',
      });
    }

    // STEM Education and Nursing & Medicine — paid plans only
    if (PAID_ONLY_TOOLS.includes(tool) && user.plan === 'TRIAL') {
      return res.status(403).json({
        error: 'STEM Education and Nursing & Medicine are included in the Scholar and Researcher plans.',
        upgrade: 'scholar',
      });
    }

    // Check trial expiry
    if (user.plan === 'TRIAL' && user.trialEndsAt && user.trialEndsAt < new Date()) {
      return res.status(403).json({
        error: 'Your 7-day trial has ended. Please upgrade to continue.',
        upgrade: 'scholar',
      });
    }

    // Daily usage limit
    const withinLimit = await checkDailyLimit(prisma, user);
    if (!withinLimit) {
      return res.status(429).json({
        error: 'Daily generation limit reached.',
        upgrade: 'scholar',
      });
    }

    const fast = FAST_TOOLS.includes(tool) && !['RESEARCHER', 'ADMIN'].includes(user.plan);
    const started = Date.now();
    const result = await callModel({ fast, system, prompt, maxTokens: planLimit.maxTokens });
    const { text, model, inputTokens, outputTokens, costUsd } = result;
    const durationMs = Date.now() - started;

    // Track generation (SOC 2 CC7.2)
    await Promise.all([
      prisma.generation.create({
        data: {
          userId:       user.id,
          tool,
          subTool,
          model,
          inputTokens,
          outputTokens,
          costUsd,
          outputSize:   Buffer.byteLength(text, 'utf8'),
          status:       'COMPLETED',
          durationMs,
        }
      }),
      incrementDailyUsage(prisma, user.id),
      auditLog(prisma, {
        userId: user.id,
        action: 'GENERATION_CREATED',
        resource: 'generation',
        metadata: { tool, subTool, model, provider: result.provider, tokens: inputTokens + outputTokens },
      }),
    ]);

    const historyId = await saveHistory(prisma, { userId: user.id, tool, subTool, label, inputs, prompt, output: text, model });

    res.json({ text, historyId, usage: { inputTokens, outputTokens, model } });

  } catch (err) {
    if (err instanceof nexgen.NexGenError) {
      console.error(`[ai] NexGen error ${err.code}: ${err.message}`);
      if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
      return res.status(err.status).json({ error: err.userMessage || 'AI service temporarily unavailable. Please try again in a moment.' });
    }
    if (err.status === 429 || err.status === 503) {
      return res.status(503).json({ error: 'AI service temporarily unavailable. Please try again in a moment.' });
    }
    next(err);
  }
});

// ── GET /api/ai/history ── newest first, 30 at a time; pass ?before=<createdAt ISO> for the next page
router.get('/history', requireAuth, async (req, res, next) => {
  try {
    const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    const where  = { userId: req.user.id, ...(before && !isNaN(before) ? { createdAt: { lt: before } } : {}) };
    const items  = await req.prisma.historyItem.findMany({
      where, orderBy: { createdAt: 'desc' }, take: limit + 1,
      select: { id: true, tool: true, subTool: true, label: true, title: true, createdAt: true },
    });
    const more = items.length > limit;
    if (more) items.pop();
    res.json({ items, nextBefore: more ? items[items.length - 1].createdAt : null });
  } catch (err) { next(err); }
});

// ── GET /api/ai/history/:id ── one item with its inputs and answer
router.get('/history/:id', requireAuth, async (req, res, next) => {
  try {
    const item = await req.prisma.historyItem.findFirst({
      where: { id: String(req.params.id), userId: req.user.id },
      select: { id: true, tool: true, subTool: true, label: true, title: true, inputs: true, output: true, model: true, createdAt: true },
    });
    if (!item) return res.status(404).json({ error: 'History item not found.' });
    res.json(item);
  } catch (err) { next(err); }
});

// ── DELETE /api/ai/history/:id ── delete one item
router.delete('/history/:id', requireAuth, async (req, res, next) => {
  try {
    const { count } = await req.prisma.historyItem.deleteMany({ where: { id: String(req.params.id), userId: req.user.id } });
    if (!count) return res.status(404).json({ error: 'History item not found.' });
    await auditLog(req.prisma, { userId: req.user.id, action: 'HISTORY_ITEM_DELETED', resource: 'history', resourceId: String(req.params.id) });
    res.json({ deleted: 1 });
  } catch (err) { next(err); }
});

// ── DELETE /api/ai/history ── delete all of the user's history
router.delete('/history', requireAuth, async (req, res, next) => {
  try {
    const { count } = await req.prisma.historyItem.deleteMany({ where: { userId: req.user.id } });
    await auditLog(req.prisma, { userId: req.user.id, action: 'HISTORY_CLEARED', resource: 'history', metadata: { count } });
    res.json({ deleted: count });
  } catch (err) { next(err); }
});

// ── GET /api/ai/usage ─────────────────────────────────────────────
router.get('/usage', requireAuth, async (req, res, next) => {
  try {
    const today = new Date(); today.setHours(0,0,0,0);
    const [todayCount, totalCount] = await Promise.all([
      req.prisma.generation.count({ where: { userId: req.user.id, createdAt: { gte: today } } }),
      req.prisma.generation.count({ where: { userId: req.user.id } }),
    ]);
    const limits = { TRIAL: 3, SCHOLAR: 999999, RESEARCHER: 999999, ADMIN: 999999 };
    const dbUser = await req.prisma.user.findUnique({ where: { id: req.user.id }, select: { plan: true } });
    const limit  = limits[dbUser?.plan] || 3;
    res.json({ today: todayCount, total: totalCount, limit, remaining: Math.max(0, limit - todayCount) });
  } catch (err) { next(err); }
});

module.exports = router;
