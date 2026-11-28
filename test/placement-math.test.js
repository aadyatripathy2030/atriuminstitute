// Math placement test: item bank integrity, typed-answer checking, scoring,
// routing, a pre-launch simulation (spec M11), and the API end to end.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const bank = require('../placement-math-bank');
const eng = require('../placement-engine');
const pm = require('../placement-math');

const ROOT = path.join(__dirname, '..');
const { fetch } = globalThis;

test('item bank is well formed', () => {
  const ids = new Set();
  for (const it of bank.ITEMS) {
    assert.ok(!ids.has(it.id), 'duplicate id ' + it.id); ids.add(it.id);
    assert.ok(bank.MODULES[it.mod], it.id + ' module');
    assert.ok(bank.SKILL_UNITS[it.skill], it.id + ' skill has a power-up unit: ' + it.skill);
    assert.ok(bank.DOMAIN_NAMES[it.dom], it.id + ' domain');
    assert.ok(it.g >= 6 && it.g <= 13, it.id + ' course index');
    if (it.fmt === 'mc') {
      assert.strictEqual(it.choices.length, 4, it.id + ' has 4 choices');
      assert.strictEqual(new Set(it.choices).size, 4, it.id + ' choices are distinct');
      assert.ok(Number.isInteger(it.key) && it.key >= 0 && it.key < 4, it.id + ' key');
      assert.ok(!it.mal || !(it.key in it.mal), it.id + ' key is not tagged as a mistake');
    } else {
      assert.strictEqual(it.fmt, 'num', it.id + ' format');
      assert.ok(Number.isFinite(it.key.v), it.id + ' numeric key');
    }
  }
  for (const [mod, m] of Object.entries(bank.MODULES)) {
    const n = bank.moduleItems(mod).length;
    assert.strictEqual(n, m.stage === 4 ? 6 : 8, `${mod} has ${n} items`);
  }
  for (const [name, e] of Object.entries(bank.ENROLLED)) assert.ok(pm.COURSE_NAMES[e.course], name + ' maps to a course');
  for (let i = 1; i < bank.CUTS.length; i++) assert.ok(bank.CUTS[i] > bank.CUTS[i - 1], 'cuts ascend');
});

test('typed answers: equivalent forms are accepted, wrong ones are not', () => {
  const ok = (raw, v) => assert.ok(eng.numMatches(raw, { v }), `${raw} should equal ${v}`);
  const no = (raw, v) => assert.ok(!eng.numMatches(raw, { v }), `${raw} should not equal ${v}`);
  ok('1.5', 1.5); ok('3/2', 1.5); ok('1 1/2', 1.5); ok(' 6/4 ', 1.5);
  ok('-5', -5); ok('−5', -5); ok('x = -5', -5); ok('x=-5', -5);
  ok('-2/3', -2 / 3); ok('-24/36', -2 / 3); ok('2/-3', -2 / 3); ok('-0.67', -2 / 3); ok('-0.667', -2 / 3);
  ok('$51', 51); ok('51 dollars', 51); ok('51.00', 51); ok('250 miles', 250); ok('1,000', 1000);
  ok('1/36', 1 / 36); ok('0.028', 1 / 36);
  ok('7.85', 7.85); no('7.8', 7.85); no('7.9', 7.85);
  no('-0.6', -2 / 3); no('5', -5); no('', 3); no('abc', 3); no('3/0', 3); no('2x', 2);
});

test('scoring: more right answers means a higher estimate; rapid guesses are ignored', () => {
  const items = bank.moduleItems('R');
  const resp = correct => items.map((it, i) => ({ b: bank.seedB(it), c: eng.guessFloor(it), correct: correct(i), rapid: false }));
  const low = eng.posterior(resp(() => false), { mu: 0, sd: 1 });
  const mid = eng.posterior(resp(i => i < 4), { mu: 0, sd: 1 });
  const high = eng.posterior(resp(() => true), { mu: 0, sd: 1 });
  assert.ok(low.eap < mid.eap && mid.eap < high.eap, 'monotone');
  const rapid = resp(() => false).map(r => ({ ...r, rapid: true }));
  assert.ok(Math.abs(eng.posterior(rapid, { mu: 0.5, sd: 1 }).eap - 0.5) < 0.05, 'all-rapid leaves the prior');
  const probs = eng.levelProbs(high.post, bank.CUTS);
  assert.ok(Math.abs(probs.reduce((a, b) => a + b, 0) - 1) < 1e-9, 'level probabilities sum to 1');
  assert.strictEqual(eng.routeBand(-1), 'L'); assert.strictEqual(eng.routeBand(0.5), 'M'); assert.strictEqual(eng.routeBand(2), 'H');
});

// Answer every question the way a student at `level` would, `secs` per item.
function runStudent(mathClass, answerFn, secs = 30) {
  const s = pm.startSession(mathClass, 0);
  let t = 0;
  while (!s.done) {
    const shown = pm.nextItem(s, t);
    const it = bank.BY_ID[shown.id];
    const right = answerFn(it);
    let a;
    if (it.fmt === 'mc') a = shown.choices.indexOf(it.choices[right ? it.key : (it.key + 1) % 4]);
    else a = right ? String(it.key.v) : '999';
    t += secs * 1000;
    pm.answer(s, shown.id, a, t);
  }
  return { session: s, result: pm.result(s) };
}

test('flow: routing, shuffled choices, probes and the starting course', () => {
  // A student who gets everything up to Grade 8 right and nothing above it.
  const r8 = runStudent(null, it => it.g <= 8).result;
  assert.ok(['m8', 'a1'].includes(r8.level), 'places around Grade 8 / Algebra 1, got ' + r8.level);
  assert.strictEqual(r8.lowConfidence, false);
  assert.ok(r8.answered >= 16 && r8.answered <= 30, 'length ' + r8.answered);

  // Everything right, says they take calculus: calculus probe runs, BC from the probe.
  const top = runStudent('Calculus (AB / BC)', () => true);
  const allRight = runStudent('Calculus (AP Calc AB / BC)', () => true).result;
  assert.strictEqual(top.result.level, 'pcc');
  assert.ok(allRight.calc && allRight.calc.ab === 4 && allRight.calc.bc === 2, 'calc probe ran');
  assert.strictEqual(allRight.course, 'ap-calc-bc');
  assert.strictEqual(allRight.unit, 9, 'starts at the BC-only units');

  // Enrolled in Algebra 1 but only Grade 6 skills: recommend lower course, class still offered.
  const behind = runStudent('Algebra 1', it => it.g <= 6).result;
  assert.ok(behind.levelIndex <= 1, 'level ' + behind.level);
  assert.strictEqual(behind.why, 'two-below');
  assert.strictEqual(behind.alt, 'algebra1');
  assert.ok(behind.powerUps.length >= 1 && behind.powerUps.length <= 4, 'power-ups');
  assert.ok(behind.powerUps.every(p => pm.COURSE_NAMES[p.course]), 'power-ups point at real courses');

  // Statistics students get the stats probe and stay in AP Stats.
  const stats = runStudent('Statistics / AP Stats', it => it.g <= 11).result;
  assert.strictEqual(stats.course, 'ap-stats');
  assert.ok(stats.stats && stats.stats.of === 6, 'stats probe ran');

  // Rushing: every answer in 1 second → low confidence, no placement claim.
  const rushed = runStudent('Algebra 1', () => true, 1).result;
  assert.strictEqual(rushed.lowConfidence, true);
});

test('pre-launch simulation: at least 95% placed within one level (spec M11)', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const gauss = () => { let u = 0, v = 0; while (!u) u = rnd(); while (!v) v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  // True difficulties differ from the seed guesses by SD 0.7 logits.
  const trueB = {}; for (const it of bank.ITEMS) trueB[it.id] = bank.seedB(it) + 0.7 * gauss();
  const classes = Object.keys(bank.ENROLLED).filter(k => !bank.ENROLLED[k].stats);
  const N = 1500; let within = 0, exact = 0, items = 0;
  for (let n = 0; n < N; n++) {
    const theta = 0.7 + 1.5 * gauss();
    const tl = eng.levelOf(theta, bank.CUTS);
    let cls = null;
    if (rnd() > 0.15) {
      const l = Math.max(0, Math.min(6, tl + (rnd() < 0.4 ? (rnd() < 0.5 ? -1 : 1) : 0)));
      const opts = classes.filter(c => bank.ENROLLED[c].level === l);
      cls = opts[Math.floor(rnd() * opts.length)];
    }
    const { result } = runStudent(cls, it => rnd() < eng.pCorrect(theta, trueB[it.id], eng.guessFloor(it)));
    items += result.answered;
    if (Math.abs(result.levelIndex - tl) <= 1) within++;
    if (result.levelIndex === tl) exact++;
  }
  assert.ok(within / N >= 0.95, `within one level ${(100 * within / N).toFixed(1)}%`);
  assert.ok(exact / N >= 0.6, `exact ${(100 * exact / N).toFixed(1)}%`);
  assert.ok(items / N <= 26, `mean length ${(items / N).toFixed(1)}`);
});

test('placement API end to end', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-place-'));
  const PORT = 21000 + Math.floor(Math.random() * 900);
  const BASE = `http://127.0.0.1:${PORT}`;
  let out = '';
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(tmp, 'db.json'), DATABASE_URL: '', RESEND_API_KEY: '', RENDER: '', NODE_ENV: 'test' } });
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  t.after(async () => {
    if (child.exitCode === null) await new Promise(r => { child.once('exit', r); child.kill(); });
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  for (let i = 0; i < 80; i++) { try { await fetch(BASE + '/api/config'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }

  const login = async (email, age) => {
    const from = out.length;
    const r = await fetch(BASE + '/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({ email, role: 'student', age }) });
    assert.ok(r.ok, 'signup ' + r.status);
    let code;
    for (let i = 0; i < 50 && !code; i++) { const m = out.slice(from).match(/VERIFICATION CODE[\s\S]*?→\s+(\d{6})/); if (m) code = m[1]; else await new Promise(r2 => setTimeout(r2, 50)); }
    const v = await fetch(BASE + '/api/auth/verify', { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ email, code }) });
    return (v.headers.get('set-cookie') || '').match(/atrium_session=([^;]+)/)[1];
  };
  const call = (session, p, body) => fetch(BASE + p, body === undefined ? { headers: { cookie: 'atrium_session=' + session } } : {
    method: 'POST', headers: { cookie: 'atrium_session=' + session, 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(body) });

  assert.strictEqual((await fetch(BASE + '/api/placement/math')).status, 401, 'signed out');

  const kid = await login('placer@example.com', 15);
  const start = await (await call(kid, '/api/placement/math/start', { mathClass: 'Algebra 1' })).json();
  const first = start.active.item;
  assert.ok(first && first.id && first.stem, 'first question served');
  assert.strictEqual(first.key, undefined, 'no answer key sent');
  assert.strictEqual(first.mal, undefined, 'no mistake tags sent');
  assert.ok(!JSON.stringify(start).includes('"key"'), 'nothing key-like in the payload');

  // Answering a question that isn't the current one is refused.
  assert.strictEqual((await call(kid, '/api/placement/math/answer', { id: 'C6', answer: '3' })).status, 409);

  // Resume returns the same question.
  const resumed = await (await call(kid, '/api/placement/math')).json();
  assert.strictEqual(resumed.active.item.id, first.id);

  // Rush through: answers arrive instantly, so the result is low confidence.
  let item = first, last, pauses = 0, n = 0;
  while (item && n < 40) {
    const r = await (await call(kid, '/api/placement/math/answer', { id: item.id, answer: item.choices ? 0 : '1' })).json();
    n++; if (r.pause) pauses++;
    if (r.done) { last = r; break; }
    item = r.active.item;
  }
  assert.ok(last && last.done, 'test finished after ' + n + ' answers');
  assert.strictEqual(last.result.lowConfidence, true, 'rushed test is flagged');
  assert.ok(pauses >= 1, 'the slow-down pause was offered');
  const after = await (await call(kid, '/api/placement/math')).json();
  assert.strictEqual(after.active, null);
  assert.strictEqual(after.result.lowConfidence, true, 'result saved');

  // Placement data and other server-owned keys can't be read or written through /api/progress.
  const prog = await (await call(kid, '/api/progress')).json();
  assert.ok(!Object.keys(prog.progress).some(k => k.startsWith('placement_')), 'placement keys hidden from /api/progress');
  assert.strictEqual((await call(kid, '/api/progress', { key: 'placement_math_v1', data: { latest: { level: 'pcc' } } })).status, 403);
  assert.strictEqual((await call(kid, '/api/progress', { key: 'shop_v1', data: { owned: ['diamond'] } })).status, 403);
  assert.strictEqual((await call(kid, '/api/progress', { key: 'mathcourse_profile_v1', data: { name: 'Kid' } })).status, 200);

  // Under 13 without a parent's consent: blocked.
  const young = await login('young@example.com', 11);
  const yr = await call(young, '/api/placement/math/start', { mathClass: 'Grade 6 Math' });
  assert.strictEqual(yr.status, 403);
  assert.strictEqual((await yr.json()).code, 'consent_required');
});
