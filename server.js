// Atrium Institute — static site + Claude proxy + email auth + per-user progress.
//
// Env vars:
//   PORT                  Port (default 8765; Render sets this)
//   ANTHROPIC_API_KEY     Required for Max (the AI tutor)
//   RESEND_API_KEY        Optional. If unset, verification codes print to server console.
//   EMAIL_FROM            Optional. Default: "Atrium Institute <onboarding@resend.dev>"
//   RATE_LIMIT_PER_HOUR   Claude requests per IP per hour (default 30)
//   GRADE_LIMIT_PER_HOUR  quiz-grading requests per signed-in student per hour (default 300)
//   DAILY_REQUEST_CAP     Total Claude requests per day, excluding grading (default 1000)
//   DAILY_GRADE_CAP       Total quiz-grading requests per day (default 5000)
//   DB_PATH               Where to store data.json (default ./data.json)

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const db = require('./db');
const email = require('./email');
const prompts = require('./prompts');
const safety = require('./safety-lib');
const { loadCourses } = require('./curriculum-loader');
const stripeLib = require('./stripe-lib');
const shopLib = require('./shop-lib');
const refLib = require('./referral-lib');
const mathPlacement = require('./placement-math');
const elaPlacement = require('./placement-ela');
const billingLib = require('./billing-lib');
const quizLib = require('./quiz-lib');

// Anthropic pricing per million tokens (USD), as of mid-2026. If a model
// is not listed we charge using Sonnet rates (conservative). Update when
// Anthropic publishes new pricing.
const MODEL_PRICING = {
  'claude-sonnet-4-5-20250929': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.30 },
  'claude-haiku-4-5-20251001': { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.10 },
  'claude-opus-4-7': { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.50 },
};
function pricingFor(model) { return MODEL_PRICING[model] || MODEL_PRICING['claude-sonnet-4-5-20250929']; }
function computeCost(model, usage) {
  const p = pricingFor(model);
  const inT = (usage.input_tokens || 0) - (usage.cache_read_input_tokens || 0) - (usage.cache_creation_input_tokens || 0);
  const cost = (Math.max(0, inT) * p.input
              + (usage.cache_creation_input_tokens || 0) * p.cacheWrite
              + (usage.cache_read_input_tokens || 0) * p.cacheRead
              + (usage.output_tokens || 0) * p.output) / 1_000_000;
  return cost;
}

// Per-user AI billing ledger key (generic KV store; no schema change).
const AI_BILLING_KEY = 'ai_billing_v1';

// Every AI feature is for paying subscribers only (see hasPaidAi). These
// small ones (grading quiz answers, the onboarding course recommendation,
// the Activity page summary) don't count toward a subscriber's monthly AI
// allowance; free accounts get the answer-key check instead of AI grading.
const FREE_AI_INTENTS = new Set(['grade', 'recommendation', 'activity_summary']);

// Per-feature limits for /api/claude, set on the server. `maxTokens` caps
// the reply; `maxInputChars` caps the text sent in (older chat turns are
// dropped first); `allowContext` lets the page add a short context note to
// the system prompt. Features not listed here can't be called.
const AI_FAST = 'claude-haiku-4-5-20251001';
const AI_SMART = 'claude-sonnet-4-5-20250929';
const AI_POLICY = {
  chat:               { model: AI_SMART, maxTokens: 1500, maxInputChars: 24000, allowContext: true },
  hint:               { model: AI_FAST,  maxTokens: 700,  maxInputChars: 6000 },
  mistake:            { model: AI_SMART, maxTokens: 1200, maxInputChars: 10000, allowContext: true },
  flashcards:         { model: AI_FAST,  maxTokens: 1800, maxInputChars: 3000 },
  'essay-grade':      { model: AI_SMART, maxTokens: 1600, maxInputChars: 30000 },
  'sat-practice':     { model: AI_SMART, maxTokens: 3000, maxInputChars: 3000 },
  'placement-test':   { model: AI_SMART, maxTokens: 4000, maxInputChars: 3000 },
  'learning-path':    { model: AI_SMART, maxTokens: 1200, maxInputChars: 4000 },
  'topic-quiz':       { model: AI_SMART, maxTokens: 3000, maxInputChars: 3000 },
  'gen-questions':    { model: AI_SMART, maxTokens: 3500, maxInputChars: 12000 },
  'gen-sections':     { model: AI_SMART, maxTokens: 8000, maxInputChars: 12000 },
  'gen-cumulative':   { model: AI_SMART, maxTokens: 6000, maxInputChars: 12000 },
  grade:              { model: AI_FAST,  maxTokens: 200,  maxInputChars: 4000 },
  recommendation:     { model: AI_SMART, maxTokens: 400,  maxInputChars: 4000 },
  activity_summary:   { model: AI_FAST,  maxTokens: 400,  maxInputChars: 6000 },
};

// Text-only messages, user/assistant turns, at most 40 of them and
// `maxChars` of text in total. Long chats lose their oldest turns.
function cleanAiMessages(messages, maxChars) {
  if (!Array.isArray(messages) || !messages.length) return { error: 'No message to send.' };
  const out = [];
  for (const m of messages.slice(-40)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) return { error: 'Bad message.' };
    let text;
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      if (!m.content.every(b => b && b.type === 'text' && typeof b.text === 'string')) return { error: 'Only text can be sent.' };
      text = m.content.map(b => b.text).join('\n');
    } else return { error: 'Bad message.' };
    out.push({ role: m.role, content: text });
  }
  let chars = out.reduce((n, m) => n + m.content.length, 0);
  while (chars > maxChars && out.length > 1) chars -= out.shift().content.length;
  while (out.length && out[0].role !== 'user') chars -= out.shift().content.length;
  if (!out.length) return { error: 'No message to send.' };
  if (chars > maxChars) return { error: 'That message is too long. Try a shorter one.' };
  return { messages: out, chars };
}

// Worst-case dollar cost of a call (about 3.5 characters per token).
function estimateAiCost(model, inputChars, maxTokens) {
  return computeCost(model, { input_tokens: Math.ceil(inputChars / 3.5), output_tokens: maxTokens });
}

// ---- AI spending limits ----
// AI_USER_DAILY_USD       every AI feature, per account per UTC day ($0.50).
//                         Saved in the database (progress key ai_daily_v1),
//                         so a restart or deploy doesn't reset it.
// AI_SITE_FREE_DAILY_USD  free features, whole site, per day
// Site-wide daily stop: grows with the number of subscribers, so it never
// gets in the way of real use and only catches a bug or abuse.
//   cap = max(AI_SITE_DAILY_MIN_USD, (subscribers + 1) x AI_USER_DAILY_USD)
// (+1 is the owner). AI_SITE_DAILY_USD, if set, is a hard ceiling on top.
const AI_USER_DAILY_USD = Number(process.env.AI_USER_DAILY_USD) || 0.5;
const AI_SITE_FREE_DAILY_USD = Number(process.env.AI_SITE_FREE_DAILY_USD) || 25;
const AI_SITE_DAILY_MIN_USD = Number(process.env.AI_SITE_DAILY_MIN_USD) || 20;
const AI_SITE_DAILY_CEILING = Number(process.env.AI_SITE_DAILY_USD) || Infinity;
const siteCap = { usd: AI_SITE_DAILY_MIN_USD, subs: 0, at: 0 };
async function siteDailyCapUsd() {
  if (Date.now() - siteCap.at > 10 * 60 * 1000) {
    siteCap.at = Date.now();
    try {
      siteCap.subs = await db.countActiveSubscribers();
      siteCap.usd = Math.min(AI_SITE_DAILY_CEILING, Math.max(AI_SITE_DAILY_MIN_USD, (siteCap.subs + 1) * AI_USER_DAILY_USD));
    } catch (e) { console.warn('subscriber count failed:', e && e.message); }
  }
  return siteCap.usd;
}
const AI_DAILY_KEY = 'ai_daily_v1';
const AI_MAX_CONCURRENT = 3;
const aiSpend = { day: '', site: 0, siteFree: 0, users: new Map() };
const aiInflight = new Map(); // userId -> { n, usd }
let aiInflightUsd = 0;
function rollAiDay() {
  const d = new Date().toISOString().slice(0, 10);
  if (aiSpend.day !== d) { aiSpend.day = d; aiSpend.site = 0; aiSpend.siteFree = 0; aiSpend.users.clear(); }
}
// Today's spend for an account, read from the database the first time.
async function userSpentToday(userId) {
  rollAiDay();
  if (!aiSpend.users.has(userId)) {
    let usd = 0;
    try {
      const rec = await db.getProgress(userId, AI_DAILY_KEY);
      if (rec && rec.day === aiSpend.day && Number.isFinite(rec.usd)) usd = rec.usd;
    } catch (_) { /* treat as 0 */ }
    if (!aiSpend.users.has(userId)) aiSpend.users.set(userId, usd);
  }
  return aiSpend.users.get(userId);
}
function reservedFor(userId) { const r = aiInflight.get(userId); return r ? r.usd : 0; }
// Hold a call's worst-case cost until it finishes. Returns the release.
function aiReserve(userId, usd) {
  const r = aiInflight.get(userId) || { n: 0, usd: 0 };
  r.n++; r.usd += usd; aiInflightUsd += usd; aiInflight.set(userId, r);
  let done = false;
  return () => {
    if (done) return; done = true;
    r.n--; r.usd -= usd; aiInflightUsd -= usd;
    if (r.n <= 0) aiInflight.delete(userId);
  };
}
// Returns a message when this call must not go ahead, else null.
async function aiSpendBlock(userId, estUsd, isFree) {
  if (!userId) return 'Sign in to use AI features.';
  const spent = await userSpentToday(userId);
  const cap = await siteDailyCapUsd();
  if (aiSpend.site + aiInflightUsd + estUsd > cap) {
    console.warn(`AI site daily limit reached: $${aiSpend.site.toFixed(2)} of $${cap.toFixed(2)} (${siteCap.subs} subscribers)`);
    return 'Max is taking a break for the rest of the day. Please try again tomorrow.';
  }
  const r = aiInflight.get(userId);
  if (r && r.n >= AI_MAX_CONCURRENT) return 'Too many AI requests at once. Wait for the last one to finish.';
  if (isFree && aiSpend.siteFree + estUsd > AI_SITE_FREE_DAILY_USD) return 'AI grading is busy today. Your answers are checked against the answer key instead.';
  // Every AI feature counts toward the account's daily limit. A call is
  // allowed only if its worst case fits in what's left, so the limit holds.
  if (spent + reservedFor(userId) + estUsd > AI_USER_DAILY_USD) {
    return "You've reached today's AI limit. It resets at midnight UTC (7pm Eastern).";
  }
  return null;
}
function noteAiSpend(entry) {
  if (!entry || !Number.isFinite(entry.costUsd) || entry.costUsd <= 0) return;
  rollAiDay();
  // Owner-run prebuilds (no user behind them) don't use up the site-wide
  // daily allowance meant for subscribers.
  if (!entry.userId && !entry.triggeredBy) return;
  aiSpend.site += entry.costUsd;
  if (FREE_AI_INTENTS.has(entry.intent)) aiSpend.siteFree += entry.costUsd;
  const uid = entry.userId || entry.triggeredBy;
  if (uid) {
    const usd = (aiSpend.users.get(uid) || 0) + entry.costUsd;
    aiSpend.users.set(uid, usd);
    db.setProgress(uid, AI_DAILY_KEY, { day: aiSpend.day, usd }).catch(() => {});
  }
}

// Ledger writes for one user run one at a time, so two AI calls finishing
// together (or a webhook arriving mid-update) can't overwrite each other.
const ledgerLocks = new Map();
function withLedgerLock(userId, fn) {
  const prev = ledgerLocks.get(userId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.catch(() => {});
  ledgerLocks.set(userId, tail);
  tail.then(() => { if (ledgerLocks.get(userId) === tail) ledgerLocks.delete(userId); });
  return next;
}

// Records an AI call's usage (shown on the AI Usage page) and, while billing
// is live, adds Pro-feature cost to the user's monthly ledger. Each Pro
// subscription includes billingLib.INCLUDED_USD a month; cost beyond that is
// owed only on an active (not trialing) subscription. When a new month
// starts, overage left from earlier months is charged on its own invoice, so
// yearly subscribers are billed monthly too.
function recordAiUsage(entry) {
  noteAiSpend(entry);
  const p = db.recordAiUsage(entry);
  if (entry && entry.userId && Number.isFinite(entry.costUsd) && entry.costUsd > 0
      && !FREE_AI_INTENTS.has(entry.intent) && stripeLib.isConfigured()) {
    withLedgerLock(entry.userId, async () => {
      const user = await db.getUser(entry.userId);
      const billable = !!(user && user.subscription_status === 'active');
      let ledger = billingLib.normalize(await db.getProgress(entry.userId, AI_BILLING_KEY));
      const newMonth = ledger.month !== billingLib.monthKey(new Date());
      if (newMonth && user && user.stripe_customer_id) {
        const { cents, ledger: advanced } = billingLib.flush(ledger);
        if (cents >= 100) { // Stripe can't charge tiny amounts; smaller sums wait
          try {
            await stripeLib.chargeUsageNow(user.stripe_customer_id, cents);
            ledger = advanced;
          } catch (e) { console.warn('AI usage charge failed:', e && e.message); }
        }
      }
      await db.setProgress(entry.userId, AI_BILLING_KEY, billingLib.accrue(ledger, entry.costUsd, { billable }));
    }).catch(e => console.warn('AI billing accrue failed:', e && e.message));
  }
  return p;
}

// Pro gate for AI features. Returns null when the call may go ahead, or
// { status, body } to send back. Open access while the paywall is off.
function hasPaidAi(u) {
  return !!u && (isOwner(u) || stripeLib.isActiveStatus(u.subscription_status));
}

async function proAiBlock(u, estUsd) {
  const est = Number.isFinite(estUsd) ? estUsd : 0.05;
  if (!u) return { status: 401, error: 'Sign in to use this.', code: 'signin_required' };
  // Only paying (or card-on-file trial) subscribers reach the AI provider.
  // The site owner is exempt so lessons can be built and tested. This holds
  // even when the paywall is switched off: then nobody else gets AI.
  if (!hasPaidAi(u)) {
    return { status: 402, error: 'This is a Pro feature. Start a free trial to use it.', code: 'upgrade_required' };
  }
  const site = await aiSpendBlock(u.id, est, false);
  if (site) return { status: 429, error: site, code: 'ai_limit' };
  if (!stripeLib.isConfigured()) return null;
  if (!stripeLib.isActiveStatus(u.subscription_status) && !isOwner(u)) {
    return { status: 402, error: 'This is a Pro feature. Start a free trial to use it.', code: 'upgrade_required' };
  }
  const ledger = await db.getProgress(u.id, AI_BILLING_KEY);
  const a = billingLib.allowance(ledger, { trialing: u.subscription_status === 'trialing' });
  // Include calls still running and this one's worst case, so a burst of
  // parallel requests can't run past the limit.
  if (a.blocked || a.usedUsd + reservedFor(u.id) + est > a.limitUsd) {
    const msg = u.subscription_status === 'trialing'
      ? `You've used the $${a.includedUsd} of AI included in your free trial this month. AI features come back on the 1st, or when your paid plan starts.`
      : `You've reached this month's AI limit ($${a.includedUsd} included plus $${a.overageCapUsd} extra). AI features come back on the 1st.`;
    return { status: 429, error: msg, code: 'ai_limit' };
  }
  return null;
}

// The admin panel belongs to one account, hardcoded in admin-guard.js
// (OWNER_EMAIL). There is deliberately no env var or database setting that
// can add another admin; see admin-guard.js for every check.
const adminGuardLib = require('./admin-guard');
const { isOwner, isOwnerEmail } = adminGuardLib;
// Cookies get the Secure flag in production (Render serves HTTPS only).
const SECURE_COOKIES = !!process.env.RENDER || process.env.NODE_ENV === 'production';

const PORT = process.env.PORT || 8765;
const ROOT = __dirname;
const RATE_LIMIT_PER_HOUR = parseInt(process.env.RATE_LIMIT_PER_HOUR, 10) || 30;
const GRADE_LIMIT_PER_HOUR = parseInt(process.env.GRADE_LIMIT_PER_HOUR, 10) || 300;
const DAILY_REQUEST_CAP = parseInt(process.env.DAILY_REQUEST_CAP, 10) || 1000;
const DAILY_GRADE_CAP = parseInt(process.env.DAILY_GRADE_CAP, 10) || 5000;
// Sign-in codes: wrong guesses allowed per code, and how often codes can be sent.
const MAX_CODE_GUESSES = 5;
const CODE_SENDS_PER_HOUR = 5;
const CODE_SENDS_PER_HOUR_PER_IP = 20;
const CODE_VERIFIES_PER_HOUR_PER_IP = 60;
const codeGuesses = new Map(); // email -> wrong guesses on the current code

// Anthropic key
let API_KEY = process.env.ANTHROPIC_API_KEY || '';
if (!API_KEY) {
  try { API_KEY = fs.readFileSync(path.join(ROOT, '.apikey'), 'utf8').trim(); } catch (_) {}
}
if (!API_KEY) {
  try {
    const home = process.env.HOME || '';
    API_KEY = fs.readFileSync(path.join(home, '.anthropic_api_key'), 'utf8').trim();
  } catch (_) {}
}
if (!API_KEY) console.warn('No ANTHROPIC_API_KEY found.');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8'
};

// ---------- Helpers ----------
function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, v] = part.trim().split('=');
    if (k === name) return v;
  }
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1_000_000) { reject(new Error('too big')); req.destroy(); }});
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function readJSON(req) {
  const body = await readBody(req);
  try { return JSON.parse(body); } catch { return null; }
}

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function sessionCookieHeader(token) {
  // 30 days, HttpOnly, SameSite=Lax
  return `atrium_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60*60*24*30}${SECURE_COOKIES ? '; Secure' : ''}`;
}

function clearCookieHeader() {
  return `atrium_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${SECURE_COOKIES ? '; Secure' : ''}`;
}

async function currentUser(req) {
  const token = getCookie(req, 'atrium_session');
  const sess = await db.getSession(token);
  if (!sess) return null;
  return db.getUser(sess.userId);
}

// ---------- Rate limiting + budget ----------
const ipBuckets = new Map();
// The visitor's IP. Render sits behind Cloudflare, which sets CF-Connecting-IP
// itself (a client can't forge it through Cloudflare). X-Forwarded-For is
// NOT used: its first entry is whatever the client sent, so anyone could
// claim a fresh IP per request and dodge the rate limit.
function ipSource(req) {
  if (req.headers['cf-connecting-ip']) return 'cf-connecting-ip';
  if (req.headers['true-client-ip']) return 'true-client-ip';
  return 'socket';
}
function ipOf(req) {
  const src = ipSource(req);
  const v = src === 'socket' ? req.socket.remoteAddress : String(req.headers[src]);
  return (v || 'unknown').trim();
}
// Rate-limit key for an address. One IPv6 customer usually holds a whole /64
// (18 quintillion addresses), so IPv6 is limited per /64, not per address.
function ipKey(req) {
  const ip = ipOf(req).replace(/^::ffff:/, '');
  if (!ip.includes(':')) return ip;
  const parts = ip.split('%')[0].split(':');
  const gap = parts.indexOf('');
  if (gap !== -1) { // expand "::" so the first four groups are real
    const fill = 8 - parts.filter(p => p !== '').length;
    parts.splice(gap, parts.lastIndexOf('') - gap + 1, ...Array(fill).fill('0'));
  }
  return parts.slice(0, 4).join(':') + '::/64';
}
let lastBucketSweep = 0;
function rateLimitCheck(key, limit = RATE_LIMIT_PER_HOUR, windowMs = 60 * 60 * 1000) {
  const now = Date.now();
  if (now - lastBucketSweep > 60 * 1000 || ipBuckets.size > 50000) {
    lastBucketSweep = now;
    for (const [k, v] of ipBuckets) if (v.resetAt <= now) ipBuckets.delete(k);
  }
  let b = ipBuckets.get(key);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + windowMs };
    ipBuckets.set(key, b);
  }
  b.count++;
  return b.count <= limit;
}
// Separate daily counters, so busy quiz grading can't use up the budget for
// Max's chat and lessons (or the other way round).
const dailyCounts = { general: 0, grade: 0 };
let dailyResetAt = nextUtcMidnight();
function nextUtcMidnight() {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
}
// For server-side AI calls outside /api/claude (Photo Atrium, study plans,
// lesson and quiz generation): the same per-student hourly limit and the
// same daily budget, so no single endpoint can run up the bill.
function aiAllowance(req, res, u) {
  const key = u ? 'user:' + u.id : 'ip:' + ipKey(req);
  if (!rateLimitCheck(key)) { json(res, 429, { error: `You've hit the limit of ${RATE_LIMIT_PER_HOUR} AI requests an hour. Try again later.` }); return false; }
  if (!budgetCheck('general')) { json(res, 429, { error: "The site has hit today's AI limit. It resets at midnight UTC." }); return false; }
  return true;
}

function budgetCheck(kind = 'general') {
  if (Date.now() >= dailyResetAt) { dailyCounts.general = 0; dailyCounts.grade = 0; dailyResetAt = nextUtcMidnight(); }
  dailyCounts[kind]++;
  return dailyCounts[kind] <= (kind === 'grade' ? DAILY_GRADE_CAP : DAILY_REQUEST_CAP);
}

// ---------- Auth routes ----------
const VALID_ROLES = ['student', 'parent'];

function isValidEmail(e) {
  // Length first: the pattern backtracks badly on very long input.
  return typeof e === 'string' && e.length < 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

function isValidRole(r) {
  return typeof r === 'string' && VALID_ROLES.includes(r);
}

// Holding-area for signup metadata between /signup and /verify so we can apply
// age/state/link_code at first verification rather than to a fresh-but-unverified
// account. Keyed by normalised email; entries time out with the verification
// code anyway.
const pendingSignupMeta = new Map();
const PENDING_META_TTL_MS = 30 * 60 * 1000;
function cleanupPendingMeta() {
  const now = Date.now();
  for (const [k, v] of pendingSignupMeta) {
    if (v.expiresAt < now) pendingSignupMeta.delete(k);
  }
}

async function handleSignupOrLogin(req, res) {
  const body = await readJSON(req);
  if (!body || !isValidEmail(body.email)) return json(res, 400, { error: 'Invalid email.' });
  const role = isValidRole(body.role) ? body.role : 'student';
  const mode = body.mode === 'signin' ? 'signin' : 'signup';
  // Detect "already exists" before the upsert so we can:
  //  - Tell sign-up users we found their existing account and switch
  //    them to Sign-in mode (gentle, not a hard error).
  //  - Block sign-in attempts when no account exists for that email
  //    (otherwise the upsert would silently create one and the user
  //    would never notice the typo).
  // Each code allows only a few guesses, so cap how many codes can be sent:
  // otherwise "request a code, guess 5 times, repeat" would still work.
  // Checked before anything is stored, so a flood of requests creates nothing.
  const sendKey = String(body.email).trim().toLowerCase();
  if (!rateLimitCheck('code-send:email:' + sendKey, CODE_SENDS_PER_HOUR)
      || !rateLimitCheck('code-send:ip:' + ipKey(req), CODE_SENDS_PER_HOUR_PER_IP)) {
    return json(res, 429, { error: 'Too many codes requested. Wait a while and try again.' });
  }
  const existingBefore = await db.findUser(body.email);
  if (mode === 'signin' && !existingBefore) {
    return json(res, 404, {
      error: 'No account found for this email. Switch to "Create account" to sign up.',
      no_account: true,
    });
  }
  // Neutral age screen (COPPA): a student's age is the first question of the
  // setup survey right after the code is confirmed. Until it's answered the
  // account can't use Max or Snap & Solve (ageMissing), and an under-13 answer
  // locks it until a parent consents.
  const user = await db.upsertUser(body.email, role);
  const wasExisting = !!existingBefore;

  // Stash optional first-signup metadata for /verify to apply atomically.
  // Only for a brand-new (never verified) account signing up.
  cleanupPendingMeta();
  if (mode === 'signup' && !(existingBefore && existingBefore.verified)) pendingSignupMeta.set(user.email, {
    age: typeof body.age === 'number' ? body.age : null,
    gradeLevel: (typeof body.gradeLevel === 'number' && body.gradeLevel >= 1 && body.gradeLevel <= 12)
      ? Math.floor(body.gradeLevel) : null,
    country: typeof body.country === 'string' ? body.country.slice(0, 64) : (typeof body.state === 'string' ? body.state.slice(0, 64) : null),
    linkCode: typeof body.linkCode === 'string' ? body.linkCode.slice(0, 16) : null,
    referralCode: typeof body.referralCode === 'string' ? body.referralCode.slice(0, 32) : null,
    schoolName: typeof body.schoolName === 'string' ? body.schoolName.slice(0, 200) : null,
    schoolDistrict: typeof body.schoolDistrict === 'string' ? body.schoolDistrict.slice(0, 200) : null,
    isPrivateSchool: typeof body.isPrivateSchool === 'boolean' ? body.isPrivateSchool : null,
    stateCode: (typeof body.stateCode === 'string' && /^[A-Za-z]{2}$/.test(body.stateCode)) ? body.stateCode.toUpperCase() : null,
    expiresAt: Date.now() + PENDING_META_TTL_MS,
  });

  const code = await db.createCode(user.email);
  codeGuesses.delete(sendKey);
  try {
    await email.sendVerificationCode(user.email, code);
  } catch (e) {
    console.error('Email send failed:', e.message);
    return json(res, 502, { error: 'Could not send verification email. Try again.' });
  }
  json(res, 200, {
    ok: true,
    existing: wasExisting,
    role: user.role,
    message: wasExisting
      ? 'We found an existing account for this email. Check your inbox for the sign-in code.'
      : 'Check your email for a 6-digit code.',
  });
}

function userPublic(u) {
  if (!u) return null;
  return {
    id: u.id,
    email: u.email,
    role: u.role || 'student',
    link_code: u.link_code || null,
    age: u.age == null ? null : Number(u.age),
    grade_level: u.grade_level == null ? null : Number(u.grade_level),
    country: u.country || u.state || null,
    consent_required: !!u.consent_required,
    consent_granted_at: u.consent_granted_at || null,
    is_admin: isOwner(u),
    school_name: u.school_name || null,
    school_district: u.school_district || null,
    is_private_school: !!u.is_private_school,
    state_code: u.state_code || null,
    subscription_status: u.subscription_status || null,
    subscription_plan: u.subscription_plan || null,
    current_period_end: u.current_period_end || null,
    // When the paywall kill switch is on (isConfigured() returns false),
    // every signed-in user has full access — is_pro is true regardless of
    // subscription_status. Once the paywall is re-enabled this collapses
    // back to "active or trialing means pro".
    is_pro: !stripeLib.isConfigured() || stripeLib.isActiveStatus(u.subscription_status),
  };
}

// Everything that happens once an email address has been proved, whether
// by an emailed code or by Google: mark it verified, set or clear the owner's
// admin label, and apply first-signup details (age, grade, link code,
// referral). Returns the updated user.
async function completeSignIn(user, meta) {
  // Sign-up details only ever apply to an account's very first sign-in, so
  // nobody can send a request with a victim's email and change their age or
  // attach a link the next time the victim signs in.
  const firstSignIn = !user.verified;
  await db.markVerified(user.id);

  // The owner account gets the admin flag once its login is confirmed (here,
  // after the code check), never merely on signup. Any other account that
  // somehow carries the flag loses it. The flag is only a label: the admin
  // API checks the owner email itself (admin-guard.js). The owner is never
  // a parent account.
  if (isOwnerEmail(user.email)) {
    const adminFixes = {};
    if (!user.is_admin) adminFixes.is_admin = true;
    if (user.role === 'parent') adminFixes.role = 'student';
    if (Object.keys(adminFixes).length) {
      user = await db.adminUpdateUser(user.id, adminFixes) || user;
    }
  } else if (user.is_admin) {
    user = await db.adminUpdateUser(user.id, { is_admin: false }) || user;
  }

  // Apply any first-signup metadata that the user sent on /signup. Done after
  // verification so an attacker who guesses an email can't poison a real
  // user's age / state / link.
  if (meta && firstSignIn) {
    // Data minimisation for under-13s: until a parent consents we keep only
    // what's needed to run the consent process (email, age, country, grade).
    if (typeof meta.age === 'number' && meta.age < 13) {
      meta.schoolName = null; meta.schoolDistrict = null; meta.isPrivateSchool = null; meta.stateCode = null;
    }
    if (meta.age != null || meta.country != null || meta.gradeLevel != null
        || meta.schoolName != null || meta.schoolDistrict != null || meta.isPrivateSchool != null
        || meta.stateCode != null) {
      user = await db.updateUserProfile(user.id, {
        age: meta.age,
        country: meta.country,
        gradeLevel: meta.gradeLevel,
        schoolName: meta.schoolName,
        schoolDistrict: meta.schoolDistrict,
        isPrivateSchool: meta.isPrivateSchool,
        stateCode: meta.stateCode,
      }) || user;
    }
    if (meta.linkCode) {
      const linked = await db.createLinkFromCode(user.id, meta.linkCode);
      if (linked && linked.ok) {
        user = await db.getUser(user.id) || user;
      }
    }
    // Referral attribution: first-signup only, idempotent, no self-referral.
    // Stored in the generic KV store (no schema change). The referral code is
    // the referrer's public link_code (looked up via findUserByLinkCode).
    if (meta.referralCode) {
      try {
        const already = await db.getProgress(user.id, REFERRAL_KEY);
        if (!already || !already.referredBy) {
          // New-style referral codes (R...) are separate from link codes, so
          // sharing a referral link never hands out the code that links a
          // parent account to a child. Older links used the link code.
          const refId = /^R[A-Z0-9]{9}$/.test(meta.referralCode) ? await db.findUserIdByReferralCode(meta.referralCode) : null;
          const referrer = refId ? await db.getUser(refId) : await db.findUserByLinkCode(meta.referralCode);
          if (referrer && referrer.id !== user.id) {
            await db.setProgress(user.id, REFERRAL_KEY, { referredBy: referrer.id, at: Date.now() });
            const rref = (await db.getProgress(referrer.id, REFERRAL_KEY)) || {};
            const referees = Array.isArray(rref.referees) ? rref.referees : [];
            if (referees.indexOf(user.id) === -1) referees.push(user.id);
            await db.setProgress(referrer.id, REFERRAL_KEY, Object.assign({}, rref, { referees: referees, count: referees.length }));
          }
        }
      } catch (e) { console.warn('referral record failed:', e && e.message); }
    }
  }

  return user;
}

async function handleVerify(req, res) {
  const body = await readJSON(req);
  if (!body || !isValidEmail(body.email) || !body.code) {
    return json(res, 400, { error: 'Email and code required.' });
  }
  // A 6-digit code can't survive unlimited guessing: after a few wrong
  // tries the code is thrown away and a new one has to be requested.
  const guessKey = String(body.email).trim().toLowerCase();
  if (!rateLimitCheck('code-verify:ip:' + ipKey(req), CODE_VERIFIES_PER_HOUR_PER_IP)) {
    return json(res, 429, { error: 'Too many tries. Wait a while and try again.' });
  }
  const result = await db.verifyCode(body.email, body.code);
  if (!result.ok && result.reason === 'invalid') {
    const n = (codeGuesses.get(guessKey) || 0) + 1;
    codeGuesses.set(guessKey, n);
    if (n >= MAX_CODE_GUESSES) {
      codeGuesses.delete(guessKey);
      await db.clearCodes(body.email);
      return json(res, 400, { error: 'Too many wrong codes. Request a new code.' });
    }
  }
  if (result.ok) codeGuesses.delete(guessKey);
  if (!result.ok) {
    const msg = result.reason === 'expired' ? 'Code expired. Request a new one.'
              : result.reason === 'used' ? 'Code already used.'
              : 'Invalid code.';
    return json(res, 400, { error: msg });
  }
  let user = await db.findUser(body.email);
  if (!user) return json(res, 500, { error: 'User not found.' });
  const meta = pendingSignupMeta.get(user.email);
  if (meta) pendingSignupMeta.delete(user.email);
  user = await completeSignIn(user, meta);

  const token = await db.createSession(user.id);
  await db.logActivity(user.id, 'signin', {});
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Set-Cookie': sessionCookieHeader(token)
  });
  res.end(JSON.stringify({ ok: true, user: userPublic(user) }));
}

// ---------- Sign in / sign up with Google ----------
// The authorization-code flow by hand (no dependencies), dormant until
// GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set. Google proving the
// address stands in for the emailed code, so a Google sign-in ends in the
// same completeSignIn() as a code sign-in. The admin panel still asks for
// its own emailed code on top (admin-guard.js).
//
// The id_token is read without checking its signature, which is safe only
// because this server fetched it straight from Google's token endpoint over
// TLS using the client secret (Google's docs say verification is unneeded in
// exactly that case). It would NOT be safe for a token passed in by a browser.
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const GOOGLE_CLIENT_SECRET = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
const googleEnabled = () => !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
// One fixed origin for the redirect (it must match the URI registered with
// Google exactly). Production: https://atriuminstitute.ai unless SITE_ORIGIN.
function siteOrigin(req) {
  if (process.env.SITE_ORIGIN) return process.env.SITE_ORIGIN.replace(/\/+$/, '');
  if (SECURE_COOKIES) return 'https://atriuminstitute.ai';
  return 'http://' + (req.headers.host || 'localhost');
}
const googleRedirect = req => siteOrigin(req) + '/api/auth/google/callback';
const GOOGLE_STATE_TTL_MS = 10 * 60 * 1000;
const googleStates = new Map();   // state -> { at, mode, meta }
function newGoogleState(entry) {
  const now = Date.now();
  for (const [k, v] of googleStates) if (now - v.at > GOOGLE_STATE_TTL_MS) googleStates.delete(k);
  if (googleStates.size > 5000) googleStates.delete(googleStates.keys().next().value);
  const v = crypto.randomBytes(24).toString('hex');
  googleStates.set(v, { at: now, ...entry });
  return v;
}
function takeGoogleState(v) {
  const o = googleStates.get(v);
  if (!o) return null;
  googleStates.delete(v);                                   // single use
  return Date.now() - o.at < GOOGLE_STATE_TTL_MS ? o : null;
}
function googleStateCookie(v, maxAge) {
  return `atrium_gstate=${v}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${SECURE_COOKIES ? '; Secure' : ''}`;
}
function googleTokenExchange(code, redirectUri) {
  const form = new URLSearchParams({ code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
    redirect_uri: redirectUri, grant_type: 'authorization_code' }).toString();
  // Tests point this at a local stand-in for Google; never in production.
  const testUrl = !SECURE_COOKIES && process.env.NODE_ENV === 'test' && process.env.GOOGLE_TOKEN_URL_TEST;
  const target = testUrl ? new URL(testUrl) : null;
  const lib = target && target.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const r = lib.request({ method: 'POST', hostname: target ? target.hostname : 'oauth2.googleapis.com',
      port: target ? target.port : undefined, path: target ? target.pathname : '/token',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form) } }, resp => {
      let d = ''; resp.on('data', c => { d += c; });
      resp.on('end', () => { try { resolve(JSON.parse(d)); } catch (_e) { reject(new Error('Bad token response')); } });
    });
    r.on('error', reject);
    r.setTimeout(10000, () => r.destroy(new Error('Google timed out')));
    r.end(form);
  });
}
function decodeIdToken(idToken) {
  const part = String(idToken || '').split('.')[1];
  if (!part) throw new Error('Malformed id_token');
  return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
}
// Errors land on the sign-in (or sign-up) page with the reason; success on /.
const googleBack = (res, params, extraHeaders = {}) => {
  const e = params.google_error;
  const page = !e ? '/' : (e === 'no_account' || e === 'age') ? '/sign-up' : '/sign-in';
  res.writeHead(302, { Location: page + '?' + new URLSearchParams(params).toString(), ...extraHeaders });
  res.end();
};

// GET /api/auth/google?mode=signin|signup&role=&age=&grade=&link=&ref=
// Sign-up carries the same details as the email form; a student must give
// an age first (the COPPA age screen), exactly as with an emailed code.
async function handleGoogleStart(req, res) {
  if (!googleEnabled()) return googleBack(res, { google_error: 'off' });
  if (!rateLimitCheck('google-start:ip:' + ipKey(req), 30)) return googleBack(res, { google_error: 'rate' });
  const q = new URLSearchParams(req.url.split('?')[1] || '');
  const mode = q.get('mode') === 'signup' ? 'signup' : 'signin';
  let meta = null, role = 'student';
  if (mode === 'signup') {
    role = isValidRole(q.get('role')) ? q.get('role') : 'student';
    const age = parseInt(q.get('age') || '', 10);
    const grade = parseInt(q.get('grade') || '', 10);
    const link = (q.get('link') || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    meta = {
      age: role === 'student' && age >= 4 && age <= 120 ? age : null,
      gradeLevel: role === 'student' && grade >= 1 && grade <= 12 ? grade : null,
      country: null, schoolName: null, schoolDistrict: null, isPrivateSchool: null, stateCode: null,
      linkCode: link.length === 8 ? link : null,
      referralCode: (q.get('ref') || '').slice(0, 32) || null,
    };
  }
  const state = newGoogleState({ mode, role, meta });
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: googleRedirect(req),
    response_type: 'code',
    scope: 'openid email',          // identity only: no name, photo or contacts
    state,
    prompt: 'select_account',
  }).toString();
  // The state also goes in this browser's cookie, so a callback link started
  // in someone else's browser (login CSRF) is refused.
  res.writeHead(302, { Location: url, 'Set-Cookie': googleStateCookie(state, 600) });
  res.end();
}

async function handleGoogleCallback(req, res) {
  const clear = { 'Set-Cookie': googleStateCookie('', 0) };
  if (!googleEnabled()) return googleBack(res, { google_error: 'off' }, clear);
  const q = new URLSearchParams(req.url.split('?')[1] || '');
  if (q.get('error')) return googleBack(res, { google_error: 'canceled' }, clear);
  const qs = q.get('state') || '';
  const cookieState = getCookie(req, 'atrium_gstate') || '';
  if (!qs || !cookieState || qs.length !== cookieState.length
      || !crypto.timingSafeEqual(Buffer.from(qs), Buffer.from(cookieState))) {
    return googleBack(res, { google_error: 'expired' }, clear);
  }
  const st = takeGoogleState(qs);
  if (!st) return googleBack(res, { google_error: 'expired' }, clear);
  const code = q.get('code');
  if (!code) return googleBack(res, { google_error: 'failed' }, clear);
  try {
    const tok = await googleTokenExchange(code, googleRedirect(req));
    if (!tok || !tok.id_token) throw new Error(tok && tok.error_description ? tok.error_description : 'No id_token');
    const claims = decodeIdToken(tok.id_token);
    if (claims.aud !== GOOGLE_CLIENT_ID) throw new Error('Token issued for another client');
    if (!/^(https:\/\/)?accounts\.google\.com$/.test(String(claims.iss || ''))) throw new Error('Unexpected issuer');
    if (!claims.exp || claims.exp * 1000 < Date.now()) throw new Error('Expired id_token');
    const emailAddr = String(claims.email || '').trim().toLowerCase();
    // An address Google hasn't verified proves nothing about the inbox.
    if (!isValidEmail(emailAddr) || claims.email_verified !== true) return googleBack(res, { google_error: 'unverified' }, clear);

    let user = await db.findUser(emailAddr);
    if (!user && st.mode === 'signin') return googleBack(res, { google_error: 'no_account' }, clear);
    let meta = null;
    if (!user) {
      user = await db.upsertUser(emailAddr, st.role);
      meta = st.meta;
    }
    user = await completeSignIn(user, meta);
    const token = await db.createSession(user.id);
    await db.logActivity(user.id, 'signin', { method: 'google' });
    return googleBack(res, { google: 'ok' }, { 'Set-Cookie': [sessionCookieHeader(token), googleStateCookie('', 0)] });
  } catch (e) {
    console.error('Google sign-in failed:', e.message);
    return googleBack(res, { google_error: 'failed' }, clear);
  }
}

async function handleLogout(req, res) {
  const token = getCookie(req, 'atrium_session');
  if (token) {
    const sess = await db.getSession(token);
    if (sess) adminGuard().lockAllFor(sess.userId);
    await db.deleteSession(token);
  }
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Set-Cookie': [clearCookieHeader(), adminGuard().clearCookieHeader()]
  });
  res.end(JSON.stringify({ ok: true }));
}

async function handleMe(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  // Add linked parents/students so the client can render the dashboard.
  const links = u.role === 'parent'
    ? await db.listLinkedStudents(u.id)
    : await db.listLinkedParents(u.id);
  json(res, 200, { user: userPublic(u), links: links.map(linkedPublic) });
}

// "m***@gmail.com": enough to recognise, not enough to contact.
function maskEmail(e) {
  const s = String(e || ''); const at = s.indexOf('@');
  if (at < 1) return '***';
  return s[0] + '***' + s.slice(at);
}

// The other side of a parent/student link. Until the link is approved, only
// a masked email is shown, so typing someone's code reveals nothing about
// them. Link codes are never shown for the other person.
function linkedPublic(row) {
  const p = userPublic(row);
  p.link_code = null;
  p.link_status = row.link_status || null;
  if (row.link_status !== 'active') {
    p.email = maskEmail(p.email);
    p.age = null; p.grade_level = null; p.country = null;
    p.school_name = null; p.school_district = null; p.state_code = null;
  }
  return p;
}

// Public site config. Anonymous-readable. Currently just exposes whether
// the Stripe paywall is live so the landing page can hide the pricing
// card and the upgrade modal when the kill switch is on.
async function handleGetConfig(req, res) {
  // ip_source: which header identified this visitor (should be cf-connecting-ip in production).
  json(res, 200, { paywall_active: stripeLib.isConfigured(), trial_days: stripeLib.trialDaysFor(null, 0), launch_offer_ends: new Date(stripeLib.LAUNCH_OFFER_ENDS).toISOString(), ip_source: ipSource(req), consent_notice_version: CONSENT_NOTICE_VERSION, google_auth: googleEnabled() });
}

async function handleUpdateProfile(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req);
  if (!body) return json(res, 400, { error: 'Bad payload.' });
  // A student's age is answered once, in the setup survey. Changing it later
  // must not be a way around the under-13 consent lock, so it can't be edited
  // here once set.
  if (typeof body.age === 'number' && u.role === 'student' && u.age != null && Math.floor(body.age) !== u.age) {
    return json(res, 400, { error: 'Your age is already set. Ask a parent or contact us to change it.' });
  }
  const updated = await db.updateUserProfile(u.id, {
    age: typeof body.age === 'number' ? body.age : null,
    country: typeof body.country === 'string' ? body.country : (typeof body.state === 'string' ? body.state : null),
    gradeLevel: typeof body.gradeLevel === 'number' ? body.gradeLevel : null,
  });
  json(res, 200, { user: userPublic(updated || u) });
}

// ---------- Rich profile (student + parent) ----------

const REMINDER_FREQUENCIES = new Set(['daily', 'weekdays', 'mwf', 'twr', 'weekly', 'biweekly']);
const REMINDER_CONTENTS = new Set(['generic', 'continuation', 'weak_topics']);
const RELATIONSHIPS = new Set(['parent', 'guardian', 'tutor', 'other']);

function sanitizeStudentProfile(body) {
  const f = {};
  if (typeof body.displayName === 'string') f.displayName = body.displayName.slice(0, 200);
  if (typeof body.schoolName === 'string') f.schoolName = body.schoolName.slice(0, 200);
  if (typeof body.gradeLevel === 'string') f.gradeLevel = body.gradeLevel.slice(0, 50);
  if (Array.isArray(body.subjects)) f.subjects = body.subjects.map(String).slice(0, 20);
  if (Array.isArray(body.studyPlanCourses)) f.studyPlanCourses = body.studyPlanCourses.map(String).slice(0, 20);
  if (typeof body.studyGoal === 'string') f.studyGoal = body.studyGoal.slice(0, 2000);
  if (typeof body.timezone === 'string') f.timezone = body.timezone.slice(0, 100);
  if (typeof body.reminderEnabled === 'boolean') f.reminderEnabled = body.reminderEnabled;
  if (typeof body.reminderFrequency === 'string' && REMINDER_FREQUENCIES.has(body.reminderFrequency)) f.reminderFrequency = body.reminderFrequency;
  if (typeof body.reminderTimeLocal === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(body.reminderTimeLocal)) f.reminderTimeLocal = body.reminderTimeLocal;
  if (typeof body.reminderContent === 'string' && REMINDER_CONTENTS.has(body.reminderContent)) f.reminderContent = body.reminderContent;
  return f;
}

function sanitizeParentProfile(body) {
  const f = {};
  if (typeof body.displayName === 'string') f.displayName = body.displayName.slice(0, 200);
  if (typeof body.relationship === 'string' && RELATIONSHIPS.has(body.relationship)) f.relationship = body.relationship;
  if (typeof body.timezone === 'string') f.timezone = body.timezone.slice(0, 100);
  if (typeof body.weeklyDigestEnabled === 'boolean') f.weeklyDigestEnabled = body.weeklyDigestEnabled;
  if (typeof body.weeklyDigestDay === 'number' && body.weeklyDigestDay >= 0 && body.weeklyDigestDay <= 6) f.weeklyDigestDay = body.weeklyDigestDay | 0;
  if (typeof body.weeklyDigestTimeLocal === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(body.weeklyDigestTimeLocal)) f.weeklyDigestTimeLocal = body.weeklyDigestTimeLocal;
  return f;
}

async function handleGetRichProfile(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const profile = u.role === 'parent'
    ? await db.getParentProfile(u.id)
    : await db.getStudentProfile(u.id);
  json(res, 200, {
    role: u.role,
    profile,
    user: {
      email: u.email,
      age: u.age == null ? null : Number(u.age),
      country: u.country || null,
      state_code: u.state_code || null,
      grade_level: u.grade_level == null ? null : Number(u.grade_level),
      school_name: u.school_name || null,
      school_district: u.school_district || null,
      is_private_school: !!u.is_private_school,
    },
  });
}

async function handleSaveRichProfile(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req);
  if (!body) return json(res, 400, { error: 'Bad payload.' });

  // Country edits live on the users table. Age is NOT editable here — it
  // controls consent_required and must stay at whatever was provided at
  // signup. Mistyped ages get fixed via support.
  //
  // gradeLevel is the new typed grade column on users (1..12). The legacy
  // student_profiles.grade_level text field stays in the row too via
  // upsertStudentProfile below, for backward compat, but the canonical
  // value the curriculum browser and home filter read from is
  // users.grade_level.
  const userUpdates = {};
  if (typeof body.country === 'string' && body.country.trim()) userUpdates.country = body.country.trim();
  if (typeof body.gradeLevel === 'number' && body.gradeLevel >= 1 && body.gradeLevel <= 12) {
    userUpdates.gradeLevel = Math.floor(body.gradeLevel);
  } else if (typeof body.gradeLevel === 'string' && body.gradeLevel) {
    const n = parseInt(body.gradeLevel, 10);
    if (Number.isInteger(n) && n >= 1 && n <= 12) userUpdates.gradeLevel = n;
  }
  if (typeof body.schoolName === 'string') {
    userUpdates.schoolName = body.schoolName.trim().slice(0, 200);
  }
  if (typeof body.schoolDistrict === 'string') {
    userUpdates.schoolDistrict = body.schoolDistrict.trim().slice(0, 200);
  }
  if (typeof body.isPrivateSchool === 'boolean') {
    userUpdates.isPrivateSchool = body.isPrivateSchool;
  }
  if (typeof body.stateCode === 'string' && /^[A-Za-z]{2}$/.test(body.stateCode)) {
    userUpdates.stateCode = body.stateCode.toUpperCase();
  }
  if (Object.keys(userUpdates).length) {
    await db.updateUserProfile(u.id, userUpdates);
  }

  // Under-13 students cannot turn their own reminders on without parent
  // authorisation; silently drop that flag if they try.
  if (u.role === 'student' && u.consent_required && body.reminderEnabled === true) {
    const sp = await db.getStudentProfile(u.id);
    if (!sp || !sp.parent_authorised_reminders) {
      body.reminderEnabled = false;
    }
  }
  const profile = u.role === 'parent'
    ? await db.upsertParentProfile(u.id, sanitizeParentProfile(body))
    : await db.upsertStudentProfile(u.id, sanitizeStudentProfile(body));
  const fresh = await db.getUser(u.id);
  json(res, 200, {
    role: u.role,
    profile,
    user: userPublic(fresh),
  });
}

// Self-serve account deletion. Three layers of validation on the
// server side mirror the three-stage prompt on the client so a
// malicious script can't bypass the dialog and delete the account
// with a single fetch:
//   1. Caller must acknowledge all four risk statements (boolean
//      flags in the body).
//   2. Caller must POST their email address — must exactly match the
//      signed-in user's email (case-insensitive, trimmed).
//   3. Caller must POST confirmation_phrase === "DELETE MY ACCOUNT"
//      (exact match, including capitals).
// Any failure returns 400 and the account is not touched.
async function handleDeleteAccount(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req);
  if (!body) return json(res, 400, { error: 'Bad payload.' });
  const ack = body.acknowledgements || {};
  const REQUIRED_ACKS = ['lose_progress', 'lose_activity', 'lose_links', 'irreversible'];
  for (const key of REQUIRED_ACKS) {
    if (ack[key] !== true) {
      return json(res, 400, { error: 'Please acknowledge every warning before continuing.' });
    }
  }
  const emailConfirm = String(body.email_confirmation || '').trim().toLowerCase();
  if (emailConfirm !== String(u.email || '').trim().toLowerCase()) {
    return json(res, 400, { error: 'The email you typed does not match the account email.' });
  }
  if (body.confirmation_phrase !== 'DELETE MY ACCOUNT') {
    return json(res, 400, { error: 'Type DELETE MY ACCOUNT exactly (capitals included) to confirm.' });
  }
  // Best-effort activity log BEFORE the row vanishes; useful if we
  // ever need to investigate complaints about wrongful deletion.
  try { await db.logActivity(u.id, 'account_deleted', { email: u.email }); } catch (_e) {}
  // If the paywall is live and this user has a Stripe subscription,
  // cancel it before tearing down the account so they don't keep
  // getting billed. Non-fatal if Stripe rejects (already cancelled,
  // unknown subscription, etc.) -- we still proceed with the local
  // delete because keeping a half-billed half-deleted account is
  // worse than a stuck subscription that gets flagged by the user.
  if (stripeLib.isConfigured() && u.stripe_subscription_id) {
    try { await stripeLib.cancelSubscriptionForUser(u); } catch (_e) {}
  }
  const ok = await db.deleteUserAccount(u.id);
  if (!ok) return json(res, 500, { error: 'Account not deleted. Try again or contact support.' });
  // Revoke the session cookie now that the user is gone.
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Set-Cookie': clearCookieHeader(),
  });
  res.end(JSON.stringify({ ok: true }));
}

// ---------- PhotoAtrium ----------

// Allow-list of subjects matches the DB CHECK constraint approximation.
const PHOTO_ALLOWED_SUBJECTS = new Set([
  'arithmetic', 'prealgebra', 'algebra', 'geometry', 'trigonometry',
  'precalculus', 'calculus', 'statistics', 'linear_algebra',
  'differential_equations', 'other',
]);

// Parse the structured Photomath-style response from Claude. The model is
// instructed to emit <problem>, <subject>, <answer>, <methods>, optionally
// <illustration> and <note>. We return them in a JSON shape the client can
// render directly.
function parsePhotoSolveResponse(text) {
  if (typeof text !== 'string') text = '';
  const grab = (tag) => {
    const m = text.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
    return m ? m[1].trim() : '';
  };
  const problem = grab('problem');
  const subject = (grab('subject') || 'other').toLowerCase().trim();
  const answer = grab('answer');
  const hint = grab('hint');
  const illustration = grab('illustration');
  const note = grab('note');

  // Methods can contain multiple <method> blocks each with <step> children.
  const methods = [];
  const methodsBlock = grab('methods');
  const methodRe = /<method\b([^>]*)>([\s\S]*?)<\/method>/gi;
  let mm;
  while ((mm = methodRe.exec(methodsBlock)) !== null) {
    const attrs = mm[1] || '';
    const nameMatch = attrs.match(/name=["']([^"']+)["']/i);
    const name = nameMatch ? nameMatch[1].trim() : 'Solution';
    const body = mm[2] || '';
    const steps = [];
    const stepRe = /<step\b([^>]*)>([\s\S]*?)<\/step>/gi;
    let sm;
    while ((sm = stepRe.exec(body)) !== null) {
      const stepAttrs = sm[1] || '';
      const nMatch = stepAttrs.match(/n=["']?(\d+)["']?/);
      const n = nMatch ? parseInt(nMatch[1], 10) : (steps.length + 1);
      const stepBody = sm[2] || '';
      const eqMatch = stepBody.match(/<eq\b[^>]*>([\s\S]*?)<\/eq>/i);
      const whyMatch = stepBody.match(/<why\b[^>]*>([\s\S]*?)<\/why>/i);
      const eq = (eqMatch ? eqMatch[1] : '').trim();
      const why = (whyMatch ? whyMatch[1] : '').trim();
      steps.push({ n, eq, why });
    }
    methods.push({ name, steps });
  }

  return {
    problem,
    subject: PHOTO_ALLOWED_SUBJECTS.has(subject) ? subject : 'other',
    answer,
    hint,
    methods,
    illustration,
    note,
  };
}

// POST /api/photo-atrium/solve
// Body: { imageBase64: 'data:image/jpeg;base64,...', imageMediaType?: 'image/jpeg' }
// Calls Claude vision, parses structured response, auto-saves to DB.
// Returns the parsed solve + DB row id.
async function handlePhotoSolve(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Sign in to use PhotoAtrium.' });
  if (consentBlocked(u)) return json(res, 403, { error: 'A parent needs to give consent before you can use this.' });
  if (ageMissing(u)) return json(res, 403, { error: AGE_FIRST, code: 'age_required' });
  if (!API_KEY) return json(res, 503, { error: 'Photo solve unavailable: server has no ANTHROPIC_API_KEY.' });
  { const blk = await proAiBlock(u); if (blk) return json(res, blk.status, { error: blk.error, code: blk.code }); }
  const body = await readJSON(req);
  if (!body || typeof body.imageBase64 !== 'string') {
    return json(res, 400, { error: 'imageBase64 required.' });
  }
  // The client sends a data URL: data:image/jpeg;base64,<payload>.
  // Strip the prefix and validate the media type.
  let media = 'image/jpeg';
  let b64 = body.imageBase64;
  const dataUrlMatch = b64.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/);
  if (dataUrlMatch) {
    media = dataUrlMatch[1] === 'image/jpg' ? 'image/jpeg' : dataUrlMatch[1];
    b64 = dataUrlMatch[2];
  } else if (typeof body.imageMediaType === 'string' && /^image\/(jpeg|png|webp)$/i.test(body.imageMediaType)) {
    media = body.imageMediaType.toLowerCase();
  }
  // Cap upload size at ~6MB raw base64 (~4.5MB binary) — well below
  // Anthropic's image limit. The client compresses to <200KB normally.
  if (b64.length > 6 * 1024 * 1024) {
    return json(res, 413, { error: 'Image too large. Compress and retry.' });
  }

  const thumbnail = typeof body.thumbnailDataUrl === 'string' && body.thumbnailDataUrl.length < 200000
    ? body.thumbnailDataUrl : null;

  if (!aiAllowance(req, res, u)) return;
  const model = 'claude-sonnet-4-5-20250929';
  let result;
  try {
    result = await callClaudeDirect({
      model,
      system: prompts.buildSystem('photo-solve'),
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: media, data: b64 } },
          { type: 'text', text: 'Solve this math problem using the structured format described in the system prompt.' },
        ],
      }],
      max_tokens: 4000,
      temperature: 0.3,
    });
  } catch (e) { console.warn("solver failed:", e.message);
    return json(res, 502, { error: 'Could not reach the math solver. Try again in a moment.' });
  }

  if (result.usage) {
    const cost = computeCost(model, result.usage);
    recordAiUsage({
      userId: u.id,
      userEmail: u.email,
      intent: 'photo-solve',
      model,
      inputTokens: result.usage.input_tokens || 0,
      outputTokens: result.usage.output_tokens || 0,
      cacheReadTokens: result.usage.cache_read_input_tokens || 0,
      cacheCreationTokens: result.usage.cache_creation_input_tokens || 0,
      costUsd: cost,
    }).catch(err => console.error('recordAiUsage failed:', err.message));
  }

  // Sanitise SVG / scripty content the same way lesson content is scrubbed.
  const safe = sanitizeLessonContent(result.text);
  const parsed = parsePhotoSolveResponse(safe);

  // Refuse to save a clearly-failed solve. Tell the client.
  if (!parsed.problem || parsed.problem === 'unreadable' || !parsed.methods.length) {
    return json(res, 200, {
      ok: false,
      reason: 'unreadable',
      message: 'I could not read this image clearly. Try again with better lighting, no glare, and the whole problem in the frame.',
      parsed,
    });
  }

  // Auto-save the solve (Photomath-style: every scan goes to history).
  const row = await db.savePhotoSolve(u.id, {
    thumbnailData: thumbnail,
    detectedProblem: parsed.problem,
    solutionContent: safe,
    subject: parsed.subject,
    model,
  });

  // Activity + points.
  await db.logActivity(u.id, 'photo_solve', { id: row.id, subject: parsed.subject });
  _awardPointsAsync(u.id, 10);

  json(res, 200, {
    ok: true,
    id: row.id,
    created_at: row.created_at,
    parsed,
    model,
  });
}

// POST /api/photo-atrium/re-solve
// Body: { problemText: '\\frac{x^2-9}{x-3} = ?' }
// Used when the user edits the auto-transcribed LaTeX and wants to re-solve
// the corrected version. Text-only, no vision tokens.
async function handlePhotoReSolve(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Sign in to use PhotoAtrium.' });
  if (consentBlocked(u)) return json(res, 403, { error: 'A parent needs to give consent before you can use this.' });
  if (ageMissing(u)) return json(res, 403, { error: AGE_FIRST, code: 'age_required' });
  if (!API_KEY) return json(res, 503, { error: 'Photo solve unavailable.' });
  { const blk = await proAiBlock(u); if (blk) return json(res, blk.status, { error: blk.error, code: blk.code }); }
  const body = await readJSON(req);
  if (!body || typeof body.problemText !== 'string' || !body.problemText.trim()) {
    return json(res, 400, { error: 'problemText required.' });
  }
  const text = body.problemText.trim().slice(0, 2000);
  if (!aiAllowance(req, res, u)) return;
  const model = 'claude-sonnet-4-5-20250929';
  let result;
  try {
    result = await callClaudeDirect({
      model,
      system: prompts.buildSystem('photo-solve'),
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: `The student typed this problem manually. Solve it using the structured format described in the system prompt. There is no image — treat the text below as the transcription.\n\nProblem:\n${text}` },
        ],
      }],
      max_tokens: 4000,
      temperature: 0.3,
    });
  } catch (e) { console.warn("solver failed:", e.message);
    return json(res, 502, { error: 'Solver unavailable. Try again.' });
  }
  if (result.usage) {
    const cost = computeCost(model, result.usage);
    recordAiUsage({
      userId: u.id, userEmail: u.email,
      intent: 'photo-resolve', model,
      inputTokens: result.usage.input_tokens || 0,
      outputTokens: result.usage.output_tokens || 0,
      cacheReadTokens: result.usage.cache_read_input_tokens || 0,
      cacheCreationTokens: result.usage.cache_creation_input_tokens || 0,
      costUsd: cost,
    }).catch(err => console.error('recordAiUsage failed:', err.message));
  }
  const safe = sanitizeLessonContent(result.text);
  const parsed = parsePhotoSolveResponse(safe);
  if (!parsed.problem || !parsed.methods.length) {
    return json(res, 200, { ok: false, reason: 'parse-failed', parsed });
  }
  const row = await db.savePhotoSolve(u.id, {
    thumbnailData: null, // text-only re-solve has no image
    detectedProblem: parsed.problem,
    solutionContent: safe,
    subject: parsed.subject,
    model,
  });
  await db.logActivity(u.id, 'photo_solve', { id: row.id, subject: parsed.subject, retyped: true });
  _awardPointsAsync(u.id, 10);
  json(res, 200, { ok: true, id: row.id, created_at: row.created_at, parsed, model });
}

// GET /api/photo-atrium/list
async function handlePhotoList(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Sign in.' });
  const url = new URL(req.url, 'http://localhost');
  const limit = url.searchParams.get('limit');
  const rows = await db.listPhotoSolves(u.id, limit);
  json(res, 200, { items: rows });
}

// GET /api/photo-atrium/:id  (full solution)
async function handlePhotoGet(req, res, id) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Sign in.' });
  if (!id) return json(res, 400, { error: 'id required.' });
  const row = await db.getPhotoSolve(u.id, id);
  if (!row) return json(res, 404, { error: 'Not found.' });
  const parsed = parsePhotoSolveResponse(row.solution_content || '');
  json(res, 200, { item: row, parsed });
}

// DELETE /api/photo-atrium/:id
async function handlePhotoDelete(req, res, id) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Sign in.' });
  if (!id) return json(res, 400, { error: 'id required.' });
  const ok = await db.deletePhotoSolve(u.id, id);
  if (!ok) return json(res, 404, { error: 'Not found.' });
  await db.logActivity(u.id, 'photo_delete', { id });
  json(res, 200, { ok: true });
}

async function handleSaveSurvey(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  if (u.role !== 'student') return json(res, 400, { error: 'Survey is for students.' });
  const body = await readJSON(req);
  if (!body) return json(res, 400, { error: 'Bad payload.' });
  const profile = await db.saveStudentSurvey(u.id, body);
  await db.logActivity(u.id, 'survey_completed', {});
  json(res, 200, { ok: true, profile });
}

async function handleSkipSurvey(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  if (u.role !== 'student') return json(res, 400, { error: 'Survey is for students.' });
  const profile = await db.markSurveySkipped(u.id);
  await db.logActivity(u.id, 'survey_skipped', {});
  json(res, 200, { ok: true, profile });
}

async function handleParentAuthoriseReminders(req, res, studentId) {
  if (!await requireLinkedStudent(req, res, studentId)) return;
  const body = await readJSON(req);
  const allow = body && body.allow === true;
  const profile = await db.setParentAuthorisedReminders(studentId, allow);
  if (!allow) {
    await db.upsertStudentProfile(studentId, { reminderEnabled: false });
  }
  json(res, 200, { profile });
}

async function handleCreateLink(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  // Each try can send an email, and codes must not be guessable by brute force.
  if (!rateLimitCheck('link:' + u.id, 10)) return json(res, 429, { error: 'Too many link attempts. Try again in an hour.' });
  const body = await readJSON(req);
  const code = body && typeof body.linkCode === 'string' ? body.linkCode.trim().slice(0, 16) : '';
  if (!code) return json(res, 400, { error: 'Link code required.' });
  const result = await db.createLinkFromCode(u.id, code);
  if (!result.ok) {
    const msg = result.reason === 'invalid-code' ? 'That code does not match any account.'
              : result.reason === 'self' ? 'You can’t link to yourself.'
              : result.reason === 'same-role' ? 'Both accounts have the same role. A link must be between a student and a parent.'
              : 'Could not create the link.';
    return json(res, 400, { error: msg });
  }
  await db.logActivity(u.id, 'link_invited', { linkId: result.link.id });
  // A parent linking an under-13 student: the next step is the parent's own
  // signed consent, not the child's approval.
  if (u.role === 'parent' && result.other && result.other.consent_required && !result.other.consent_granted_at) {
    return json(res, 200, {
      ok: true, link: result.link, pending: true, consentNeeded: true, studentId: result.other.id,
      message: 'Linked. Because this student is under 13, please review and sign the consent notice to unlock their account.',
    });
  }
  // Notify the other party so they can approve from their inbox / dashboard.
  // Best-effort: if email fails, the in-app pending list still works.
  if (result.other && result.other.email) {
    try {
      await email.sendLinkApprovalRequest(result.other.email, {
        inviterEmail: u.email,
        inviterRole: u.role,
        approverRole: result.other.role,
      });
    } catch (e) {
      console.warn('Link approval email failed:', e.message);
    }
  }
  json(res, 200, {
    ok: true,
    link: result.link,
    pending: result.link.status === 'pending',
    message: result.link.status === 'pending'
      ? `Invitation sent to ${maskEmail(result.other.email)}. The link goes live once they approve it.`
      : 'Link created.',
  });
}

async function handleApproveLink(req, res, linkId) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const result = await db.approveLink(linkId, u.id);
  if (!result.ok) {
    const msg = result.reason === 'not-found' ? 'Invitation not found.'
              : result.reason === 'rejected' ? 'This invitation was already rejected. Ask the other person to try again.'
              : result.reason === 'cannot-self-approve' ? 'The person who sent the invitation cannot also approve it. The other party needs to approve.'
              : result.reason === 'not-allowed' ? 'You can only approve invitations addressed to you.'
              : 'Could not approve the link.';
    return json(res, 400, { error: msg });
  }
  await db.logActivity(u.id, 'link_approved', { linkId });
  json(res, 200, { ok: true, link: result.link });
}

async function handleRejectLink(req, res, linkId) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const result = await db.rejectLink(linkId, u.id);
  if (!result.ok) return json(res, 400, { error: 'Invitation not found or already resolved.' });
  await db.logActivity(u.id, 'link_rejected', { linkId });
  json(res, 200, { ok: true });
}

async function handleListPendingLinks(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const rows = await db.listPendingLinksForUser(u.id);
  json(res, 200, { pending: rows });
}

async function handleDeleteLink(req, res, linkId) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const removed = await db.deleteLink(linkId, u.id);
  if (!removed) return json(res, 404, { error: 'Link not found.' });
  await db.logActivity(u.id, 'link_removed', { linkId });
  json(res, 200, { ok: true });
}

// ---------- Progress routes ----------
// The browser syncs only these keys through /api/progress. Everything else in
// the progress store is written by the server (billing ledger, shop, referral,
// learning path, placement tests) and must not be readable or writable from
// the client: a student could otherwise grant themselves shop items or read
// placement answers mid-test.
const CLIENT_PROGRESS_KEYS = new Set([
  'mathcourse_scores_v2', 'mathcourse_profile_v1', 'mathcourse_extra_sections_v1',
  'mathcourse_extra_cum_v1', 'atrium_theme_v1',
]);
async function handleGetAllProgress(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const all = (await db.getAllProgress(u.id)) || {};
  const progress = {};
  for (const k of Object.keys(all)) if (CLIENT_PROGRESS_KEYS.has(k)) progress[k] = all[k];
  json(res, 200, { progress });
}

async function handleSaveProgress(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req);
  if (!body || typeof body.key !== 'string') return json(res, 400, { error: 'Bad payload.' });
  if (!CLIENT_PROGRESS_KEYS.has(body.key)) return json(res, 403, { error: 'That key is managed by the server.' });
  await db.setProgress(u.id, body.key, body.data);
  json(res, 200, { ok: true });
}

// ---------- Activity & quiz-attempt routes ----------
async function handleLogQuizAttempt(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req);
  if (!body || typeof body.courseId !== 'string' || typeof body.bookId !== 'string'
    || typeof body.sectionIdx !== 'number' || typeof body.score !== 'number'
    || typeof body.total !== 'number' || typeof body.passed !== 'boolean') {
    return json(res, 400, { error: 'Bad payload.' });
  }
  // Sanitize the per-question answers array: drop unexpected keys, cap length
  // and string sizes so a malicious client can't bloat the DB row.
  let answers = [];
  if (Array.isArray(body.answers)) {
    answers = body.answers.slice(0, 100).map(a => ({
      q: typeof a.q === 'string' ? a.q.slice(0, 4000) : '',
      type: a.type === 'word' ? 'word' : 'regular',
      userAnswer: a.userAnswer == null ? null : String(a.userAnswer).slice(0, 2000),
      correctAnswer: a.correctAnswer == null ? '' : String(a.correctAnswer).slice(0, 2000),
      correct: !!a.correct,
      overridden: !!a.overridden,
      note: a.note ? String(a.note).slice(0, 500) : undefined,
    }));
  }
  // Points are worked out from today's earlier attempts before this one is
  // saved: one pass payout per section per day, a daily cap on attempts, and
  // a pass has to hold up on the answers themselves (see quiz-lib.js).
  let earlier = [];
  try { earlier = await db.listQuizAttempts(u.id, { limit: 200 }); } catch (e) { console.warn('listQuizAttempts failed:', e.message); }
  const award = quizLib.pointsForAttempt({ ...body, answers }, earlier, POINT_VALUES);
  const row = await db.logQuizAttempt(u.id, { ...body, answers });
  if (award.points) _awardPointsAsync(u.id, award.points);
  json(res, 200, { ok: true, attempt: row, points: award.points, pointsReason: award.kind });
}

// Whitelisted client-emitted activity kinds. Server-emitted kinds (signin,
// quiz_pass, etc.) are not accepted here.
const CLIENT_ACTIVITY_KINDS = new Set([
  'lesson_started', 'study_started', 'chat_topic_started',
  'quiz_started', 'quiz_question_answered', 'hint_used',
]);

async function handleLogClientActivity(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  if (!rateLimitCheck('act:' + u.id, 300)) return json(res, 429, { error: 'Too many events.' });
  const body = await readJSON(req);
  if (!body || typeof body.kind !== 'string' || !CLIENT_ACTIVITY_KINDS.has(body.kind)) {
    return json(res, 400, { error: 'Bad payload.' });
  }
  const meta = body.meta && typeof body.meta === 'object' ? body.meta : {};
  // Restrict meta to a small set of known keys so the DB doesn't fill up
  // with arbitrary nested JSON. Strings + numbers are cap-truncated; the
  // `correct` key is the only allowed boolean.
  const safeMeta = {};
  for (const k of ['courseId', 'bookId', 'sectionIdx', 'sectionTitle', 'sectionKind', 'topic', 'questionNumber', 'questionTotal', 'hintLevel']) {
    if (k in meta && (typeof meta[k] === 'string' || typeof meta[k] === 'number')) {
      const v = meta[k];
      safeMeta[k] = typeof v === 'string' ? v.slice(0, 200) : v;
    }
  }
  if (typeof meta.correct === 'boolean') safeMeta.correct = meta.correct;
  await db.logActivity(u.id, body.kind, safeMeta);
  // Gamification points (fire-and-forget).
  // Points for these come from the browser, so each kind earns points at
  // most 20 times a day (no farming the leaderboard with a script).
  const pointsOk = rateLimitCheck('pts:' + body.kind + ':' + u.id, 20, 24 * 3600 * 1000);
  if (body.kind === 'lesson_started') { if (pointsOk) _awardPointsAsync(u.id, POINT_VALUES.lesson_started); }
  else if (body.kind === 'hint_used') {
    if (pointsOk) _awardPointsAsync(u.id, POINT_VALUES.hint_used);
    if (safeMeta.courseId && safeMeta.bookId && safeMeta.sectionIdx != null) {
      db.incrementHintUsage(u.id, safeMeta.courseId, safeMeta.bookId, safeMeta.sectionIdx, safeMeta.sectionKind || 'section').catch(() => {});
    }
  }
  json(res, 200, { ok: true });
}

async function handleGetMyQuizAttempts(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const attempts = await db.listQuizAttempts(u.id);
  json(res, 200, { attempts });
}

async function handleGetMyActivity(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  let limit;
  try { limit = parseInt(new URL(req.url, 'http://localhost').searchParams.get('limit'), 10); } catch (_) {}
  // listActivity clamps to 500; default stays 50 when no valid limit is given.
  const activity = await db.listActivity(u.id, limit ? { limit } : {});
  json(res, 200, { activity });
}

async function handleGetMyWeakSections(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const sections = await db.listWeakSections(u.id);
  json(res, 200, { sections });
}

// Spaced-repetition: pick a few past-failed sections that are "due" for
// review. Simple algorithm — a failed attempt becomes due 24 hours later
// and stays due until the student passes that section again. Returns at
// most 3 entries so the home-page widget stays calm.
async function handleGetReviewQueue(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const attempts = await db.listQuizAttempts(u.id, { limit: 300 });

  // Walk recent → older. For each (course, book, section) note the most
  // recent attempt and whether it was a fail. If the most recent attempt
  // is a fail and is at least 24h old, queue it.
  const seen = new Map();
  for (const a of attempts) {
    const k = `${a.course_id}|${a.book_id}|${a.section_idx}|${a.section_kind}`;
    if (seen.has(k)) continue;
    seen.set(k, a);
  }
  const now = Date.now();
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const FOURTEEN_DAYS = 14 * ONE_DAY;
  const due = [];
  for (const [, a] of seen) {
    if (a.passed) continue;
    const last = new Date(a.completed_at).getTime();
    const age = now - last;
    if (age < ONE_DAY) continue; // too recent — let it cool
    if (age > FOURTEEN_DAYS) continue; // too stale — already forgotten, focus elsewhere
    due.push({
      course_id: a.course_id,
      book_id: a.book_id,
      section_idx: a.section_idx,
      section_kind: a.section_kind,
      last_attempted_at: a.completed_at,
      last_score: a.score,
      last_total: a.total,
    });
  }
  // Sort newest-failed first so the widget shows what's freshest in their mind.
  due.sort((a, b) => new Date(b.last_attempted_at) - new Date(a.last_attempted_at));
  json(res, 200, { items: due.slice(0, 3) });
}

// ---------- Student insights + adaptive difficulty ----------

async function handleGetStudentInsights(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const insights = await db.getStudentInsights(u.id);
  json(res, 200, { insights });
}

async function handleGetSectionMastery(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const url = new URL(req.url, 'http://localhost');
  const courseId = url.searchParams.get('course_id') || null;
  let rows;
  if (courseId) {
    rows = await db.listSectionMastery(u.id, courseId);
  } else {
    rows = await db.listSectionMastery(u.id);
  }
  json(res, 200, rows);
}

async function handleGetAdaptiveDifficulty(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const url = new URL(req.url, 'http://localhost');
  const courseId = url.searchParams.get('course_id');
  const bookId = url.searchParams.get('book_id');
  const sectionIdx = url.searchParams.get('section_idx');
  if (!courseId || !bookId || sectionIdx == null) {
    return json(res, 400, { error: 'course_id, book_id, and section_idx are required.' });
  }
  const recommendation = await db.getAdaptiveDifficulty(u.id, courseId, bookId, Number(sectionIdx));
  json(res, 200, { recommendation });
}

// ---------- Behavior tracking ----------

async function handleBehaviorEvents(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  if (!rateLimitCheck('beh:' + u.id, 240)) return json(res, 429, { error: 'Too many events.' });
  const body = (await readJSON(req)) || {};
  const session_id = typeof body.session_id === 'string' ? body.session_id.slice(0, 64) : '';
  const events = Array.isArray(body.events) ? body.events.slice(0, 100) : null;
  if (!session_id || !Array.isArray(events) || !events.length) {
    return json(res, 400, { error: 'session_id and events[] required.' });
  }
  // Validate event types
  const VALID_TYPES = new Set([
    'session_start', 'session_end',
    'lesson_open', 'lesson_close', 'lesson_step_view', 'lesson_regenerate',
    'quiz_start', 'quiz_answer', 'quiz_submit', 'answer_changed',
    'hint_request', 'chat_message', 'study_with_max',
    'section_visit', 'course_visit',
    'tab_blur', 'tab_focus',
  ]);
  const filtered = events.filter(e => e && typeof e === 'object' && VALID_TYPES.has(e.event_type) && JSON.stringify(e).length < 2000);
  if (!filtered.length) return json(res, 200, { accepted: 0 });

  await db.insertBehaviorEvents(u.id, session_id, filtered);

  // Fire-and-forget: analyze session for behavioral signals
  db.analyzeBehaviorSession(u.id, session_id).catch(() => {});

  json(res, 200, { accepted: filtered.length });
}

async function handleBehaviorSummary(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const summary = await db.getBehaviorSummary(u.id);
  json(res, 200, summary);
}

// ---------- Parent dashboard ----------
function isParentOnly(u) {
  return u && u.role === 'parent';
}

async function handleListLinkedStudents(req, res) {
  const u = await currentUser(req);
  if (!u || !isParentOnly(u)) return json(res, 403, { error: 'Parent accounts only.' });
  const students = await db.listLinkedStudents(u.id);
  json(res, 200, { students: students.map(s => ({ ...userPublic(s), link_status: s.link_status, linked_at: s.linked_at })) });
}

// ---------- COPPA: parental consent, parent data rights ----------

// Bump when the consent notice text (index.html #consentNotice) changes in
// substance; each signed record stores the version the parent agreed to.
const CONSENT_NOTICE_VERSION = '2026-11-25';

// An under-13 account with no signed parental consent yet. Such accounts
// can't use anything that sends data to a third party (Max, Snap & Solve).
function consentBlocked(u) {
  return !!(u && u.role === 'student' && u.consent_required && !u.consent_granted_at);
}
// A student who hasn't answered the age question yet (it's the first step of
// the setup survey right after sign-up). Until then we can't know whether a
// parent must consent, so the same features stay off.
function ageMissing(u) {
  return !!(u && u.role === 'student' && (u.age == null) && !isOwnerEmail(u.email));
}
const AGE_FIRST = 'Tell us your age first (it\'s the first question after sign-up).';

async function handleParentConsent(req, res) {
  const u = await currentUser(req);
  if (!u || !isParentOnly(u)) return json(res, 403, { error: 'Parent accounts only.' });
  const body = await readJSON(req) || {};
  const signerName = typeof body.signerName === 'string' ? body.signerName.trim() : '';
  if (!body.studentId || typeof body.studentId !== 'string') return json(res, 400, { error: 'Missing student.' });
  if (body.agree !== true) return json(res, 400, { error: 'Please tick the box to confirm you agree.' });
  if (signerName.length < 2) return json(res, 400, { error: 'Type your full name to sign.' });
  if (body.noticeVersion !== CONSENT_NOTICE_VERSION) {
    return json(res, 409, { error: 'The consent notice was updated. Reload the page and review it again.' });
  }
  const student = await db.getUser(body.studentId);
  if (!student || !student.consent_required) return json(res, 400, { error: 'This student does not need parental consent.' });
  const r = await db.recordParentalConsent(u.id, student.id, {
    signerName, noticeVersion: CONSENT_NOTICE_VERSION,
    ip: ipOf(req), userAgent: String(req.headers['user-agent'] || ''),
  });
  if (!r.ok) return json(res, 403, { error: 'Link this student to your account first (enter their link code).' });
  if (r.awaitingChild) {
    await db.logActivity(u.id, 'parental_consent_signed_awaiting_child', { studentId: student.id });
    return json(res, 200, { ok: true, awaitingChild: true,
      message: 'Consent signed. To finish, your child confirms you on their screen: they sign in and choose "Yes, that\'s my parent". Their account unlocks right then.' });
  }
  await db.logActivity(student.id, 'parental_consent_granted', {});
  await db.logActivity(u.id, 'parental_consent_granted', { studentId: student.id });
  json(res, 200, { ok: true, student: userPublic(r.student) });
}

async function handleParentRevokeConsent(req, res, studentId) {
  const u = await currentUser(req);
  if (!u || !isParentOnly(u)) return json(res, 403, { error: 'Parent accounts only.' });
  const body = await readJSON(req) || {};
  if (body.confirm !== 'DELETE') return json(res, 400, { error: 'Type DELETE to confirm.' });
  const r = await db.revokeParentalConsent(u.id, studentId);
  if (!r.ok) return json(res, 403, { error: 'Only the linked parent of an under-13 student can do this.' });
  await db.logActivity(u.id, 'parental_consent_revoked', {});
  json(res, 200, { ok: true });
}

function sendExport(res, data, filename) {
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data, null, 2));
}

async function handleParentExport(req, res, studentId) {
  if (!await requireLinkedStudent(req, res, studentId)) return;
  const student = await db.getUser(studentId);
  if (!student || !student.consent_required) {
    return json(res, 403, { error: 'Parents can download data for students under 13. Older students can download their own from their profile.' });
  }
  const data = await db.exportUserData(studentId);
  if (!data) return json(res, 404, { error: 'Student not found.' });
  sendExport(res, data, 'atrium-student-data.json');
}

async function handleMyExport(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  sendExport(res, await db.exportUserData(u.id), 'atrium-my-data.json');
}

async function requireLinkedStudent(req, res, studentId) {
  const u = await currentUser(req);
  if (!u || !isParentOnly(u)) { json(res, 403, { error: 'Parent accounts only.' }); return null; }
  const ok = await db.isParentOfStudent(u.id, studentId);
  if (!ok) { json(res, 403, { error: 'Not authorised for this student.' }); return null; }
  return u;
}

async function handleStudentActivity(req, res, studentId) {
  if (!await requireLinkedStudent(req, res, studentId)) return;
  const activity = await db.listActivity(studentId);
  json(res, 200, { activity });
}

async function handleStudentQuizAttempts(req, res, studentId) {
  if (!await requireLinkedStudent(req, res, studentId)) return;
  const attempts = await db.listQuizAttempts(studentId);
  json(res, 200, { attempts });
}

async function handleStudentWeakSections(req, res, studentId) {
  if (!await requireLinkedStudent(req, res, studentId)) return;
  const sections = await db.listWeakSections(studentId);
  json(res, 200, { sections });
}

async function handleStudentProgress(req, res, studentId) {
  if (!await requireLinkedStudent(req, res, studentId)) return;
  // Only the learning-progress keys; billing, referral and other internal
  // records stay private to the student's account.
  const all = (await db.getAllProgress(studentId)) || {};
  const progress = {};
  for (const k of Object.keys(all)) if (CLIENT_PROGRESS_KEYS.has(k)) progress[k] = all[k];
  json(res, 200, { progress });
}

async function handleStudentProfile(req, res, studentId) {
  if (!await requireLinkedStudent(req, res, studentId)) return;
  const profile = await db.getStudentProfile(studentId);
  const user = await db.getUser(studentId);
  json(res, 200, { profile, user: userPublic(user) });
}

async function handleStudentStudyPlan(req, res, studentId) {
  if (!await requireLinkedStudent(req, res, studentId)) return;
  const plan = await db.getStudyPlan(studentId);
  json(res, 200, { plan });
}

// ---------- Goal-based study plan ----------

async function handleGetStudyPlan(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const plan = await db.getStudyPlan(u.id);
  json(res, 200, { plan });
}

async function handleDeleteStudyPlan(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  await db.deleteStudyPlan(u.id);
  json(res, 200, { ok: true });
}

async function handleCreateStudyPlan(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  { const blk = await proAiBlock(u); if (blk) return json(res, blk.status, { error: blk.error, code: blk.code }); }
  const body = await readJSON(req);
  if (!body || typeof body.goalText !== 'string' || !body.targetDate || !Array.isArray(body.sections)) {
    return json(res, 400, { error: 'Bad payload.' });
  }
  const today = new Date().toISOString().slice(0, 10);
  const userMsg = `Student name: ${body.studentName || '(unknown)'}
Goal: ${body.goalText.slice(0, 500)}
Today's date: ${today}
Target date: ${body.targetDate}
Course: ${body.courseTitle || body.courseId || '(unknown)'}

All sections in this course (in order):
${body.sections.map(s => `- bookId=${s.bookId}, sectionIdx=${s.sectionIdx}, title="${s.sectionTitle}"`).join('\n')}

Sections the student has already passed:
${(body.passedSections || []).map(s => `- bookId=${s.bookId}, sectionIdx=${s.sectionIdx}`).join('\n') || '(none)'}

Output the JSON plan now, following the schema in the system prompt exactly.`;

  if (!aiAllowance(req, res, u)) return;
  let planJson;
  try {
    const system = prompts.buildSystem('study_plan');
    const result = await callClaudeDirect({
      model: 'claude-sonnet-4-5-20250929',
      system,
      messages: [{ role: 'user', content: userMsg }],
      max_tokens: 4000,
      temperature: 0.3,
    });
    // Be lenient about extra wrapping.
    const m = result.text.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('No JSON object found in AI response.');
    planJson = JSON.parse(m[0]);
    if (result.usage) {
      const cost = computeCost('claude-sonnet-4-5-20250929', result.usage);
      recordAiUsage({
        userId: u.id, userEmail: u.email,
        intent: 'study_plan', model: 'claude-sonnet-4-5-20250929',
        inputTokens: result.usage.input_tokens || 0,
        outputTokens: result.usage.output_tokens || 0,
        cacheReadTokens: result.usage.cache_read_input_tokens || 0,
        cacheCreationTokens: result.usage.cache_creation_input_tokens || 0,
        costUsd: cost,
      }).catch(err => console.error('recordAiUsage failed:', err.message));
    }
  } catch (e) {
    console.error('study plan generation failed:', e.message);
    return json(res, 502, { error: 'Could not generate a plan. Try again.' });
  }
  const saved = await db.upsertStudyPlan(u.id, {
    goalText: body.goalText,
    targetDate: body.targetDate,
    courseId: body.courseId || null,
    planJson,
  });
  await db.logActivity(u.id, 'study_plan_created', { courseId: body.courseId || null });
  json(res, 200, { plan: saved });
}

// ---------- Cached lessons ----------

// Server-side direct Claude call (used by the lesson endpoint and any
// other internal generators). Single-shot, non-streaming, returns the
// joined text content plus the model that produced it.
function callClaudeDirect(payload) {
  return new Promise((resolve, reject) => {
    if (!API_KEY) return reject(new Error('Server has no ANTHROPIC_API_KEY.'));
    const body = JSON.stringify(payload);
    const req = https.request({
      method: 'POST',
      hostname: 'api.anthropic.com',
      path: '/v1/messages',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': API_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Length': Buffer.byteLength(body),
      },
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`Anthropic ${res.statusCode}: ${data.slice(0, 300)}`));
        }
        try {
          const parsed = JSON.parse(data);
          const text = (parsed.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
          resolve({ text, usage: parsed.usage || null });
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// Conservative SVG sanitizer: strip script tags, on* event handlers,
// javascript: URLs, and external href / src references. Operates on text;
// never trusts the LLM. Returns the sanitized text. Designed to be safe
// rather than feature-complete — anything weird gets dropped.
function sanitizeLessonContent(content) {
  if (typeof content !== 'string') return '';
  let out = content;
  // Remove <script>...</script> blocks entirely.
  out = out.replace(/<script[\s\S]*?<\/script>/gi, '');
  // Strip on* event handlers like onclick="..." or onmouseover='...'.
  // (Also after "/" or a quote: <img/src=x/onerror=...> has no space.)
  out = out.replace(/([\s/"'])on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '$1');
  // Strip javascript:, data:text/html, and any href / src that starts with
  // those schemes inside <svg> blocks.
  out = out.replace(/(?:href|xlink:href|src)\s*=\s*(?:"javascript:[^"]*"|'javascript:[^']*'|"data:text\/html[^"]*"|'data:text\/html[^']*')/gi, '');
  // Strip <foreignObject> — can host arbitrary HTML inside SVG.
  out = out.replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '');
  // Strip <iframe>, <object>, <embed>.
  out = out.replace(/<(iframe|object|embed)[\s\S]*?<\/\1>/gi, '');
  out = out.replace(/<(iframe|object|embed)[^>]*\/?>/gi, '');
  out = sanitizeLessonMath(out);
  out = sanitizeLessonSvg(out);
  return out;
}

// Clean up known-bad SVG patterns from Max-generated diagrams. The model has
// shipped lessons where it duplicates labels ("side = √49 = 7" followed by a
// stand-alone "7") and draws stray <line> elements across text. These render
// as orphan numbers and apparent strikethroughs. We can't ask the cache to
// regenerate every old lesson, so we scrub on serve.
function sanitizeLessonSvg(content) {
  if (typeof content !== 'string' || content.indexOf('<svg') === -1) return content;
  return content.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, (svg) => {
    let body = svg;

    // 1) De-dup labels. Two cases:
    //    (a) literal duplicate: the same trimmed text appears twice → keep the
    //        first, drop the rest.
    //    (b) short-answer echo: a <text> whose entire content is a short
    //        token (e.g. "7", "4", "= 7") and that token already appears as
    //        the tail of a longer label (e.g. "side = √49 = 7"). Max often
    //        emits the final answer twice — once at the end of the equation
    //        and once on its own line beneath. Drop the standalone echo.
    //    We do (a) first by collecting unique labels, then (b) by looking
    //    for short labels whose content is contained in any longer label.
    const labels = []; // {text, full match}
    body.replace(/<text\b[^>]*>([\s\S]*?)<\/text>/gi, (m, inner) => {
      labels.push((inner || '').replace(/\s+/g, ' ').trim());
      return m;
    });
    const seen = new Set();
    const isShortEcho = (norm) => {
      if (!norm || norm.length > 6) return false;
      // Must be purely numeric (digits + optional unit suffix). Single letters
      // like "x" or "y" are axis labels — never strip those.
      const stripped = norm.replace(/^[=\s]+/, '').trim();
      if (!/^-?\d+(?:\.\d+)?(?:°|π)?$/.test(stripped)) return false;
      // Only drop when the SAME number appears as the final answer of a
      // longer label, i.e. preceded by "= " near the end. This avoids
      // false positives like "5" being a coordinate when another label
      // happens to contain "5" mid-expression.
      const tailPat = new RegExp('=\\s*' + stripped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$');
      return labels.some(other => other !== norm && other.length > norm.length && tailPat.test(other));
    };
    body = body.replace(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi, (m, attrs, inner) => {
      const norm = inner.replace(/\s+/g, ' ').trim();
      if (!norm) return m;
      if (seen.has(norm)) return '';      // literal duplicate
      if (isShortEcho(norm)) return '';   // standalone "answer" echo
      seen.add(norm);
      return m;
    });

    // 2) Drop strikethrough <line> elements — short horizontal lines that
    //    sit at the same y as a <text>. Two guards to avoid killing axes:
    //    (a) line span must be SHORT relative to the viewBox width (axes
    //        typically span the full canvas; strikethroughs are local).
    //    (b) line y must fall within ±6 of a <text>'s y.
    const textYs = [];
    body.replace(/<text\b[^>]*\by\s*=\s*["']?(-?\d+(?:\.\d+)?)["']?/gi, (_m, y) => {
      textYs.push(parseFloat(y));
      return _m;
    });
    const vbMatch = /viewBox\s*=\s*["']\s*-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+(\d+(?:\.\d+)?)\s+\d+(?:\.\d+)?\s*["']/i.exec(body);
    const vbWidth = vbMatch ? parseFloat(vbMatch[1]) : 0;
    if (textYs.length) {
      body = body.replace(/<line\b[^>]*\/?>/gi, (line) => {
        const y1m = /\by1\s*=\s*["']?(-?\d+(?:\.\d+)?)["']?/.exec(line);
        const y2m = /\by2\s*=\s*["']?(-?\d+(?:\.\d+)?)["']?/.exec(line);
        const x1m = /\bx1\s*=\s*["']?(-?\d+(?:\.\d+)?)["']?/.exec(line);
        const x2m = /\bx2\s*=\s*["']?(-?\d+(?:\.\d+)?)["']?/.exec(line);
        if (!y1m || !y2m || !x1m || !x2m) return line;
        const y1 = parseFloat(y1m[1]);
        const y2 = parseFloat(y2m[1]);
        if (Math.abs(y1 - y2) > 1.5) return line;  // not horizontal — keep
        const ymid = (y1 + y2) / 2;
        if (!textYs.some(ty => Math.abs(ty - ymid) <= 6)) return line;
        // Width guard: only drop if line spans less than 60% of viewBox width
        // (real strikethroughs hug their label). If we don't know the viewBox
        // width, be conservative and keep the line.
        if (vbWidth <= 0) return line;
        const span = Math.abs(parseFloat(x2m[1]) - parseFloat(x1m[1]));
        return (span / vbWidth) < 0.6 ? '' : line;
      });
    }

    return body;
  });
}

// Scrub common LaTeX patterns that render badly in our in-house fallback.
// Runs on every lesson before save AND on every cached lesson before serve.
function sanitizeLessonMath(content) {
  if (typeof content !== 'string') return '';
  let out = content;
  // 1. Strip \\ (hard line break) from INSIDE inline math \(...\) — but
  //    ONLY when the inline math doesn't contain a \begin{...}\end{...}
  //    block. Matrices use \\ as a legitimate row separator. Display math
  //    \[...\] always keeps \\ since it's allowed to span multiple lines.
  out = out.replace(/\\\(([\s\S]*?)\\\)/g, (m, inner) => {
    if (/\\begin\{[a-zA-Z*]+\}/.test(inner)) return m; // contains a matrix / env — leave intact
    const cleaned = inner.replace(/\\\\\s*/g, ' ').replace(/\s+/g, ' ');
    return `\\(${cleaned}\\)`;
  });
  // 2. Convert $...$ → \(...\) (legacy LaTeX delimiter the renderer no
  //    longer recognises). Only when the inside looks like math AND
  //    doesn't span a JS string boundary (false-positive guard).
  out = out.replace(/\$([^$\n]{1,200}?)\$/g, (m, inner) => {
    if (/["']\s*[,:}]|[,:{]\s*["']/.test(inner)) return m;  // skip currency-vs-currency spans
    if (/\\[a-zA-Z]+|\^[\w{]|_\{/.test(inner)) return `\\(${inner}\\)`;
    return m;
  });
  // 3. Trim stray dollar signs that occasionally appear right after a
  //    converted block.
  out = out.replace(/\\\(([^)]*)\\\)\s*\$/g, '\\($1\\)');
  return out;
}

async function generateLesson({ courseTitle, bookTitle, sectionTitle, sectionKind, sampleQuestions, studentName, curriculumLesson, forUser, triggeredBy }) {
  const seedLines = (sampleQuestions || []).slice(0, 6)
    .map((q, i) => `${i + 1}. (${q.type || 'regular'}) ${q.q} → ${q.answer}`)
    .join('\n');
  // Curriculum-driven sections include a learning_objective, key
  // vocabulary, common misconceptions, and a real-world hook from the
  // master scope and sequence. Inject that so the AI lesson is
  // calibrated to the curriculum rather than guessing from the title.
  let curriculumBlock = '';
  if (curriculumLesson) {
    const parts = [];
    if (curriculumLesson.learning_objective) parts.push(`Learning objective: ${curriculumLesson.learning_objective}`);
    if (curriculumLesson.key_concepts) parts.push(`Key concepts: ${curriculumLesson.key_concepts}`);
    if (curriculumLesson.prerequisites) parts.push(`Prerequisites: ${curriculumLesson.prerequisites}`);
    if (curriculumLesson.key_vocabulary) parts.push(`Key vocabulary: ${curriculumLesson.key_vocabulary}`);
    if (curriculumLesson.common_misconceptions) parts.push(`Common misconceptions to address: ${curriculumLesson.common_misconceptions}`);
    if (curriculumLesson.real_world_hook) parts.push(`Real-world hook (use in The simple idea): ${curriculumLesson.real_world_hook}`);
    if (curriculumLesson.ccss_code) parts.push(`Standards: ${curriculumLesson.ccss_code}`);
    if (parts.length) {
      curriculumBlock = '\n\nCurriculum context for this lesson (use it):\n' + parts.join('\n') + '\n';
    }
  }
  const userMsg = `Course: ${courseTitle || 'Unknown course'}
Topic / chapter: ${bookTitle || 'Unknown chapter'}
Section title: ${sectionTitle || 'Unknown section'}
Section kind: ${sectionKind || 'section'}
${studentName ? `Student name: ${studentName}` : ''}${curriculumBlock}
Sample seed questions for this section (use to calibrate difficulty + style of your examples):
${seedLines || '(no seed questions available — use your judgement based on the section title)'}

Write the lesson now, following the headings and rules in the system prompt exactly.`;

  const model = 'claude-sonnet-4-5-20250929';
  const system = prompts.buildSystem('lesson');
  const result = await callClaudeDirect({
    model,
    system,
    messages: [{ role: 'user', content: userMsg }],
    // Bumped from 1500 -> 3000 so the slowest-student-friendly version
    // of the lesson (600-900 words + two worked examples + watch-out
    // callouts + a visual) actually fits in the response. Sonnet
    // pricing makes the extra tokens negligible per lesson.
    max_tokens: 3000,
    temperature: 0.5,
  });

  // Record usage for the operator's Token Cost dashboard.
  if (result.usage) {
    const usage = result.usage;
    const cost = computeCost(model, usage);
    recordAiUsage({
      userId: forUser ? forUser.id : null,
      triggeredBy: triggeredBy ? triggeredBy.id : null,
      userEmail: forUser ? forUser.email : '(lesson-prebuild)',
      intent: 'lesson',
      model,
      inputTokens: usage.input_tokens || 0,
      outputTokens: usage.output_tokens || 0,
      cacheReadTokens: usage.cache_read_input_tokens || 0,
      cacheCreationTokens: usage.cache_creation_input_tokens || 0,
      costUsd: cost,
    }).catch(err => console.error('recordAiUsage failed:', err.message));
  }

  return { content: result.text, model };
}

async function handleGetLesson(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req);
  if (!body || typeof body.courseId !== 'string' || typeof body.bookId !== 'string'
    || typeof body.sectionIdx !== 'number') {
    return json(res, 400, { error: 'Bad payload.' });
  }
  const sectionKind = body.sectionKind || 'section';
  const forceRegenerate = body.regenerate === true;

  if (!forceRegenerate) {
    const cached = await db.getCachedLesson(body.courseId, body.bookId, body.sectionIdx, sectionKind);
    if (cached) {
      // Re-sanitise on serve so older cached lessons that were saved before
      // the sanitiser knew about \\ inside \(…\) and stray $…$ delimiters
      // get fixed transparently without needing a full regeneration.
      const cleaned = sanitizeLessonContent(cached.content || '');
      return json(res, 200, { content: cleaned, model: cached.model, cached: true });
    }
  }

  // Lessons are cached and shown to every student, so what goes into the
  // prompt comes from the server's own course data, never from the request:
  // otherwise one student could save a lesson written to their own spec
  // for everyone. A section the server doesn't know (a student's own
  // AI-generated extra section) is generated for them but not shared.
  const job = await findLessonJob(body.courseId, body.bookId, body.sectionIdx, sectionKind);
  // Only admins can replace a shared lesson; a student's "regenerate" is theirs alone.
  const shareable = !!job && (!forceRegenerate || isOwner(u));
  if (!aiAllowance(req, res, u)) return;
  if (consentBlocked(u) || ageMissing(u)) return json(res, 403, { error: 'This account can\'t use AI features yet.' });
  // A shared lesson is written once for everyone. A lesson just for this
  // student (a "regenerate", or a section the server doesn't know) is a Pro
  // AI feature and counts toward their monthly AI allowance.
  // Writing a lesson uses the AI, so only paying subscribers (or the owner)
  // can cause one to be written. Lessons already written are free to read.
  {
    const blk = await proAiBlock(u, 0.06);
    if (blk) return json(res, blk.status, { error: blk.status === 402 ? 'The step-by-step lesson for this section is part of Pro.' : blk.error, code: blk.code });
  }

  let result;
  try {
    result = await generateLesson(job ? {
      courseTitle: job.courseTitle,
      bookTitle: job.bookTitle,
      sectionTitle: job.sectionTitle,
      sectionKind,
      sampleQuestions: job.sampleQuestions,
      curriculumLesson: job.curriculumLesson || null,
      triggeredBy: u,
    } : {
      courseTitle: String(body.courseTitle || '').slice(0, 200),
      bookTitle: String(body.bookTitle || '').slice(0, 200),
      sectionTitle: String(body.sectionTitle || '').slice(0, 300),
      sectionKind,
      sampleQuestions: Array.isArray(body.sampleQuestions)
        ? body.sampleQuestions.slice(0, 6).filter(q => q && typeof q === 'object')
          .map(q => ({ q: String(q.q || '').slice(0, 500), answer: String(q.answer || '').slice(0, 200) }))
        : [],
      curriculumLesson: null,
      forUser: shareable ? null : u,
    });
  } catch (e) {
    console.error('lesson generation failed:', e.message);
    return json(res, 502, { error: 'Lesson generation failed. Try again in a moment.' });
  }

  const safeContent = sanitizeLessonContent(result.content);
  if (shareable) await db.saveCachedLesson(body.courseId, body.bookId, body.sectionIdx, sectionKind, safeContent, result.model);
  json(res, 200, { content: safeContent, model: result.model, cached: false });
}

// The server's own description of a lesson (titles, sample questions,
// curriculum metadata), or null if it isn't a section the server knows.
async function findLessonJob(courseId, bookId, sectionIdx, sectionKind) {
  const opts = { onlyCourse: courseId, onlyBook: bookId, onlySection: sectionIdx, onlySectionKind: sectionKind };
  try {
    const jobs = courseId.startsWith('curr:')
      ? await buildCurriculumJobList(opts)
      : buildJobList(loadCourses(), opts);
    return jobs.find(j => j.bookId === bookId && j.sectionIdx === sectionIdx && j.sectionKind === sectionKind) || null;
  } catch (e) {
    console.warn('findLessonJob failed:', e.message);
    return null;
  }
}

async function handleClearLesson(req, res) {
  // Clearing deletes the shared lesson for every student: admins only.
  const u = await requireAdmin(req, res); if (!u) return;
  const body = await readJSON(req);
  if (!body || typeof body.courseId !== 'string' || typeof body.bookId !== 'string'
    || typeof body.sectionIdx !== 'number') {
    return json(res, 400, { error: 'Bad payload.' });
  }
  await db.clearCachedLesson(body.courseId, body.bookId, body.sectionIdx, body.sectionKind || 'section');
  json(res, 200, { ok: true });
}

// ---------- Admin endpoints (owner account only; see admin-guard.js) ----------

let _adminGuard = null;
function adminGuard() {
  if (!_adminGuard) {
    _adminGuard = adminGuardLib.createGuard({
      secureCookies: SECURE_COOKIES,
      pool: db.backend === 'postgres' ? db._pool : null,
    });
  }
  return _adminGuard;
}
function adminAuditMeta(req, u, action) {
  return { userId: u ? u.id : null, email: u ? u.email : null, ip: ipOf(req),
    userAgent: req.headers['user-agent'] || '', action: action || `${req.method} ${req.url.split('?')[0]}` };
}

// Signed-in owner, well-formed same-site request, within rate limits. Does
// not check the step-up unlock (the unlock endpoints themselves use this).
// Anyone else gets a 404, so the admin API doesn't advertise itself.
async function requireOwnerSession(req, res) {
  const g = adminGuard();
  const u = await currentUser(req);
  if (!g.requestShapeOk(req)) {
    g.audit({ ...adminAuditMeta(req, u), outcome: 'denied', detail: 'missing admin header or cross-site origin' });
    json(res, 403, { error: 'Forbidden.' });
    return null;
  }
  if (!u) { json(res, 401, { error: 'Not signed in.' }); return null; }
  if (!isOwner(u)) {
    g.audit({ ...adminAuditMeta(req, u), outcome: 'denied', detail: 'not the owner account' });
    json(res, 404, { error: 'Not found.' });
    return null;
  }
  if (!g.rateOk(u.id)) {
    g.audit({ ...adminAuditMeta(req, u), outcome: 'denied', detail: 'rate limited' });
    json(res, 429, { error: 'Too many admin requests. Wait a few minutes.' });
    return null;
  }
  return u;
}

async function requireAdmin(req, res) {
  const u = await requireOwnerSession(req, res);
  if (!u) return null;
  const g = adminGuard();
  const unlocked = g.checkUnlock(u.id, getCookie(req, 'atrium_session'), getCookie(req, adminGuardLib.ADMIN_COOKIE));
  if (!unlocked) {
    json(res, 401, { error: 'Admin verification required.', stepUp: true });
    return null;
  }
  if (req.method !== 'GET') g.audit({ ...adminAuditMeta(req, u), outcome: 'ok' });
  return u;
}

async function handleAdminAuthStatus(req, res) {
  const u = await requireOwnerSession(req, res); if (!u) return;
  const g = adminGuard();
  const unlocked = g.checkUnlock(u.id, getCookie(req, 'atrium_session'), getCookie(req, adminGuardLib.ADMIN_COOKIE));
  json(res, 200, { unlocked: !!unlocked, expiresAt: unlocked ? unlocked.expiresAt : null, lockedMinutes: g.isLocked(u.id) });
}

async function handleAdminAuthSend(req, res) {
  const u = await requireOwnerSession(req, res); if (!u) return;
  const g = adminGuard();
  const r = g.issueCode(u.id, getCookie(req, 'atrium_session'));
  if (!r.ok) {
    g.audit({ ...adminAuditMeta(req, u, 'send admin code'), outcome: 'denied', detail: r.reason });
    return json(res, 429, { error: r.reason === 'locked'
      ? `Too many wrong codes. Try again in ${r.retryMinutes} minutes.`
      : `Too many codes requested. Try again in ${r.retryMinutes} minutes.` });
  }
  try { await email.sendAdminCode(adminGuardLib.OWNER_EMAIL, r.code); }
  catch (e) { console.error('admin code email failed:', e.message); return json(res, 502, { error: 'Could not send the code. Try again.' }); }
  g.audit({ ...adminAuditMeta(req, u, 'send admin code'), outcome: 'ok' });
  json(res, 200, { ok: true });
}

async function handleAdminAuthVerify(req, res) {
  const u = await requireOwnerSession(req, res); if (!u) return;
  const g = adminGuard();
  const body = await readJSON(req);
  const meta = adminAuditMeta(req, u, 'unlock admin panel');
  const r = g.verifyCode(u.id, getCookie(req, 'atrium_session'), body && String(body.code || '').trim(), meta.ip);
  if (!r.ok) {
    g.audit({ ...meta, outcome: 'denied', detail: r.reason });
    const msg = r.reason === 'locked' ? 'Too many wrong codes. The admin panel is locked for 30 minutes.'
      : r.reason === 'expired' ? 'That code expired. Send a new one.' : 'Wrong code.';
    return json(res, r.reason === 'locked' ? 429 : 400, { error: msg });
  }
  g.audit({ ...meta, outcome: 'ok' });
  email.sendAdminUnlockAlert(adminGuardLib.OWNER_EMAIL, { ip: meta.ip, userAgent: meta.userAgent, at: new Date().toUTCString() })
    .catch(e => console.error('admin unlock alert failed:', e.message));
  res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': g.cookieHeader(r.token) });
  res.end(JSON.stringify({ ok: true }));
}

async function handleAdminAuthLock(req, res) {
  const u = await requireOwnerSession(req, res); if (!u) return;
  const g = adminGuard();
  g.lock(getCookie(req, adminGuardLib.ADMIN_COOKIE));
  g.audit({ ...adminAuditMeta(req, u, 'lock admin panel'), outcome: 'ok' });
  res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': g.clearCookieHeader() });
  res.end(JSON.stringify({ ok: true }));
}

async function handleAdminAudit(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  json(res, 200, { entries: await adminGuard().recentAudit(200) });
}

async function handleAdminStats(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  const stats = await db.adminStats();
  json(res, 200, { stats });
}

async function handleAdminUsers(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  const users = await db.adminListUsers({ limit: 500 });
  json(res, 200, { users });
}

async function handleAdminActivity(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  const activity = await db.adminRecentActivity(100);
  json(res, 200, { activity });
}

async function handleAdminUserDetail(req, res, userId) {
  const u = await requireAdmin(req, res); if (!u) return;
  const detail = await db.adminUserDetail(userId);
  if (!detail) return json(res, 404, { error: 'User not found.' });
  json(res, 200, detail);
}

async function handleAdminUpdateUser(req, res, userId) {
  const u = await requireAdmin(req, res); if (!u) return;
  const body = await readJSON(req);
  if (!body) return json(res, 400, { error: 'Bad payload.' });
  // Only these fields can be changed here. Admin access can't be granted
  // or removed: it belongs to the owner email alone.
  if ('is_admin' in body) return json(res, 400, { error: 'Admin access is tied to the owner account and cannot be changed.' });
  const fields = {};
  if (body.verified === true) fields.verified = true;
  if (body.role === 'student' || body.role === 'parent') fields.role = body.role;
  if (!Object.keys(fields).length) return json(res, 400, { error: 'Nothing to update.' });
  if (userId === u.id && fields.role === 'parent') return json(res, 400, { error: "The owner account can't be a parent account." });
  const updated = await db.adminUpdateUser(userId, fields);
  if (!updated) return json(res, 404, { error: 'Nothing to update.' });
  json(res, 200, { user: updated });
}

async function handleAdminDeleteUser(req, res, userId) {
  const u = await requireAdmin(req, res); if (!u) return;
  if (userId === u.id) return json(res, 400, { error: "You can't delete your own account here." });
  await db.adminDeleteUser(userId);
  json(res, 200, { ok: true });
}

async function handleAdminQuizAnalytics(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  const analytics = await db.adminQuizAnalytics();
  json(res, 200, analytics);
}

async function handleAdminCostChart(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  const chart = await db.adminCostChart();
  json(res, 200, chart);
}

async function handleAdminSessions(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  const sessions = await db.adminListSessions();
  json(res, 200, { sessions });
}

async function handleAdminRevokeSession(req, res, token) {
  const u = await requireAdmin(req, res); if (!u) return;
  await db.adminRevokeSession(token);
  json(res, 200, { ok: true });
}

async function handleAdminLinks(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  const links = await db.adminAllLinks();
  json(res, 200, { links });
}

async function handleAdminLessons(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  const courses = await db.adminLessonStats();
  json(res, 200, { courses });
}

// ---------- Curriculum quiz generation (cache + on-demand AI) ----------
async function generateCurriculumQuiz(meta) {
  // meta: { courseTitle, unitTitle, lessonTitle, learningObjective, keyConcepts, keyVocabulary, ccssCode, commonMisconceptions }
  const userMsg = `Course: ${meta.courseTitle || 'Unknown course'}
Unit / chapter: ${meta.unitTitle || 'Unknown unit'}
Section title: ${meta.lessonTitle || 'Unknown lesson'}
Existing questions in this section:
(none — generate a fresh quiz)

How many new questions to add: 5
Learning objective: ${meta.learningObjective || '(not provided)'}
Key concepts: ${meta.keyConcepts || '(not provided)'}
Key vocabulary: ${meta.keyVocabulary || '(not provided)'}
${meta.ccssCode ? 'Standards: ' + meta.ccssCode : ''}
${meta.commonMisconceptions ? 'Common misconceptions: ' + meta.commonMisconceptions : ''}

Generate exactly 5 quiz questions covering this lesson.${meta.commonMisconceptions ? ' Make one of them a "find the error" question: show a short worked attempt by a student that makes one of the common misconceptions above, and ask what went wrong and what the correct answer is.' : ''} Output ONLY a JSON array.`;
  const model = 'claude-sonnet-4-5-20250929';
  const system = prompts.buildSystem('gen-questions');
  // Retry transient Anthropic errors (429/529/5xx). Mirrors the
  // prebuild worker's retry policy.
  let result;
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      result = await callClaudeDirect({
        model, system,
        messages: [{ role: 'user', content: userMsg }],
        max_tokens: 1500,
        temperature: 0.5,
      });
      break;
    } catch (e) {
      lastErr = e;
      const m = (e && e.message) || '';
      const codeMatch = m.match(/^Anthropic (\d+)/);
      const code = codeMatch ? Number(codeMatch[1]) : 0;
      const transient = code === 429 || code === 529 || (code >= 500 && code <= 599);
      if (!transient || attempt === 4) throw e;
      const backoff = [2000, 5000, 12000][attempt - 1] || 12000;
      await new Promise(r => setTimeout(r, backoff + Math.floor(Math.random() * 1000)));
    }
  }
  if (!result) throw lastErr || new Error('Quiz generation failed.');
  // Record usage.
  if (result.usage) {
    const usage = result.usage;
    recordAiUsage({
      userId: null, triggeredBy: meta.triggeredBy || null, userEmail: '(curriculum-quiz-gen)', intent: 'gen-questions', model,
      inputTokens: usage.input_tokens || 0,
      outputTokens: usage.output_tokens || 0,
      cacheReadTokens: usage.cache_read_input_tokens || 0,
      cacheCreationTokens: usage.cache_creation_input_tokens || 0,
      costUsd: computeCost(model, usage),
    }).catch(err => console.error('recordAiUsage failed:', err.message));
  }
  // Parse Claude's JSON output. Tolerate stray code fences + leading
  // prose by extracting the first [...] block.
  let text = (result.text || '').trim();
  text = text.replace(/^```(?:json)?\s*/, '').replace(/```\s*$/, '');
  // If Claude wrapped the array in prose, isolate from first '[' to last ']'.
  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    text = text.slice(firstBracket, lastBracket + 1);
  }
  let questions;
  try { questions = JSON.parse(text); }
  catch (e) {
    console.error('quiz parse failed. raw response:', (result.text || '').slice(0, 500));
    throw new Error('Could not parse AI quiz output: ' + e.message);
  }
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new Error('AI returned no questions.');
  }
  // Normalise shape.
  questions = questions.map(q => ({
    type: q.type === 'word' ? 'word' : 'regular',
    q: String(q.q || ''),
    answer: String(q.answer || ''),
    solution: String(q.solution || ''),
  })).filter(q => q.q && q.answer);
  if (questions.length === 0) throw new Error('AI returned malformed questions.');
  return { questions, model };
}

async function handleGetCurriculumQuiz(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Sign in to start a quiz.' });
  const body = await readJSON(req);
  if (!body || typeof body.courseId !== 'string' || typeof body.lessonNumber !== 'string') {
    return json(res, 400, { error: 'courseId and lessonNumber required.' });
  }
  const courseId = body.courseId.trim();
  const lessonNumber = body.lessonNumber.trim();
  // The saved quiz is shared by every student, so only the owner can
  // replace it; anyone else gets the saved one.
  const force = body.regenerate === true && isOwner(u);
  if (!force) {
    const cached = await db.getCurriculumQuiz(courseId, lessonNumber);
    if (cached) return json(res, 200, { questions: cached.questions, model: cached.model, cached: true });
  }
  // Need meta to generate. Pull the lesson row.
  const course = await db.getCurriculumCourseFull(courseId);
  if (!course) return json(res, 404, { error: 'Course not found.' });
  let unit = null, lesson = null;
  for (const u2 of (course.units || [])) {
    const l = (u2.lessons || []).find(x => x.lesson_number === lessonNumber);
    if (l) { unit = u2; lesson = l; break; }
  }
  if (!lesson) return json(res, 404, { error: 'Lesson not found.' });
  if (!aiAllowance(req, res, u)) return;
  { const blk = await proAiBlock(u, 0.05); if (blk) return json(res, blk.status, { error: blk.status === 402 ? 'New quizzes are written by Max, which is part of Pro.' : blk.error, code: blk.code }); }
  let result;
  try {
    result = await generateCurriculumQuiz({
      courseTitle: course.title,
      unitTitle: unit.unit_title,
      lessonTitle: lesson.lesson_title,
      learningObjective: lesson.learning_objective,
      keyConcepts: lesson.key_concepts,
      keyVocabulary: lesson.key_vocabulary,
      ccssCode: lesson.ccss_code,
      commonMisconceptions: lesson.common_misconceptions,
      triggeredBy: u.id,
    });
  } catch (e) {
    console.error('curriculum quiz gen failed:', e.message);
    return json(res, 502, { error: 'Quiz generation failed. Try again in a moment.' });
  }
  await db.saveCurriculumQuiz(courseId, lessonNumber, result.questions, result.model);
  json(res, 200, { questions: result.questions, model: result.model, cached: false });
}

// ---------- Time tracking + activity summary ----------
function _rangeBounds(range) {
  // Returns [fromISO, toISO] (inclusive) for daily / weekly / monthly /
  // quarterly. Today is included in every range.
  const today = new Date();
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const d = today.getUTCDate();
  const todayStart = new Date(Date.UTC(y, m, d));
  let from;
  switch ((range || 'daily').toLowerCase()) {
    case 'weekly':    from = new Date(todayStart);  from.setUTCDate(d - 6); break;
    case 'monthly':   from = new Date(todayStart);  from.setUTCDate(d - 29); break;
    case 'quarterly': from = new Date(todayStart);  from.setUTCDate(d - 89); break;
    case 'daily':
    default:          from = new Date(todayStart); break;
  }
  const iso = (dt) => dt.toISOString().slice(0, 10);
  return [iso(from), iso(todayStart)];
}

async function handleHeartbeat(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req) || {};
  // Client tells us which subject the user was on; defaults to math.
  const subject = typeof body.subject === 'string' ? body.subject : 'math';
  const seconds = typeof body.seconds === 'number' ? body.seconds : 60;
  try { await db.recordHeartbeat(u.id, subject, seconds); }
  catch (e) { console.error('heartbeat failed:', e.message); }
  json(res, 200, { ok: true });
}

async function handleGetMyActivitySummary(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const url = new URL(req.url, 'http://localhost');
  const range = url.searchParams.get('range') || 'daily';
  const [from, to] = _rangeBounds(range);
  const subjects = await db.getActivitySummary(u.id, from, to);
  json(res, 200, { range, from, to, subjects });
}

async function handleGetAdminActivitySummary(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  const url = new URL(req.url, 'http://localhost');
  const range = url.searchParams.get('range') || 'daily';
  const [from, to] = _rangeBounds(range);
  const students = await db.getActivitySummaryAll(from, to);
  json(res, 200, { range, from, to, students });
}

async function handleGetParentStudentSummary(req, res, studentId) {
  if (!await requireLinkedStudent(req, res, studentId)) return;
  const url = new URL(req.url, 'http://localhost');
  const range = url.searchParams.get('range') || 'daily';
  const [from, to] = _rangeBounds(range);
  const subjects = await db.getActivitySummary(studentId, from, to);
  json(res, 200, { range, from, to, subjects });
}

// ---------- Streaks ----------
async function handleGetMyStreaks(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const s = await db.getUserStreaks(u.id);
  json(res, 200, s);
}

// ---------- Achievements ----------
async function handleGetMyAchievements(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const a = await db.getUserAchievements(u.id);
  json(res, 200, a);
}

// ---------- Points + leaderboard ----------
const POINT_VALUES = {
  quiz_passed: 50,
  quiz_attempted: 10,
  lesson_started: 5,
  hint_used: 2,
  pod_solved: 20,
  achievement_earned: 50,
};

// Fire-and-forget point award. Failures are logged but don't propagate.
function _awardPointsAsync(userId, amount) {
  if (!userId || !amount) return;
  db.awardPoints(userId, amount).catch(err => console.warn('awardPoints failed:', err.message));
}

async function handleGetMyPoints(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const summary = await db.getMyPointsSummary(u.id);
  json(res, 200, summary);
}

// ---------- Rewards shop ----------
// Coins are spendable = all-time points earned minus points spent here. Prices
// live in shop-lib on the server; the client can never set them. Shop state is
// stored in the generic per-user KV store (progress table) under 'shop_v1', so
// no schema change is needed.
const SHOP_KEY = 'shop_v1';
const REFERRAL_KEY = 'referral_v1';
const LPATH_KEY = 'learning_path_v1';

// ---------- Adaptive learning path (placement test → custom course) ----------
function _sanitizeLearningPath(b) {
  b = b || {};
  const topics = (Array.isArray(b.topics) ? b.topics : []).slice(0, 24).map(function (t) {
    t = t || {};
    return {
      name: String(t.name || '').slice(0, 120),
      desc: String(t.desc || '').slice(0, 240),
      status: (t.status === 'mastered' || t.status === 'current' || t.status === 'locked') ? t.status : 'locked',
      bestScore: (Number.isFinite(t.bestScore) ? Math.max(0, Math.min(100, Math.round(t.bestScore))) : null),
    };
  });
  return {
    subject: (b.subject === 'English') ? 'English' : 'Math',
    level: String(b.level || '').slice(0, 40),
    placementScore: Number.isFinite(b.placementScore) ? Math.max(0, Math.min(100, Math.round(b.placementScore))) : null,
    topics: topics,
    currentIndex: Number.isFinite(b.currentIndex) ? Math.max(0, Math.min(topics.length, Math.floor(b.currentIndex))) : 0,
    updatedAt: Date.now(),
  };
}
async function handleGetLearningPath(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const state = await db.getProgress(u.id, LPATH_KEY);
  json(res, 200, { path: state || null });
}
async function handleSaveLearningPath(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req);
  if (!body || typeof body !== 'object') return json(res, 400, { error: 'Bad request.' });
  const clean = _sanitizeLearningPath(body);
  await db.setProgress(u.id, LPATH_KEY, clean);
  json(res, 200, { path: clean });
}

// ---------- Math placement test (fixed, reviewed item bank) ----------
// Spec: reports/Math and ELA placement test design.md, M1-M11. The session and
// answer keys live only on the server; the browser gets one question at a time.
const MPLACE_SESSION_KEY = 'placement_math_session_v1';
const MPLACE_RESULT_KEY = 'placement_math_v1';
async function _mplaceGate(req, res) {
  const u = await currentUser(req);
  if (!u) { json(res, 401, { error: 'Sign in to take the placement test.' }); return null; }
  if (ageMissing(u)) { json(res, 403, { error: AGE_FIRST, code: 'age_required' }); return null; }
  if (consentBlocked(u)) { json(res, 403, { error: 'A parent needs to give consent before you can take the placement test.', code: 'consent_required' }); return null; }
  return u;
}
function _mplaceView(session) {
  return { progress: mathPlacement.progress(session), item: mathPlacement.nextItem(session, Date.now()) };
}
async function handleGetMathPlacement(req, res) {
  const u = await _mplaceGate(req, res); if (!u) return;
  const saved = (await db.getProgress(u.id, MPLACE_RESULT_KEY)) || {};
  let session = await db.getProgress(u.id, MPLACE_SESSION_KEY);
  let active = null;
  if (session && session.v === mathPlacement.SESSION_VERSION && !session.done) {
    active = _mplaceView(session); // re-serve the current question (resets its timer)
    await db.setProgress(u.id, MPLACE_SESSION_KEY, session);
  }
  json(res, 200, { active, result: saved.latest || null });
}
async function handleStartMathPlacement(req, res) {
  const u = await _mplaceGate(req, res); if (!u) return;
  const body = (await readJSON(req)) || {};
  const session = mathPlacement.startSession(typeof body.mathClass === 'string' ? body.mathClass.slice(0, 60) : null, Date.now());
  const view = _mplaceView(session);
  await db.setProgress(u.id, MPLACE_SESSION_KEY, session);
  json(res, 200, { active: view });
}
async function handleAnswerMathPlacement(req, res) {
  const u = await _mplaceGate(req, res); if (!u) return;
  const body = (await readJSON(req)) || {};
  const session = await db.getProgress(u.id, MPLACE_SESSION_KEY);
  if (!session || session.v !== mathPlacement.SESSION_VERSION || session.done) return json(res, 409, { error: 'No placement test in progress.' });
  const answer = (typeof body.answer === 'string' || typeof body.answer === 'number') ? body.answer : '';
  const out = mathPlacement.answer(session, String(body.id || ''), answer, Date.now());
  if (!out.ok) return json(res, 409, { error: out.error });
  if (session.done) {
    const result = mathPlacement.result(session);
    const saved = (await db.getProgress(u.id, MPLACE_RESULT_KEY)) || {};
    const history = Array.isArray(saved.history) ? saved.history.slice(-4) : [];
    if (saved.latest) history.push({ finishedAt: saved.latest.finishedAt, level: saved.latest.level, course: saved.latest.course });
    await db.setProgress(u.id, MPLACE_RESULT_KEY, { latest: result, history });
    await db.setProgress(u.id, MPLACE_SESSION_KEY, null);
    try { await db.logActivity(u.id, 'placement_math', { level: result.levelName, course: result.courseName, unit: result.unit, low: result.lowConfidence }); } catch (_e) { /* non-fatal */ }
    return json(res, 200, { done: true, pause: out.pause, result });
  }
  const view = _mplaceView(session);
  await db.setProgress(u.id, MPLACE_SESSION_KEY, session);
  json(res, 200, { done: false, pause: out.pause, active: view });
}

// ---------- English placement test (fixed, reviewed item bank) ----------
// Spec: reports/Math and ELA placement test design.md, E1-E11. Same gate and
// storage pattern as math; adds the optional AP check offer.
const EPLACE_SESSION_KEY = 'placement_english_session_v1';
const EPLACE_RESULT_KEY = 'placement_english_v1';
function _eplaceView(session) {
  return { progress: elaPlacement.progress(session), item: elaPlacement.nextItem(session, Date.now()) };
}
function _eplaceLive(session) {
  return session && session.v === elaPlacement.SESSION_VERSION && !session.done;
}
async function _eplaceFinish(u, session, res, pause) {
  const result = elaPlacement.result(session);
  const saved = (await db.getProgress(u.id, EPLACE_RESULT_KEY)) || {};
  const history = Array.isArray(saved.history) ? saved.history.slice(-4) : [];
  if (saved.latest) history.push({ finishedAt: saved.latest.finishedAt, level: saved.latest.level, course: saved.latest.course });
  await db.setProgress(u.id, EPLACE_RESULT_KEY, { latest: result, history });
  await db.setProgress(u.id, EPLACE_SESSION_KEY, null);
  try { await db.logActivity(u.id, 'placement_english', { level: result.levelName, course: result.courseName, unit: result.unit, low: result.lowConfidence }); } catch (_e) { /* non-fatal */ }
  return json(res, 200, { done: true, pause: !!pause, result });
}
async function handleGetEnglishPlacement(req, res) {
  const u = await _mplaceGate(req, res); if (!u) return;
  const saved = (await db.getProgress(u.id, EPLACE_RESULT_KEY)) || {};
  const session = await db.getProgress(u.id, EPLACE_SESSION_KEY);
  let active = null;
  if (_eplaceLive(session)) {
    active = _eplaceView(session); // re-serve the current question (resets its timer)
    await db.setProgress(u.id, EPLACE_SESSION_KEY, session);
  }
  json(res, 200, { active, result: saved.latest || null });
}
async function handleStartEnglishPlacement(req, res) {
  const u = await _mplaceGate(req, res); if (!u) return;
  const body = (await readJSON(req)) || {};
  const cls = typeof body.englishClass === 'string' ? body.englishClass.slice(0, 60) : null;
  const grade = typeof body.grade === 'string' || typeof body.grade === 'number' ? String(body.grade).slice(0, 8) : null;
  const session = elaPlacement.startSession(cls, grade, Date.now());
  const view = _eplaceView(session);
  await db.setProgress(u.id, EPLACE_SESSION_KEY, session);
  json(res, 200, { active: view });
}
async function handleAnswerEnglishPlacement(req, res) {
  const u = await _mplaceGate(req, res); if (!u) return;
  const body = (await readJSON(req)) || {};
  const session = await db.getProgress(u.id, EPLACE_SESSION_KEY);
  if (!_eplaceLive(session)) return json(res, 409, { error: 'No placement test in progress.' });
  const answer = (typeof body.answer === 'string' || typeof body.answer === 'number') ? body.answer : '';
  const out = elaPlacement.answer(session, String(body.id || ''), answer, Date.now());
  if (!out.ok) return json(res, 409, { error: out.error });
  if (session.done) return _eplaceFinish(u, session, res, out.pause);
  const view = _eplaceView(session);
  await db.setProgress(u.id, EPLACE_SESSION_KEY, session);
  json(res, 200, { done: false, pause: out.pause, active: view });
}
// The student's choice on the optional AP check: { take: true | false }.
async function handleEnglishPlacementAP(req, res) {
  const u = await _mplaceGate(req, res); if (!u) return;
  const body = (await readJSON(req)) || {};
  const session = await db.getProgress(u.id, EPLACE_SESSION_KEY);
  if (!_eplaceLive(session)) return json(res, 409, { error: 'No placement test in progress.' });
  const out = elaPlacement.chooseAP(session, body.take === true);
  if (!out.ok) return json(res, 409, { error: out.error });
  if (session.done) return _eplaceFinish(u, session, res, false);
  const view = _eplaceView(session);
  await db.setProgress(u.id, EPLACE_SESSION_KEY, session);
  json(res, 200, { done: false, pause: false, active: view });
}

// Referral status for the signed-in user. The shareable code is its own
// random code (R + 9 characters), never the account's link code; the client
// builds the full link as <origin>/?ref=<code>.
async function referralCodeFor(u) {
  const have = await db.getProgress(u.id, 'refcode_v1');
  if (have && typeof have.code === 'string') return have.code;
  const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let tries = 0; tries < 5; tries++) {
    let code = 'R';
    for (let i = 0; i < 9; i++) code += ABC[crypto.randomInt(ABC.length)];
    if (!(await db.findUserIdByReferralCode(code))) {
      await db.setProgress(u.id, 'refcode_v1', { code });
      return code;
    }
  }
  return '';
}

async function handleGetReferral(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const mine = refLib.normalize(await db.getProgress(u.id, REFERRAL_KEY));
  json(res, 200, {
    code: await referralCodeFor(u),
    count: mine.count,
    rewardMonths: mine.rewardMonths,
    referredBy: mine.referredBy || null,
  });
}
async function _pointsTotal(userId) {
  try { const s = await db.getMyPointsSummary(userId); return (s && Number(s.all_time)) || 0; }
  catch (_) { return 0; }
}
async function handleGetShop(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const saved = await db.getProgress(u.id, SHOP_KEY);
  const total = await _pointsTotal(u.id);
  json(res, 200, shopLib.state(total, saved));
}
async function handleShopBuy(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req);
  const saved = await db.getProgress(u.id, SHOP_KEY);
  const total = await _pointsTotal(u.id);
  const r = shopLib.buy(total, saved, body && body.itemId);
  if (!r.ok) return json(res, 400, { error: r.error });
  await db.setProgress(u.id, SHOP_KEY, r.saved);
  json(res, 200, shopLib.state(total, r.saved));
}
async function handleShopEquip(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req);
  const saved = await db.getProgress(u.id, SHOP_KEY);
  const total = await _pointsTotal(u.id);
  const r = shopLib.equip(saved, body && body.slot, body && body.itemId);
  if (!r.ok) return json(res, 400, { error: r.error });
  await db.setProgress(u.id, SHOP_KEY, r.saved);
  json(res, 200, shopLib.state(total, r.saved));
}

// US school-district autocomplete. Anonymous-readable because the signup
// form needs it before the user has a session. The dataset is just
// publicly available district names + the names other signups have
// entered, so there is nothing sensitive to gate behind auth.
async function handleSearchSchoolDistricts(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const query = u.searchParams.get('q') || '';
  const stateCode = u.searchParams.get('state') || '';
  if (!query || query.trim().length < 2) {
    return json(res, 200, { results: [] });
  }
  const rows = await db.searchSchoolDistricts(query, stateCode, 12);
  json(res, 200, {
    results: rows.map(r => ({
      state: r.state_code,
      name: r.district_name,
      source: r.source,
      users: r.user_count || 0,
    })),
  });
}

async function handleGetLeaderboard(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Sign in to view the leaderboard.' });
  const url = new URL(req.url, 'http://localhost');
  const range = url.searchParams.get('range') || 'weekly';
  const [from, to] = _rangeBounds(range);
  const [top, me] = await Promise.all([
    db.getLeaderboard(from, to, 25),
    db.getMyLeaderboardRank(u.id, from, to),
  ]);
  // Students see each other only as initials ("Sa."). Emails, ids and full
  // names never leave the server: many students are children.
  const initials = (name) => {
    const n = String(name || '').trim();
    return n ? n[0].toUpperCase() + (n.length > 1 ? n.slice(1, 2).toLowerCase() + '.' : '') : '';
  };
  const safeTop = (top || []).map(r => ({
    display_name: initials(r.display_name),
    points: r.points,
    is_me: r.user_id === u.id,
  }));
  json(res, 200, { range, from, to, top: safeTop, me });
}

// ---------- Problem of the Day (personalised, per-user, per-day) ----------
//
// Each student gets their own POD, picked from a pool filtered by their
// grade level (±1), their subject preferences (math/english), and biased
// by difficulty against their confidence/help subjects. The pick is
// deterministic for (user, local-date) so refresh happens exactly once
// at the user's local midnight.

// Course → typical grade range. Used to filter the question pool to
// grade-appropriate material. The buckets are intentionally wide;
// students above/below get clamped by the ±1 buffer in matching.
const COURSE_GRADE_RANGE = {
  arithmetic: [4, 6],   prealgebra: [6, 8],   algebra: [8, 9],
  geometry:   [9, 10],  algebra2:   [10, 11], trigonometry: [10, 11],
  precalc:    [11, 12], calculus:   [11, 13], statistics:   [11, 13],
  finitemath: [12, 14], linearalg:  [12, 14], diffeq:       [13, 14],
  abstractalg:[14, 16], realanalysis:[14, 16],
  eng6:[6,6], eng7:[7,7], eng8:[8,8], eng9:[9,9], eng10:[10,10], eng11:[11,11], eng12:[12,12],
};

// Today's date in YYYY-MM-DD, computed in the student's local timezone.
// Falls back to UTC if no/invalid tz. en-CA locale yields ISO-formatted
// dates which is what Postgres ::date expects.
function _getUserToday(timezone) {
  const tz = (typeof timezone === 'string' && timezone.length) ? timezone : null;
  if (!tz) return new Date().toISOString().slice(0, 10);
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
  } catch (_) {
    return new Date().toISOString().slice(0, 10);
  }
}

// Build the (filtered + difficulty-tagged) candidate pool for a student.
// difficulty score: 0 = easiest, 1 = medium, 2 = hardest. Derived from
// (a) book index within the course (later book = harder) and
// (b) question type ('word' problems harder than 'regular').
function _buildCandidatePool(profile) {
  let courses;
  try { courses = loadCourses(); } catch (_) { return []; }
  const grade = (profile && Number.isInteger(profile.grade)) ? profile.grade : null;
  const wantsMath = !profile || !profile.subjects || profile.subjects.length === 0
    || profile.subjects.some(s => /math/i.test(s));
  const wantsEng  = !profile || !profile.subjects || profile.subjects.length === 0
    || profile.subjects.some(s => /english|language|reading|writing/i.test(s));
  const pool = [];
  for (const [courseId, course] of Object.entries(courses)) {
    const subjectMath = course.subject !== 'english';
    if (subjectMath && !wantsMath) continue;
    if (!subjectMath && !wantsEng) continue;
    // Grade window: ±1 around user's grade. If user has no grade, allow all.
    if (grade != null) {
      const range = COURSE_GRADE_RANGE[courseId];
      if (range) {
        const [lo, hi] = range;
        if (grade < lo - 1 || grade > hi + 1) continue;
      }
    }
    const books = course.books || [];
    const bookCount = Math.max(books.length, 1);
    books.forEach((book, bookIdx) => {
      // Book position within course → coarse difficulty (0..2).
      const bookFrac = bookIdx / bookCount; // 0 (early) → ~1 (late)
      const bookDiff = bookFrac < 0.33 ? 0 : (bookFrac < 0.66 ? 1 : 2);
      (book.sections || []).forEach((sec, sectionIdx) => {
        (sec.questions || []).forEach(qq => {
          if (!qq || !qq.q || !qq.answer) return;
          const typeDiff = qq.type === 'word' ? 1 : 0;
          // Clamp combined difficulty to 0..2
          const difficulty = Math.min(2, Math.max(0, bookDiff + typeDiff - 1));
          pool.push({
            question_text: qq.q,
            question_type: qq.type || 'regular',
            correct_answer: qq.answer,
            solution: qq.solution || '',
            source_course_id: courseId,
            source_book_id: book.id,
            source_section_idx: sectionIdx,
            subject: subjectMath ? 'math' : 'language_arts',
            _difficulty: difficulty,
          });
        });
      });
    });
  }
  return pool;
}

// Score 0..2 mapped to a label for display.
const _DIFF_LABEL = ['easy', 'medium', 'hard'];

// Does a self-reported subject label match a POD subject bucket?
function _subjectInSet(subject, set) {
  for (const s of set) {
    if (subject === 'math' && /math/i.test(s)) return true;
    if (subject === 'language_arts' && /english|language|reading|writing/i.test(s)) return true;
  }
  return false;
}

// Measured math/English level from recent quiz performance. Returns a target
// difficulty (0 easy, 1 medium, 2 hard) per subject, or null when there isn't
// enough signal yet. This is the "based on your level" input: a student acing
// quizzes gets harder problems; one who's struggling gets easier ones.
function _measuredLevels(attempts) {
  const agg = { math: { p: 0, n: 0 }, language_arts: { p: 0, n: 0 } };
  for (const a of (attempts || [])) {
    const cid = a && (a.course_id || a.courseId);
    if (!cid) continue;
    const subj = /^eng/i.test(cid) ? 'language_arts' : 'math';
    agg[subj].n++;
    if (a.passed) agg[subj].p++;
  }
  const level = (s) => {
    if (s.n < 3) return null;          // too little history to judge
    const rate = s.p / s.n;
    if (rate >= 0.8) return 2;         // acing it → challenge harder
    if (rate <= 0.4) return 0;         // struggling → ease off
    return 1;                          // steady → medium
  };
  return { math: level(agg.math), language_arts: level(agg.language_arts) };
}

// Target difficulty for a subject: prefer the measured level; fall back to the
// student's self-reported confidence/help subjects; default to medium.
function _targetDifficulty(profile, subject) {
  const measured = profile && profile.levels && profile.levels[subject];
  if (measured === 0 || measured === 1 || measured === 2) return measured;
  const help = new Set((profile && profile.help_subjects) || []);
  const confident = new Set((profile && profile.confidence_subjects) || []);
  if (_subjectInSet(subject, help)) return 0;
  if (_subjectInSet(subject, confident)) return 2;
  return 1;
}

// Pick the personalised POD for a user on a specific local date.
// Deterministic: same (user, date) always yields the same pick.
function _pickPersonalisedPOD(profile, dateISO) {
  let pool = _buildCandidatePool(profile);
  if (pool.length === 0) {
    // No grade-matched questions — relax grade filter.
    pool = _buildCandidatePool({ ...profile, grade: null });
  }
  if (pool.length === 0) return null;

  // Weight each candidate toward the student's target difficulty for that
  // subject — from measured quiz performance when available, else self-reported
  // confidence/help subjects (see _targetDifficulty). Closer to target = higher
  // weight. Courses the student is currently working on get a weight boost so
  // the POD reflects their active material, not just anything in their grade band.
  const recentCourses = new Set((profile && profile.recentCourses) || []);
  let totalWeight = 0;
  const weighted = pool.map(q => {
    const target = _targetDifficulty(profile, q.subject);
    // Inverse-distance weighting so on-target gets 3x, ±1 gets 1x, ±2 gets 0.4x.
    const dist = Math.abs(q._difficulty - target);
    let w = dist === 0 ? 3 : (dist === 1 ? 1 : 0.4);
    if (recentCourses.has(q.source_course_id)) w *= 2.5;
    totalWeight += w;
    return { q, w };
  });

  // Deterministic hash of (userId, dateISO) → 0..1
  const key = (profile && profile.userId ? profile.userId : 'anon') + ':' + dateISO;
  let h = 0;
  for (let i = 0; i < key.length; i++) h = ((h << 5) - h + key.charCodeAt(i)) | 0;
  const r = (Math.abs(h) % 100000) / 100000 * totalWeight;
  let acc = 0;
  for (const { q, w } of weighted) {
    acc += w;
    if (acc >= r) {
      return {
        question_text: q.question_text,
        question_type: q.question_type,
        correct_answer: q.correct_answer,
        solution: q.solution,
        source_course_id: q.source_course_id,
        source_book_id: q.source_book_id,
        source_section_idx: q.source_section_idx,
        subject: q.subject,
        difficulty: _DIFF_LABEL[q._difficulty] || 'medium',
        pod_date: dateISO,
      };
    }
  }
  // Fallback (should never hit; guard against floating-point edge).
  const last = weighted[weighted.length - 1].q;
  return {
    question_text: last.question_text, question_type: last.question_type,
    correct_answer: last.correct_answer, solution: last.solution,
    source_course_id: last.source_course_id, source_book_id: last.source_book_id,
    source_section_idx: last.source_section_idx, subject: last.subject,
    difficulty: _DIFF_LABEL[last._difficulty] || 'medium', pod_date: dateISO,
  };
}

// Combine the relevant user info from users + student_profiles into a
// flat object the picker can read.
async function _buildPODProfile(userId) {
  const u = await db.getUser(userId).catch(() => null);
  const sp = await db.getStudentProfile(userId).catch(() => null);
  const grade = (sp && Number.isInteger(sp.grade_level)) ? sp.grade_level
              : (u  && Number.isInteger(u.grade_level))  ? u.grade_level
              : null;
  // Courses the student is actually working on right now, most-recent first,
  // derived from their recent quiz attempts. Used to bias the POD toward their
  // current material (in addition to the grade/subject filtering).
  let recentCourses = [];
  let levels = { math: null, language_arts: null };
  try {
    const attempts = await db.listQuizAttempts(userId, { limit: 40 });
    const seen = new Set();
    for (const a of (attempts || [])) {
      const cid = a && (a.course_id || a.courseId);
      if (cid && !seen.has(cid)) { seen.add(cid); recentCourses.push(cid); }
    }
    // Measured difficulty target per subject from how they're actually doing.
    levels = _measuredLevels(attempts);
  } catch (_) { /* best-effort; personalisation still works without it */ }
  return {
    userId,
    grade,
    age: (u && Number.isInteger(u.age)) ? u.age : null,
    timezone: (sp && sp.timezone) || null,
    subjects: (sp && Array.isArray(sp.subjects)) ? sp.subjects : [],
    confidence_subjects: (sp && Array.isArray(sp.confidence_subjects)) ? sp.confidence_subjects : [],
    help_subjects: (sp && Array.isArray(sp.help_subjects)) ? sp.help_subjects : [],
    recentCourses,
    levels,
  };
}

async function handleGetPOD(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Sign in to see the daily problem.' });
  const profile = await _buildPODProfile(u.id);
  const today = _getUserToday(profile.timezone);
  // Pull the user's cached pick for today, if any.
  let pick = await db.getUserPODPick(u.id, today);
  if (!pick) {
    pick = _pickPersonalisedPOD(profile, today);
    if (!pick) return json(res, 503, { error: 'No problem available today.' });
    try { await db.saveUserPODPick(u.id, today, pick); }
    catch (e) { console.warn('saveUserPODPick failed:', e && e.message); }
  }
  const attempt = await db.getMyPODAttempt(u.id, today);
  const stats = await db.getPODStats(today);
  json(res, 200, {
    pod: {
      pod_date: today,
      question_text: pick.question_text,
      question_type: pick.question_type,
      subject: pick.subject,
      difficulty: pick.difficulty,
    },
    my_attempt: attempt,
    // After a wrong answer (one try a day), show the right one and how to get
    // it. Never sent before an attempt, so it can't be read off the network.
    reveal: (attempt && !attempt.correct)
      ? { correct_answer: pick.correct_answer || null, solution: pick.solution || null }
      : null,
    stats,
    personalised: true,
  });
}

// Grade a POD answer with the same AI grader the quizzes use. The stored
// correct answers are LaTeX (e.g. \(\tfrac{1}{3}\)), so the previous
// exact-string comparison marked virtually every correct answer wrong.
// Returns { correct }. Throws if the AI call is unavailable so the caller
// can fall back to a local match.
async function _aiGradePODAnswer(u, question, userAnswer, correctAnswer) {
  const stripped = String(userAnswer == null ? '' : userAnswer).trim()
    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '').trim();
  if (!stripped || /^[\s\p{P}\p{S}]+$/u.test(stripped)) return { correct: false };
  const MODEL = 'claude-haiku-4-5-20251001';
  const result = await callClaudeDirect({
    model: MODEL,
    system: prompts.buildSystem('grade'),
    messages: [{ role: 'user', content:
      `Problem: ${question}\nStudent's answer: ${stripped}\nCorrect answer: ${correctAnswer}` }],
    max_tokens: 200,
    temperature: 0,
  });
  if (result.usage) {
    recordAiUsage({
      userId: u.id, userEmail: u.email, intent: 'grade', model: MODEL,
      inputTokens: result.usage.input_tokens || 0,
      outputTokens: result.usage.output_tokens || 0,
      cacheReadTokens: result.usage.cache_read_input_tokens || 0,
      cacheCreationTokens: result.usage.cache_creation_input_tokens || 0,
      costUsd: computeCost(MODEL, result.usage),
    }).catch(err => console.error('recordAiUsage (pod grade) failed:', err && err.message));
  }
  const m = result.text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('grade: no JSON in response');
  return { correct: !!JSON.parse(m[0]).correct };
}

// LaTeX-aware fallback, used only when the AI grader can't be reached. Handles
// the common cases (fractions, wrapper commands) far better than a raw
// exact-string compare, though the AI grader remains the real check.
function _localAnswerMatch(a, b) {
  const norm = s => String(s == null ? '' : s).toLowerCase()
    .replace(/\\[tdc]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '$1/$2') // \frac{1}{3} → 1/3
    .replace(/\\[a-z]+/g, '')                                        // other LaTeX commands
    .replace(/[{}\\$()\s'".,;:%!]/g, '');
  const na = norm(a);
  return na.length > 0 && na === norm(b);
}

async function handlePostPODAttempt(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Sign in to answer.' });
  if (!rateLimitCheck('pod:' + u.id, 20)) return json(res, 429, { error: 'Too many answers. Try again later.' });
  const body = await readJSON(req);
  const profile = await _buildPODProfile(u.id);
  const today = _getUserToday(profile.timezone);
  // Grade against the user's pick (created in handleGetPOD). If somehow
  // the client posts before fetching, pick + cache now.
  let pick = await db.getUserPODPick(u.id, today);
  if (!pick) {
    pick = _pickPersonalisedPOD(profile, today);
    if (!pick) return json(res, 404, { error: 'No problem today.' });
    try { await db.saveUserPODPick(u.id, today, pick); }
    catch (_) { /* race with another tab; fine */ }
  }
  const userAnswer = String((body && body.answer) || '').trim().slice(0, 300);
  if (!userAnswer) return json(res, 400, { error: 'Answer required.' });
  // Grade with the AI grader (LaTeX / equivalent-form aware) on the first
  // try of the day only; later tries, accounts that can't use AI yet, and a
  // day over the AI limit get the local match. A failed AI call falls back
  // too, so a right answer is never rejected because the canonical answer is
  // stored as LaTeX.
  const previous = await db.getMyPODAttempt(u.id, today);
  const aiOk = !previous && hasPaidAi(u) && !consentBlocked(u) && !ageMissing(u) && !(await aiSpendBlock(u.id, 0.002, true));
  let correct = _localAnswerMatch(userAnswer, pick.correct_answer);
  if (aiOk && !correct) {
    try {
      correct = (await _aiGradePODAnswer(u, pick.question_text, userAnswer, pick.correct_answer)).correct;
    } catch (e) {
      console.warn('POD AI grade failed, using local fallback:', e && e.message);
    }
  }
  await db.recordPODAttempt(u.id, today, userAnswer, correct);
  if (correct && (!previous || !previous.correct)) {
    _awardPointsAsync(u.id, POINT_VALUES.pod_solved);
  }
  const stats = await db.getPODStats(today);
  json(res, 200, {
    correct,
    correct_answer: correct ? null : pick.correct_answer,
    solution: pick.solution || null,
    stats,
  });
}

// ---------- User favorites ----------
async function handleListFavorites(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const favorites = await db.listFavorites(u.id);
  json(res, 200, { favorites });
}

async function handleAddFavorite(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req);
  if (!body || typeof body.courseId !== 'string' || typeof body.bookId !== 'string'
      || !body.courseId.trim() || !body.bookId.trim()
      || body.courseId.length > 100 || body.bookId.length > 100) {
    return json(res, 400, { error: 'courseId and bookId required.' });
  }
  if (!rateLimitCheck('fav:' + u.id, 120)) return json(res, 429, { error: 'Too many changes. Try again later.' });
  const favs = await db.listFavorites(u.id);
  if (Array.isArray(favs) && favs.length >= 200) return json(res, 400, { error: 'You can save up to 200 favorites.' });
  await db.addFavorite(u.id, body.courseId.trim(), body.bookId.trim());
  json(res, 200, { ok: true });
}

async function handleRemoveFavorite(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const body = await readJSON(req);
  if (!body || typeof body.courseId !== 'string' || typeof body.bookId !== 'string') {
    return json(res, 400, { error: 'courseId and bookId required.' });
  }
  await db.removeFavorite(u.id, body.courseId.trim(), body.bookId.trim());
  json(res, 200, { ok: true });
}

// ---------- Curriculum reference (public, read-only) ----------
async function handleGetCurriculumSubjects(req, res) {
  const subjects = await db.listCurriculumSubjects();
  json(res, 200, { subjects });
}

async function handleGetCurriculumCourses(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const subject = url.searchParams.get('subject') || null;
  const gradeRaw = url.searchParams.get('grade');
  const grade = gradeRaw == null || gradeRaw === '' ? null : Number(gradeRaw);
  if (gradeRaw != null && (!Number.isInteger(grade) || grade < 1 || grade > 12)) {
    return json(res, 400, { error: 'Bad grade param (1-12).' });
  }
  const withUnits = url.searchParams.get('with') === 'units';
  const courses = await db.listCurriculumCourses({ subject, grade, withUnits });
  json(res, 200, { courses });
}

async function handleGetCurriculumCourseFull(req, res, courseId) {
  if (!courseId) return json(res, 400, { error: 'Missing course id.' });
  const course = await db.getCurriculumCourseFull(courseId);
  if (!course) return json(res, 404, { error: 'Course not found.' });
  json(res, 200, { course });
}

// ---------- Server-side bulk prebuild for cached lessons ----------
//
// Runs entirely in-process on the Render web service so the operator
// doesn't have to spin it up from a laptop. State lives in memory; one
// job at a time. Restarting the service resets state (acceptable —
// re-running just picks up where it left off because each section is
// idempotent in the cache).

const prebuildState = {
  running: false,
  startedAt: null,
  finishedAt: null,
  total: 0,
  done: 0,
  skipped: 0,
  generated: 0,
  failed: 0,
  errors: [],
  lastSection: null,
  startedByEmail: null,
  cancelled: false,
};

// Curriculum-driven prebuild jobs. Iterates curriculum_courses +
// units + lessons and produces synthetic legacy-shaped jobs so the
// existing worker pipeline can pre-generate per-lesson AI content
// keyed on the same synthetic ids the runtime UI uses (curr:<id>,
// curr:<id>:u<n>, lessonIdxInUnit). Each job carries the curriculum
// lesson metadata so the lesson prompt is calibrated to the
// learning objective, vocabulary, real-world hook, etc.
async function buildCurriculumJobList(opts) {
  const onlySectionIdx = (opts.onlySection === null || opts.onlySection === undefined || opts.onlySection === '')
    ? null : Number(opts.onlySection);
  const onlySectionKind = opts.onlySectionKind || null;
  // Resolve curriculum-side course id. The dropdown values use a
  // "curr:<id>" prefix to distinguish from legacy course slugs.
  const wantCurrId = (opts.onlyCourse && opts.onlyCourse.startsWith('curr:'))
    ? opts.onlyCourse.slice('curr:'.length)
    : null;

  const jobs = [];
  const courses = await db.listCurriculumCourses({});
  for (const cc of courses) {
    if (wantCurrId && cc.id !== wantCurrId) continue;
    // If onlyCourse points at a LEGACY id, this curriculum course
    // isn't selected (the legacy job builder will pick up that path).
    if (opts.onlyCourse && !opts.onlyCourse.startsWith('curr:')) continue;
    const full = await db.getCurriculumCourseFull(cc.id);
    if (!full) continue;
    const synthCourseId = `curr:${full.id}`;
    for (const u of (full.units || [])) {
      const synthBookId = `${synthCourseId}:u${u.unit_number}`;
      if (opts.onlyBook && opts.onlyBook !== synthBookId) continue;
      const lessons = u.lessons || [];
      lessons.forEach((l, sectionIdx) => {
        if (onlySectionIdx !== null && sectionIdx !== onlySectionIdx) return;
        if (onlySectionKind && onlySectionKind !== 'section') return;
        jobs.push({
          courseId: synthCourseId,
          bookId: synthBookId,
          sectionIdx,
          sectionKind: 'section',
          courseTitle: full.title,
          bookTitle: u.unit_title,
          sectionTitle: l.lesson_title,
          sampleQuestions: [],
          quiz: l.lesson_number ? {
            courseId: full.id, lessonNumber: l.lesson_number,
            meta: {
              courseTitle: full.title, unitTitle: u.unit_title, lessonTitle: l.lesson_title,
              learningObjective: l.learning_objective, keyConcepts: l.key_concepts,
              keyVocabulary: l.key_vocabulary, ccssCode: l.ccss_code,
              commonMisconceptions: l.common_misconceptions,
            },
          } : null,
          curriculumLesson: {
            learning_objective: l.learning_objective || null,
            key_concepts: l.key_concepts || null,
            prerequisites: l.prerequisites || null,
            key_vocabulary: l.key_vocabulary || null,
            common_misconceptions: l.common_misconceptions || null,
            real_world_hook: l.real_world_hook || null,
            ccss_code: l.ccss_code || null,
            practices: l.practices || null,
          },
        });
      });
    }
  }
  return jobs;
}

function buildJobList(courses, opts) {
  const jobs = [];
  // onlySectionIdx is parsed once; treat null as "no filter".
  const onlySectionIdx = (opts.onlySection === null || opts.onlySection === undefined || opts.onlySection === '')
    ? null
    : Number(opts.onlySection);
  const onlySectionKind = opts.onlySectionKind || null; // 'section' or 'cumulative' or null
  for (const [courseId, course] of Object.entries(courses || {})) {
    if (opts.onlyCourse && courseId !== opts.onlyCourse) continue;
    for (const book of (course.books || [])) {
      if (opts.onlyBook && book.id !== opts.onlyBook) continue;
      (book.sections || []).forEach((section, sectionIdx) => {
        if (onlySectionIdx !== null && sectionIdx !== onlySectionIdx) return;
        if (onlySectionKind && onlySectionKind !== 'section') return;
        jobs.push({
          courseId, bookId: book.id, sectionIdx, sectionKind: 'section',
          courseTitle: course.title, bookTitle: book.title,
          sectionTitle: section.title || `Section ${sectionIdx + 1}`,
          sampleQuestions: (section.questions || []).slice(0, 6),
        });
      });
      if (book.cumulativeTest) {
        // Cumulative tests use sectionIdx=0 internally, but in the LOV
        // we represent them as a separate "cumulative" option so the
        // operator can isolate one explicitly.
        const skipCumulative =
          (onlySectionIdx !== null && onlySectionKind !== 'cumulative') ||
          (onlySectionKind === 'section');
        if (!skipCumulative) {
          jobs.push({
            courseId, bookId: book.id, sectionIdx: 0, sectionKind: 'cumulative',
            courseTitle: course.title, bookTitle: book.title,
            sectionTitle: `${book.title} — Cumulative test`,
            sampleQuestions: (book.cumulativeTest.questions || []).slice(0, 6),
          });
        }
      }
    }
  }
  return jobs;
}

// Anthropic occasionally returns transient errors (429 rate-limit, 529
// overloaded, 5xx). For a long bulk job this is normal — we don't want
// to lose dozens of sections to a one-second overload spike. Wrap each
// generation in a small retry-with-backoff. Permanent errors (4xx
// other than 429) fail fast without retry.
function _isTransientAnthropicError(err) {
  const m = err && err.message ? err.message : '';
  if (!m.startsWith('Anthropic ')) return false;
  // Codes 429 (rate limit), 500/502/503/504 (server), 529 (overloaded).
  const codeMatch = m.match(/^Anthropic (\d+)/);
  if (!codeMatch) return false;
  const code = Number(codeMatch[1]);
  return code === 429 || code === 529 || (code >= 500 && code <= 599);
}

async function _generateWithRetry(job, maxAttempts) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (prebuildState.cancelled) throw new Error('cancelled');
    try {
      return await generateLesson({
        courseTitle: job.courseTitle,
        bookTitle: job.bookTitle,
        sectionTitle: job.sectionTitle,
        sectionKind: job.sectionKind,
        sampleQuestions: job.sampleQuestions,
        curriculumLesson: job.curriculumLesson || null,
      });
    } catch (e) {
      lastErr = e;
      if (!_isTransientAnthropicError(e) || attempt === maxAttempts) throw e;
      // Exponential backoff with jitter: 2s, 5s, 12s.
      const baseMs = [2000, 5000, 12000][attempt - 1] || 12000;
      const jitter = Math.floor(Math.random() * 1000);
      await new Promise(r => setTimeout(r, baseMs + jitter));
    }
  }
  throw lastErr;
}

async function runPrebuildJob(jobs, opts) {
  const concurrency = Math.min(Math.max(parseInt(opts.concurrency, 10) || 3, 1), 6);
  let i = 0;
  async function worker() {
    while (true) {
      if (prebuildState.cancelled) return;
      const idx = i++;
      if (idx >= jobs.length) return;
      const job = jobs[idx];
      prebuildState.lastSection = `${job.courseId} / ${job.bookId} / s${job.sectionIdx} (${job.sectionKind})`;
      try {
        // `done` is incremented once, in the finally block below.
        const haveLesson = !opts.force && await db.getCachedLesson(job.courseId, job.bookId, job.sectionIdx, job.sectionKind);
        let wrote = false;
        if (!haveLesson) {
          if (prebuildState.cancelled) return;
          const result = await _generateWithRetry(job, 4);
          // A cancel that landed mid-call: drop the result (the spend is
          // already incurred, but the progress bar stops moving).
          if (prebuildState.cancelled) return;
          const safe = sanitizeLessonContent(result.content);
          await db.saveCachedLesson(job.courseId, job.bookId, job.sectionIdx, job.sectionKind, safe, result.model);
          wrote = true;
        }
        // Curriculum lessons also get their shared quiz written, so free
        // students (who can't trigger AI) can take every quiz.
        if (job.quiz && !prebuildState.cancelled
            && (opts.force || !(await db.getCurriculumQuiz(job.quiz.courseId, job.quiz.lessonNumber)))) {
          const q = await generateCurriculumQuiz(job.quiz.meta);
          if (prebuildState.cancelled) return;
          await db.saveCurriculumQuiz(job.quiz.courseId, job.quiz.lessonNumber, q.questions, q.model);
          wrote = true;
        }
        if (wrote) prebuildState.generated++; else prebuildState.skipped++;
      } catch (e) {
        prebuildState.failed++;
        if (prebuildState.errors.length < 20) {
          prebuildState.errors.push({ section: prebuildState.lastSection, message: e.message });
        }
      } finally {
        prebuildState.done++;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
}

async function handleAdminPrebuildStart(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  if (prebuildState.running) {
    return json(res, 409, { error: 'A prebuild is already running. Wait for it to finish or POST /cancel first.' });
  }
  const body = await readJSON(req) || {};
  let courses;
  try { courses = loadCourses(); }
  catch (e) { console.error('curriculum load failed:', e.message); return json(res, 500, { error: 'Could not load curriculum.' }); }
  const opts = {
    onlyCourse: typeof body.onlyCourse === 'string' && body.onlyCourse ? body.onlyCourse : null,
    onlyBook: typeof body.onlyBook === 'string' && body.onlyBook ? body.onlyBook : null,
    onlySection: (body.onlySection === null || body.onlySection === undefined || body.onlySection === '')
      ? null
      : body.onlySection,
    onlySectionKind: typeof body.onlySectionKind === 'string' && body.onlySectionKind ? body.onlySectionKind : null,
    force: body.force === true,
    concurrency: body.concurrency,
  };
  // Legacy courses (courses.js -> *-data.js) and curriculum courses
  // (curriculum_* tables imported from xlsx) are both eligible for
  // prebuild. The course dropdown values are either a legacy slug
  // ("prealgebra") or "curr:<id>" ("curr:grade6") which lets us tell
  // them apart.
  const legacyJobs = buildJobList(courses, opts);
  const currJobs  = await buildCurriculumJobList(opts);
  const jobs = legacyJobs.concat(currJobs);
  if (jobs.length === 0) {
    return json(res, 400, { error: 'No sections matched. Did you pass a valid onlyCourse?' });
  }
  // Reset state and kick off the worker pool.
  Object.assign(prebuildState, {
    running: true, startedAt: new Date().toISOString(), finishedAt: null,
    total: jobs.length, done: 0, skipped: 0, generated: 0, failed: 0,
    errors: [], lastSection: null, startedByEmail: u.email, cancelled: false,
  });
  // Don't await — fire and let the worker run in the background.
  runPrebuildJob(jobs, opts).catch(err => {
    prebuildState.errors.push({ section: '(pool)', message: err.message });
  }).finally(() => {
    prebuildState.running = false;
    prebuildState.finishedAt = new Date().toISOString();
  });
  json(res, 202, { ok: true, total: jobs.length, startedAt: prebuildState.startedAt });
}

async function handleAdminPrebuildStatus(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  json(res, 200, { state: prebuildState });
}

async function handleAdminPrebuildCancel(req, res) {
  const u = await requireAdmin(req, res); if (!u) return;
  prebuildState.cancelled = true;
  json(res, 200, { ok: true });
}

// ---------- Token usage (own) ----------
async function handleGetMyTokenUsageSummary(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const summary = await db.summariseAiUsage({ userId: u.id });
  json(res, 200, summary);
}

async function handleGetMyTokenUsage(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const rows = await db.listAiUsage({ userId: u.id, limit: 500 });
  json(res, 200, { rows });
}

// ---------- Reminder cron + unsubscribe ----------

const CRON_SECRET = process.env.CRON_SECRET || '';
const REMINDER_BACKOFF_MS = 12 * 60 * 60 * 1000; // never re-send within 12 hours

function localPartsForTimezone(tz, when = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      hour: '2-digit', minute: '2-digit',
      hour12: false,
    }).formatToParts(when);
    const get = (t) => (parts.find(p => p.type === t) || {}).value;
    const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return { hour: parseInt(get('hour'), 10), minute: parseInt(get('minute'), 10), weekday: dayMap[get('weekday')] };
  } catch { return null; }
}

function reminderDueOnWeekday(frequency, weekday) {
  switch (frequency) {
    case 'daily': return true;
    case 'weekdays': return weekday >= 1 && weekday <= 5;
    case 'mwf': return weekday === 1 || weekday === 3 || weekday === 5;
    case 'twr': return weekday === 2 || weekday === 4;
    case 'weekly': return weekday === 1; // Mondays
    case 'biweekly': return weekday === 1; // (true cadence enforced by 12h backoff + caller)
    default: return false;
  }
}

function isReminderDueNow(candidate, when = new Date()) {
  if (!candidate.timezone || !candidate.reminder_enabled) return false;
  // Under-13 students need explicit parent authorisation.
  if (candidate.consent_required && !candidate.parent_authorised_reminders) return false;
  const lp = localPartsForTimezone(candidate.timezone, when);
  if (!lp) return false;
  if (!reminderDueOnWeekday(candidate.reminder_frequency, lp.weekday)) return false;
  // reminder_time_local is "HH:MM" or "HH:MM:SS"
  const [hh, mm] = String(candidate.reminder_time_local || '17:00').split(':').map(n => parseInt(n, 10));
  const targetMinutes = hh * 60 + mm;
  const localMinutes = lp.hour * 60 + lp.minute;
  // Fire within +/-15 min of target so a 15-min cron has a single hit window.
  if (Math.abs(localMinutes - targetMinutes) > 15) return false;
  // De-dup: don't re-send within REMINDER_BACKOFF_MS.
  if (candidate.last_reminder_sent_at) {
    const last = new Date(candidate.last_reminder_sent_at).getTime();
    if (when.getTime() - last < REMINDER_BACKOFF_MS) return false;
  }
  return true;
}

function isDigestDueNow(candidate, when = new Date()) {
  if (!candidate.timezone || !candidate.weekly_digest_enabled) return false;
  const lp = localPartsForTimezone(candidate.timezone, when);
  if (!lp) return false;
  if (lp.weekday !== candidate.weekly_digest_day) return false;
  const [hh, mm] = String(candidate.weekly_digest_time_local || '09:00').split(':').map(n => parseInt(n, 10));
  if (Math.abs((lp.hour * 60 + lp.minute) - (hh * 60 + mm)) > 15) return false;
  // Don't re-send within ~6 days.
  if (candidate.last_digest_sent_at) {
    const last = new Date(candidate.last_digest_sent_at).getTime();
    if (when.getTime() - last < 6 * 24 * 60 * 60 * 1000) return false;
  }
  return true;
}

async function handleCronSendReminders(req, res) {
  if (!CRON_SECRET) return json(res, 503, { error: 'CRON_SECRET not configured.' });
  const provided = (req.headers['x-cron-secret'] || '').toString();
  if (provided !== CRON_SECRET) return json(res, 403, { error: 'Forbidden.' });

  const now = new Date();
  const sent = { reminders: 0, digests: 0, errors: [] };

  const reminderCandidates = await db.listReminderCandidates();
  for (const c of reminderCandidates) {
    if (!isReminderDueNow(c, now)) continue;
    try {
      await email.sendStudentReminder({ id: c.user_id, email: c.email }, { name: c.display_name, contentType: c.reminder_content });
      await db.markReminderSent(c.user_id);
      await db.logActivity(c.user_id, 'reminder_sent', { content: c.reminder_content });
      sent.reminders++;
    } catch (e) {
      sent.errors.push({ kind: 'reminder', user: c.user_id, msg: e.message });
    }
  }

  const digestCandidates = await db.listDigestCandidates();
  for (const c of digestCandidates) {
    if (!isDigestDueNow(c, now)) continue;
    try {
      const students = await db.listLinkedStudents(c.user_id);
      const summaries = [];
      for (const s of students) {
        const attempts = await db.listQuizAttempts(s.id, { limit: 200 });
        const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
        const recent = attempts.filter(a => new Date(a.completed_at).getTime() >= sevenDaysAgo);
        const passed = recent.filter(a => a.passed).length;
        const failed = recent.length - passed;
        const weak = await db.listWeakSections(s.id, 2);
        summaries.push({
          name: s.email,
          quizzesPassed: passed,
          quizzesFailed: failed,
          weakTopics: weak.slice(0, 3).map(w => `${w.course_id}/${w.book_id}/section ${Number(w.section_idx) + 1}`),
        });
      }
      await email.sendParentDigest({ id: c.user_id, email: c.email }, summaries, { name: c.display_name });
      await db.markDigestSent(c.user_id);
      await db.logActivity(c.user_id, 'digest_sent', { studentCount: summaries.length });
      sent.digests++;
    } catch (e) {
      sent.errors.push({ kind: 'digest', user: c.user_id, msg: e.message });
    }
  }
  json(res, 200, sent);
}

async function handleUnsubscribe(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const userId = url.searchParams.get('u');
  const kind = url.searchParams.get('k');
  const token = url.searchParams.get('t');
  if (!userId || !kind || !token || !['reminder', 'digest'].includes(kind)) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<h1>Unsubscribe link is invalid</h1>');
  }
  if (!email.verifyUnsubscribeToken(userId, kind, token)) {
    res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<h1>This unsubscribe link is no longer valid</h1>');
  }
  try {
    if (kind === 'reminder') {
      await db.upsertStudentProfile(userId, { reminderEnabled: false });
    } else {
      await db.upsertParentProfile(userId, { weeklyDigestEnabled: false });
    }
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<h1>Could not unsubscribe</h1><p>${e.message}</p>`);
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!DOCTYPE html><html><body style="font-family:Inter,system-ui,sans-serif;padding:40px 20px;color:#0B1640;text-align:center">
    <h1>You're unsubscribed</h1>
    <p style="color:#4B567C">We won't send you any more ${kind === 'reminder' ? 'study reminders' : 'weekly digests'}.</p>
    <p><a href="${process.env.SITE_URL || 'https://atriuminstitute.ai'}" style="color:#0B1640">Back to Atrium Institute</a></p>
  </body></html>`);
}

// GET /api/me/ai-allowance: where a Pro subscriber stands against this
// month's included AI use. { billing: false } while the paywall is off.
async function handleGetAiAllowance(req, res) {
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Not signed in.' });
  const daily = { todayUsd: await userSpentToday(u.id), dailyLimitUsd: AI_USER_DAILY_USD };
  if (!stripeLib.isConfigured() || !stripeLib.isActiveStatus(u.subscription_status)) {
    return json(res, 200, Object.assign({ billing: false }, daily));
  }
  const ledger = await db.getProgress(u.id, AI_BILLING_KEY);
  const a = billingLib.allowance(ledger, { trialing: u.subscription_status === 'trialing' });
  json(res, 200, Object.assign({ billing: true, trialing: u.subscription_status === 'trialing', unbilledUsd: billingLib.unbilledUsd(ledger) }, a, daily));
}

// ---------- Stripe routes ----------
async function handleStripeCheckout(req, res) {
  if (req.method !== 'POST') { res.writeHead(405); return res.end('method'); }
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Sign in first to subscribe.' });
  if (!rateLimitCheck('checkout:' + u.id, 15)) return json(res, 429, { error: 'Too many tries. Wait a little and try again.' });
  if (!stripeLib.isConfigured()) return json(res, 503, { error: 'Stripe is not configured on the server.' });
  const body = await readJSON(req);
  const plan = (body && body.plan === 'yearly') ? 'yearly' : 'monthly';
  // Already subscribed: a second checkout would start a second subscription.
  if (stripeLib.isActiveStatus(u.subscription_status)) {
    return json(res, 409, { error: 'You already have Pro. Use Billing to change or cancel your plan.', code: 'already_pro' });
  }
  if (u.role === 'parent') {
    return json(res, 400, { error: 'Pro is bought on the student\'s account, so it unlocks Max for them. Sign in as the student (or have them sign in) to start it.', code: 'student_only' });
  }
  try {
    // Apply referral perks (referee's free first month + any earned reward
    // months) as extra trial days. Redemption is marked on the webhook once the
    // subscription actually exists, so an abandoned checkout keeps the perk.
    const refState = (await db.getProgress(u.id, REFERRAL_KEY)) || {};
    const perk = refLib.checkoutPerk(refState);
    const trialDays = stripeLib.trialDaysFor(u, perk.freeMonths > 0 ? perk.trialDays : 0);
    const url = await stripeLib.createCheckoutSession(u, db, plan, {
      trialDays,
      referralMeta: perk.meta,
    });
    json(res, 200, { url });
  } catch (e) {
    console.error('Stripe checkout error:', e.message);
    json(res, 502, { error: 'Could not start checkout. Try again in a moment.' });
  }
}

async function handleStripePortal(req, res) {
  if (req.method !== 'POST') { res.writeHead(405); return res.end('method'); }
  const u = await currentUser(req);
  if (!u) return json(res, 401, { error: 'Sign in first.' });
  if (!stripeLib.isConfigured()) return json(res, 503, { error: 'Stripe is not configured on the server.' });
  if (!u.stripe_customer_id) return json(res, 400, { error: 'No subscription on file. Start one first.' });
  try {
    const url = await stripeLib.createPortalSession(u, db);
    json(res, 200, { url });
  } catch (e) {
    console.error('Stripe portal error:', e.message);
    json(res, 502, { error: 'Could not open billing. Try again in a moment.' });
  }
}

// Webhook handler — needs the RAW body for signature verification, so we
// read it ourselves and bypass readJSON.
async function handleStripeWebhook(req, res) {
  if (req.method !== 'POST') { res.writeHead(405); return res.end('method'); }
  let raw;
  try { raw = await readRawBuffer(req); } catch (_e) { res.writeHead(400); return res.end('bad body'); }
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripeLib.constructWebhookEvent(raw, sig);
  } catch (e) {
    console.warn('Stripe webhook signature failed:', e.message);
    res.writeHead(400); return res.end(`Webhook Error: ${e.message}`);
  }
  try {
    await processStripeEvent(event);
  } catch (e) {
    console.error('Stripe event handler failed:', event.type, e.message);
    res.writeHead(500); return res.end('handler failed');
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end('{"received":true}');
}

async function processStripeEvent(event) {
  const obj = event.data && event.data.object;
  switch (event.type) {
    case 'checkout.session.completed': {
      // Subscription was set up. The customer.subscription.created event
      // usually fires immediately after with the full subscription, so we
      // only persist the customer<->user link here.
      const customerId = obj.customer;
      const userId = (obj.metadata && obj.metadata.atrium_user_id) || obj.client_reference_id;
      if (userId && customerId) await db.setStripeCustomerId(userId, customerId);
      return;
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      const customerId = obj.customer;
      const userByMeta = obj.metadata && obj.metadata.atrium_user_id;
      let user = null;
      if (userByMeta) user = await db.getUser(userByMeta);
      if (!user) user = await db.findUserByStripeCustomerId(customerId);
      if (!user) {
        console.warn('Stripe subscription event for unknown customer:', customerId);
        return;
      }
      await db.updateSubscription(user.id, stripeLib.subscriptionRow(obj));
      // Referral settlement — once per subscription (guarded by subscriptionCounted):
      //  • mark the subscriber's applied perks (free first month / reward months) as spent
      //  • the referrer's free month comes later, on the first PAID invoice
      //    (invoice.paid below), so free trials can't be farmed for rewards
      if (event.type === 'customer.subscription.created') {
        try {
          const refState = refLib.normalize(await db.getProgress(user.id, REFERRAL_KEY));
          if (!refState.subscriptionCounted) {
            const meta = obj.metadata || {};
            const applied = {
              signupApplied: meta.atrium_ref_signup === '1',
              rewardMonthsApplied: parseInt(meta.atrium_ref_reward_months, 10) || 0,
            };
            let newState = refLib.redeem(refState, applied);
            newState.subscriptionCounted = true;
            await db.setProgress(user.id, REFERRAL_KEY, newState);
          }
        } catch (e) { console.warn('referral settlement failed:', e && e.message); }
      }
      return;
    }
    case 'customer.subscription.deleted': {
      const customerId = obj.customer;
      const user = await db.findUserByStripeCustomerId(customerId);
      if (!user) return;
      await db.updateSubscription(user.id, {
        stripe_subscription_id: obj.id,
        subscription_status: 'canceled',
        current_period_end: obj.current_period_end ? new Date(obj.current_period_end * 1000).toISOString() : null,
      });
      return;
    }
    case 'invoice.paid': {
      // A referred subscriber has actually paid: credit whoever referred them
      // with one free month, once.
      if (!(obj.amount_paid > 0) || !obj.subscription) return;
      const user = await db.findUserByStripeCustomerId(obj.customer);
      if (!user) return;
      try {
        const st = refLib.normalize(await db.getProgress(user.id, REFERRAL_KEY));
        if (st.referredBy && !st.referrerCredited) {
          st.referrerCredited = true;
          await db.setProgress(user.id, REFERRAL_KEY, st);
          const referrer = await db.getUser(st.referredBy);
          if (referrer) {
            const rState = await db.getProgress(referrer.id, REFERRAL_KEY);
            await db.setProgress(referrer.id, REFERRAL_KEY, refLib.accrueReward(rState));
          }
        }
      } catch (e) { console.warn('referral reward failed:', e && e.message); }
      return;
    }
    case 'invoice.payment_failed': {
      const customerId = obj.customer;
      const user = await db.findUserByStripeCustomerId(customerId);
      if (user) await db.updateSubscription(user.id, { subscription_status: 'past_due' });
      return;
    }
    case 'invoice.created': {
      // A renewal invoice was drafted. Add AI use beyond the included amount
      // as a line item on it, then advance the ledger. Only renewals: the
      // first invoice of a subscription and our own usage invoices are
      // skipped. The ledger is advanced only AFTER Stripe accepts the item,
      // so a failure never drops billable usage.
      try {
        if (!stripeLib.isConfigured() || !obj || !obj.customer) return;
        if (obj.billing_reason !== 'subscription_cycle') return;
        const user = await db.findUserByStripeCustomerId(obj.customer);
        if (!user) return;
        await withLedgerLock(user.id, async () => {
          const ledger = await db.getProgress(user.id, AI_BILLING_KEY);
          const { cents, ledger: advanced } = billingLib.flush(ledger);
          if (cents > 0) {
            await stripeLib.addUsageInvoiceItem(obj.customer, obj.id, cents, 'AI usage beyond the included $' + billingLib.INCLUDED_USD);
            await db.setProgress(user.id, AI_BILLING_KEY, advanced);
          }
        });
      } catch (e) { console.warn('AI usage billing failed:', e && e.message); }
      return;
    }
    default:
      // Ignore everything we didn't ask for.
      return;
  }
}

function readRawBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', c => {
      total += c.length;
      if (total > 1_000_000) { reject(new Error('too big')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---------- Claude proxy ----------
async function proxyClaude(req, res) {
  if (req.method !== 'POST') { res.writeHead(405); return res.end('method'); }
  if (!API_KEY) return json(res, 503, { error: { message: 'Server has no API key configured.' } });

  let bodyStr;
  try { bodyStr = await readBody(req); } catch (_e) { res.writeHead(400); return res.end('bad body'); }

  let body;
  try { body = JSON.parse(bodyStr); }
  catch (_e) { return json(res, 400, { error: { message: 'Invalid JSON body.' } }); }

  // Signed-in accounts only: every AI feature lives inside the app.
  const caller = await currentUser(req);
  if (!caller) return json(res, 401, { error: { message: 'Sign in to use Max.', code: 'signin_required' } });

  // The server decides the model, the reply length and how much text goes
  // in, per feature (AI_POLICY). The browser only picks the feature and
  // supplies the messages; anything else it sends is dropped.
  const intent = (body && typeof body.intent === 'string') ? body.intent : '';
  const policy = AI_POLICY[intent];
  if (!policy) return json(res, 400, { error: { message: 'Unknown AI feature.' } });

  // COPPA: nothing from an under-13 account goes to the AI provider until a
  // parent has signed consent.
  if (consentBlocked(caller)) {
    return json(res, 403, { error: { message: 'A parent needs to give consent before you can use Max.', code: 'consent_required' } });
  }
  if (ageMissing(caller)) {
    return json(res, 403, { error: { message: AGE_FIRST, code: 'age_required' } });
  }

  const clean = cleanAiMessages(body.messages, policy.maxInputChars);
  if (clean.error) return json(res, 400, { error: { message: clean.error } });

  // Crisis protocol (SB 243): a student's own message that reads as
  // self-harm or suicidal intent gets a fixed reply with crisis lines and
  // is never sent to the model. See safety-lib.js and /ai-safety.
  if ((intent === 'chat' || intent === 'hint') && safety.isCrisisMessage(safety.lastUserText(clean.messages))) {
    db.logActivity(caller.id, 'safety_resources_shown', {}).catch(() => {});
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      return res.end(safety.crisisSse(policy.model));
    }
    return json(res, 200, safety.crisisJson(policy.model));
  }

  const maxTokens = Math.max(1, Math.min(Math.floor(Number(body.max_tokens)) || policy.maxTokens, policy.maxTokens));
  const estUsd = estimateAiCost(policy.model, clean.chars + 4000, maxTokens);

  // Pro gate and spending limits (see aiSpendBlock). Free features (grading,
  // the course recommendation, the activity summary) have a small daily
  // dollar allowance per account; Pro features count against the monthly
  // allowance, with this call's worst-case cost reserved up front so
  // parallel requests can't run past it.
  // Every feature, grading included, is for paying subscribers only.
  const isFreeIntent = FREE_AI_INTENTS.has(intent);
  const blk = await proAiBlock(caller, estUsd);
  if (blk) return json(res, blk.status, { error: { message: blk.error, code: blk.code } });
  const spendBlk = await aiSpendBlock(caller.id, estUsd, isFreeIntent);
  if (spendBlk) return json(res, 429, { error: { message: spendBlk, code: 'ai_limit' } });

  // Grading quiz answers gets its own, larger hourly allowance, so chat
  // can't use up grading (or the other way round).
  const isGrade = intent === 'grade';
  const whoKey = 'user:' + caller.id;
  if (isGrade) {
    if (!rateLimitCheck('grade:' + whoKey, GRADE_LIMIT_PER_HOUR)) return json(res, 429, { error: { message: `Grading limit: ${GRADE_LIMIT_PER_HOUR} answers/hour.` } });
  } else if (!rateLimitCheck(whoKey)) {
    return json(res, 429, { error: { message: `Rate limit: ${RATE_LIMIT_PER_HOUR} requests/hour.` } });
  }
  if (!budgetCheck(isGrade ? 'grade' : 'general')) return json(res, 429, { error: { message: `Site has hit today's request cap. Resets at UTC midnight.` } });

  const callIntent = intent;
  const callModel = policy.model;
  let sysExtra = (policy.allowContext && typeof body.system_extra === 'string') ? body.system_extra.slice(0, 4000) : '';

  // Enrich personalised intents with the student's mastery profile.
  const PERSONALISED_INTENTS = ['lesson', 'hint', 'mistake', 'chat'];
  if (PERSONALISED_INTENTS.includes(intent)) {
    try {
      const me2 = await currentUser(req);
      if (me2) {
        const ins = await db.getStudentInsights(me2.id);
        const ov = ins.overview || {};
        const mastered = ov.sectionsMastered || 0;
        const attempted = ov.sectionsAttempted || 0;
        const acc = ov.overallAccuracy || 0;
        const trend = ins.recentTrend || 'steady';
        const hints = ov.totalHintsUsed || 0;

        const strengthLines = (ins.strengths || []).slice(0, 5).map(
          s => `${s.course_id} ${s.section_kind} sec${s.section_idx} (${s.mastery_level}, avg ${Math.round(Number(s.avg_score))}%)`
        );
        const weakLines = (ins.weaknesses || []).slice(0, 5).map(
          w => `${w.course_id} ${w.section_kind} sec${w.section_idx} (${w.mastery_level}, avg ${Math.round(Number(w.avg_score))}%)`
        );

        let ctx = `Student mastery profile:\n- Overall accuracy: ${acc}%. Trend: ${trend}. Sections mastered: ${mastered}/${attempted || mastered}.`;
        if (strengthLines.length) ctx += `\n- Strengths: ${strengthLines.join('; ')}.`;
        if (weakLines.length) ctx += `\n- Struggling with: ${weakLines.join('; ')}.`;
        if (hints > 0) ctx += `\n- Total hints used: ${hints}.`;

        // Behavior signals (rushing, struggling, focused, etc.)
        try {
          const signals = await db.getBehaviorSignals(me2.id, 5);
          if (signals.length) {
            const sigLines = signals.map(s => `${s.signal_type} (confidence ${s.confidence})`);
            ctx += `\n- Recent behavior signals: ${sigLines.join(', ')}.`;
          }
        } catch (_) { /* non-fatal */ }

        // Append to system_extra so it ends up in the non-cached dynamic block.
        sysExtra = sysExtra ? sysExtra + '\n\n' + ctx : ctx;
      }
    } catch (e) {
      // Non-fatal: mastery enrichment failure must not break the AI call.
      console.warn('proxyClaude: mastery enrichment failed', e.message || e);
    }
  }

  const outBody = {
    model: policy.model,
    max_tokens: maxTokens,
    system: prompts.buildSystem(intent, sysExtra || undefined),
    messages: clean.messages,
  };
  if (body.stream === true) outBody.stream = true;
  if (Number.isFinite(Number(body.temperature))) outBody.temperature = Math.max(0, Math.min(1, Number(body.temperature)));
  bodyStr = JSON.stringify(outBody);

  const callerUserId = caller.id;
  const callerEmail = caller.email;
  const releaseReservation = aiReserve(caller.id, estUsd);
  res.on('close', () => setTimeout(releaseReservation, 2000));

  const opts = {
    method: 'POST', hostname: 'api.anthropic.com', path: '/v1/messages',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01',
      'Content-Length': Buffer.byteLength(bodyStr)
    }
  };

  const upstream = https.request(opts, up => {
    res.writeHead(up.statusCode, up.headers);
    // We replace the simple `up.pipe(res)` with a chunk-by-chunk forwarder
    // so we can also parse the response for the `usage` field that Anthropic
    // returns (in the JSON body for non-streaming, and in message_start /
    // message_delta SSE events for streaming).
    const isStreaming = String(up.headers['content-type'] || '').includes('text/event-stream');
    let sseBuf = '';
    let bodyBuf = '';
    const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

    function ingestSseBlock(block) {
      const m = block.match(/^data: (.+)$/m);
      if (!m) return;
      let evt; try { evt = JSON.parse(m[1]); } catch { return; }
      if (evt.type === 'message_start' && evt.message && evt.message.usage) {
        const u = evt.message.usage;
        usage.input_tokens = u.input_tokens || 0;
        usage.cache_read_input_tokens = u.cache_read_input_tokens || 0;
        usage.cache_creation_input_tokens = u.cache_creation_input_tokens || 0;
        usage.output_tokens = u.output_tokens || 0;
      } else if (evt.type === 'message_delta' && evt.usage) {
        if (typeof evt.usage.output_tokens === 'number') usage.output_tokens = evt.usage.output_tokens;
      }
    }

    up.on('data', chunk => {
      res.write(chunk);
      if (up.statusCode >= 400) return;
      if (isStreaming) {
        sseBuf += chunk.toString('utf8');
        let nl;
        while ((nl = sseBuf.indexOf('\n\n')) !== -1) {
          ingestSseBlock(sseBuf.slice(0, nl));
          sseBuf = sseBuf.slice(nl + 2);
        }
      } else {
        bodyBuf += chunk.toString('utf8');
      }
    });

    up.on('end', () => {
      res.end();
      if (up.statusCode >= 400) return;
      if (!isStreaming && bodyBuf) {
        try {
          const parsed = JSON.parse(bodyBuf);
          if (parsed.usage) Object.assign(usage, parsed.usage);
        } catch { /* tolerate */ }
      }
      const totalIn = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
      if (totalIn > 0 || usage.output_tokens > 0) {
        const cost = computeCost(callModel, usage);
        recordAiUsage({
          userId: callerUserId,
          userEmail: callerEmail,
          intent: callIntent,
          model: callModel,
          inputTokens: usage.input_tokens || 0,
          outputTokens: usage.output_tokens || 0,
          cacheReadTokens: usage.cache_read_input_tokens || 0,
          cacheCreationTokens: usage.cache_creation_input_tokens || 0,
          costUsd: cost,
        }).catch(err => console.error('recordAiUsage failed:', err.message));
      }
    });
  });

  upstream.on('error', err => {
    console.warn('Anthropic request failed:', err.message);
    try { json(res, 502, { error: { message: 'The tutor is unavailable right now. Try again in a moment.' } }); }
    catch { /* response may already be partly written */ }
  });
  upstream.write(bodyStr); upstream.end();
}

// ---------- Static ----------
// Paths that are handled by the SPA's client-side router. Visiting one
// of these in a fresh tab should serve index.html so the client can
// inspect window.location and route into the right view.
// Keep in sync with ROUTES in router.js.
const SPA_ROUTES = new Set([
  '/admin', '/shop', '/about', '/why-atrium', '/faq', '/contact', '/privacy',
  '/terms', '/courses', '/profile', '/activity', '/favorites', '/achievements',
  '/leaderboard', '/curriculum', '/photo-atrium', '/parent', '/usage',
  '/sign-in', '/sign-up', '/pricing', '/upgrade', '/calculator', '/calendar',
  '/certificates', '/essay-grader', '/flashcards', '/formulas', '/notebook',
  '/learning-path', '/referral', '/sat-prep', '/ai-safety', '/study-tools',
]);
// Every address under these is a client-side route too (a course, topic,
// lesson, quiz, curriculum unit, or Photo Atrium result).
const SPA_PREFIXES = ['/courses/', '/curriculum/', '/photo-atrium/'];

// Only files the site actually uses are served: the page, its stylesheet,
// the scripts index.html loads, quiz expansion scripts, and root-level icons
// and crawler files. Everything else in the project folder (server code,
// prompts, docs, data) stays private, including files added later.
const PUBLIC_FILES = new Set(['/index.html', '/styles.css']);
try {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  for (const m of html.matchAll(/<script[^>]*\ssrc="(\/[\w.-]+\.js)"/g)) PUBLIC_FILES.add(m[1]);
} catch (e) { console.warn('Could not read index.html for the public file list:', e.message); }
const PUBLIC_ROOT_EXTS = new Set(['.png', '.ico', '.svg', '.jpg', '.webp', '.webmanifest', '.txt', '.xml']);

function isPublicPath(urlPath) {
  if (PUBLIC_FILES.has(urlPath)) return true;
  const parts = urlPath.split('/'); // ['', 'file'] or ['', 'dir', 'file']
  if (parts.length === 2) return PUBLIC_ROOT_EXTS.has(path.extname(urlPath).toLowerCase()) && !parts[1].startsWith('.');
  if (parts.length === 3 && parts[1] === 'expansions') return /^[\w-]+\.js$/.test(parts[2]);
  return false;
}

function serveStatic(req, res) {
  let urlPath;
  try { urlPath = decodeURIComponent(req.url.split('?')[0]); }
  catch (_e) { res.writeHead(400); return res.end('400'); }
  if (urlPath === '/') urlPath = '/index.html';
  // SPA route fallthrough: serve index.html for known client-side routes.
  if (urlPath.length > 1 && urlPath.endsWith('/')) urlPath = urlPath.slice(0, -1);
  if (SPA_ROUTES.has(urlPath.toLowerCase()) || (SPA_PREFIXES.some(p => urlPath.startsWith(p)) && !path.extname(urlPath))) urlPath = '/index.html';
  if (!isPublicPath(urlPath)) { res.writeHead(404); return res.end('404'); }
  const filePath = path.join(ROOT, urlPath);
  if (!filePath.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end('403'); }
  const base = path.basename(filePath);
  if (base === '.apikey' || base === 'server.js' || base === 'db.js' || base === 'email.js'
      || base === 'data.json' || base === 'package.json' || base === 'package-lock.json'
      || base.startsWith('.')) {
    res.writeHead(404); return res.end('404');
  }
  if (filePath.includes(path.sep + 'tools' + path.sep)) { res.writeHead(404); return res.end('404'); }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404); return res.end('404'); }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
}

// Content-Security-Policy. Inline scripts and onclick attributes are still
// used across index.html, so 'unsafe-inline' stays for scripts; the policy
// still blocks scripts and data going to any other site, plugins, framing
// and <base> tricks. MathJax and Mermaid load from jsDelivr.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'self' https://cdn.jsdelivr.net",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
].join('; ');

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // same-origin fetches from older browsers, server-to-server (Stripe)
  if (origin === 'null') return false;
  try {
    const host = new URL(origin).host;
    return host === req.headers.host || host === new URL(SITE_URL_FOR_ORIGIN).host;
  } catch (_) { return false; }
}
const SITE_URL_FOR_ORIGIN = process.env.SITE_URL || 'https://atriuminstitute.ai';

// ---------- Router ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = req.url.split('?')[0];
    // Baseline security headers on every response.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (SECURE_COOKIES) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), payment=()');
    // Cross-site requests can't change anything: a state-changing API call
    // whose Origin is another site is refused. (Stripe's webhook sends no
    // Origin; its signature is checked instead.)
    if (url.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) {
      return json(res, 403, { error: 'Cross-site request refused.' });
    }
    if (url.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    if (url.startsWith('/api/admin') || url === '/admin') res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    // Auth
    if (url === '/api/auth/signup' && req.method === 'POST') return await handleSignupOrLogin(req, res);
    if (url === '/api/auth/verify' && req.method === 'POST') return await handleVerify(req, res);
    if (url === '/api/auth/logout' && req.method === 'POST') return await handleLogout(req, res);
    if (url === '/api/auth/google' && req.method === 'GET') return await handleGoogleStart(req, res);
    if (url === '/api/auth/google/callback' && req.method === 'GET') return await handleGoogleCallback(req, res);
    if (url === '/api/auth/me' && req.method === 'GET') return await handleMe(req, res);
    // Public, unauthenticated config so the landing page can decide
    // whether to show the pricing card without doing a /me round-trip.
    if (url === '/api/config' && req.method === 'GET') return await handleGetConfig(req, res);
    // Curriculum reference (public read).
    if (url === '/api/curriculum/subjects' && req.method === 'GET') return await handleGetCurriculumSubjects(req, res);
    if (url === '/api/curriculum/courses' && req.method === 'GET') return await handleGetCurriculumCourses(req, res);
    if (url.startsWith('/api/curriculum/courses/') && req.method === 'GET') {
      const id = url.slice('/api/curriculum/courses/'.length);
      return await handleGetCurriculumCourseFull(req, res, id);
    }
    // Time tracking + activity rollups.
    if (url === '/api/me/heartbeat' && req.method === 'POST') return await handleHeartbeat(req, res);
    if (url === '/api/me/activity-summary' && req.method === 'GET') return await handleGetMyActivitySummary(req, res);
    // Gamification.
    if (url === '/api/me/ai-allowance' && req.method === 'GET') return await handleGetAiAllowance(req, res);
    if (url === '/api/me/streaks' && req.method === 'GET') return await handleGetMyStreaks(req, res);
    if (url === '/api/me/achievements' && req.method === 'GET') return await handleGetMyAchievements(req, res);
    if (url === '/api/me/points' && req.method === 'GET') return await handleGetMyPoints(req, res);
    // Rewards shop.
    if (url === '/api/me/shop' && req.method === 'GET') return await handleGetShop(req, res);
    if (url === '/api/me/shop/buy' && req.method === 'POST') return await handleShopBuy(req, res);
    if (url === '/api/me/shop/equip' && req.method === 'POST') return await handleShopEquip(req, res);
    if (url === '/api/me/referral' && req.method === 'GET') return await handleGetReferral(req, res);
    if (url === '/api/me/learning-path' && req.method === 'GET') return await handleGetLearningPath(req, res);
    if (url === '/api/placement/math' && req.method === 'GET') return await handleGetMathPlacement(req, res);
    if (url === '/api/placement/math/start' && req.method === 'POST') return await handleStartMathPlacement(req, res);
    if (url === '/api/placement/math/answer' && req.method === 'POST') return await handleAnswerMathPlacement(req, res);
    if (url === '/api/placement/english' && req.method === 'GET') return await handleGetEnglishPlacement(req, res);
    if (url === '/api/placement/english/start' && req.method === 'POST') return await handleStartEnglishPlacement(req, res);
    if (url === '/api/placement/english/answer' && req.method === 'POST') return await handleAnswerEnglishPlacement(req, res);
    if (url === '/api/placement/english/ap' && req.method === 'POST') return await handleEnglishPlacementAP(req, res);
    if (url === '/api/me/learning-path' && req.method === 'POST') return await handleSaveLearningPath(req, res);
    if (url.startsWith('/api/school-districts/search') && req.method === 'GET') return await handleSearchSchoolDistricts(req, res);
    if (url === '/api/me/survey' && req.method === 'POST') return await handleSaveSurvey(req, res);
    if (url === '/api/me/survey/skip' && req.method === 'POST') return await handleSkipSurvey(req, res);
    if (url === '/api/me/account/delete' && req.method === 'POST') return await handleDeleteAccount(req, res);
    if (url === '/api/photo-atrium/solve' && req.method === 'POST') return await handlePhotoSolve(req, res);
    if (url === '/api/photo-atrium/re-solve' && req.method === 'POST') return await handlePhotoReSolve(req, res);
    if (url === '/api/photo-atrium/list' && req.method === 'GET') return await handlePhotoList(req, res);
    if (url.startsWith('/api/photo-atrium/') && req.method === 'GET') {
      const id = url.slice('/api/photo-atrium/'.length);
      return await handlePhotoGet(req, res, id);
    }
    if (url.startsWith('/api/photo-atrium/') && req.method === 'DELETE') {
      const id = url.slice('/api/photo-atrium/'.length);
      return await handlePhotoDelete(req, res, id);
    }
    if (url === '/api/leaderboard' && req.method === 'GET') return await handleGetLeaderboard(req, res);
    if (url === '/api/problem-of-day' && req.method === 'GET') return await handleGetPOD(req, res);
    if (url === '/api/problem-of-day/attempt' && req.method === 'POST') return await handlePostPODAttempt(req, res);
    // Favorites (signed-in user only).
    if (url === '/api/me/favorites' && req.method === 'GET') return await handleListFavorites(req, res);
    if (url === '/api/me/favorites' && req.method === 'POST') return await handleAddFavorite(req, res);
    if (url === '/api/me/favorites' && req.method === 'DELETE') return await handleRemoveFavorite(req, res);
    // Curriculum quiz (cache + on-demand AI generation).
    if (url === '/api/curriculum/quiz' && req.method === 'POST') return await handleGetCurriculumQuiz(req, res);
    // Profile, links
    if (url === '/api/me/profile' && req.method === 'POST') return await handleUpdateProfile(req, res);
    if (url === '/api/me/rich-profile' && req.method === 'GET') return await handleGetRichProfile(req, res);
    if (url === '/api/me/rich-profile' && req.method === 'POST') return await handleSaveRichProfile(req, res);
    if (url === '/api/me/links' && req.method === 'POST') return await handleCreateLink(req, res);
    if (url === '/api/me/links/pending' && req.method === 'GET') return await handleListPendingLinks(req, res);
    if (url.startsWith('/api/me/links/') && url.endsWith('/approve') && req.method === 'POST') {
      const id = url.slice('/api/me/links/'.length, -('/approve'.length));
      return await handleApproveLink(req, res, id);
    }
    if (url.startsWith('/api/me/links/') && url.endsWith('/reject') && req.method === 'POST') {
      const id = url.slice('/api/me/links/'.length, -('/reject'.length));
      return await handleRejectLink(req, res, id);
    }
    if (url.startsWith('/api/me/links/') && req.method === 'DELETE') {
      return await handleDeleteLink(req, res, url.slice('/api/me/links/'.length));
    }
    // Public unsubscribe (no auth — signed token).
    if (url === '/unsubscribe' && req.method === 'GET') return await handleUnsubscribe(req, res);
    // Cron-pingable reminder + digest dispatcher.
    if (url === '/api/cron/send-reminders' && req.method === 'POST') return await handleCronSendReminders(req, res);
    // Progress
    if (url === '/api/progress' && req.method === 'GET') return await handleGetAllProgress(req, res);
    if (url === '/api/progress' && req.method === 'POST') return await handleSaveProgress(req, res);
    // Activity + quiz attempts (own)
    if (url === '/api/me/quiz-attempts' && req.method === 'POST') return await handleLogQuizAttempt(req, res);
    if (url === '/api/me/quiz-attempts' && req.method === 'GET') return await handleGetMyQuizAttempts(req, res);
    if (url === '/api/me/activity' && req.method === 'POST') return await handleLogClientActivity(req, res);
    if (url === '/api/me/activity' && req.method === 'GET') return await handleGetMyActivity(req, res);
    if (url === '/api/me/weak-sections' && req.method === 'GET') return await handleGetMyWeakSections(req, res);
    if (url === '/api/me/review-queue' && req.method === 'GET') return await handleGetReviewQueue(req, res);
    if (url === '/api/me/study-plan' && req.method === 'GET') return await handleGetStudyPlan(req, res);
    if (url === '/api/me/study-plan' && req.method === 'POST') return await handleCreateStudyPlan(req, res);
    if (url === '/api/me/study-plan' && req.method === 'DELETE') return await handleDeleteStudyPlan(req, res);
    // Student insights + adaptive difficulty.
    if (url === '/api/student-insights' && req.method === 'GET') return await handleGetStudentInsights(req, res);
    if (url === '/api/section-mastery' && req.method === 'GET') return await handleGetSectionMastery(req, res);
    if (url === '/api/adaptive-difficulty' && req.method === 'GET') return await handleGetAdaptiveDifficulty(req, res);
    // Behavior tracking.
    if (url === '/api/behavior/events' && req.method === 'POST') return await handleBehaviorEvents(req, res);
    if (url === '/api/behavior/summary' && req.method === 'GET') return await handleBehaviorSummary(req, res);
    // Admin (owner account only, after step-up verification; admin-guard.js).
    if (url === '/api/admin/auth/status' && req.method === 'GET') return await handleAdminAuthStatus(req, res);
    if (url === '/api/admin/auth/send' && req.method === 'POST') return await handleAdminAuthSend(req, res);
    if (url === '/api/admin/auth/verify' && req.method === 'POST') return await handleAdminAuthVerify(req, res);
    if (url === '/api/admin/auth/lock' && req.method === 'POST') return await handleAdminAuthLock(req, res);
    if (url === '/api/admin/audit' && req.method === 'GET') return await handleAdminAudit(req, res);
    if (url === '/api/admin/stats' && req.method === 'GET') return await handleAdminStats(req, res);
    if (url === '/api/admin/users' && req.method === 'GET') return await handleAdminUsers(req, res);
    if (url === '/api/admin/activity' && req.method === 'GET') return await handleAdminActivity(req, res);
    if (url === '/api/admin/activity-summary' && req.method === 'GET') return await handleGetAdminActivitySummary(req, res);
    if (url === '/api/admin/quiz-analytics' && req.method === 'GET') return await handleAdminQuizAnalytics(req, res);
    if (url === '/api/admin/cost-chart' && req.method === 'GET') return await handleAdminCostChart(req, res);
    if (url === '/api/admin/sessions' && req.method === 'GET') return await handleAdminSessions(req, res);
    if (url === '/api/admin/links' && req.method === 'GET') return await handleAdminLinks(req, res);
    if (url === '/api/admin/lessons' && req.method === 'GET') return await handleAdminLessons(req, res);
    if (url === '/api/admin/prebuild-lessons' && req.method === 'POST') return await handleAdminPrebuildStart(req, res);
    if (url === '/api/admin/prebuild-lessons' && req.method === 'GET') return await handleAdminPrebuildStatus(req, res);
    if (url === '/api/admin/prebuild-lessons/cancel' && req.method === 'POST') return await handleAdminPrebuildCancel(req, res);
    {
      const mUserDetail = url.match(/^\/api\/admin\/users\/([0-9a-f-]+)$/);
      if (mUserDetail) {
        if (req.method === 'GET') return await handleAdminUserDetail(req, res, mUserDetail[1]);
        if (req.method === 'PATCH' || req.method === 'POST') return await handleAdminUpdateUser(req, res, mUserDetail[1]);
        if (req.method === 'DELETE') return await handleAdminDeleteUser(req, res, mUserDetail[1]);
      }
      const mSession = url.match(/^\/api\/admin\/sessions\/([0-9a-f]+)$/);
      if (mSession && req.method === 'DELETE') return await handleAdminRevokeSession(req, res, mSession[1]);
    }
    if (url === '/api/me/token-usage' && req.method === 'GET') return await handleGetMyTokenUsage(req, res);
    if (url === '/api/me/token-usage/summary' && req.method === 'GET') return await handleGetMyTokenUsageSummary(req, res);
    // Cached lessons: POST returns the cached lesson or generates+caches it; DELETE busts the cache.
    if (url === '/api/lessons' && req.method === 'POST') return await handleGetLesson(req, res);
    if (url === '/api/lessons' && req.method === 'DELETE') return await handleClearLesson(req, res);
    // Parent dashboard
    if (url === '/api/parent/students' && req.method === 'GET') return await handleListLinkedStudents(req, res);
    if (url === '/api/parent/consent' && req.method === 'POST') return await handleParentConsent(req, res);
    if (url === '/api/me/export' && req.method === 'GET') return await handleMyExport(req, res);
    {
      const m2 = url.match(/^\/api\/parent\/students\/([0-9a-f-]+)\/(export|revoke-consent)$/);
      if (m2 && req.method === 'GET' && m2[2] === 'export') return await handleParentExport(req, res, m2[1]);
      if (m2 && req.method === 'POST' && m2[2] === 'revoke-consent') return await handleParentRevokeConsent(req, res, m2[1]);
    }
    {
      const m = url.match(/^\/api\/parent\/students\/([0-9a-f-]+)\/(activity|activity-summary|quiz-attempts|weak-sections|progress|profile|study-plan|authorise-reminders)$/);
      if (m) {
        const [, studentId, kind] = m;
        if (req.method === 'GET' && kind === 'activity') return await handleStudentActivity(req, res, studentId);
        if (req.method === 'GET' && kind === 'activity-summary') return await handleGetParentStudentSummary(req, res, studentId);
        if (req.method === 'GET' && kind === 'quiz-attempts') return await handleStudentQuizAttempts(req, res, studentId);
        if (req.method === 'GET' && kind === 'weak-sections') return await handleStudentWeakSections(req, res, studentId);
        if (req.method === 'GET' && kind === 'progress') return await handleStudentProgress(req, res, studentId);
        if (req.method === 'GET' && kind === 'profile') return await handleStudentProfile(req, res, studentId);
        if (req.method === 'GET' && kind === 'study-plan') return await handleStudentStudyPlan(req, res, studentId);
        if (req.method === 'POST' && kind === 'authorise-reminders') return await handleParentAuthoriseReminders(req, res, studentId);
      }
    }
    // Stripe
    if (url === '/api/stripe/checkout' && req.method === 'POST') return await handleStripeCheckout(req, res);
    if (url === '/api/stripe/portal'   && req.method === 'POST') return await handleStripePortal(req, res);
    if (url === '/api/stripe/webhook'  && req.method === 'POST') return await handleStripeWebhook(req, res);
    // Claude proxy
    if (url.startsWith('/api/claude')) return await proxyClaude(req, res);
    // Static
    serveStatic(req, res);
  } catch (e) {
    console.error('Server error:', e);
    json(res, 500, { error: 'Internal error' });
  }
});

// Periodic cleanup of expired codes/sessions
setInterval(() => {
  db.cleanup().catch(err => console.error('cleanup failed:', err.message));
}, 60 * 60 * 1000);

// Defense in depth: any promise rejection that somehow escapes a
// request handler should NOT take the whole Node process down. Log it
// and continue serving. Same for synchronous uncaught exceptions in
// background tasks (the cleanup interval, etc).
process.on('unhandledRejection', (reason) => {
  console.error('UNHANDLED REJECTION:', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT EXCEPTION:', err && err.stack ? err.stack : err);
});

// Auto-migrate: apply db/schema.sql on startup (Postgres only, idempotent).
(async () => {
  if (db.backend === 'postgres' && db._pool) {
    try {
      const fs = require('fs');
      const path = require('path');
      const sql = fs.readFileSync(path.join(__dirname, 'db', 'schema.sql'), 'utf8');
      await db._pool.query(sql);
      console.log('Auto-migration: schema.sql applied');
    } catch (e) {
      console.error('Auto-migration failed (non-fatal):', e.message);
    }
    // Keep the curriculum tables in step with curriculum/*.json, so a new
    // or edited course ships with a normal deploy. No-op when unchanged.
    try {
      await require('./curriculum-import-lib').syncCurriculum(db._pool);
    } catch (e) {
      console.error('Curriculum sync failed (non-fatal):', e.message);
    }
  }
})();

server.listen(PORT, () => {
  console.log(`Atrium Institute running at http://localhost:${PORT}`);
  console.log(`DB backend: ${db.backend}`);
  console.log(API_KEY ? 'Max (AI tutor): enabled' : 'Max disabled (no ANTHROPIC_API_KEY)');
  console.log(process.env.RESEND_API_KEY ? 'Email: Resend' : 'Email: console (set RESEND_API_KEY for real email)');
  console.log(`Rate limit: ${RATE_LIMIT_PER_HOUR} req/hr per student (or IP)   Daily cap: ${DAILY_REQUEST_CAP} req/day + ${DAILY_GRADE_CAP} grading`);
});

// Exposed for tests only. Requiring this file also starts the server (harmless
// in tests — they exit after asserting). Not used by the production entrypoint.
module.exports = {
  _measuredLevels, _targetDifficulty, _pickPersonalisedPOD, _buildCandidatePool, _buildPODProfile,
  processStripeEvent, recordAiUsage, computeCost,
};
