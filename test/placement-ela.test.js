// English placement test: item bank integrity, routing, the AP offer, the
// starting-course rules (spec E8), a pre-launch simulation (spec E11) and
// the API end to end.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const bank = require('../placement-ela-bank');
const eng = require('../placement-engine');
const pe = require('../placement-ela');

const ROOT = path.join(__dirname, '..');
const { fetch } = globalThis;

test('English item bank is well formed', () => {
  const ids = new Set();
  for (const it of bank.ITEMS) {
    assert.ok(!ids.has(it.id), 'duplicate id ' + it.id); ids.add(it.id);
    assert.ok(bank.MODULES[it.mod], it.id + ' module');
    assert.ok(bank.DOMAIN_NAMES[it.dom], it.id + ' domain');
    assert.ok(it.g >= 6 && it.g <= 12, it.id + ' grade');
    assert.strictEqual(it.fmt, 'mc', it.id + ' is multiple choice');
    assert.strictEqual(it.choices.length, 4, it.id + ' has 4 choices');
    assert.strictEqual(new Set(it.choices).size, 4, it.id + ' choices are distinct');
    assert.ok(!it.mal || it.mal[0] === null, it.id + ' key is not tagged as a mistake');
    assert.ok(!it.stem.includes('______') || it.stem.includes('mp-blank'), it.id + ' blanks use the styled blank');
    if (it.passage) assert.ok(bank.PASSAGES[it.passage], it.id + ' passage exists');
    if (it.dom === 'conv') assert.ok(it.tier === 'ms' || it.tier === 'hs', it.id + ' conventions tier');
    if (it.dom === 'conv' || it.dom === 'rev') assert.ok(bank.SKILL_UNITS[it.skill], it.id + ' skill has an add-on unit');
  }
  const counts = { R: 12, L: 14, M: 14, H: 14, AP: 9 };
  for (const [mod, n] of Object.entries(counts)) assert.strictEqual(bank.moduleItems(mod).length, n, mod + ' size');
  for (const [name, e] of Object.entries(bank.ENROLLED)) assert.ok(pe.COURSE_NAMES[e.course], name + ' maps to a course');
  for (const l of bank.LEVELS) assert.ok(pe.COURSE_NAMES[l.course], l.id + ' maps to a course');
  for (let i = 1; i < bank.CUTS.length; i++) assert.ok(bank.CUTS[i] > bank.CUTS[i - 1], 'cuts ascend');
  // Spec E2: each band module has 1 informational set, 1 literary set and 5 language items.
  for (const mod of ['L', 'M', 'H']) {
    const items = bank.moduleItems(mod);
    assert.strictEqual(items.filter(i => i.dom === 'conv' || i.dom === 'rev').length, 5, mod + ' language items');
    assert.strictEqual(new Set(items.filter(i => i.passage).map(i => i.passage)).size, 2, mod + ' passage sets');
  }
});

// Answer every question with right = f(item); returns the finished session.
function run(cls, grade, rightFn, opts = {}) {
  let t = 1000;
  const s = pe.startSession(cls, grade, t);
  while (!s.done) {
    if (s.offer) { pe.chooseAP(s, !!opts.takeAP); continue; }
    const item = pe.nextItem(s, t);
    assert.ok(!('key' in item) && !('mal' in item), 'no key or mistake tags sent');
    const it = bank.BY_ID[item.id];
    const right = rightFn(it);
    const shown = right ? item.choices.indexOf(it.choices[0]) : item.choices.findIndex(c => c !== it.choices[0]);
    t += opts.secs ? opts.secs * 1000 : 40000;
    const r = pe.answer(s, item.id, shown, t);
    assert.ok(r.ok, r.error);
  }
  return s;
}

test('NO CHANGE stays first, and the shuffle maps answers back correctly', () => {
  const s = pe.startSession('Grade 9 English', '9th', 12345);
  s.queue = ['ER8']; s.stage = 1;
  const item = pe.nextItem(s, 12345);
  assert.strictEqual(item.choices[0], 'NO CHANGE');
  pe.answer(s, 'ER8', item.choices.indexOf('was'), 20000);
  assert.strictEqual(s.responses[0].correct, true);
});

test('flow: routing, AP offer and starting course', () => {
  // Strong 10th grader: routed High, offered AP, AP Lang ready.
  const strong = run('Grade 10 English', '10th', () => true, { takeAP: true });
  assert.deepStrictEqual(strong.mods, ['R', 'H', 'AP']);
  const rs = pe.result(strong);
  assert.strictEqual(rs.course, 'la-grade10', 'stays in their class');
  assert.strictEqual(rs.textLevel, 'stretch');
  assert.ok(rs.ap.lang && rs.ap.lit, 'AP ready');
  assert.strictEqual(rs.moveUp, 'la-ap-lang', 'AP Lang offered first in grade 10');
  assert.strictEqual(rs.answered, 35);

  // Declining the AP check finishes at 26 questions.
  const skip = run('Grade 10 English', '10th', () => true, { takeAP: false });
  assert.deepStrictEqual(skip.mods, ['R', 'H']);
  assert.strictEqual(pe.result(skip).ap, null);

  // A 6th grader who gets everything wrong: routed Low, no AP offer, grammar
  // and writing boosts, stays in class with build-up texts.
  const low = run('Grade 6 English', '6th', () => false);
  assert.deepStrictEqual(low.mods, ['R', 'L']);
  const rl = pe.result(low);
  assert.strictEqual(rl.course, 'la-grade6');
  assert.ok(rl.addOns.some(a => a.kind === 'grammar' && a.course === 'la-grammar'), 'grammar boost');
  assert.ok(rl.addOns.some(a => a.kind === 'essay' && a.course === 'la-essay'), 'writing boost');

  // An 11th grader reading far below their class: moved down, class kept as the alternative.
  const behind = run('Grade 11 English', '11th', it => it.g <= 6);
  const rb = pe.result(behind);
  assert.strictEqual(rb.why, 'two-below');
  assert.strictEqual(rb.alt, 'la-grade11');
  assert.ok(bank.ENROLLED['Grade 11 English'].level - rb.levelIndex >= 2);

  // AP students always get the AP check and keep their AP course.
  const apKid = run('AP Literature', '12th', it => it.g <= 9, { takeAP: true });
  assert.ok(apKid.mods.includes('AP'));
  const ra = pe.result(apKid);
  assert.strictEqual(ra.course, 'la-ap-lit');
  assert.strictEqual(ra.why, 'ap-enrolled');

  // Rushed: everything instant → low confidence.
  const rushed = run('Grade 8 English', '8th', () => true, { secs: 1 });
  assert.strictEqual(pe.result(rushed).lowConfidence, true);
});

test('first question on a long passage counts the reading time', () => {
  const first = bank.BY_ID.EM1; // first question on "The Stones That Walk"
  const later = bank.BY_ID.EM2;
  assert.ok(pe.rapidThreshold(first) > 8, 'reading-time floor');
  assert.strictEqual(pe.rapidThreshold(later), 4);
  assert.strictEqual(pe.rapidThreshold(bank.BY_ID.ER1), 4, 'microtext');
});

test('pre-launch simulation: at least 90% placed within one level (spec E11)', () => {
  let seed = 11;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const trueB = {};
  for (const it of bank.ITEMS) trueB[it.id] = bank.seedB(it) + gauss() * 0.4; // seed difficulties are off by ~0.4
  const classes = Object.keys(bank.ENROLLED).filter(c => !c.startsWith('AP'));
  const N = 1200; let exact = 0, adj = 0;
  for (let n = 0; n < N; n++) {
    const lvl = Math.floor(rnd() * 7);
    const theta = bank.LEVEL_MID[lvl] + (rnd() - 0.5) * 0.5;
    const rep = Math.max(0, Math.min(6, lvl + (rnd() < 0.6 ? 0 : rnd() < 0.5 ? -1 : 1)));
    const s = run(classes[rep], String(rep + 6), it => rnd() < eng.pCorrect(theta, trueB[it.id], 0.25), { takeAP: true });
    const r = pe.result(s);
    if (r.levelIndex === lvl) exact++;
    if (Math.abs(r.levelIndex - lvl) <= 1) adj++;
  }
  assert.ok(adj / N >= 0.90, `within one level: ${(100 * adj / N).toFixed(1)}%`);
  assert.ok(exact / N >= 0.45, `exact: ${(100 * exact / N).toFixed(1)}%`);
});

test('English placement API end to end', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-eplace-'));
  const PORT = 22000 + Math.floor(Math.random() * 900);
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

  assert.strictEqual((await fetch(BASE + '/api/placement/english')).status, 401, 'signed out');
  assert.strictEqual((await fetch(BASE + '/placement-ela-bank.js')).status, 404, 'answer keys are not served');

  const kid = await login('reader@example.com', 16);
  const start = await (await call(kid, '/api/placement/english/start', { englishClass: 'AP Language', grade: '11th' })).json();
  const first = start.active.item;
  assert.ok(first && first.id && first.stem && first.choices.length === 4, 'first question served');
  assert.ok(!JSON.stringify(start).includes('"key"') && !JSON.stringify(start).includes('"mal"'), 'no key or mistake tags');
  assert.strictEqual((await call(kid, '/api/placement/english/answer', { id: 'EH1', answer: 0 })).status, 409, 'wrong question refused');
  assert.strictEqual((await call(kid, '/api/placement/english/ap', { take: true })).status, 409, 'no AP offer yet');

  const resumed = await (await call(kid, '/api/placement/english')).json();
  assert.strictEqual(resumed.active.item.id, first.id, 'resume serves the same question');

  // Rush through 26 questions; an AP student is then offered the AP check.
  let r = start, n = 0, sawPassage = false;
  while (!r.done && n < 60) {
    if (r.active.progress.offer) { r = await (await call(kid, '/api/placement/english/ap', { take: false })).json(); continue; }
    const item = r.active.item;
    if (item.passage && item.passage.paras.length > 1) sawPassage = true;
    r = await (await call(kid, '/api/placement/english/answer', { id: item.id, answer: 0 })).json();
    n++;
  }
  assert.ok(r.done, 'finished after ' + n);
  assert.strictEqual(n, 26);
  assert.ok(sawPassage, 'passages are sent with their questions');
  assert.strictEqual(r.result.subject, 'english');
  assert.strictEqual(r.result.lowConfidence, true, 'rushed test flagged');
  assert.strictEqual(r.result.course, 'la-ap-lang');
  const after = await (await call(kid, '/api/placement/english')).json();
  assert.strictEqual(after.active, null);
  assert.ok(after.result, 'result saved');
  assert.strictEqual((await call(kid, '/api/progress', { key: 'placement_english_v1', data: {} })).status, 403);

  const young = await login('youngreader@example.com', 11);
  const yr = await call(young, '/api/placement/english/start', { englishClass: 'Grade 6 English' });
  assert.strictEqual(yr.status, 403);
  assert.strictEqual((await yr.json()).code, 'consent_required');
});
