// English placement test flow (server side), spec E1-E10. A session moves:
//   stage 1  router (12 questions)
//   stage 2  one band module (14 questions): grades 6-7, 8-10 or 10-12 texts
//   offer    if the student could be AP-ready, ask whether they want the
//            optional AP check (9 more questions); otherwise finish
//   stage 3  AP check: a rhetoric set and a poetry set
// then a result: reading-and-language level, starting course (normally the
// class they're in), text level, AP readiness and short add-on units.
// Pure functions over a plain session object; server.js stores it.

const bank = require('./placement-ela-bank');
const eng = require('./placement-engine');

const SESSION_VERSION = 1;
const LOW_EFFORT_SHARE = 0.30;
const PASSAGE_WEIGHT = 0.75;     // spec E4: discount linked passage questions
const MOVE_CONFIDENCE = 0.85;    // spec E8: change course only when this sure
const COURSE_NAMES = {
  'la-grade6': 'Grade 6 Language Arts', 'la-grade7': 'Grade 7 Language Arts', 'la-grade8': 'Grade 8 Language Arts',
  'la-grade9': 'Grade 9 Language Arts', 'la-grade10': 'Grade 10 Language Arts', 'la-grade11': 'Grade 11 Language Arts',
  'la-grade12': 'Grade 12 Language Arts', 'la-ap-lang': 'AP English Language & Composition',
  'la-ap-lit': 'AP English Literature & Composition', 'la-grammar': 'Grammar, Usage & Mechanics',
  'la-essay': 'Essay Writing Workshop', 'la-sat-rw': 'SAT Reading & Writing',
};

function enrolledFor(englishClass) {
  const e = bank.ENROLLED[englishClass];
  return e ? Object.assign({ name: englishClass }, e) : null;
}

function parseGrade(g) {
  const n = parseInt(String(g == null ? '' : g), 10);
  return n >= 6 && n <= 12 ? n : null;
}

function startSession(englishClass, grade, now) {
  const enrolled = enrolledFor(englishClass);
  const gr = parseGrade(grade);
  let prior = { mu: 0.46, sd: 1.4 };
  if (enrolled) prior = { mu: bank.LEVEL_MID[enrolled.level], sd: 1.0 };
  else if (gr) prior = { mu: bank.LEVEL_MID[gr - 6], sd: 1.0 };
  return {
    v: SESSION_VERSION,
    subject: 'english',
    startedAt: now,
    enrolled: enrolled ? enrolled.name : null,
    grade: gr,
    prior,
    stage: 1,
    mods: ['R'],
    queue: bank.moduleItems('R').map(i => i.id),
    served: null,
    responses: [],
    consecRapid: 0,
    offer: false,
    done: false,
  };
}

// How many questions in this module share the item's passage.
function setSize(it) {
  if (!it.passage) return 0;
  return bank.ITEMS.filter(x => x.mod === it.mod && x.passage === it.passage).length;
}
function firstInSet(it) {
  return !!it.passage && bank.ITEMS.find(x => x.mod === it.mod && x.passage === it.passage) === it;
}

function toResponses(session) {
  return session.responses.map(r => {
    const it = bank.BY_ID[r.id];
    return { b: bank.seedB(it), c: eng.guessFloor(it), correct: r.correct, rapid: r.rapid, w: setSize(it) > 1 ? PASSAGE_WEIGHT : 1 };
  });
}

function estimate(session) {
  return eng.posterior(toResponses(session), session.prior);
}

// Rapid-guess floors before items have timing norms (spec E7): the first
// question on a passage counts the reading time, so it is rapid under 10% of
// the time to read the passage at 250 words a minute (at least 5 s). Every
// other question: 4 s.
function rapidThreshold(it) {
  if (firstInSet(it) && setSize(it) > 1) return Math.max(5, 0.1 * bank.passageWords(it.passage) / 250 * 60);
  return 4;
}

// Same per-session shuffle as the math test; "NO CHANGE" always shows first.
function choiceOrder(session, it) {
  let h = 2166136261;
  for (const ch of String(session.startedAt) + ':' + it.id) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  const pinned = it.choices.indexOf('NO CHANGE');
  const perm = it.choices.map((_, i) => i).filter(i => i !== pinned);
  for (let i = perm.length - 1; i > 0; i--) {
    h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
    const j = h % (i + 1);
    [perm[i], perm[j]] = [perm[j], perm[i]];
  }
  return pinned >= 0 ? [pinned].concat(perm) : perm;
}

function publicPassage(id) {
  const p = bank.PASSAGES[id];
  if (!p) return null;
  return { id, title: p.title || null, intro: p.intro || null, poem: !!p.poem, paras: p.paras, short: !p.title };
}

// What the browser sees: never the key or the distractor tags.
function publicItem(session, it) {
  return {
    id: it.id, fmt: 'mc', stem: it.stem,
    choices: choiceOrder(session, it).map(i => it.choices[i]),
    passage: it.passage ? publicPassage(it.passage) : null,
  };
}

function plannedLength(session) {
  const ap = session.mods.includes('AP') ? 9 : 0;
  return 26 + ap;
}

function progress(session) {
  const answered = session.responses.length;
  const last = session.mods[session.mods.length - 1];
  return { answered, planned: Math.max(plannedLength(session), answered + session.queue.length), stage: session.stage, label: bank.MODULES[last].label, offer: !!session.offer };
}

function nextItem(session, now) {
  if (session.done || session.offer || !session.queue.length) return null;
  const it = bank.BY_ID[session.queue[0]];
  session.served = { id: it.id, at: now };
  return publicItem(session, it);
}

function enqueue(session, mod) {
  session.mods.push(mod);
  session.stage = bank.MODULES[mod].stage;
  session.queue = bank.moduleItems(mod).map(i => i.id);
}

// Router → band (spec E4).
function routeBand(eap) {
  if (eap < -0.5) return 'L';
  if (eap > 0.5) return 'H';
  return 'M';
}

// AP check is offered when grade >= 9 and the estimate is above the
// English 10 readiness cut, or whenever the student is in an AP class.
function apEligible(session) {
  const enrolled = enrolledFor(session.enrolled);
  if (enrolled && enrolled.ap) return true;
  const grade = session.grade || (enrolled ? enrolled.level + 6 : null);
  return !!grade && grade >= 9 && estimate(session).eap >= bank.CUTS[3];
}

function advance(session) {
  if (session.stage === 1) { enqueue(session, routeBand(estimate(session).eap)); return; }
  if (session.stage === 2 && apEligible(session)) { session.offer = true; return; }
  session.done = true;
}

// The student's answer to the AP offer.
function chooseAP(session, take) {
  if (!session.offer || session.done) return { ok: false, error: 'There is no AP check to start.' };
  session.offer = false;
  if (take) enqueue(session, 'AP'); else session.done = true;
  return { ok: true };
}

function answer(session, itemId, raw, now) {
  if (session.done) return { ok: false, error: 'This test is already finished.' };
  if (session.offer) return { ok: false, error: 'Choose whether to take the AP check first.' };
  if (!session.served || session.served.id !== itemId || session.queue[0] !== itemId) {
    return { ok: false, error: 'That question is not the current one.' };
  }
  const it = bank.BY_ID[itemId];
  const secs = Math.max(0, (now - session.served.at) / 1000);
  const blank = raw == null || String(raw).trim() === '';
  let idx = null;
  if (!blank) {
    const shown = Number(raw);
    const perm = choiceOrder(session, it);
    idx = Number.isInteger(shown) && shown >= 0 && shown < perm.length ? perm[shown] : -1;
  }
  const correct = idx === 0;
  const rapid = secs < rapidThreshold(it);
  session.responses.push({ id: itemId, a: idx, correct, rapid, secs: Math.round(secs * 10) / 10, skipped: blank });
  session.queue.shift();
  session.served = null;
  session.consecRapid = rapid ? session.consecRapid + 1 : 0;
  let pause = false;
  if (session.consecRapid >= 3) { pause = true; session.consecRapid = 0; }
  if (!session.queue.length) advance(session);
  return { ok: true, pause };
}

// ---------- result ----------
function share(rs) { return rs.length ? rs.filter(r => r.correct).length / rs.length : null; }

function result(session) {
  const est = estimate(session);
  const probs = eng.levelProbs(est.post, bank.CUTS);
  const answered = session.responses.length;
  const rapidN = session.responses.filter(r => r.rapid).length;
  const lowConfidence = answered > 0 && rapidN / answered >= LOW_EFFORT_SHARE;
  const enrolled = enrolledFor(session.enrolled);
  const grade = session.grade || (enrolled ? enrolled.level + 6 : null);
  const level = eng.levelOf(est.eap, bank.CUTS);

  // Subscores from honest (non-rapid) answers (spec E5). Used for add-ons,
  // never for the level.
  const honest = session.responses.filter(r => !r.rapid).map(r => Object.assign({ it: bank.BY_ID[r.id] }, r));
  const byDom = d => honest.filter(r => r.it.dom === d);
  const subscores = {};
  for (const d of ['info', 'lit', 'vocab', 'conv', 'rev']) {
    const s = share(byDom(d)); if (s != null) subscores[d] = Math.round(s * 100);
  }
  const domains = {};
  for (const r of honest) {
    const d = domains[r.it.dom] || (domains[r.it.dom] = { right: 0, total: 0 });
    d.total++; if (r.correct) d.right++;
  }
  const strengths = Object.entries(domains).filter(([, d]) => d.total >= 2 && d.right / d.total >= 0.8).map(([k]) => bank.DOMAIN_NAMES[k]);
  const growth = Object.entries(domains).filter(([, d]) => d.total >= 2 && d.right / d.total < 0.5).map(([k]) => bank.DOMAIN_NAMES[k]);

  // Starting course (spec E8): the class they're in, unless the test is very
  // sure they're two or more levels away from it.
  const levelCourse = bank.LEVELS[level].course;
  let course, why, alt = null, moveUp = null, textLevel = 'on-grade';
  if (!enrolled) {
    course = levelCourse; why = 'no-class';
  } else {
    const e = enrolled.level;
    const pBelow2 = probs.slice(0, Math.max(0, e - 1)).reduce((a, x) => a + x, 0);
    const pAbove2 = probs.slice(e + 2).reduce((a, x) => a + x, 0);
    course = enrolled.course;
    if (level > e) textLevel = 'stretch';
    else if (level < e) textLevel = 'build-up';
    if (enrolled.ap) why = 'ap-enrolled';
    else if (level >= e + 2 && pAbove2 >= MOVE_CONFIDENCE) { why = 'ahead'; moveUp = levelCourse; }
    else if (level > e) why = 'ahead';
    else if (level === e) why = 'ready';
    else if (level <= e - 2 && pBelow2 >= MOVE_CONFIDENCE) { why = 'two-below'; course = levelCourse; alt = enrolled.course; }
    else why = 'below';
  }

  // AP readiness (spec E5 provisional rules).
  const apR = session.responses.filter(r => bank.BY_ID[r.id].mod === 'AP');
  let ap = null;
  if (apR.length) {
    const rhet = apR.filter(r => bank.BY_ID[r.id].dom === 'rhet');
    const poem = apR.filter(r => bank.BY_ID[r.id].dom === 'poetry');
    const rhetRight = rhet.filter(r => r.correct && !r.rapid).length;
    const poemRight = poem.filter(r => r.correct && !r.rapid).length;
    const base = !!grade && grade >= 10 && level >= 5;
    const lang = base && rhetRight >= 4;
    const lit = base && poemRight >= 3 && (subscores.lit == null || subscores.lit >= 70);
    let recommend = null;
    if (lang && lit) recommend = grade <= 11 ? 'la-ap-lang' : 'la-ap-lit';
    else if (lang) recommend = 'la-ap-lang';
    else if (lit) recommend = 'la-ap-lit';
    ap = { lang, lit, rhetoric: { right: rhetRight, of: rhet.length }, poetry: { right: poemRight, of: poem.length },
      recommend, recommendName: recommend ? COURSE_NAMES[recommend] : null, gradeTooLow: !!grade && grade < 10 };
  }
  // A student who isn't in an AP class but is AP-ready gets AP as an option.
  // AP readiness is the more useful next step than a higher grade's course.
  if (ap && ap.recommend && !(enrolled && enrolled.ap)) moveUp = ap.recommend;

  // Add-on units (spec E5): Grammar, Essay Writing, SAT.
  const addOns = [];
  const conv = byDom('conv');
  const convMs = conv.filter(r => r.it.tier === 'ms');
  const convOwn = grade ? conv.filter(r => r.it.g <= grade) : conv;
  const grammarWeak = grade && grade >= 9 ? (convMs.length >= 2 && share(convMs) < 0.6) : (convOwn.length >= 2 && share(convOwn) < 0.5);
  if (grammarWeak) {
    const missed = conv.filter(r => !r.correct).map(r => bank.SKILL_UNITS[r.it.skill]).filter(Boolean).sort((a, b) => a.unit - b.unit);
    const labels = Array.from(new Set(missed.map(u => u.label))).slice(0, 3);
    if (missed.length) addOns.push({ kind: 'grammar', course: 'la-grammar', unit: missed[0].unit, label: 'Grammar boost: ' + labels.join(', ').toLowerCase(), courseName: COURSE_NAMES['la-grammar'] });
  }
  const rev = byDom('rev');
  if (rev.length >= 2 && share(rev) < 0.5) {
    const missed = rev.filter(r => !r.correct).map(r => bank.SKILL_UNITS[r.it.skill]).filter(Boolean).sort((a, b) => a.unit - b.unit);
    const u = missed[0] || { unit: 3 };
    addOns.push({ kind: 'essay', course: 'la-essay', unit: u.unit, label: 'Writing boost: ' + (u.label || 'body paragraphs and transitions').toLowerCase(), courseName: COURSE_NAMES['la-essay'] });
  }
  if (grade && grade >= 10) addOns.push({ kind: 'sat', course: 'la-sat-rw', unit: 1, label: 'Getting ready for the SAT? Start the Reading & Writing prep', courseName: COURSE_NAMES['la-sat-rw'], optional: true });

  const neighbours = [level - 1, level + 1].filter(k => k >= 0 && k < probs.length);
  const runner = neighbours.map(k => ({ k, p: probs[k] })).sort((a, b) => b.p - a.p)[0];

  return {
    v: SESSION_VERSION,
    subject: 'english',
    finishedAt: Date.now(),
    lowConfidence,
    level: bank.LEVELS[level].id,
    levelName: bank.LEVELS[level].name,
    levelIndex: level,
    theta: Math.round(est.eap * 100) / 100,
    se: Math.round(est.psd * 100) / 100,
    probability: Math.round(probs[level] * 100) / 100,
    couldBe: runner && runner.p >= 0.15 ? bank.LEVELS[runner.k].name : null,
    enrolled: session.enrolled,
    grade,
    why,
    course, courseName: COURSE_NAMES[course] || course, unit: 1,
    alt, altName: alt ? COURSE_NAMES[alt] : null,
    moveUp, moveUpName: moveUp ? COURSE_NAMES[moveUp] : null,
    textLevel,
    ap,
    addOns,
    subscores,
    strengths, growth,
    answered, rapid: rapidN,
    items: session.responses.map(r => ({ id: r.id, correct: r.correct, rapid: r.rapid, secs: r.secs })),
  };
}

module.exports = { startSession, nextItem, answer, chooseAP, result, progress, estimate, enrolledFor, rapidThreshold, routeBand, COURSE_NAMES, SESSION_VERSION };
