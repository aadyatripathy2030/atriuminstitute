// Placement scoring engine (spec M4-M8 in reports/Math and ELA placement
// test design.md). Pure functions, no I/O, so the whole test can be
// simulated in unit tests.
//
//   - Rasch model with a fixed guessing floor for multiple choice:
//       P(correct | theta) = c + (1 - c) / (1 + exp(-(theta - b)))
//     c = 0 for typed answers, 0.25 for 4 choices, 0.33 for 3.
//   - EAP ability estimate on an 81-point grid from -4 to +4 (shifted to
//     cover calculus), prior N(mu, sd^2) from the self-reported class.
//   - Rapid guesses are left out of the likelihood (treated as missing).

const GRID = (() => { const g = []; for (let i = 0; i <= 100; i++) g.push(-3.5 + i * 0.08); return g; })(); // -3.5 .. 4.5

function guessFloor(item) {
  if (item.fmt !== 'mc') return 0;
  const n = (item.choices || []).length || 4;
  return n >= 4 ? 0.25 : n === 3 ? 0.33 : 0.5;
}

function pCorrect(theta, b, c) {
  return c + (1 - c) / (1 + Math.exp(-(theta - b)));
}

// responses: [{ b, c, correct, rapid, w }]. w (default 1) scales an item's
// evidence; English passage questions use 0.75 because questions on the same
// passage are not independent (spec E4).
function posterior(responses, prior) {
  const mu = prior && Number.isFinite(prior.mu) ? prior.mu : 0;
  const sd = prior && Number.isFinite(prior.sd) ? prior.sd : 1.2;
  const logp = GRID.map(t => -0.5 * ((t - mu) / sd) ** 2);
  for (const r of responses) {
    if (r.rapid) continue;
    const w = Number.isFinite(r.w) ? r.w : 1;
    for (let i = 0; i < GRID.length; i++) {
      const p = pCorrect(GRID[i], r.b, r.c);
      logp[i] += w * Math.log(r.correct ? p : 1 - p);
    }
  }
  const m = Math.max(...logp);
  const w = logp.map(x => Math.exp(x - m));
  const s = w.reduce((a, x) => a + x, 0);
  const post = w.map(x => x / s);
  const eap = GRID.reduce((a, t, i) => a + t * post[i], 0);
  const v = GRID.reduce((a, t, i) => a + (t - eap) ** 2 * post[i], 0);
  return { eap, psd: Math.sqrt(v), post };
}

// Probability mass in each level band (cuts sorted ascending).
function levelProbs(post, cuts) {
  const probs = new Array(cuts.length + 1).fill(0);
  GRID.forEach((t, i) => {
    let k = 0;
    while (k < cuts.length && t >= cuts[k]) k++;
    probs[k] += post[i];
  });
  return probs;
}

function levelOf(theta, cuts) {
  let k = 0;
  while (k < cuts.length && theta >= cuts[k]) k++;
  return k;
}

// Stage 1 → stage 2 routing (spec M4).
function routeBand(eap) {
  if (eap < -0.7) return 'L';
  if (eap > 1.4) return 'H';
  return 'M';
}

// Stage 2 → stage 3: the boundary module whose cut is nearest the estimate.
function routeBoundary(eap, cuts, boundaryMods) {
  let best = null, bestD = Infinity;
  for (const mod of boundaryMods) {
    const d = Math.abs(cuts[mod.cutIndex] - eap);
    if (d < bestD) { bestD = d; best = mod.id; }
  }
  return best;
}

// Rapid-guess threshold in seconds before items have timing norms (spec M7).
// The spec's starting rule (stem words / 4 per second) is ordinary reading
// speed, which flagged quick, strong students in testing. This uses skimming
// speed instead (8 words per second) so only answers given before the question
// could have been read count: multiple choice max(2.5 s, words / 8, at most
// 6 s); typed answers 4 s. Replace with 10% of each item's mean time once it
// has ~100 responses.
function rapidThreshold(item) {
  if (item.fmt !== 'mc') return 4;
  const words = String(item.stem || '').replace(/<[^>]+>/g, ' ').replace(/\\\(|\\\)/g, ' ').split(/\s+/).filter(Boolean).length;
  return Math.max(2.5, Math.min(6, words / 8));
}

// ---------- typed-answer checking ----------
// Accepts integers, decimals, fractions (3/8), mixed numbers (1 1/2), a
// leading "x =", a unicode minus, "$", "%", commas in thousands and a unit
// word after the number. Returns a number or null.
function parseNumber(raw) {
  if (raw == null) return null;
  let s = String(raw).trim().toLowerCase();
  if (!s || s.length > 40) return null;
  s = s.replace(/[−‒–—]/g, '-')
    .replace(/^[a-z]\s*=\s*/, '')
    .replace(/[$%°]/g, '')
    .replace(/(\d),(\d{3})\b/g, '$1$2')
    .replace(/\s*(cups?|miles?|feet|foot|ft|cm|dollars?|degrees?|units?|people)\.?$/, '')
    .trim();
  let m;
  if ((m = s.match(/^(-)?\s*(\d+)\s+(\d+)\s*\/\s*(\d+)$/))) {           // mixed number
    const den = +m[4]; if (!den) return null;
    const v = +m[2] + (+m[3]) / den;
    return m[1] ? -v : v;
  }
  if ((m = s.match(/^(-)?\s*\(?\s*(-)?\s*(\d*\.?\d+)\s*\)?\s*\/\s*\(?\s*(-)?\s*(\d*\.?\d+)\s*\)?$/))) { // fraction
    const den = +m[5]; if (!den) return null;
    const neg = [m[1], m[2], m[4]].filter(Boolean).length % 2 === 1;
    const v = (+m[3]) / den;
    return neg ? -v : v;
  }
  if (/^-?\s*(\d+\.?\d*|\.\d+)$/.test(s)) return parseFloat(s.replace(/\s+/g, ''));
  return null;
}

function numMatches(raw, key) {
  const v = parseNumber(raw);
  if (v == null) return false;
  const targets = key.vs || [key.v];
  return targets.some(t => {
    const exact = Math.abs(t * 1000 - Math.round(t * 1000)) < 1e-9; // terminates within 3 places
    const tol = exact ? 1e-9 : 0.005 * Math.max(1, Math.abs(t));
    return Math.abs(v - t) <= tol;
  });
}

function isCorrect(item, answer) {
  if (item.fmt === 'mc') return Number(answer) === item.key;
  return numMatches(answer, item.key);
}

module.exports = { GRID, guessFloor, pCorrect, posterior, levelProbs, levelOf, routeBand, routeBoundary, rapidThreshold, parseNumber, numMatches, isCorrect };
