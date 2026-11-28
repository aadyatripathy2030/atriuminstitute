// Math placement test flow (server side). A session moves through:
//   stage 1  router (8 items)
//   stage 2  one of three band modules (8 items); stop early when one level
//            holds >= 90% of the posterior
//   stage 3  the boundary module nearest the estimate (8 items)
//   stage 4  optional probes: Calculus (AB vs BC) when ready for calculus,
//            Statistics when the student takes Statistics
// then a result: readiness level, starting course and unit, power-up units.
// Pure functions over a plain session object; server.js stores it.

const bank = require('./placement-math-bank');
const eng = require('./placement-engine');

const SESSION_VERSION = 1;
const STOP_EARLY = 0.90;
const LOW_EFFORT_SHARE = 0.30;
const TIE_BAND = 1; // in posterior SDs (spec M8)
const COURSE_INDEX = {
  foundations: 5, grade6: 6, grade7: 7, grade8: 8, algebra1: 9, geometry: 10, algebra2: 11,
  precalculus: 12, 'ap-precalc': 12, 'ap-calc-ab': 13, 'ap-calc-bc': 13, 'ap-stats': 11,
};
const COURSE_NAMES = {
  foundations: 'Foundations: Fractions, Ratios, Percent & Integers', grade6: 'Grade 6 Math', grade7: 'Grade 7 Math',
  grade8: 'Grade 8 Math', algebra1: 'Algebra 1', geometry: 'Geometry', algebra2: 'Algebra 2', precalculus: 'Precalculus',
  'ap-precalc': 'AP Precalculus', 'ap-calc-ab': 'AP Calculus AB', 'ap-calc-bc': 'AP Calculus BC', 'ap-stats': 'AP Statistics',
};
// AP Calculus BC units that AB doesn't cover start at unit 9 on the site.
const BC_ONLY_UNIT = 9;

function enrolledFor(mathClass) {
  const e = bank.ENROLLED[mathClass];
  return e ? Object.assign({ name: mathClass }, e) : null;
}

function startSession(mathClass, now) {
  const enrolled = enrolledFor(mathClass);
  return {
    v: SESSION_VERSION,
    startedAt: now,
    enrolled: enrolled ? enrolled.name : null,
    // Wide prior (SD 1.0) from the class they're in; no class → wider still.
    prior: enrolled ? { mu: enrolled.mu, sd: 1.0 } : { mu: 0.3, sd: 1.4 },
    stage: 1,
    mods: ['R'],
    queue: bank.moduleItems('R').map(i => i.id),
    served: null,
    responses: [],
    consecRapid: 0,
    done: false,
  };
}

function toResponses(session) {
  return session.responses.map(r => {
    const it = bank.BY_ID[r.id];
    return { b: bank.seedB(it), c: eng.guessFloor(it), correct: r.correct, rapid: r.rapid };
  });
}

function estimate(session) {
  return eng.posterior(toResponses(session), session.prior);
}

// Choices are stored with the right answer first; each student sees them in
// a shuffled order that is fixed for their session (so a resumed question
// looks the same). perm[shown position] = original index.
function choiceOrder(session, it) {
  let h = 2166136261;
  for (const ch of String(session.startedAt) + ':' + it.id) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  const perm = it.choices.map((_, i) => i);
  for (let i = perm.length - 1; i > 0; i--) {
    h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
    const j = h % (i + 1);
    [perm[i], perm[j]] = [perm[j], perm[i]];
  }
  return perm;
}

// What the browser sees for an item: never the key or the mistake tags.
function publicItem(session, it) {
  const out = { id: it.id, fmt: it.fmt, stem: it.stem, unit: it.unit || null };
  if (it.fmt === 'mc') out.choices = choiceOrder(session, it).map(i => it.choices[i]);
  return out;
}

function progress(session) {
  const answered = session.responses.length;
  // Typical length is 24 (+6 for a probe); show progress against that.
  const planned = Math.max(24, answered + session.queue.length + (session.stage < 3 ? 8 * (3 - session.stage) : 0));
  return { answered, planned, stage: session.stage, label: bank.MODULES[session.mods[session.mods.length - 1]].label };
}

function nextItem(session, now) {
  if (session.done || !session.queue.length) return null;
  const it = bank.BY_ID[session.queue[0]];
  session.served = { id: it.id, at: now };
  return publicItem(session, it);
}

function enqueue(session, mod) {
  session.mods.push(mod);
  session.stage = bank.MODULES[mod].stage;
  session.queue = bank.moduleItems(mod).map(i => i.id);
}

// Decide what comes after the current module ends.
function advance(session) {
  const est = estimate(session);
  if (session.stage === 1) { enqueue(session, eng.routeBand(est.eap)); return; }
  if (session.stage === 2) {
    const probs = eng.levelProbs(est.post, bank.CUTS);
    if (Math.max(...probs) < STOP_EARLY) {
      const boundaries = Object.entries(bank.MODULES).filter(([, m]) => m.stage === 3).map(([id, m]) => ({ id, cutIndex: m.cutIndex }));
      enqueue(session, eng.routeBoundary(est.eap, bank.CUTS, boundaries));
      return;
    }
  }
  // Stage 2 (early stop) or 3 done: optional probes, once each.
  const level = eng.levelOf(est.eap, bank.CUTS);
  const enrolled = enrolledFor(session.enrolled);
  if (level >= 6 && !session.mods.includes('CALC')) { enqueue(session, 'CALC'); return; }
  if (enrolled && enrolled.stats && level >= 4 && !session.mods.includes('STATS')) { enqueue(session, 'STATS'); return; }
  session.done = true;
}

// Record an answer for the item that was served. Returns { ok, pause } where
// pause asks the browser to show the one gentle "slow down" message.
function answer(session, itemId, raw, now) {
  if (session.done) return { ok: false, error: 'This test is already finished.' };
  if (!session.served || session.served.id !== itemId || session.queue[0] !== itemId) {
    return { ok: false, error: 'That question is not the current one.' };
  }
  const it = bank.BY_ID[itemId];
  const secs = Math.max(0, (now - session.served.at) / 1000);
  const blank = raw == null || String(raw).trim() === '';
  if (it.fmt === 'mc' && !blank) {
    const shown = Number(raw);
    const perm = choiceOrder(session, it);
    raw = Number.isInteger(shown) && shown >= 0 && shown < perm.length ? perm[shown] : -1; // back to the bank's index
  }
  const correct = !blank && eng.isCorrect(it, raw);
  const rapid = secs < eng.rapidThreshold(it);
  session.responses.push({
    id: itemId,
    a: it.fmt === 'mc' ? (blank ? null : Number(raw)) : String(raw == null ? '' : raw).slice(0, 40),
    correct, rapid, secs: Math.round(secs * 10) / 10, skipped: blank,
  });
  session.queue.shift();
  session.served = null;
  session.consecRapid = rapid ? session.consecRapid + 1 : 0;
  let pause = false;
  if (session.consecRapid >= 3) { pause = true; session.consecRapid = 0; }
  if (!session.queue.length) advance(session);
  return { ok: true, pause };
}

// ---------- result ----------
function result(session) {
  const est = estimate(session);
  const probs = eng.levelProbs(est.post, bank.CUTS);
  const answered = session.responses.length;
  const rapidN = session.responses.filter(r => r.rapid).length;
  const lowConfidence = answered > 0 && rapidN / answered >= LOW_EFFORT_SHARE;
  const enrolled = enrolledFor(session.enrolled);

  let level = eng.levelOf(est.eap, bank.CUTS);
  let tieBreak = false;
  // Self-report breaks near-ties only: within 1 PSD below the next cut and
  // enrolled in a higher course → give them the higher level (spec M8).
  if (enrolled && enrolled.level > level && level < bank.CUTS.length && est.eap >= bank.CUTS[level] - TIE_BAND * est.psd) {
    level += 1; tieBreak = true;
  }

  // Probes.
  const probe = mod => session.responses.filter(r => bank.BY_ID[r.id].mod === mod);
  const calcR = probe('CALC');
  const statsR = probe('STATS');
  const abRight = calcR.filter(r => bank.BY_ID[r.id].calc === 'ab' && r.correct).length;
  const bcRight = calcR.filter(r => bank.BY_ID[r.id].calc === 'bc' && r.correct).length;

  // Skill evidence from honest (non-rapid) answers.
  const honest = session.responses.filter(r => !r.rapid);
  const domains = {};
  const missedSkills = [];
  const mistakes = [];
  for (const r of honest) {
    const it = bank.BY_ID[r.id];
    const d = domains[it.dom] || (domains[it.dom] = { right: 0, total: 0 });
    d.total++; if (r.correct) d.right++;
    if (!r.correct) {
      missedSkills.push({ skill: it.skill, g: it.g });
      if (it.fmt === 'mc' && it.mal && it.mal[r.a]) mistakes.push(it.mal[r.a]);
    }
  }
  const strengths = Object.entries(domains).filter(([, d]) => d.total >= 2 && d.right === d.total).map(([k]) => bank.DOMAIN_NAMES[k]);
  const growth = Object.entries(domains).filter(([, d]) => d.total >= 2 && d.right / d.total < 0.6).map(([k]) => bank.DOMAIN_NAMES[k]);

  // Starting course (spec M10).
  const levelCourse = bank.LEVELS[level].course;
  let course, alt = null, moveUp = null, why;
  if (enrolled && enrolled.stats) {
    course = 'ap-stats';
    why = level >= 4 ? 'ready' : 'below';
  } else if (!enrolled) {
    course = levelCourse; why = 'no-class';
    if (course === 'geometry') alt = 'algebra2';
  } else if (level >= enrolled.level) {
    course = enrolled.course; why = level > enrolled.level ? 'ahead' : 'ready';
    if (level > enrolled.level) moveUp = levelCourse;
  } else if (level === enrolled.level - 1) {
    course = enrolled.course; why = 'one-below';
  } else {
    course = levelCourse; alt = enrolled.course; why = 'two-below';
  }
  // Calculus: AB vs BC from the probe.
  let unit = 1;
  if (course === 'ap-calc-ab' && calcR.length) {
    if (abRight === 4) { course = 'ap-calc-bc'; unit = bcRight === 2 ? BC_ONLY_UNIT : 1; }
  }
  if (course === 'ap-stats' && statsR.length && statsR.filter(r => r.correct).length >= 5) unit = 2;
  if (moveUp === 'ap-calc-ab' && abRight === 4) moveUp = 'ap-calc-bc';

  // Starting unit when there's no class to follow: the first unit of the
  // course with a skill they missed.
  const cIdx = COURSE_INDEX[course];
  if (why === 'no-class' || why === 'two-below') {
    const inCourse = missedSkills.map(m => bank.SKILL_UNITS[m.skill]).filter(u => u && u.course === course).map(u => u.unit);
    if (inCourse.length) unit = Math.min(...inCourse);
  }

  // Power-up units: missed skills from courses below the starting course,
  // easiest first, at most 4 (spec M10).
  const seen = new Set();
  const powerUps = missedSkills
    .slice().sort((a, b) => a.g - b.g)
    .map(m => Object.assign({ skill: m.skill }, bank.SKILL_UNITS[m.skill]))
    .filter(u => u.course && COURSE_INDEX[u.course] < cIdx)
    .filter(u => { const k = u.course + ':' + u.unit; if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 4)
    .map(u => ({ course: u.course, unit: u.unit, label: u.label, courseName: COURSE_NAMES[u.course] }));

  // Confidence band: the placed level, and the more likely neighbour if it's
  // a real possibility.
  const neighbours = [level - 1, level + 1].filter(k => k >= 0 && k < probs.length);
  const runner = neighbours.map(k => ({ k, p: probs[k] })).sort((a, b) => b.p - a.p)[0];

  return {
    v: SESSION_VERSION,
    finishedAt: Date.now(),
    lowConfidence,
    level: bank.LEVELS[level].id,
    levelName: bank.LEVELS[level].name,
    levelIndex: level,
    theta: Math.round(est.eap * 100) / 100,
    se: Math.round(est.psd * 100) / 100,
    probability: Math.round(probs[level] * 100) / 100,
    couldBe: runner && runner.p >= 0.15 ? bank.LEVELS[runner.k].name : null,
    tieBreak,
    enrolled: session.enrolled,
    why,
    course, courseName: COURSE_NAMES[course] || course, unit,
    alt, altName: alt ? COURSE_NAMES[alt] : null,
    moveUp, moveUpName: moveUp ? COURSE_NAMES[moveUp] : null,
    powerUps,
    strengths, growth,
    mistakes: Array.from(new Set(mistakes)).slice(0, 8),
    calc: calcR.length ? { ab: abRight, bc: bcRight } : null,
    stats: statsR.length ? { right: statsR.filter(r => r.correct).length, of: statsR.length } : null,
    answered, rapid: rapidN,
    items: session.responses.map(r => ({ id: r.id, correct: r.correct, rapid: r.rapid, secs: r.secs })),
  };
}

module.exports = { startSession, nextItem, answer, result, progress, estimate, enrolledFor, COURSE_NAMES, SESSION_VERSION };
