const STORAGE_KEY = 'mathcourse_scores_v2';
const PROFILE_KEY = 'mathcourse_profile_v1';
const EXTRA_SECTIONS_KEY = 'mathcourse_extra_sections_v1';
const EXTRA_CUM_KEY = 'mathcourse_extra_cum_v1';
const TARGET_SECTIONS_PER_TOPIC = 15;
const TARGET_CUMULATIVE_QUESTIONS = 30;

function loadExtraSecs() {
  try { return JSON.parse(localStorage.getItem(EXTRA_SECTIONS_KEY)) || {}; }
  catch (e) { return {}; }
}
function saveExtraSecs(e) { localStorage.setItem(EXTRA_SECTIONS_KEY, JSON.stringify(e)); }
function secsKey(courseId, bookId) { return `${courseId}:${bookId}`; }

function loadExtraCum() {
  try { return JSON.parse(localStorage.getItem(EXTRA_CUM_KEY)) || {}; }
  catch (e) { return {}; }
}
function saveExtraCum(e) { localStorage.setItem(EXTRA_CUM_KEY, JSON.stringify(e)); }

// Return a book with cached AI-generated extra sections appended.
function getAugmentedBook(book) {
  const all = loadExtraSecs();
  const cached = all[secsKey(COURSE.id, book.id)] || [];
  if (cached.length === 0) return book;
  return { ...book, sections: [...book.sections, ...cached] };
}

// Mutate the live COURSE book in place so subsequent reads see the new sections.
function mergeExtrasIntoLiveBook(book, newSections) {
  if (!newSections || newSections.length === 0) return;
  book.sections = [...book.sections, ...newSections];
}

function loadProfile() {
  try { return JSON.parse(localStorage.getItem(PROFILE_KEY)); }
  catch (e) { return null; }
}
function saveProfile(p) { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)); }
function clearProfile() { localStorage.removeItem(PROFILE_KEY); }

function loadScores() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {}; }
  catch (e) { return {}; }
}
function saveScores(s) { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); }
function sKey(bookId, sIdx) { return `${bookId}:${sIdx}`; }

// The local answer checker (used when the AI grader is unreachable) lives in
// grade-lib.js so the tests can exercise it.

// ================= MARKDOWN (minimal) =================
function mdToHtml(md) {
  if (!md) return '';
  let h = md;

  // Protect LaTeX display math (\[ ... \]) and inline math (\( ... \)) from
  // the paragraph/<br> pass below. Without this, multi-line display blocks
  // get <br> tags injected between \[ and \], which MathJax can't parse and
  // the student sees raw \text{ones} ... \[ ... \] source. Same for inline
  // math that happens to span a line break.
  const mathHoldout = [];
  h = h.replace(/\\\[[\s\S]*?\\\]/g, (m) => {
    mathHoldout.push(m);
    return `\u0000MATHBLOCK${mathHoldout.length - 1}\u0000`;
  });
  h = h.replace(/\\\([\s\S]*?\\\)/g, (m) => {
    mathHoldout.push(m);
    return `\u0000MATHBLOCK${mathHoldout.length - 1}\u0000`;
  });


  // Protect bare \begin{...}...\end{...} blocks (e.g. \begin{array}) that
  // the AI sometimes emits WITHOUT \[...\] wrappers. Without this, the
  // paragraph pass injects <br>/<p> tags and MathJax cannot parse them.
  // Wrap them in \[...\] so MathJax renders them as display math.
  h = h.replace(/\begin\{([a-zA-Z*]+)\}[\s\S]*?\end\{\1\}/g, (m) => {
    mathHoldout.push('\[' + m + '\]');
    return `\u0000MATHBLOCK${mathHoldout.length - 1}\u0000`;
  });

  // Code blocks. Preserve the optional language tag as a class on the
  // <code> element so the Mermaid pass (and any future syntax-highlight
  // pass) can find blocks by language. Without this, ```mermaid\n... ends
  // up with the literal word "mermaid" as the first line of the code block
  // and renderMermaidIn can never match it.
  h = h.replace(/```([a-zA-Z0-9_+\-]+)?\n([\s\S]*?)```/g, (_, lang, c) => {
    const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
    return `<pre><code${cls}>${escapeHtml(c)}</code></pre>`;
  });
  // Fallback for single-line fences without a trailing newline.
  h = h.replace(/```([\s\S]*?)```/g, (_, c) => `<pre><code>${escapeHtml(c)}</code></pre>`);
  h = h.replace(/`([^`]+)`/g, (_, c) => `<code>${escapeHtml(c)}</code>`);

  // Markdown tables. A block is a header line of |..|..|, then a
  // separator line of |---|---|, then one or more body rows. Without
  // this, lessons that use tables (the prompt actively encourages them)
  // display as raw pipe-separated text.
  h = h.replace(
    /(?:^|\n)((?:\|[^\n]*\|[ \t]*\n)(?:\|[\s:\-|]+\|[ \t]*\n)(?:\|[^\n]*\|[ \t]*(?:\n|$))+)/g,
    (m, blk) => {
      const lines = blk.trim().split(/\n/).filter(Boolean);
      if (lines.length < 3) return m;
      const splitRow = (s) => s.replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const head = splitRow(lines[0]);
      const body = lines.slice(2).map(splitRow);
      let out = '\n<table class="md-table"><thead><tr>';
      out += head.map(c => `<th>${c}</th>`).join('');
      out += '</tr></thead><tbody>';
      for (const row of body) {
        out += '<tr>' + row.map(c => `<td>${c}</td>`).join('') + '</tr>';
      }
      out += '</tbody></table>\n';
      return out;
    }
  );

  // Headings
  h = h.replace(/^### (.+)$/gm, '<h4>$1</h4>');
  h = h.replace(/^## (.+)$/gm, '<h3>$1</h3>');
  h = h.replace(/^# (.+)$/gm, '<h2>$1</h2>');
  // Bold / italic
  h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  h = h.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  // Ordered lists
  h = h.replace(/(?:^|\n)((?:\d+\.\s+.+(?:\n|$))+)/g, (m, blk) => {
    const items = blk.trim().split(/\n/).map(l => l.replace(/^\d+\.\s+/, '').trim());
    return '\n<ol>' + items.map(i => `<li>${i}</li>`).join('') + '</ol>';
  });
  // Unordered lists
  h = h.replace(/(?:^|\n)((?:[-*]\s+.+(?:\n|$))+)/g, (m, blk) => {
    const items = blk.trim().split(/\n/).map(l => l.replace(/^[-*]\s+/, '').trim());
    return '\n<ul>' + items.map(i => `<li>${i}</li>`).join('') + '</ul>';
  });
  // Paragraphs: split on blank lines. Skip already-block content (tables
  // included, otherwise the table gets wrapped in <p>).
  h = h.split(/\n{2,}/).map(chunk => {
    if (/^\s*<(h\d|ul|ol|pre|blockquote|table)/.test(chunk)) return chunk;
    return `<p>${chunk.replace(/\n/g, '<br>')}</p>`;
  }).join('\n');

  // Restore math hold-outs verbatim, after paragraphs are wrapped.
  h = h.replace(/\u0000MATHBLOCK(\d+)\u0000/g, (_, i) => mathHoldout[+i]);

  // Tag Photomath-style *Why?* annotation paragraphs with a CSS class.
  h = h.replace(/<p><em>(Why\?[^<]*)<\/em><\/p>/gi, '<p class="why-annotation"><em>$1</em></p>');

  return sanitizeAiHtml(h);
}

// AI text can carry HTML (by accident, or because a pasted "problem" told
// the model to output some). Keep only formatting and drawing tags, and drop
// every event handler, script, frame and script: link. Parsed inside a
// <template>, so nothing in it runs or loads while being checked.
const AI_HTML_TAGS = new Set(('p br hr strong b em i u s sub sup small mark h1 h2 h3 h4 h5 h6 ul ol li ' +
  'table thead tbody tfoot tr th td caption pre code blockquote span div a ' +
  'svg g path line rect circle ellipse polygon polyline text tspan defs marker title desc ' +
  'lineargradient radialgradient stop pattern clippath use').split(' '));
const AI_HTML_DROP = new Set('script style iframe frame frameset object embed link meta base form input button textarea select option template noscript foreignobject animate animatetransform animatemotion set audio video source img image math'.split(' '));
function sanitizeAiHtml(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const walk = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 8) { child.remove(); continue; } // comments
      if (child.nodeType !== 1) continue;
      const tag = child.localName.toLowerCase();
      if (AI_HTML_DROP.has(tag)) { child.remove(); continue; }
      if (!AI_HTML_TAGS.has(tag)) { // unknown tag: keep its text, lose the tag
        walk(child);
        child.replaceWith(...Array.from(child.childNodes));
        continue;
      }
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim().toLowerCase().replace(/[\s\u0000-\u001f]/g, '');
        const isLink = name === 'href' || name === 'xlink:href' || name === 'src' || name === 'action' || name === 'formaction';
        if (name.startsWith('on')
            || (isLink && !(val.startsWith('#') || (tag === 'a' && /^https?:/.test(val))))
            || (name === 'style' && /url\(|expression|javascript:|@import/.test(val))
            || /^(javascript|vbscript|data):/.test(val)) {
          child.removeAttribute(attr.name);
        }
      }
      if (tag === 'a') { child.setAttribute('rel', 'noopener noreferrer'); child.setAttribute('target', '_blank'); }
      walk(child);
    }
  };
  walk(tpl.content);
  return tpl.innerHTML;
}
function escapeHtml(s) { return s.replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])); }
// For values placed inside a double- or single-quoted HTML attribute.
function escapeAttr(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

// MathJax loads async from a CDN. Before the bundle lands, window.MathJax
// is only the config object set in <head>: it has tex/svg/options but NO
// startup, NO typesetPromise. The first lesson typically renders inside
// this window, so anything that just did
//   if (window.MathJax) MathJax.typesetPromise([el])
// would silently no-op because typesetPromise didn't exist yet. MathJax 3
// does not auto-typeset existing DOM when it eventually loads, so the
// math then stays as raw \[...\] forever.
//
// Strategy: queue every requested element, poll for MathJax to actually
// expose typesetPromise (up to 10s), and flush the queue the moment it
// does. After that, new calls go direct.
let _mathJaxReady = false;
const _mathJaxQueue = [];
let _mathJaxPolling = false;

function _flushMathJaxQueue() {
  while (_mathJaxQueue.length) {
    const el = _mathJaxQueue.shift();
    if (el && document.body && document.body.contains(el)) {
      try { window.MathJax.typesetPromise([el]).catch(() => {}); }
      catch (_) { /* ignore */ }
    }
  }
}

function _startMathJaxPolling() {
  if (_mathJaxPolling || _mathJaxReady) return;
  _mathJaxPolling = true;
  let tries = 0;
  const MAX_TRIES = 100; // 100 * 100ms = 10 seconds
  const tick = () => {
    if (window.MathJax && typeof window.MathJax.typesetPromise === 'function') {
      _mathJaxReady = true;
      _mathJaxPolling = false;
      // Sledgehammer: typeset the whole document body the moment MathJax
      // is real. Catches any math that ended up in the DOM via paths that
      // didn't go through typesetMath (e.g. cached lesson content rendered
      // before MathJax loaded, or future code that forgets to call us).
      try { window.MathJax.typesetPromise([document.body]).catch(() => {}); }
      catch (_) { /* ignore */ }
      _flushMathJaxQueue();
      return;
    }
    if (tries++ < MAX_TRIES) {
      setTimeout(tick, 100);
    } else {
      _mathJaxPolling = false;
      _mathJaxQueue.length = 0;
      console.warn('MathJax did not load within 10s — LaTeX will display as source.');
    }
  };
  setTimeout(tick, 50);
}

// Kick off polling on module load so MathJax is observed and typeset
// happens even for code paths that never call typesetMath directly.
_startMathJaxPolling();

// Top-level function declarations in this non-module script are
// already attached to window, so just declare. (An earlier wrapper
// of the form `window.typesetMath = function (el) { return
// typesetMath(el); }` self-recursed because the wrapper was BOUND to
// window.typesetMath -- calling typesetMath inside it resolved to the
// wrapper itself. Infinite call stack.)
function typesetMath(el) {
  if (!el) return;
  // FALLBACK FIRST: run the in-house renderer synchronously before we
  // even try MathJax. This guarantees the student never sees raw
  // \[...\] source, even if MathJax never loads. If MathJax later
  // succeeds it will simply re-render the already-rendered math (no
  // harm; MathJax processes its own delimiters which are gone after
  // the fallback runs).
  console.log('[typesetMath] entry; el contains \\[ or \\(?', /\\\[|\\\(/.test(el.innerHTML || ''));
  try { _renderMathFallback(el); } catch (e) { console.warn('[typesetMath] sync fallback failed:', e && e.message); }

  if (_mathJaxReady && window.MathJax && window.MathJax.typesetPromise) {
    try { window.MathJax.typesetPromise([el]).catch(() => {}); }
    catch (_) { /* ignore */ }
  } else {
    _mathJaxQueue.push(el);
    _startMathJaxPolling();
  }
  // Belt-and-braces: re-check after the DOM has settled in case
  // something inserted new \[...\] after the initial pass.
  const ticks = [500, 2000];
  for (const ms of ticks) {
    setTimeout(() => {
      try {
        if (!el || !document.body || !document.body.contains(el)) return;
        const html = el.innerHTML;
        if (!/\\\[|\\\(/.test(html)) return;
        console.log('[typesetMath] late fallback firing at', ms + 'ms');
        _renderMathFallback(el);
      } catch (e) {
        console.warn('[typesetMath] late fallback failed:', e && e.message);
      }
    }, ms);
  }
}

// In-house LaTeX -> HTML for the formulas we actually see in lessons.
// Not a full LaTeX engine; covers the common shapes well enough to
// render legibly when MathJax is unavailable.
function _simpleMathRender(s) {
  if (!s) return '';
  let out = s;
  // Lesson content sometimes lands with double backslashes (\\text{X}
  // instead of \text{X}) from the prompt/DB round-trip. Normalize once
  // here so every macro regex below works whether the input had one or
  // two backslashes.
  out = out.replace(/\\\\/g, '\\');
  // Process macros INNERMOST FIRST so that constructs like
  // \tfrac{\sqrt{h}}{4} work: \sqrt{h} becomes HTML first, then the
  // \tfrac sees plain content with no nested braces.
  // We loop a few times to handle deeper nesting like
  // \frac{\frac{1}{2}}{x}.
  for (let pass = 0; pass < 6; pass++) {
    const before = out;
    // \text{X}, \mathrm{X}, etc — unwrap with content preserved.
    out = out.replace(/\\text\s*\{([^{}]*)\}/g, '$1');
    out = out.replace(/\\(?:mathrm|mathbf|mathbb|mathit|mathcal|operatorname|boldsymbol)\s*\{([^{}]*)\}/g, '$1');

    // Matrix-style environments: \begin{pmatrix|bmatrix|vmatrix|matrix} … \end{…}
    // Render as an HTML table inside the appropriate bracket pair so the
    // structure survives even when MathJax never runs.
    out = out.replace(/\\begin\{(p|b|v|B|V)?matrix\}([\s\S]*?)\\end\{\1?matrix\}/g, (_m, kind, body) => {
      const open  = { p: '(', b: '[', v: '|', B: '{', V: '||' }[kind || ''] || '';
      const close = { p: ')', b: ']', v: '|', B: '}', V: '||' }[kind || ''] || '';
      const rows = body.trim().split(/\\\\|\\(?=\s|[A-Za-z0-9])/).map(r =>
        '<tr>' + r.split('&').map(c => '<td>' + c.trim() + '</td>').join('') + '</tr>'
      ).join('');
      return '<span class="m-matrix"><span class="m-mb m-mb-l">' + open + '</span>'
           + '<table class="m-mtable">' + rows + '</table>'
           + '<span class="m-mb m-mb-r">' + close + '</span></span>';
    });
    // Accents — render with a small CSS overlay so the hat / bar / arrow
    // sits above the wrapped letter.
    out = out.replace(/\\hat\s*\{([^{}]*)\}/g, '<span class="m-hat">$1</span>');
    out = out.replace(/\\(?:bar|overline)\s*\{([^{}]*)\}/g, '<span class="m-bar">$1</span>');
    out = out.replace(/\\underline\s*\{([^{}]*)\}/g, '<span class="m-underline">$1</span>');
    out = out.replace(/\\tilde\s*\{([^{}]*)\}/g, '<span class="m-tilde">$1</span>');
    out = out.replace(/\\vec\s*\{([^{}]*)\}/g, '<span class="m-vec">$1</span>');
    out = out.replace(/\\dot\s*\{([^{}]*)\}/g, '<span class="m-dot">$1</span>');
    out = out.replace(/\\ddot\s*\{([^{}]*)\}/g, '<span class="m-ddot">$1</span>');
    // \binom{n}{k} → stacked pair inside parens, like the textbook form.
    out = out.replace(/\\binom\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g,
      '<span class="m-binom">(<span class="m-binom-stack"><span>$1</span><span>$2</span></span>)</span>');
    // \pmod{n} → (mod n)
    out = out.replace(/\\pmod\s*\{([^{}]*)\}/g, '(mod $1)');
    // \sqrt[n]{x}  (nth root) — must come BEFORE the plain \sqrt rule so
    // the bracketed index isn't left behind as "[n]{x}" by a later strip
    // pass that would otherwise eat the bare \sqrt token.
    out = out.replace(/\\sqrt\s*\[([^\]]*)\]\s*\{([^{}]*)\}/g,
      '<span class="m-sqrt"><sup class="m-rootidx">$1</sup>√<span class="m-rad">$2</span></span>');
    // \sqrt{x}
    out = out.replace(/\\sqrt\s*\{([^{}]*)\}/g, '<span class="m-sqrt">√<span class="m-rad">$1</span></span>');
    // \frac / \tfrac / \dfrac / \cfrac {a}{b}
    out = out.replace(/\\(?:frac|tfrac|dfrac|cfrac)\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g,
      '<span class="m-frac"><span class="m-num">$1</span><span class="m-den">$2</span></span>');
    if (out === before) break;
  }
  // Common operators / symbols. Longer / more specific entries first so e.g.
  // \arctan isn't pre-empted by \arc+\tan and \Rightarrow isn't shadowed by
  // \rightarrow. The regex below appends (?![a-zA-Z]) so \in doesn't chomp
  // the start of \int and \le doesn't shadow \leq.
  const SYM = {
    // Arrows (multi-char first)
    '\\\\leftrightarrow': '↔', '\\\\Leftrightarrow': '⇔', '\\\\iff': '⇔',
    '\\\\rightarrow': '→', '\\\\leftarrow': '←',
    '\\\\Rightarrow': '⇒', '\\\\Leftarrow': '⇐',
    '\\\\mapsto': '↦', '\\\\to': '→', '\\\\implies': '⇒',
    // Trig & log function names — upright text spans
    '\\\\arcsin': '<span class="m-fn">arcsin</span>',
    '\\\\arccos': '<span class="m-fn">arccos</span>',
    '\\\\arctan': '<span class="m-fn">arctan</span>',
    '\\\\sinh':  '<span class="m-fn">sinh</span>',
    '\\\\cosh':  '<span class="m-fn">cosh</span>',
    '\\\\tanh':  '<span class="m-fn">tanh</span>',
    '\\\\sin':   '<span class="m-fn">sin</span>',
    '\\\\cos':   '<span class="m-fn">cos</span>',
    '\\\\tan':   '<span class="m-fn">tan</span>',
    '\\\\cot':   '<span class="m-fn">cot</span>',
    '\\\\sec':   '<span class="m-fn">sec</span>',
    '\\\\csc':   '<span class="m-fn">csc</span>',
    '\\\\log':   '<span class="m-fn">log</span>',
    '\\\\ln':    '<span class="m-fn">ln</span>',
    '\\\\exp':   '<span class="m-fn">exp</span>',
    '\\\\lim':   '<span class="m-fn">lim</span>',
    '\\\\det':   '<span class="m-fn">det</span>',
    '\\\\deg':   '<span class="m-fn">deg</span>',
    '\\\\gcd':   '<span class="m-fn">gcd</span>',
    '\\\\lcm':   '<span class="m-fn">lcm</span>',
    '\\\\min':   '<span class="m-fn">min</span>',
    '\\\\max':   '<span class="m-fn">max</span>',
    '\\\\ker':   '<span class="m-fn">ker</span>',
    '\\\\bmod':  'mod', '\\\\mod': 'mod',
    // Comparison / arithmetic (longest first)
    '\\\\times': '×', '\\\\div': '÷', '\\\\cdot': '·',
    '\\\\pm': '±', '\\\\mp': '∓',
    '\\\\leq': '≤', '\\\\geq': '≥', '\\\\neq': '≠', '\\\\approx': '≈',
    '\\\\equiv': '≡', '\\\\propto': '∝', '\\\\cong': '≅', '\\\\sim': '∼',
    '\\\\le': '≤', '\\\\ge': '≥', '\\\\ne': '≠',     // short forms — after \leq/\geq/\neq
    // Set theory
    '\\\\subseteq': '⊆', '\\\\supseteq': '⊇', '\\\\subset': '⊂', '\\\\supset': '⊃',
    '\\\\cup': '∪', '\\\\cap': '∩', '\\\\setminus': '∖',
    '\\\\notin': '∉', '\\\\in': '∈', '\\\\ni': '∋',
    '\\\\emptyset': '∅', '\\\\forall': '∀', '\\\\exists': '∃',
    // Brackets
    '\\\\langle': '⟨', '\\\\rangle': '⟩',
    '\\\\lceil':  '⌈', '\\\\rceil':  '⌉',
    '\\\\lfloor': '⌊', '\\\\rfloor': '⌋',
    // Geometry
    '\\\\angle': '∠', '\\\\triangle': '△', '\\\\square': '□',
    '\\\\perp': '⊥', '\\\\parallel': '∥', '\\\\nparallel': '∦',
    '\\\\nmid': '∤', '\\\\mid': '∣',
    // Greek (variants then base)
    '\\\\varepsilon': 'ε', '\\\\vartheta': 'ϑ', '\\\\varphi': 'φ', '\\\\varpi': 'ϖ',
    '\\\\alpha': 'α', '\\\\beta': 'β', '\\\\gamma': 'γ', '\\\\delta': 'δ',
    '\\\\epsilon': 'ε', '\\\\zeta': 'ζ', '\\\\eta': 'η', '\\\\theta': 'θ',
    '\\\\iota': 'ι', '\\\\kappa': 'κ', '\\\\lambda': 'λ', '\\\\mu': 'μ',
    '\\\\nu': 'ν', '\\\\xi': 'ξ', '\\\\pi': 'π', '\\\\rho': 'ρ',
    '\\\\sigma': 'σ', '\\\\tau': 'τ', '\\\\upsilon': 'υ',
    '\\\\phi': 'φ', '\\\\chi': 'χ', '\\\\psi': 'ψ', '\\\\omega': 'ω',
    '\\\\Gamma': 'Γ', '\\\\Delta': 'Δ', '\\\\Theta': 'Θ', '\\\\Lambda': 'Λ',
    '\\\\Xi': 'Ξ', '\\\\Pi': 'Π', '\\\\Sigma': 'Σ', '\\\\Phi': 'Φ',
    '\\\\Psi': 'Ψ', '\\\\Omega': 'Ω',
    // Math symbols
    '\\\\infty': '∞', '\\\\partial': '∂', '\\\\nabla': '∇',
    '\\\\sum': '∑', '\\\\prod': '∏', '\\\\int': '∫', '\\\\oint': '∮',
    '\\\\degree': '°', '\\\\circ': '°', '\\\\ell': 'ℓ', '\\\\hbar': 'ℏ',
    '\\\\Re': 'ℜ', '\\\\Im': 'ℑ',
    // Ellipses
    '\\\\cdots': '⋯', '\\\\ldots': '…', '\\\\vdots': '⋮', '\\\\ddots': '⋱',
    // Spacing
    '\\\\,': ' ', '\\\;': ' ', '\\\\!': '', '\\\\:': ' ',
    '\\\\quad': ' ', '\\\\qquad': '  ',
  };
  for (const [pat, val] of Object.entries(SYM)) {
    out = out.replace(new RegExp(pat + '(?![a-zA-Z])', 'g'), val);
  }
  // \left( / \right) (and \big variants) -> drop modifier, keep delimiter.
  out = out.replace(/\\(?:left|right|big|Big|bigg|Bigg)\s*([()\[\]{}|.])/g, '$1');
  // \\ as line break inside math
  out = out.replace(/\\\\\s*/g, '<br>');
  // Superscript: ^{...} or ^x
  out = out.replace(/\^\s*\{([^{}]*)\}/g, '<sup>$1</sup>');
  out = out.replace(/\^([a-zA-Z0-9])/g, '<sup>$1</sup>');
  // Subscript: _{...} or _x
  out = out.replace(/_\s*\{([^{}]*)\}/g, '<sub>$1</sub>');
  out = out.replace(/_([a-zA-Z0-9])/g, '<sub>$1</sub>');
  // Strip any remaining unknown \command{...} preserving the content.
  out = out.replace(/\\[a-zA-Z]+\s*\{([^{}]*)\}/g, '$1');
  // Strip remaining bare \command tokens.
  out = out.replace(/\\[a-zA-Z]+\b/g, '');
  return out;
}

function _renderMathFallback(rootEl) {
  if (!rootEl || !rootEl.innerHTML) return;
  // Work on text nodes only. Rewriting rootEl.innerHTML also rewrote math
  // delimiters inside attribute values (breaking data-* payloads and
  // printing raw JSON on the page) and dropped every event listener in
  // the subtree.
  // Matches \[ ... \] or \( ... \) with single or double backslashes;
  // some lessons land double-escaped from the prompt / DB round-trip.
  const re = /\\{1,2}\[([\s\S]*?)\\{1,2}\]|\\{1,2}\(([\s\S]*?)\\{1,2}\)/g;
  const esc = t => t.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
    acceptNode: n => (n.parentElement && n.parentElement.closest('script, style, textarea, code, pre, mjx-container, .m-inline, .m-display'))
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const hits = [];
  let n;
  while ((n = walker.nextNode())) { re.lastIndex = 0; if (re.test(n.nodeValue)) hits.push(n); }
  for (const node of hits) {
    const text = node.nodeValue;
    let html = '', last = 0, m;
    re.lastIndex = 0;
    while ((m = re.exec(text))) {
      html += esc(text.slice(last, m.index));
      html += m[1] !== undefined
        ? `<span class="m-display">${_simpleMathRender(m[1].trim())}</span>`
        : `<span class="m-inline">${_simpleMathRender(m[2].trim())}</span>`;
      last = re.lastIndex;
    }
    html += esc(text.slice(last));
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    node.replaceWith(tpl.content);
  }
}

// ================= RENDER HOME =================
function totalSectionsAcrossCourses() {
  let n = 0;
  Object.values(COURSES).forEach(c => c.books.forEach(b => {
    n += b.sections.length;
    if (b.cumulativeTest) n += 1;
  }));
  return n;
}
function passedAcrossCourses(scores) {
  return Object.values(scores).filter(x => x && x.passed).length;
}
function renderProgressPill() {
  const s = loadScores();
  const total = totalSectionsAcrossCourses();
  const passed = passedAcrossCourses(s);
  const pct = total ? Math.round(100 * passed / total) : 0;
  document.getElementById('progressPill').textContent = `${passed}/${total} quizzes passed · ${pct}%`;
}

function courseStats(courseId, scores) {
  const c = COURSES[courseId];
  // Pull in any cached extras so progress denominators match what the user sees.
  const extras = loadExtraSecs();
  let total = 0, passed = 0;
  c.books.forEach(b => {
    const key = secsKey(courseId, b.id);
    const extraCount = (extras[key] || []).length;
    const liveCount = b.sections.length + (b._extrasMerged ? 0 : extraCount);
    const effective = Math.max(liveCount, b.sections.length);
    for (let si = 0; si < effective; si++) {
      total++;
      if (scores[sKey(b.id, si)]?.passed) passed++;
    }
    if (b.cumulativeTest) {
      total++;
      if (scores[sKey(b.id, 'cum')]?.passed) passed++;
    }
  });
  return { passed, total };
}

let SUBJECT_FILTER = null; // 'math' | 'english' | 'all'

// Fire-and-forget logger for client-side activity events (Max lessons,
// study sessions, etc.). The server enforces an allow-list of kinds.
function logUserActivity(kind, meta) {
  try {
    fetch('/api/me/activity', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, meta: meta || {} }),
    }).catch(() => { /* ignore */ });
  } catch (_) { /* ignore */ }
  // Non-distracting points feedback. Mirrors server-side
  // POINT_VALUES; values must stay in sync.
  if (typeof window.showPointToast === 'function' && typeof window.AtriumPoints === 'object') {
    const P = window.AtriumPoints;
    if (kind === 'lesson_started') window.showPointToast(P.lesson_started, 'Lesson started', { icon: '' });
    else if (kind === 'hint_used') window.showPointToast(P.hint_used, 'Hint used', { icon: '' });
  }
}

// Per-course expansion files (~100-220 KB each) are loaded on demand the
// first time a user opens a course, instead of shipping all 2 MB on page
// load. The promise is cached so repeat opens are instant.
const _loadedExpansions = {};
function loadCourseExpansion(courseId) {
  if (_loadedExpansions[courseId]) return _loadedExpansions[courseId];
  _loadedExpansions[courseId] = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = `/expansions/${encodeURIComponent(courseId)}.js`; // absolute: pages live at nested URLs
    s.async = false;
    s.onload = () => resolve();
    s.onerror = () => {
      delete _loadedExpansions[courseId];
      reject(new Error(`Failed to load expansions for ${courseId}`));
    };
    document.head.appendChild(s);
  });
  return _loadedExpansions[courseId];
}

// Cache of curriculum_courses rows fetched from /api/curriculum/courses.
// null = not yet fetched; [] = fetched and empty (e.g. import not run).
let _curriculumCache = null;
let _curriculumGrade = null; // current grade filter (null = all grades)
let _curriculumGradeInited = false;

// Map a curriculum_courses subject_id ('math', 'language_arts') to the
// existing courses.js .subject value so the Math/English toggle still
// filters correctly when we render from the curriculum.
function _curriculumSubjectToLegacy(s) {
  if (s === 'language_arts') return 'english';
  return 'math';
}

async function renderCourses() {
  const scores = loadScores();
  const grid = document.getElementById('coursesGrid');
  if (!grid) return;

  // Pick subject filter: manual override, or from profile.
  const profile = loadProfile();
  if (!SUBJECT_FILTER || SUBJECT_FILTER === 'all') {
    const s = (profile?.subject || '').toLowerCase();
    SUBJECT_FILTER = s === 'english' ? 'english' : 'math';
  }

  // Subject toggle.
  const toggle = document.getElementById('subjectToggle');
  if (toggle) {
    toggle.innerHTML = ['math', 'english'].map(s => `
      <button class="subj-btn ${SUBJECT_FILTER === s ? 'active' : ''}" data-s="${s}">
        ${s === 'math' ? 'Math' : 'English'}
      </button>
    `).join('');
    toggle.querySelectorAll('.subj-btn').forEach(b => {
      b.onclick = () => { SUBJECT_FILTER = b.dataset.s; renderCourses(); };
    });
  }

  // Grade dropdown. Default once from the signed-in user's grade_level
  // (set in profile). After that, treat the dropdown as the source of
  // truth so the user can switch grades to peek at other levels.
  const gradeSel = document.getElementById('coursesGradeFilter');
  if (gradeSel) {
    if (!_curriculumGradeInited) {
      const u = (typeof window.getCurrentUser === 'function') ? window.getCurrentUser() : null;
      if (u && Number.isInteger(u.grade_level)) {
        gradeSel.value = String(u.grade_level);
        _curriculumGrade = u.grade_level;
        _curriculumGradeInited = true; // lock only after we got a real grade
      }
      if (!gradeSel._changeWired) {
        gradeSel._changeWired = true;
        gradeSel.addEventListener('change', () => {
          _curriculumGrade = gradeSel.value ? Number(gradeSel.value) : null;
          _curriculumGradeInited = true; // user picked manually, stop auto-defaulting
          _curriculumCache = null;
          renderCourses();
        });
      }
    }
  }

  grid.innerHTML = '<div class="parent-empty">Loading courses…</div>';

  // Fetch curriculum_courses for this subject + grade (with units). If
  // anything goes wrong or returns empty, fall back to the static
  // COURSES set so the page never goes empty even without a DB import.
  // Asking for units (?with=units) lets the topic cards reflect grade
  // -specific unit titles (e.g. Grade 6 = Area / Ratios, Grade 7 =
  // Scale Drawings / Proportions) rather than a flat legacy book list
  // that's identical across grades sharing the same legacy course.
  let curriculumCourses = [];
  try {
    const params = new URLSearchParams();
    const apiSubject = SUBJECT_FILTER === 'english' ? 'language_arts' : 'math';
    params.set('subject', apiSubject);
    if (_curriculumGrade) params.set('grade', String(_curriculumGrade));
    params.set('with', 'units');
    const res = await fetch('/api/curriculum/courses?' + params.toString(), { credentials: 'same-origin' });
    if (res.ok) {
      const data = await res.json();
      curriculumCourses = (data.courses || []);
    }
  } catch (_) { /* fall back below */ }

  grid.innerHTML = '';

  if (curriculumCourses.length > 0) {
    // Curriculum-driven render: one topic card per curriculum_unit. Units
    // differ across grades (Grade 6 = Area, Ratios; Grade 7 = Scale
    // Drawings, Proportions) so changing the grade dropdown actually
    // changes the visible topics, which the legacy-book render didn't
    // (grade6/7/8 all share prealgebra and showed identical books).
    //
    // Click handoff: until per-unit content exists, we route into the
    // legacy course's full book grid (setCourse + openCourse) so the
    // student still has a path to quizzes. When per-unit content arrives
    // we'll tighten this to land directly on the matching book.
    const tiles = [];
    let renderedCount = 0;
    // Each course gets a full-width header row that collapses its unit
    // cards; with grade-level, AP, test-prep and review courses all on one
    // grid, an ungrouped wall of units is unreadable. The first course is
    // open by default; the student's own choices are remembered.
    let openState = {};
    try { openState = JSON.parse(localStorage.getItem('atrium_catalog_open_v1') || '{}') || {}; } catch (_) { openState = {}; }
    const saveOpen = () => { try { localStorage.setItem('atrium_catalog_open_v1', JSON.stringify(openState)); } catch (_) { /* private mode */ } };
    curriculumCourses.forEach((cc, idx) => {
      const isOpen = cc.id in openState ? !!openState[cc.id] : idx === 0;
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'catalog-course-head';
      head.dataset.course = cc.id;
      head.setAttribute('aria-expanded', String(isOpen));
      const nUnits = (cc.units || []).length;
      const grades = (cc.grade_levels || []);
      const gradeLabel = grades.length ? (grades.length > 1 ? `Grades ${grades[0]}–${grades[grades.length - 1]}` : `Grade ${grades[0]}`) : '';
      const esc = s => String(s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
      head.innerHTML = `<span class="catalog-course-title">${esc(cc.title)}</span>
        <span class="catalog-course-meta">${esc(gradeLabel)}${nUnits ? ` · ${nUnits} units` : ''}${cc.total_lessons ? ` · ${cc.total_lessons} lessons` : ''}</span>
        <svg class="catalog-course-chev" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>`;
      head.addEventListener('click', () => {
        const nowOpen = head.getAttribute('aria-expanded') !== 'true';
        head.setAttribute('aria-expanded', String(nowOpen));
        grid.querySelectorAll(`[data-catalog-course="${CSS.escape(cc.id)}"]`).forEach(el => el.classList.toggle('hidden', !nowOpen));
        openState[cc.id] = nowOpen; saveOpen();
      });
      cc._catalogOpen = isOpen;
      cc._catalogHead = head;
    });
    for (const cc of curriculumCourses) {
      if (curriculumCourses.length > 1) tiles.push(cc._catalogHead);
      const tilesBefore = tiles.length;
      const legacy = cc.legacy_course_id && COURSES[cc.legacy_course_id] ? COURSES[cc.legacy_course_id] : null;
      if (!legacy) {
        // Curriculum row with no legacy content yet — show one placeholder.
        const placeholder = document.createElement('div');
        placeholder.className = 'course-card';
        placeholder.style.cursor = 'default';
        placeholder.style.opacity = '0.6';
        const grades = (cc.grade_levels || []).map(g => 'Grade ' + g).join(', ');
        placeholder.innerHTML = `
          <div class="course-emoji"></div>
          <div class="course-title">${cc.title}</div>
          <div class="course-subtitle">${grades}</div>
          <div class="course-desc">${cc.total_lessons || 0} lessons in the curriculum.</div>
          <div class="course-meta">
            <span>${cc.total_lessons || 0} lessons</span>
            <span class="curr-legacy-badge curr-legacy-new" style="margin:0">Needs content</span>
          </div>
          <div class="course-cta disabled">Coming soon</div>
        `;
        tiles.push(placeholder);
        tagCatalogTiles(cc, tilesBefore);
        continue;
      }
      const courseGrades = (cc.grade_levels || []).map(g => 'Grade ' + g).join(', ');
      const units = (cc.units || []);
      // No units returned (curriculum import missing units, or DB
      // returned the bare course row): fall back to the legacy book
      // list so the student still has something to click.
      const items = units.length > 0
        ? units.map(u => ({
            isUnit: true,
            unitNumber: u.unit_number,
            key: `${cc.id}::${u.unit_number}`,
            title: u.unit_title,
            subtitle: `${cc.title}${courseGrades ? ' · ' + courseGrades : ''}`,
            desc: '',
            meta: `${u.lesson_count} lesson${u.lesson_count === 1 ? '' : 's'}${u.weeks ? ' · ' + u.weeks + ' weeks' : ''}`,
            emoji: legacy.emoji,
            accent: legacy.accent,
            accent2: legacy.accent2,
          }))
        : (legacy.books || []).map(book => ({
            isUnit: false,
            key: `${legacy.id}:${book.id}`,
            book,
            title: book.title,
            subtitle: `${legacy.title}${courseGrades ? ' · ' + courseGrades : ''}`,
            desc: book.subtitle || '',
            meta: `${book.sections.length} quizzes`,
            emoji: book.emoji || legacy.emoji,
            accent: book.accent || legacy.accent,
            accent2: book.accent2 || legacy.accent2,
          }));

      for (const item of items) {
        const card = document.createElement('div');
        card.className = 'course-card topic-card';
        card.style.setProperty('--a1', item.accent);
        card.style.setProperty('--a2', item.accent2);
        // Favorite key:
        //  - Legacy book card: (legacy.id, book.id)
        //  - Curriculum unit card: (curriculum_course.id, "u<unit_number>")
        // The unit key uses the curriculum_course_id (e.g. "grade6") so My
        // Favorites can resolve units via the curriculum API even when
        // they don't correspond to a courses.js entry.
        const favCourseId = item.isUnit ? cc.id : legacy.id;
        const favBookId = item.isUnit ? ('u' + item.unitNumber) : item.book.id;
        const fav = (window.AtriumFavorites && window.AtriumFavorites.isFavorite(favCourseId, favBookId)) ? true : false;
        const heartHTML = `<button class="fav-heart-btn ${fav ? 'favorited' : ''}" type="button" data-course="${favCourseId}" data-book="${favBookId}" aria-label="${fav ? 'Remove from favorites' : 'Add to favorites'}" title="${fav ? 'Remove from favorites' : 'Add to favorites'}">${fav ? '♥' : '♡'}</button>`;
        // Progress only available for the legacy-book path.
        let progressHTML = '';
        if (!item.isUnit) {
          const { passed, total } = bookStatsFor(item.book, scores);
          const pct = total ? (100 * passed / total) : 0;
          progressHTML = `
            <div class="course-meta">
              <span>${item.meta}</span>
              <span>${passed}/${total} passed</span>
            </div>
            <div class="book-progress-bar"><div style="width:${pct}%"></div></div>`;
        } else {
          progressHTML = `<div class="course-meta"><span>${item.meta}</span></div>
            <div class="book-progress-bar unit-progress" data-unit-key="${item.key}"><div style="width:0%"></div></div>`;
        }
        card.innerHTML = `
          ${heartHTML}
          <div class="course-title">${item.title}</div>
          <div class="course-subtitle">${item.subtitle}</div>
          ${item.desc ? `<div class="course-desc">${item.desc}</div>` : ''}
          ${progressHTML}
          <div class="course-cta">${item.isUnit ? 'Open unit →' : `Start ${item.title} →`}</div>
        `;
        const heart = card.querySelector('.fav-heart-btn');
        if (heart) {
          heart.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (!window.AtriumFavorites) return;
            try {
              const nowFavorited = await window.AtriumFavorites.toggle(favCourseId, favBookId);
              heart.classList.toggle('favorited', nowFavorited);
              heart.textContent = nowFavorited ? '♥' : '♡';
              heart.setAttribute('aria-label', nowFavorited ? 'Remove from favorites' : 'Add to favorites');
              heart.setAttribute('title', nowFavorited ? 'Remove from favorites' : 'Add to favorites');
            } catch (err) {
              alert(err.message || 'Could not update favorite.');
            }
          });
        }
        card.onclick = () => {
          if (item.isUnit) {
            // Full learning app for this curriculum unit. Builds a
            // synthetic course/book from the unit's lessons and lands
            // the student on the standard section grid with Learn,
            // Start Quiz, Study with Max for every lesson.
            if (typeof window.openCurriculumUnitAsCourse === 'function') {
              window.openCurriculumUnitAsCourse(cc.id, item.unitNumber);
            }
          } else {
            // Legacy-book fallback (used only when the curriculum
            // import is empty). Direct to detail since the student
            // came here from a Your Courses tile, not from a per-
            // course book list.
            if (typeof setCourse === 'function') setCourse(legacy.id);
            _navFromTopicGrid = true;
            const ch = document.getElementById('courses-home');
            if (ch) ch.classList.add('hidden');
            if (typeof window.openBook === 'function') window.openBook(item.book.id);
          }
        };
        tiles.push(card);
        renderedCount += 1;
      }
      tagCatalogTiles(cc, tilesBefore);
    }
    function tagCatalogTiles(cc, from) {
      if (curriculumCourses.length < 2) return;
      for (let i = from; i < tiles.length; i++) {
        tiles[i].dataset.catalogCourse = cc.id;
        if (!cc._catalogOpen) tiles[i].classList.add('hidden');
      }
    }
    for (const t of tiles) grid.appendChild(t);
    if (renderedCount === 0 && tiles.length === 0) {
      grid.innerHTML = '<div class="parent-empty">No topics for this grade and subject yet. Try a different grade.</div>';
    }
  } else {
    // Fallback: original behaviour, render every legacy course directly
    // by subject. Used when the curriculum DB hasn't been imported.
    const filtered = Object.values(COURSES).filter(c => SUBJECT_FILTER === 'all' || c.subject === SUBJECT_FILTER);
    filtered.forEach(c => {
      const { passed, total } = courseStats(c.id, scores);
      const pct = total ? (100 * passed / total) : 0;
      const card = document.createElement('div');
      card.className = 'course-card';
      card.style.setProperty('--a1', c.accent);
      card.style.setProperty('--a2', c.accent2);
      card.innerHTML = `
        <div class="course-title">${c.title}</div>
        <div class="course-subtitle">${c.subtitle}</div>
        <div class="course-desc">${c.description}</div>
        <div class="course-meta">
          <span>${c.books.length} topics · ${total} quizzes</span>
          <span>${passed}/${total} passed</span>
        </div>
        <div class="book-progress-bar"><div style="width:${pct}%"></div></div>
        <div class="course-cta">Enter ${c.title} →</div>
      `;
      card.onclick = () => openCourse(c.id);
      grid.appendChild(card);
    });
  }

  // Render AI recommendation card (non-blocking, only once per visit)
  maybeRenderRecommendation();
  // Spaced-repetition: surface previously-failed sections that are due
  // for another look. Also non-blocking, also once per visit.
  maybeRenderReviewQueue();
  // Goal-based study plan: show this week's plan, or a CTA to set one up.
  maybeRenderStudyPlan();

  // Async: fill unit-card progress bars from section mastery data.
  (async () => {
    try {
      const bars = grid.querySelectorAll('.unit-progress[data-unit-key]');
      if (!bars.length) return;
      const res = await fetch('/api/section-mastery', { credentials: 'same-origin' });
      if (!res.ok) return;
      const rows = await res.json();
      // Group mastery by course_id::book_id
      const byUnit = {};
      for (const r of rows) {
        const k = r.course_id + '::' + r.book_id;
        if (!byUnit[k]) byUnit[k] = { total: 0, mastered: 0 };
        byUnit[k].total++;
        if (r.mastery_level === 'mastered' || r.mastery_level === 'proficient') byUnit[k].mastered++;
      }
      bars.forEach(bar => {
        // unit-key format: "curriculumCourseId::unitNumber"
        // mastery key format: "curr:courseId::curr:courseId:uN"  (synthetic IDs)
        const unitKey = bar.dataset.unitKey; // e.g. "grade6::2"
        const parts = unitKey.split('::');
        if (parts.length < 2) return;
        const synthCourseId = 'curr:' + parts[0];
        const synthBookId = 'curr:' + parts[0] + ':u' + parts[1];
        const m = byUnit[synthCourseId + '::' + synthBookId];
        if (!m || !m.total) return;
        const pct = Math.round(100 * m.mastered / m.total);
        const inner = bar.querySelector('div');
        if (inner) inner.style.width = pct + '%';
      });
    } catch (_) { /* best-effort */ }
  })();
}

let _planShown = false;
async function maybeRenderStudyPlan() {
  if (_planShown) return;
  _planShown = true;
  const grid = document.getElementById('coursesGrid');
  if (!grid) return;
  let plan = null;
  try {
    const res = await fetch('/api/me/study-plan', { credentials: 'same-origin' });
    if (res.ok) {
      const data = await res.json();
      plan = data.plan || null;
    }
  } catch (_) { /* ignore */ }

  const wrap = document.createElement('div');
  wrap.className = 'study-plan-card';
  wrap.id = 'studyPlanCard';
  if (!plan) {
    wrap.innerHTML = `
      <div class="plan-head">
        <span class="plan-icon"></span>
        <div>
          <div class="plan-title">Set a study goal</div>
          <div class="plan-sub">Tell Max what you want to achieve and by when. He'll lay out a week-by-week plan you can actually follow.</div>
        </div>
        <button class="plan-cta" id="planSetupBtn" type="button">Set up my plan →</button>
      </div>
    `;
  } else {
    renderStudyPlanInto(wrap, plan);
  }
  grid.parentNode.insertBefore(wrap, grid);
  const setupBtn = wrap.querySelector('#planSetupBtn');
  if (setupBtn) setupBtn.addEventListener('click', openStudyPlanSetup);
}

function renderStudyPlanInto(wrap, plan) {
  const planJson = plan.plan_json || {};
  const weeks = Array.isArray(planJson.weeks) ? planJson.weeks : [];
  // Find the week whose date range covers today (or the next future week).
  const today = new Date().toISOString().slice(0, 10);
  let activeIdx = weeks.findIndex(w => w.startDate <= today && today <= w.endDate);
  if (activeIdx < 0) activeIdx = weeks.findIndex(w => w.startDate >= today);
  if (activeIdx < 0) activeIdx = Math.max(0, weeks.length - 1);
  const wk = weeks[activeIdx];
  const scores = loadScores();
  const sectionList = (wk && wk.sections) ? wk.sections.map(s => {
    const passed = scores[sKey(s.bookId, s.sectionIdx)]?.passed;
    return { ...s, passed };
  }) : [];

  const targetDate = plan.target_date ? new Date(plan.target_date).toLocaleDateString() : '—';
  wrap.innerHTML = `
    <div class="plan-head">
      <span class="plan-icon"></span>
      <div class="plan-headline">
        <div class="plan-title">Your study plan${wk ? ` · Week ${wk.weekNumber || activeIdx + 1}${wk.label ? `: ${escapeHtml(wk.label)}` : ''}` : ''}</div>
        <div class="plan-sub">${escapeHtml(plan.goal_text || 'Your goal')}${plan.target_date ? ` · target ${escapeHtml(targetDate)}` : ''}</div>
      </div>
      <button class="plan-cta-sub" id="planManageBtn" type="button">Update plan</button>
    </div>
    ${planJson.summary ? `<div class="plan-summary">${escapeHtml(planJson.summary)}</div>` : ''}
    ${wk ? `
      <div class="plan-week-range">This week: ${escapeHtml(wk.startDate)} → ${escapeHtml(wk.endDate)}</div>
      <div class="plan-section-list">
        ${sectionList.map(s => `
          <button type="button" class="plan-section-row${s.passed ? ' done' : ''}" data-book="${escapeHtml(s.bookId)}" data-idx="${s.sectionIdx}">
            <span class="plan-section-check">${s.passed ? '✓' : '○'}</span>
            <span class="plan-section-title">${escapeHtml(s.sectionTitle)}</span>
            <span class="plan-section-cta">${s.passed ? 'Passed' : 'Start →'}</span>
          </button>
        `).join('') || '<div class="plan-empty">No sections in this week — looks like the plan is done.</div>'}
      </div>
    ` : '<div class="plan-empty">No weeks in this plan yet.</div>'}
  `;
  const manageBtn = wrap.querySelector('#planManageBtn');
  if (manageBtn) manageBtn.addEventListener('click', () => openStudyPlanSetup(plan));
  wrap.querySelectorAll('.plan-section-row').forEach(row => {
    row.addEventListener('click', async () => {
      const bookId = row.getAttribute('data-book');
      const sIdx = parseInt(row.getAttribute('data-idx'), 10);
      if (!isNaN(sIdx) && bookId) {
        if (plan.course_id && plan.course_id !== COURSE.id && typeof openCourse === 'function') {
          await openCourse(plan.course_id);
        }
        openBook(bookId);
        setTimeout(() => startQuiz(bookId, sIdx), 120);
      }
    });
  });
}

function openStudyPlanSetup(existingPlan) {
  const modal = document.getElementById('modal');
  const backdrop = document.getElementById('modalBackdrop');
  if (!modal) return;
  modal.classList.remove('hidden');
  backdrop && backdrop.classList.remove('hidden');
  const courseOpts = Object.entries(COURSES).map(([id, c]) =>
    `<option value="${id}"${existingPlan && existingPlan.course_id === id ? ' selected' : ''}>${escapeHtml(c.title)}</option>`
  ).join('');
  // Default target date: 6 weeks from now.
  const sixWeeks = new Date(Date.now() + 6 * 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const target = (existingPlan && existingPlan.target_date) || sixWeeks;
  const goal = existingPlan && existingPlan.goal_text || '';
  modal.innerHTML = `
    <button class="modal-close" onclick="closeModal()" aria-label="Close">✕</button>
    <div class="modal-content plan-setup">
      <h2>Plan your study</h2>
      <p>Tell Max where you're trying to land and by when. He'll lay out a week-by-week plan you can follow.</p>
      <label>What's your goal?
        <textarea id="planGoal" rows="3" maxlength="500" placeholder="e.g. Pass Algebra 1 with a B+ before summer break.">${escapeHtml(goal)}</textarea>
      </label>
      <label>Target date
        <input type="date" id="planDate" value="${target}">
      </label>
      <label>Course to focus on
        <select id="planCourse">${courseOpts}</select>
      </label>
      <div class="plan-setup-actions">
        <button class="cta" id="planSubmitBtn">${existingPlan ? 'Regenerate plan' : 'Generate plan →'}</button>
        ${existingPlan ? '<button class="q-btn" id="planDeleteBtn">Delete plan</button>' : ''}
      </div>
      <div id="planSetupStatus" class="plan-setup-status"></div>
    </div>
  `;
  document.getElementById('planSubmitBtn').onclick = submitStudyPlanSetup;
  const delBtn = document.getElementById('planDeleteBtn');
  if (delBtn) delBtn.onclick = deleteStudyPlanFromModal;
}

async function submitStudyPlanSetup() {
  const goal = (document.getElementById('planGoal').value || '').trim();
  const targetDate = (document.getElementById('planDate').value || '').trim();
  const courseId = (document.getElementById('planCourse').value || '').trim();
  const status = document.getElementById('planSetupStatus');
  if (!goal || !targetDate || !courseId) {
    if (status) { status.textContent = 'Fill in the goal, target date, and course first.'; status.className = 'plan-setup-status err'; }
    return;
  }
  const course = COURSES[courseId];
  if (!course) return;
  const sections = [];
  (course.books || []).forEach(b => {
    (b.sections || []).forEach((s, idx) => {
      sections.push({ bookId: b.id, sectionIdx: idx, sectionTitle: s.title || `Section ${idx + 1}` });
    });
  });
  const scores = loadScores();
  const passedSections = sections.filter(s => scores[sKey(s.bookId, s.sectionIdx)]?.passed)
    .map(s => ({ bookId: s.bookId, sectionIdx: s.sectionIdx }));
  const profile = loadProfile() || {};

  const submitBtn = document.getElementById('planSubmitBtn');
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Generating…'; }
  if (status) { status.textContent = 'Max is laying out your plan (about 10 seconds)…'; status.className = 'plan-setup-status'; }
  try {
    const res = await fetch('/api/me/study-plan', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goalText: goal, targetDate, courseId,
        courseTitle: course.title,
        studentName: profile.name || null,
        sections, passedSections,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 402 && typeof openUpgradeModal === 'function') { closeModal(); openUpgradeModal(); }
    if (!res.ok) throw new Error(data.error || `Plan creation failed (${res.status})`);
    closeModal();
    // Re-render the home so the plan card refreshes.
    _planShown = false;
    const oldCard = document.getElementById('studyPlanCard');
    if (oldCard) oldCard.remove();
    maybeRenderStudyPlan();
  } catch (e) {
    if (status) { status.textContent = `Could not generate: ${e.message}`; status.className = 'plan-setup-status err'; }
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Generate plan →'; }
  }
}

async function deleteStudyPlanFromModal() {
  if (!confirm('Delete your current study plan?')) return;
  try {
    await fetch('/api/me/study-plan', { method: 'DELETE', credentials: 'same-origin' });
  } catch (_) { /* ignore */ }
  closeModal();
  _planShown = false;
  const oldCard = document.getElementById('studyPlanCard');
  if (oldCard) oldCard.remove();
  maybeRenderStudyPlan();
}

let _reviewShown = false;
async function maybeRenderReviewQueue() {
  if (_reviewShown) return;
  _reviewShown = true;
  const grid = document.getElementById('coursesGrid');
  if (!grid) return;
  let items = [];
  try {
    const res = await fetch('/api/me/review-queue', { credentials: 'same-origin' });
    if (!res.ok) return;
    const data = await res.json();
    items = data.items || [];
  } catch (_) { return; }
  if (!items.length) return;

  const wrap = document.createElement('div');
  wrap.className = 'review-queue';
  wrap.innerHTML = `
    <div class="review-queue-head">
      <span class="review-queue-icon"></span>
      <div>
        <div class="review-queue-title">From earlier — worth another look</div>
        <div class="review-queue-sub">You missed these last time. A second pass right now usually locks them in.</div>
      </div>
    </div>
    <div class="review-queue-list"></div>
  `;
  const list = wrap.querySelector('.review-queue-list');
  for (const item of items) {
    const course = COURSES[item.course_id];
    if (!course) continue;
    const book = (course.books || []).find(b => b.id === item.book_id);
    const section = book && book.sections && book.sections[item.section_idx];
    if (!book || !section) continue;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'review-queue-row';
    row.innerHTML = `
      <div class="review-queue-row-main">
        <div class="review-queue-row-title">${escapeHtml(section.title)}</div>
        <div class="review-queue-row-sub">${escapeHtml(course.title)} → ${escapeHtml(book.title)} · last attempt ${item.last_score}/${item.last_total}</div>
      </div>
      <div class="review-queue-row-cta">Retry →</div>
    `;
    row.addEventListener('click', async () => {
      if (typeof openCourse === 'function') await openCourse(item.course_id);
      if (typeof openBook === 'function') openBook(item.book_id);
      setTimeout(() => startQuiz(item.book_id, item.section_idx), 150);
    });
    list.appendChild(row);
  }
  // Insert above the courses grid.
  grid.parentNode.insertBefore(wrap, grid);
}

let _recShown = false;
async function maybeRenderRecommendation() {
  if (_recShown) return;
  _recShown = true;
  const profile = loadProfile();
  if (!profile || !(profile.name || profile.grade || profile.subject)) return;
  const box = document.getElementById('recBox');
  if (!box) return;
  box.innerHTML = `
    <div class="rec-card">
      <div class="rec-avatar">M</div>
      <div class="rec-body">
        <div class="rec-name">Max's suggestion for you${profile.name ? ', ' + escapeHtml(profile.name) : ''}</div>
        <div class="rec-text" id="recText"><div class="typing"><span></span><span></span><span></span></div></div>
      </div>
    </div>
  `;
  const out = document.getElementById('recText');
  // One AI call per browser tab, not one per page load: every deep link and
  // refresh is a full load, and the stream also held up the requests the
  // page itself needed. Keyed by the profile so a changed grade re-asks.
  const cacheKey = 'atrium_rec_v1';
  const profileKey = JSON.stringify([profile.name, profile.grade, profile.goals]);
  try {
    const cached = JSON.parse(sessionStorage.getItem(cacheKey) || 'null');
    if (cached && cached.k === profileKey && cached.text) { out.innerHTML = mdToHtml(cached.text); return; }
  } catch (e) { /* storage unavailable: just ask */ }
  let buf = '';
  const courseTitles = Object.values(COURSES).map(c => c.title);
  try {
    for await (const chunk of AI.streamRecommendation(profile, courseTitles)) {
      buf += chunk;
      out.innerHTML = mdToHtml(buf);
    }
    try { if (buf.trim()) sessionStorage.setItem(cacheKey, JSON.stringify({ k: profileKey, text: buf })); } catch (e) { /* ignore */ }
  } catch (e) {
    box.innerHTML = '';
  }
}

async function openCourse(courseId) {
  setCourse(courseId);
  // Tell the heartbeat which subject the student is on so the activity
  // rollup attributes time to the right bucket.
  if (typeof window.setCurrentSubject === 'function') {
    window.setCurrentSubject((COURSE && COURSE.subject) || 'math');
  }
  document.getElementById('courses-home').classList.add('hidden');
  document.getElementById('home').classList.remove('hidden');
  document.getElementById('detail').classList.add('hidden');

  const hdr = document.getElementById('courseHeader');
  hdr.innerHTML = `
    <button class="back-btn" onclick="goToCourses()">← All Courses</button>
    <div class="course-header-inner" style="--a1:${COURSE.accent};--a2:${COURSE.accent2}">
      <div>
        <h1>${COURSE.title}</h1>
        <p>${COURSE.subtitle}</p>
      </div>
    </div>
  `;

  const booksEl = document.getElementById('books');
  if (!_loadedExpansions[courseId]) {
    booksEl.innerHTML = '<div class="books-loading">Loading course content…</div>';
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });

  try {
    await loadCourseExpansion(courseId);
  } catch (e) {
    console.error(e);
    booksEl.innerHTML = '<div class="books-loading books-loading-err">Could not load course content. Please refresh and try again.</div>';
    return;
  }

  renderBooks();
}

// True when the student opened the detail page directly from the
// grade-filtered Your Courses grid (skipping the per-course book list).
// backToBooks() consults this so the back arrow takes them straight to
// Your Courses instead of an intermediate page they never saw.
let _navFromTopicGrid = false;

// Exposed setter so other modules (favorites.js, curriculum.js) can
// drive the same back-to-Your-Courses behaviour when they hand off to
// openBook directly without going through the per-course book grid.
window._setNavFromTopicGrid = function (v) { _navFromTopicGrid = !!v; };

// Curriculum -> learning app bridge. Builds a synthetic course + book
// from a curriculum_course + unit (with its lessons) and routes through
// the existing openBook flow so the student sees the same UI as a
// legacy course: per-lesson card with Learn (cached AI lesson), Start
// Quiz (lazy AI-generated questions via /api/curriculum/quiz), and a
// Study with Max link.
//
// Cached server-side per lesson, so generation is a one-time cost
// across all users for any given curriculum lesson.
async function openCurriculumUnitAsCourse(curriculumCourseId, unitNumber) {
  // Loading state.
  const ch = document.getElementById('courses-home');
  if (ch) ch.classList.add('hidden');
  const detail = document.getElementById('detail');
  if (detail) {
    detail.classList.remove('hidden');
    detail.innerHTML = '<div class="parent-empty" style="margin:80px auto;text-align:center">Loading lesson list…</div>';
  }

  let course;
  try {
    const res = await fetch('/api/curriculum/courses/' + encodeURIComponent(curriculumCourseId), { credentials: 'same-origin' });
    if (!res.ok) throw new Error('Could not load curriculum course (' + res.status + ')');
    const data = await res.json();
    course = data.course;
  } catch (e) {
    if (detail) detail.innerHTML = `<div class="parent-empty err">${e.message}</div>`;
    return;
  }
  if (!course) {
    if (detail) detail.innerHTML = '<div class="parent-empty err">Course not found.</div>';
    return;
  }
  const unit = (course.units || []).find(u => u.unit_number === Number(unitNumber));
  if (!unit) {
    if (detail) detail.innerHTML = '<div class="parent-empty err">Unit not found.</div>';
    return;
  }

  // Construct synthetic course + book. We reuse the legacy course's
  // accent colours where one is mapped, otherwise fall back to a neutral
  // pair so the cards still get styled.
  const legacy = course.legacy_course_id && COURSES[course.legacy_course_id] ? COURSES[course.legacy_course_id] : null;
  const accent = legacy ? legacy.accent : '#4a6fa5';
  const accent2 = legacy ? legacy.accent2 : '#9fb8d6';
  const emoji = legacy ? legacy.emoji : '';
  const synthId = `curr:${course.id}`;
  const bookId = `curr:${course.id}:u${unit.unit_number}`;

  const sections = (unit.lessons || []).map(l => ({
    title: l.lesson_title,
    lesson: '', // legacy markdown lesson (none — AI lesson via /api/lessons covers it)
    questions: [], // lazy: populated on first Start Quiz click
    _curriculumKey: { courseId: course.id, lessonNumber: l.lesson_number },
    _curriculumLessonMeta: l, // keep for any future use
  }));

  const syntheticCourse = {
    id: synthId,
    title: course.title,
    subtitle: 'From the curriculum',
    subject: course.subject_id === 'language_arts' ? 'english' : 'math',
    emoji,
    accent, accent2,
    description: '',
    books: [{
      id: bookId,
      num: unit.position || unit.unit_number,
      title: unit.unit_title,
      subtitle: `${course.title} — Unit ${unit.position || unit.unit_number}`,
      emoji,
      accent, accent2,
      sections,
    }],
  };

  // Inject (and override on re-open so latest data wins).
  COURSES[synthId] = syntheticCourse;
  setCourse(synthId);
  // Existing flow: courses-home -> openCourse -> #home book grid ->
  // openBook -> #detail section grid. Since our synthetic course has
  // exactly one book, jump straight to openBook. The "← All <Course>
  // Topics" back button still works because backToBooks() shows #home.
  _navFromTopicGrid = false;
  if (typeof window.openCourse === 'function') {
    // openCourse renders the book grid first; with only one book the
    // student barely sees it. Skip directly to openBook for a cleaner
    // landing.
    document.getElementById('home').classList.add('hidden');
    document.getElementById('courses-home').classList.add('hidden');
    if (typeof window.openBook === 'function') window.openBook(bookId);
  }
}
window.openCurriculumUnitAsCourse = openCurriculumUnitAsCourse;

function backToBooks() {
  if (_navFromTopicGrid) {
    _navFromTopicGrid = false;
    document.getElementById('detail').classList.add('hidden');
    if (typeof goToCourses === 'function') goToCourses();
    return;
  }
  document.getElementById('detail').classList.add('hidden');
  document.getElementById('home').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function _hideAllScreens() {
  const ids = ['courses-home','home','detail','about','whyAtrium','faq','study','landing','privacy','terms','contact','aiSafety'];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
  }
  // Also defer to auth.js's source of truth for top-level views so
  // pages added later (profile, activity, tokens, curriculum, admin,
  // parent dashboards, etc.) are not left visible underneath.
  if (typeof window.hideAllTopLevel === 'function') {
    try { window.hideAllTopLevel(); } catch (e) { console.warn('[hideAll] hideAllTopLevel threw:', e && e.message); }
  }
}

function goToCourses() {
  console.log('[goToCourses] entry');
  try {
    _hideAllScreens();
    const ch = document.getElementById('courses-home');
    if (!ch) {
      console.warn('[goToCourses] #courses-home not in DOM');
      return;
    }
    ch.classList.remove('hidden');
    console.log('[goToCourses] courses-home shown. Calling renderCourses');
    Promise.resolve(renderCourses()).catch(e => console.warn('[goToCourses] renderCourses threw:', e && e.message));
    renderProgressPill();
    CHAT_CONTEXT = null;
    // Gamification widgets refresh every time the student lands here.
    if (typeof window.refreshStreakChip === 'function') window.refreshStreakChip();
    if (typeof window.refreshPointsChip === 'function') window.refreshPointsChip();
    if (typeof window.renderPODCard === 'function') window.renderPODCard();
    if (typeof window.renderPlacementPrompt === 'function') window.renderPlacementPrompt();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    console.log('[goToCourses] done');
  } catch (e) {
    console.warn('[goToCourses] threw:', e && e.message);
  }
}

function showAbout() {
  _hideAllScreens();
  document.getElementById('about').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function showWhyAtrium() {
  _hideAllScreens();
  const el = document.getElementById('whyAtrium');
  if (el) el.classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
window.showWhyAtrium = showWhyAtrium;

function showFAQ() {
  _hideAllScreens();
  const el = document.getElementById('faq');
  if (el) el.classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  // Wire the search box once.
  const input = document.getElementById('faqSearch');
  if (input && !input._wired) {
    input._wired = true;
    input.addEventListener('input', () => {
      const q = (input.value || '').toLowerCase().trim();
      const items = document.querySelectorAll('#faq details');
      const groups = document.querySelectorAll('#faq .faq-group');
      if (!q) {
        items.forEach(d => d.classList.remove('hidden'));
        groups.forEach(g => g.classList.remove('hidden'));
        return;
      }
      items.forEach(d => {
        const text = (d.textContent || '').toLowerCase();
        d.classList.toggle('hidden', !text.includes(q));
      });
      groups.forEach(g => {
        const anyVisible = g.querySelectorAll('details:not(.hidden)').length > 0;
        g.classList.toggle('hidden', !anyVisible);
      });
    });
  }
}
window.showFAQ = showFAQ;

function showPrivacy() {
  _hideAllScreens();
  document.getElementById('privacy').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function showAiSafety() {
  _hideAllScreens();
  document.getElementById('aiSafety').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
window.showAiSafety = showAiSafety;

function showTerms() {
  _hideAllScreens();
  document.getElementById('terms').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function showContact() {
  _hideAllScreens();
  document.getElementById('contact').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function bookStats(bookId, scores) {
  const book = COURSE.books.find(b => b.id === bookId);
  let passed = 0, total = book.sections.length;
  book.sections.forEach((_, si) => { if (scores[sKey(bookId, si)]?.passed) passed++; });
  if (book.cumulativeTest) {
    total++;
    if (scores[sKey(bookId, 'cum')]?.passed) passed++;
  }
  return { passed, total };
}

// Cross-course variant: compute stats for an arbitrary book object
// without relying on the global COURSE pointer. Needed by renderCourses
// when we render topic cards spanning multiple legacy courses (e.g. a
// grade selection that pulls books from both prealgebra and algebra).
function bookStatsFor(book, scores) {
  let passed = 0, total = book.sections.length;
  book.sections.forEach((_, si) => { if (scores[sKey(book.id, si)]?.passed) passed++; });
  if (book.cumulativeTest) {
    total++;
    if (scores[sKey(book.id, 'cum')]?.passed) passed++;
  }
  return { passed, total };
}

function renderBooks() {
  const scores = loadScores();
  const grid = document.getElementById('books');
  grid.innerHTML = '';
  COURSE.books.forEach(book => {
    const { passed, total } = bookStats(book.id, scores);
    const pct = total ? (100 * passed / total) : 0;
    const card = document.createElement('div');
    card.className = 'book-card';
    card.style.setProperty('--a1', book.accent);
    card.style.setProperty('--a2', book.accent2);
    card.innerHTML = `
      <div>
        <div class="book-title">${book.title}</div>
        <div class="book-subtitle">${book.subtitle}</div>
      </div>
      <div>
        <div class="book-meta"><span>${book.sections.length} quizzes</span><span>${passed}/${total} passed</span></div>
        <div class="book-progress-bar"><div style="width:${pct}%"></div></div>
      </div>
    `;
    card.onclick = () => openBook(book.id);
    grid.appendChild(card);
  });

  // Course-wide Final Exam card (covers every topic in the course).
  const finalQs = buildCourseFinalQuestions();
  if (finalQs.length > 0) {
    const finalScore = scores[sKey('__final__', 'cum')];
    const finalCard = document.createElement('div');
    finalCard.className = 'book-card final-card';
    finalCard.innerHTML = `
      <div>
        <div class="book-emoji"></div>
        <div class="book-title">${COURSE.title} Final Exam</div>
        <div class="book-subtitle">A comprehensive test pulling questions from every topic in this course.</div>
      </div>
      <div>
        <div class="book-meta"><span>${finalQs.length} questions</span><span>${finalScore ? (finalScore.passed ? '✓ passed' : '✗ retake') : 'all topics'}</span></div>
        <div class="book-progress-bar"><div style="width:${finalScore?.passed ? 100 : 0}%"></div></div>
      </div>
    `;
    finalCard.onclick = () => startCourseFinal();
    grid.appendChild(finalCard);
  }
}

function buildCourseFinalQuestions(perBook = 3) {
  const out = [];
  COURSE.books.forEach(book => {
    if (!book.cumulativeTest || !book.cumulativeTest.questions.length) return;
    const pool = book.cumulativeTest.questions.slice();
    // Sample `perBook` questions without replacement.
    for (let i = 0; i < perBook && pool.length > 0; i++) {
      const j = Math.floor(Math.random() * pool.length);
      out.push(pool.splice(j, 1)[0]);
    }
  });
  return out;
}

function startCourseFinal() {
  const questions = buildCourseFinalQuestions();
  if (!questions.length) return;
  const fakeBook = {
    id: '__final__',
    title: `${COURSE.title} Final`,
    accent: COURSE.accent,
    accent2: COURSE.accent2,
    sections: [],
    cumulativeTest: { title: `${COURSE.title} — Final Exam`, questions }
  };
  QUIZ = {
    book: fakeBook, sIdx: 'cum',
    section: { title: fakeBook.cumulativeTest.title, questions },
    idx: 0,
    answers: questions.map(() => ({ user: '', correct: null, aiNote: '' })),
    isCumulative: true,
    startedAt: new Date().toISOString(),
  };
  document.getElementById('home').classList.add('hidden');
  const detail = document.getElementById('detail');
  detail.classList.remove('hidden');
  detail.style.setProperty('--a1', fakeBook.accent);
  detail.style.setProperty('--a2', fakeBook.accent2);
  renderQuizQuestion();
}

function openBook(bookId) {
  const book = COURSE.books.find(b => b.id === bookId);
  const scores = loadScores();
  document.getElementById('home').classList.add('hidden');
  const detail = document.getElementById('detail');
  detail.classList.remove('hidden');
  detail.style.setProperty('--a1', book.accent);
  detail.style.setProperty('--a2', book.accent2);

  // Merge cached AI-generated extras into the live book on first view.
  const cached = loadExtraSecs()[secsKey(COURSE.id, book.id)] || [];
  if (cached.length > 0 && !book._extrasMerged) {
    book.sections = [...book.sections, ...cached];
    book._extrasMerged = true;
  }

  // Merge cached cumulative extras too.
  const cumCached = loadExtraCum()[secsKey(COURSE.id, book.id)] || [];
  if (book.cumulativeTest && cumCached.length > 0 && !book._cumExtrasMerged) {
    book.cumulativeTest.questions = [...book.cumulativeTest.questions, ...cumCached];
    book._cumExtrasMerged = true;
  }

  const genBanner = '';

  // Back-button label: when the student landed here directly from the
  // grade-filtered Your Courses grid (no intermediate course-home), the
  // back arrow should take them straight back to that grid, not to the
  // single-course book list which they never saw.
  const backLabel = _navFromTopicGrid ? '← Your courses' : `← All ${COURSE.title} Topics`;
  detail.innerHTML = `
    <button class="back-btn" onclick="backToBooks()">${backLabel}</button>
    <div class="detail-header" style="--a1:${book.accent};--a2:${book.accent2}">
      <h1>${book.title}</h1>
      <div class="subtitle">${book.subtitle}</div>
      <div class="book-header-progress">
        <div class="book-progress-bar"><div style="width:${(() => { const s = bookStatsFor(book, scores); return s.total ? Math.round(100 * s.passed / s.total) : 0; })()}%"></div></div>
        <span class="book-progress-label">${(() => { const s = bookStatsFor(book, scores); return s.passed + '/' + s.total + ' passed'; })()}</span>
      </div>
    </div>
    ${genBanner}
    <div id="sections"></div>
  `;

  const sectionsEl = detail.querySelector('#sections');

  book.sections.forEach((s, si) => {
    const score = scores[sKey(book.id, si)];
    const badge = score
      ? (score.passed
          ? `<span class="status-badge pass">✓ ${score.correct}/${score.total}</span>`
          : `<span class="status-badge fail">✗ ${score.correct}/${score.total}</span>`)
      : `<span class="status-badge new">New</span>`;

    const sCard = document.createElement('div');
    sCard.className = 'section-card';
    sCard.style.setProperty('--a1', book.accent);
    sCard.style.setProperty('--a2', book.accent2);
    // Count regular vs word questions so the practice buttons can
    // hide themselves when there are zero of a type.
    const allQs = (s.questions || []);
    const regCount = allQs.filter(q => (q.type || 'regular') === 'regular').length;
    const wordCount = allQs.filter(q => (q.type || 'regular') === 'word').length;
    sCard.innerHTML = `
      <div class="section-row">
        <div class="num">${si + 1}</div>
        <div class="title">${s.title}</div>
        ${badge}
        <button class="learn-btn" title="Open Max's lesson · +5 points">Learn <span class="pts-chip">+5</span></button>
        <button class="start-btn" title="Pass: +50 · Attempt: +10">${score ? 'Retake' : 'Start Quiz'} <span class="pts-chip">+50</span></button>
      </div>
      <div class="section-progress-bar"><div style="width:${score ? Math.round(100 * score.correct / score.total) : 0}%"></div></div>
      <div class="practice-row">
        <span class="practice-label">Practice mode:</span>
        ${regCount > 0 ? `<button class="practice-btn" data-type="regular">Regular only (${regCount})</button>` : ''}
        ${wordCount > 0 ? `<button class="practice-btn" data-type="word">Word problems (${wordCount})</button>` : ''}
        <button class="study-section-link" type="button">Study with Max</button>
      </div>
      <div class="lesson-panel hidden"></div>
    `;
    sCard.querySelector('.start-btn').onclick = () => startQuiz(book.id, si);
    sCard.querySelector('.learn-btn').onclick = () => toggleLesson(sCard, book, s);
    sCard.querySelector('.study-section-link').onclick = () => studyWithMax(book, s);
    sCard.querySelectorAll('.practice-btn').forEach(btn => {
      btn.onclick = () => startQuiz(book.id, si, { questionType: btn.dataset.type });
    });
    sectionsEl.appendChild(sCard);
  });

  // Cumulative test card at the end
  if (book.cumulativeTest) {
    const ct = book.cumulativeTest;
    const cumScore = scores[sKey(book.id, 'cum')];
    const badge = cumScore
      ? (cumScore.passed
          ? `<span class="status-badge pass">✓ ${cumScore.correct}/${cumScore.total}</span>`
          : `<span class="status-badge fail">✗ ${cumScore.correct}/${cumScore.total}</span>`)
      : `<span class="status-badge final">FINAL</span>`;
    const cCard = document.createElement('div');
    cCard.className = 'section-card cumulative-card';
    cCard.style.setProperty('--a1', book.accent);
    cCard.style.setProperty('--a2', book.accent2);
    cCard.innerHTML = `
      <div class="section-row">
        <div class="num cum-star"></div>
        <div class="title">${ct.title || 'Cumulative Test'}
          <div class="cum-sub">${ct.questions.length} questions covering this whole topic</div>
        </div>
        ${badge}
        <button class="start-btn cum-btn">${cumScore ? 'Retake' : 'Take Test'} →</button>
      </div>
    `;
    cCard.querySelector('.start-btn').onclick = () => startCumulative(book.id);
    sectionsEl.appendChild(cCard);
  }

  window.scrollTo({ top: 0, behavior: 'smooth' });
  typesetMath(detail);
  prefetchLessonsForBook(book);

  // Async mastery overlay: fetch mastery data and add badges to section cards.
  (async () => {
    try {
      const res = await fetch('/api/section-mastery?course_id=' + encodeURIComponent(COURSE.id), { credentials: 'same-origin' });
      if (!res.ok) return;
      const rows = await res.json();
      const masteryMap = {};
      for (const r of rows) masteryMap[r.book_id + ':' + r.section_idx] = r;
      sectionsEl.querySelectorAll('.section-card').forEach((card, i) => {
        const m = masteryMap[book.id + ':' + i];
        if (!m || !m.mastery_level || m.mastery_level === 'not_started') return;
        const lvl = m.mastery_level;
        const pct = Math.round(Number(m.avg_score) || 0);
        const colors = { mastered: '#2ecc71', proficient: '#27ae60', developing: '#f39c12', struggling: '#e74c3c' };
        const labels = { mastered: 'Mastered', proficient: 'Proficient', developing: 'Developing', struggling: 'Struggling' };
        const row = card.querySelector('.section-row');
        if (!row) return;
        const badge = document.createElement('span');
        badge.className = 'mastery-chip mastery-chip-' + lvl;
        badge.style.cssText = 'font-size:10px;font-weight:600;padding:2px 6px;border-radius:4px;margin-left:6px;background:' + (colors[lvl] || '#ccc') + '22;color:' + (colors[lvl] || '#666') + ';';
        badge.textContent = labels[lvl] + ' ' + pct + '%';
        const titleEl = row.querySelector('.title');
        if (titleEl) titleEl.after(badge);
        // Update section progress bar with mastery score
        const progBar = card.querySelector('.section-progress-bar > div');
        if (progBar) {
          progBar.style.width = pct + '%';
          progBar.style.background = colors[lvl] || 'var(--a1, var(--accent))';
        }
      });
    } catch (_e) { /* mastery overlay is best-effort */ }
  })();
}

// Background-prefetch the AI lesson for every section in this book so the
// "Learn" button feels instant. /api/lessons serves from cache when one
// exists, so re-issuing the request is cheap; only the first time a given
// section is requested incurs the model call (which is then cached).
const _prefetchedBooks = new Set();
function prefetchLessonsForBook(book) {
  if (!book || !book.id) return;
  const key = `${COURSE.id}|${book.id}`;
  if (_prefetchedBooks.has(key)) return;
  _prefetchedBooks.add(key);
  if (!book.sections || !book.sections.length) return;
  // Stagger requests so we don't slam the server with 30 parallel calls.
  let delay = 0;
  const step = 350; // ms between requests
  for (let i = 0; i < book.sections.length; i++) {
    const idx = i;
    const sec = book.sections[i];
    setTimeout(() => {
      try {
        fetch('/api/lessons', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            courseId: COURSE.id,
            courseTitle: COURSE.title,
            bookId: book.id,
            bookTitle: book.title,
            sectionIdx: idx,
            sectionTitle: sec.title,
            sectionKind: 'section',
            sampleQuestions: (sec.questions || []).slice(0, 4).map(q => q.q),
            prefetch: true,
          }),
        }).catch(() => {});
      } catch (_) { /* best effort */ }
    }, delay);
    delay += step;
  }
}

async function ensureSectionsFor(book) {
  if (book._generating) return;
  const need = TARGET_SECTIONS_PER_TOPIC - book.sections.length;
  if (need <= 0) return;
  book._generating = true;

  const banner = document.getElementById('genBanner');

  try {
    const generated = await AI.generateSections(COURSE.title, book, need);
    if (!Array.isArray(generated) || generated.length === 0) {
      if (banner) banner.innerHTML = `<span class="ai-err-inline">✗ Generation failed. You can retake existing quizzes.</span>`;
      book._generating = false;
      return;
    }

    // Persist.
    const store = loadExtraSecs();
    const key = secsKey(COURSE.id, book.id);
    store[key] = [...(store[key] || []), ...generated];
    saveExtraSecs(store);

    // Merge into live book.
    book.sections = [...book.sections, ...generated];
    book._generating = false;

    // If still showing this book, re-render to include the new sections.
    const currentDetailHeader = document.querySelector('.detail-header h1');
    if (currentDetailHeader && currentDetailHeader.textContent.includes(book.title)) {
      // Save scroll position
      const y = window.scrollY;
      openBook(book.id);
      window.scrollTo({ top: y });
    }
  } catch (e) {
    console.warn('section generation failed:', e.message);
    if (banner) banner.innerHTML = `<span class="ai-err-inline">✗ ${escapeHtml(e.message)}</span>`;
    book._generating = false;
  }
}

async function ensureCumulativeFor(book) {
  if (!book.cumulativeTest || book._cumGenerating) return;
  const need = TARGET_CUMULATIVE_QUESTIONS - book.cumulativeTest.questions.length;
  if (need <= 0) return;
  book._cumGenerating = true;

  try {
    const generated = await AI.generateCumulativeQuestions(COURSE.title, book, need);
    if (!Array.isArray(generated) || generated.length === 0) {
      book._cumGenerating = false;
      return;
    }

    const store = loadExtraCum();
    const key = secsKey(COURSE.id, book.id);
    store[key] = [...(store[key] || []), ...generated];
    saveExtraCum(store);

    book.cumulativeTest.questions = [...book.cumulativeTest.questions, ...generated];
    book._cumGenerating = false;

    // Refresh the card's question-count label if still on this book.
    const cumSub = document.querySelector('.cumulative-card .cum-sub');
    if (cumSub) {
      cumSub.textContent = `${book.cumulativeTest.questions.length} questions covering this whole topic`;
    }
  } catch (e) {
    console.warn('cumulative generation failed:', e.message);
    book._cumGenerating = false;
  }
}

// Learn now opens a centered modal so the student has a focused reading
// surface instead of an inline expander competing with the section grid.
// Same renderCachedLesson + 5-step walker + Feynman + inline Ask Max
// pipeline runs inside the modal.
async function toggleLesson(card, book, section) {
  const modal = document.getElementById('lessonModal');
  if (!modal) {
    // Fallback (no modal in DOM yet): use the old inline panel.
    const panel = card.querySelector('.lesson-panel');
    if (!panel) return;
    panel.classList.toggle('hidden');
    if (panel.classList.contains('hidden')) return;
    if (panel.dataset.loaded) return;
    panel.dataset.loaded = '1';
    const sIdx = (book.sections || []).indexOf(section);
    await renderCachedLesson(panel, book, section, sIdx, false);
    return;
  }
  const panel = modal.querySelector('.lesson-panel');
  const titleEl = modal.querySelector('.lesson-modal-title');
  if (titleEl) titleEl.textContent = section.title || 'Lesson';
  modal.classList.remove('hidden');
  modal.setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';

  if (!modal._wired) {
    modal._wired = true;
    const closeBtn = modal.querySelector('.lesson-modal-close');
    if (closeBtn) closeBtn.addEventListener('click', closeLessonModal);
    const backdrop = modal.querySelector('.lesson-modal-backdrop');
    if (backdrop) backdrop.addEventListener('click', closeLessonModal);
    document.addEventListener('keydown', (e) => {
      const m = document.getElementById('lessonModal');
      if (m && !m.classList.contains('hidden') && e.key === 'Escape') closeLessonModal();
    });
  }

  // Skip re-fetch when the same lesson is reopened in the same session.
  const key = `${COURSE.id}::${book.id}::${section.title}`;
  if (panel.dataset.key === key && panel.dataset.loaded === '1') return;
  panel.dataset.key = key;
  panel.dataset.loaded = '';
  panel.innerHTML = '';

  logUserActivity('lesson_started', {
    courseId: COURSE.id, bookId: book.id, sectionTitle: section.title,
  });

  const sIdx = (book.sections || []).indexOf(section);
  if (typeof window._behaviorLessonOpen === 'function') window._behaviorLessonOpen(book.id, sIdx);
  await renderCachedLesson(panel, book, section, sIdx, false);
  panel.dataset.loaded = '1';
}

function closeLessonModal() {
  const modal = document.getElementById('lessonModal');
  if (!modal) return;
  if (typeof window._behaviorLessonClose === 'function') {
    const walker = modal.querySelector('.lesson-walker');
    const dots = walker ? walker.querySelectorAll('.lesson-step-dot').length : 0;
    const active = walker ? walker.querySelectorAll('.lesson-step-dot.done, .lesson-step-dot.active').length : 0;
    window._behaviorLessonClose(active, dots);
  }
  modal.classList.add('hidden');
  modal.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
}
window.closeLessonModal = closeLessonModal;

// Parses a cached lesson into its five walker steps based on the H3
// headings the lesson prompt produces. Falls back to a single "whole
// lesson" step if the parser can't find the expected headings (so old
// cached content still displays).
const LESSON_STEP_HEADINGS = [
  'The simple idea',
  'The formulas',
  'Walk-through example',
  'One more example',
  "You're ready",
];

function parseLessonSteps(content) {
  if (!content) return [];
  const lines = content.split('\n');
  const found = [];
  let current = null;
  for (const line of lines) {
    const m = line.match(/^###\s+(.+?)\s*$/);
    if (m) {
      if (current) found.push(current);
      current = { title: m[1], body: '' };
    } else if (current) {
      current.body += line + '\n';
    }
  }
  if (current) found.push(current);
  // If we got something close to the five expected steps, use them in
  // the canonical order. Otherwise fall back to a single step.
  if (found.length >= 3) return found.map(s => ({ title: s.title, body: s.body.trim() }));
  return [{ title: 'Lesson', body: content.trim() }];
}

// Fetches the cached lesson for a section and renders it as a guided
// step-by-step walker (one step visible at a time) with an inline "Ask
// Max" input on every step.
async function renderCachedLesson(panel, book, section, sIdx, forceRegenerate) {
  const prewritten = section.lesson ? `<div class="lesson-written">${mdToHtml(section.lesson)}</div>` : '';
  panel.innerHTML = `
    ${prewritten}
    <div class="lesson-ai">
      <div class="lesson-ai-head">
        <span>Max's lesson on <em>${escapeHtml(section.title)}</em></span>
        <button class="lesson-regen-btn" type="button" title="Regenerate this lesson with the latest version of Max">↻ Regenerate</button>
      </div>
      <div class="lesson-walker">
        <div class="typing"><span></span><span></span><span></span></div>
      </div>
    </div>
  `;

  const walkerEl = panel.querySelector('.lesson-walker');
  const regenBtn = panel.querySelector('.lesson-regen-btn');

  // Always wire the regenerate button so the student can blow away a
  // bad cached lesson and get a fresh one. The error path below adds
  // its own variant; this one runs for successful loads too.
  if (regenBtn) {
    regenBtn.addEventListener('click', async () => {
      if (regenBtn.disabled) return;
      regenBtn.disabled = true;
      const originalText = regenBtn.textContent;
      regenBtn.textContent = '↻ Regenerating…';
      panel.dataset.loaded = '';
      if (typeof window._behaviorLessonRegenerate === 'function') window._behaviorLessonRegenerate(book.id, sIdx);
      try { await renderCachedLesson(panel, book, section, sIdx, true); }
      finally { panel.dataset.loaded = '1'; regenBtn.disabled = false; regenBtn.textContent = originalText; }
    }, { once: true });
  }

  let steps = [];
  try {
    const payload = {
      courseId: COURSE.id,
      bookId: book.id,
      sectionIdx: sIdx,
      sectionKind: 'section',
      courseTitle: COURSE.title,
      bookTitle: book.title,
      sectionTitle: section.title,
      sampleQuestions: (section.questions || []).slice(0, 6).map(q => ({
        q: q.q, type: q.type || 'regular', answer: q.answer,
      })),
      regenerate: !!forceRegenerate,
    };
    // Curriculum sections carry rich metadata — pass it through so the
    // lesson AI prompt is calibrated to the actual learning objective,
    // vocabulary, and misconceptions (not just guessing from the title).
    if (section._curriculumLessonMeta) {
      const m = section._curriculumLessonMeta;
      payload.curriculumLesson = {
        learning_objective: m.learning_objective || null,
        key_concepts: m.key_concepts || null,
        prerequisites: m.prerequisites || null,
        key_vocabulary: m.key_vocabulary || null,
        common_misconceptions: m.common_misconceptions || null,
        real_world_hook: m.real_world_hook || null,
        ccss_code: m.ccss_code || null,
        practices: m.practices || null,
      };
    }
    const res = await fetch('/api/lessons', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    // A fresh, personal rewrite is a Pro feature: offer Pro and put the
    // shared lesson back instead of showing an error.
    if (forceRegenerate && (res.status === 402 || res.status === 429)) {
      if (res.status === 402 && typeof window.openUpgradeModal === 'function') window.openUpgradeModal();
      return renderCachedLesson(panel, book, section, sIdx, false);
    }
    if (!res.ok) throw new Error(data.error || `Lesson load failed (${res.status})`);
    steps = parseLessonSteps(data.content || '');
  } catch (e) {
    walkerEl.innerHTML = `<div class="ai-err">Lesson unavailable: ${escapeHtml(e.message)}.${section.lesson ? ' Use the written lesson above.' : ''}</div>`;
    if (regenBtn) {
      regenBtn.addEventListener('click', async () => {
        regenBtn.disabled = true;
        regenBtn.textContent = '↻ Regenerating…';
        panel.dataset.loaded = '';
        await renderCachedLesson(panel, book, section, sIdx, true);
        panel.dataset.loaded = '1';
      });
    }
    return;
  }

  // Insert a synthetic "Explain it back" step just before the last
  // ("You're ready") step. It's the Feynman-technique check: the student
  // writes the rule in their own words and Max gives short feedback.
  // The step is optional — there's a Skip button.
  const FEYNMAN_TITLE = 'Explain it back to Max';
  steps.splice(Math.max(0, steps.length - 1), 0, {
    title: FEYNMAN_TITLE,
    body: '_synthetic_',
    feynman: true,
  });

  let stepIdx = 0;
  const total = steps.length;

  function renderStep() {
    const step = steps[stepIdx];
    const isLast = stepIdx === total - 1;
    if (step.feynman) return renderFeynmanStep(step);
    const dots = Array.from({ length: total }, (_, i) =>
      `<span class="lesson-step-dot${i === stepIdx ? ' active' : ''}${i < stepIdx ? ' done' : ''}"></span>`
    ).join('');
    walkerEl.innerHTML = `
      <div class="lesson-step-head">
        <div class="lesson-step-counter">Step ${stepIdx + 1} of ${total} · ${escapeHtml(step.title)}</div>
        <div class="lesson-step-dots">${dots}</div>
      </div>
      <div class="lesson-step-body">${mdToHtml(step.body)}</div>
      <div class="lesson-chat-thread"></div>
      <div class="lesson-ask">
        <textarea class="lesson-ask-input" rows="1" placeholder="Ask Max about this — a question, or a suggestion like 'simpler please'."></textarea>
        <button class="lesson-ask-btn" type="button">Ask Max</button>
      </div>
      <div class="lesson-step-nav">
        <button class="lesson-step-prev" type="button" ${stepIdx === 0 ? 'disabled' : ''}>← Previous</button>
        ${isLast
          ? `<button class="lesson-step-quiz" type="button">Start the quiz →</button>`
          : `<button class="lesson-step-next" type="button">Next step →</button>`}
      </div>
    `;
    const bodyEl = walkerEl.querySelector('.lesson-step-body');
    typesetMath(bodyEl);
    renderMermaidIn(bodyEl);

    const prevBtn = walkerEl.querySelector('.lesson-step-prev');
    const nextBtn = walkerEl.querySelector('.lesson-step-next');
    const quizBtn = walkerEl.querySelector('.lesson-step-quiz');
    if (prevBtn) prevBtn.addEventListener('click', () => {
      if (typeof window._behaviorLessonStep === 'function') window._behaviorLessonStep(stepIdx - 1, total);
      stepIdx = Math.max(0, stepIdx - 1); renderStep();
    });
    if (nextBtn) nextBtn.addEventListener('click', () => {
      if (typeof window._behaviorLessonStep === 'function') window._behaviorLessonStep(stepIdx + 1, total);
      stepIdx = Math.min(total - 1, stepIdx + 1); renderStep();
    });
    if (quizBtn) quizBtn.addEventListener('click', async () => {
      // Close the lesson modal first so the quiz UI underneath is
      // actually visible. Without this, the quiz renders behind the
      // modal overlay and the student can't interact with it.
      if (typeof window.closeLessonModal === 'function') window.closeLessonModal();
      await startQuiz(book.id, sIdx);
    });

    // Clickable dots — jump to any step.
    walkerEl.querySelectorAll('.lesson-step-dot').forEach((dot, i) => {
      dot.addEventListener('click', () => { stepIdx = i; renderStep(); });
      dot.style.cursor = 'pointer';
    });

    const askInput = walkerEl.querySelector('.lesson-ask-input');
    const askBtn = walkerEl.querySelector('.lesson-ask-btn');
    const chatThread = walkerEl.querySelector('.lesson-chat-thread');
    async function submitAsk() {
      const q = (askInput.value || '').trim();
      if (!q) return;
      askInput.value = '';
      if (!chatThread) return;

      // Append the student's message to the thread.
      const userMsg = document.createElement('div');
      userMsg.className = 'lesson-chat-msg lesson-chat-user';
      userMsg.innerHTML = `<div class="lesson-chat-author">You</div><div class="lesson-chat-bubble">${escapeHtml(q)}</div>`;
      chatThread.appendChild(userMsg);

      // Placeholder for Max's reply with a typing indicator.
      const aiMsg = document.createElement('div');
      aiMsg.className = 'lesson-chat-msg lesson-chat-ai';
      aiMsg.innerHTML = '<div class="lesson-chat-author">Max</div><div class="lesson-chat-bubble"><div class="typing"><span></span><span></span><span></span></div></div>';
      chatThread.appendChild(aiMsg);
      const aiBubble = aiMsg.querySelector('.lesson-chat-bubble');

      // Scroll the new bubble into view inside the modal body.
      aiMsg.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

      // Build a Max-friendly prompt with lesson context. Reuses the
      // chat intent so caching applies.
      const contextLine = `I'm on Max's Learn lesson for "${section.title}" (in ${book.title}, step ${stepIdx + 1} of ${total}: ${step.title}).`;
      const messages = [
        { role: 'user', content: `${contextLine}\n\nMy question: ${q}` },
      ];
      try {
        let buf = '';
        for await (const chunk of AI.streamChat(messages, '')) {
          buf += chunk;
          aiBubble.innerHTML = mdToHtml(buf);
        }
        if (window.MathJax) typesetMath(aiBubble);
      } catch (e) {
        aiBubble.innerHTML = `<span class="ai-err">Couldn't reach Max: ${escapeHtml(e.message || 'unknown error')}</span>`;
      }
      aiMsg.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    if (askBtn) askBtn.addEventListener('click', submitAsk);
    if (askInput) {
      askInput.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitAsk(); }
      });
    }
  }

  function renderFeynmanStep() {
    const dots = Array.from({ length: total }, (_, i) =>
      `<span class="lesson-step-dot${i === stepIdx ? ' active' : ''}${i < stepIdx ? ' done' : ''}"></span>`
    ).join('');
    walkerEl.innerHTML = `
      <div class="lesson-step-head">
        <div class="lesson-step-counter">Step ${stepIdx + 1} of ${total} · ${escapeHtml(FEYNMAN_TITLE)}</div>
        <div class="lesson-step-dots">${dots}</div>
      </div>
      <div class="lesson-step-body lesson-feynman">
        <p>In your own words, write down what you just learned about <em>${escapeHtml(section.title)}</em>. Don't use a formula. Pretend you're explaining it to a friend who missed class.</p>
        <textarea class="lesson-feynman-input" rows="4" placeholder="In my own words..."></textarea>
        <div class="lesson-feynman-actions">
          <button class="lesson-feynman-check" type="button">Check my understanding</button>
          <button class="lesson-feynman-skip" type="button">Skip for now</button>
        </div>
        <div class="lesson-feynman-feedback hidden"></div>
      </div>
      <div class="lesson-step-nav">
        <button class="lesson-step-prev" type="button">← Previous</button>
        <button class="lesson-step-next" type="button">Next step →</button>
      </div>
    `;

    walkerEl.querySelector('.lesson-step-prev').addEventListener('click', () => { stepIdx = Math.max(0, stepIdx - 1); renderStep(); });
    walkerEl.querySelector('.lesson-step-next').addEventListener('click', () => { stepIdx = Math.min(total - 1, stepIdx + 1); renderStep(); });
    walkerEl.querySelectorAll('.lesson-step-dot').forEach((dot, i) => {
      dot.addEventListener('click', () => { stepIdx = i; renderStep(); });
      dot.style.cursor = 'pointer';
    });
    walkerEl.querySelector('.lesson-feynman-skip').addEventListener('click', () => {
      stepIdx = Math.min(total - 1, stepIdx + 1);
      renderStep();
    });
    walkerEl.querySelector('.lesson-feynman-check').addEventListener('click', async () => {
      const inputEl = walkerEl.querySelector('.lesson-feynman-input');
      const feedbackEl = walkerEl.querySelector('.lesson-feynman-feedback');
      const text = (inputEl.value || '').trim();
      if (!text || text.length < 8) {
        feedbackEl.classList.remove('hidden');
        feedbackEl.classList.add('err');
        feedbackEl.textContent = 'Write a few sentences first — even rough is fine.';
        return;
      }
      feedbackEl.classList.remove('hidden', 'err');
      feedbackEl.innerHTML = '<div class="typing"><span></span><span></span><span></span></div>';
      const prompt = `The student just finished a Max lesson on **${section.title}** (from ${book.title} in ${COURSE.title}). They've written their understanding in their own words below.

Student's explanation:
"""
${text}
"""

In 2-4 short sentences, give them honest feedback. Confirm what they nailed. Name one thing they missed or got slightly off, if anything. Don't restate the whole lesson — just calibrate. End with a one-line nudge: either "You're ready — try the quiz" if their explanation is solid, or "Worth one more pass over Step X" naming the step they should re-read.`;
      try {
        let buf = '';
        for await (const chunk of AI.streamChat([{ role: 'user', content: prompt }], '')) {
          buf += chunk;
          feedbackEl.innerHTML = mdToHtml(buf);
          typesetMath(feedbackEl);
        }
      } catch (e) {
        feedbackEl.classList.add('err');
        feedbackEl.textContent = `Couldn't check just now: ${e.message}`;
      }
    });
  }

  renderStep();

  // Keyboard nav: ← / → through steps. Scoped to the panel so the
  // student can still use arrow keys inside textareas without jumping
  // between steps.
  panel.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
    if (e.key === 'ArrowRight') { e.preventDefault(); stepIdx = Math.min(total - 1, stepIdx + 1); renderStep(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); stepIdx = Math.max(0, stepIdx - 1); renderStep(); }
  });
  panel.tabIndex = 0;

  if (regenBtn) {
    regenBtn.addEventListener('click', async () => {
      regenBtn.disabled = true;
      regenBtn.textContent = '↻ Regenerating…';
      panel.dataset.loaded = '';
      await renderCachedLesson(panel, book, section, sIdx, true);
      panel.dataset.loaded = '1';
    });
  }
}

// Mermaid renders the first time it's needed. We load the library lazily
// from a CDN so the main bundle stays small and visitors who never open a
// lesson never download it.
let _mermaidPromise = null;
function loadMermaid() {
  if (_mermaidPromise) return _mermaidPromise;
  _mermaidPromise = new Promise((resolve, reject) => {
    if (window.mermaid) return resolve(window.mermaid);
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js';
    s.async = true;
    s.onload = () => {
      try {
        window.mermaid.initialize({ startOnLoad: false, theme: 'neutral', securityLevel: 'strict' });
      } catch (_) { /* ignore */ }
      resolve(window.mermaid);
    };
    s.onerror = () => { _mermaidPromise = null; reject(new Error('Failed to load Mermaid')); };
    document.head.appendChild(s);
  });
  return _mermaidPromise;
}

async function renderMermaidIn(container) {
  const blocks = container.querySelectorAll('pre > code.language-mermaid, pre > code[class*="language-mermaid"]');
  if (!blocks.length) return;
  let mermaid;
  try { mermaid = await loadMermaid(); }
  catch (_) { return; /* fall back to raw text */ }
  let i = 0;
  for (const code of blocks) {
    const src = code.textContent || '';
    const pre = code.parentElement;
    const id = `mermaid-${Date.now()}-${i++}`;
    try {
      const { svg } = await mermaid.render(id, src);
      const wrap = document.createElement('div');
      wrap.className = 'mermaid-rendered';
      wrap.innerHTML = svg;
      pre.replaceWith(wrap);
    } catch (e) {
      // If mermaid can't parse, leave the code block visible so the
      // student still sees the diagram source.
      console.warn('mermaid render failed:', e.message);
    }
  }
}

// Pull N evenly-spread questions from the section's question bank.
function sampleStudyQs(section, n) {
  const pool = (section.questions || []).slice();
  if (pool.length <= n) return pool;
  const out = [];
  const step = pool.length / n;
  for (let i = 0; i < n; i++) out.push(pool[Math.floor(i * step)]);
  return out;
}

async function studyWithMax(book, section) {
  if (typeof window._behaviorStudyWithMax === 'function') {
    const si = (book.sections || []).indexOf(section);
    window._behaviorStudyWithMax(book.id, si);
  }
  const studyEl = document.getElementById('study');
  if (!studyEl) return;

  logUserActivity('study_started', {
    courseId: COURSE.id, bookId: book.id, sectionTitle: section.title,
  });

  // Hide other screens, show the study page.
  document.getElementById('courses-home').classList.add('hidden');
  document.getElementById('home').classList.add('hidden');
  document.getElementById('detail').classList.add('hidden');
  const aboutEl = document.getElementById('about');
  if (aboutEl) aboutEl.classList.add('hidden');
  studyEl.classList.remove('hidden');
  studyEl.style.setProperty('--a1', book.accent);
  studyEl.style.setProperty('--a2', book.accent2);

  const studyQs = sampleStudyQs(section, 10);

  studyEl.innerHTML = `
    <button class="back-btn" onclick="backToBookFromStudy('${book.id}')">← Back to ${escapeHtml(book.title)}</button>
    <header class="study-hero">
      <div class="study-eyebrow">Study Session · ${escapeHtml(book.title)}</div>
      <h1 class="study-title-h1">${escapeHtml(section.title)}</h1>
      <p class="study-blurb">An easy-to-follow walkthrough, worked examples, and ${studyQs.length} practice questions — no grade, no timer. Take your time.</p>
      <div class="study-cta-row">
        <button class="cta-secondary" onclick="openChat()">Ask Max anything</button>
      </div>
    </header>

    <section class="study-section">
      <h2 class="study-h2">Max's lesson</h2>
      <div class="study-lesson" id="studyLessonBody">
        <div class="typing"><span></span><span></span><span></span></div>
      </div>
    </section>

    <section class="study-section">
      <h2 class="study-h2">${studyQs.length} practice questions</h2>
      <p class="study-section-sub">Each question has the solution hidden. Try first, then reveal. Stuck? Click "Ask Max" to dig in.</p>
      <div class="study-questions">
        ${studyQs.map((q, i) => `
          <div class="study-q-card">
            <div class="study-q-num">${i + 1}</div>
            <div class="study-q-body">
              <div class="study-q-text">${q.q}</div>
              <details class="study-q-solution">
                <summary>Show solution</summary>
                <div class="study-q-answer"><b>Answer:</b> ${q.answer}</div>
                ${q.solution ? `<div class="study-q-explain">${q.solution}</div>` : ''}
              </details>
              <button class="study-q-ask" data-ask="${escapeAttr(JSON.stringify({ q: q.q, answer: q.answer, topic: section.title }))}" onclick="askMaxAboutQ(JSON.parse(this.dataset.ask))">Ask Max about this</button>
            </div>
          </div>
        `).join('')}
      </div>
    </section>

    <footer class="study-footer">
      <button class="cta-primary" onclick="backToBookFromStudy('${book.id}')">Finish studying →</button>
    </footer>
  `;
  window.scrollTo({ top: 0, behavior: 'smooth' });

  // Typeset questions IMMEDIATELY so fractions/equations render before the lesson finishes streaming.
  typesetMath(studyEl);

  // Re-typeset solutions when their <details> is opened (some LaTeX in hidden content can be finicky).
  studyEl.querySelectorAll('.study-q-solution').forEach(d => {
    d.addEventListener('toggle', () => {
      if (d.open) typesetMath(d);
    });
  });

  // Stream Max's lesson into the lesson body.
  const lessonBody = document.getElementById('studyLessonBody');
  const profile = loadProfile() || {};
  const studentLine = (profile.name || profile.grade)
    ? `Student${profile.name ? ': ' + profile.name : ''}, grade ${profile.grade || '?'}, confidence ${profile.confidence || '?'}/5, pace: ${profile.pace || '?'}.`
    : '';
  const prompt = `${studentLine}

Write a tight study lesson for the section "${section.title}" inside the topic "${book.title}".

Goal: get a student up to speed quickly so they can confidently tackle practice problems on this section.

Structure:
1. **The big idea** — one short paragraph in plain language explaining what this section is really about and why it matters.
2. **Key concepts / definitions** — 2-4 bullets. Define any jargon.
3. **Worked examples** — at least 2 numbered examples (super-simple → harder), with step-by-step work shown.
4. **A simple diagram or table** if the topic is visual (number line, coordinate grid, geometry, table comparison, etc.). Use ASCII inside a \`\`\`code fence\`\`\` or a Markdown table.
5. **Common mistakes** — 1-2 things students often get wrong on this section.

Keep it under ~400 words. Make it easy to read.`;

  let buf = '';
  try {
    for await (const chunk of AI.streamChat([{ role: 'user', content: prompt }], '')) {
      buf += chunk;
      lessonBody.innerHTML = mdToHtml(buf);
    }
    typesetMath(lessonBody);
  } catch (e) {
    lessonBody.innerHTML = `<span class="ai-err">Couldn't load lesson: ${escapeHtml(e.message)}</span>`;
  }

  typesetMath(studyEl);
}

function backToBookFromStudy(bookId) {
  document.getElementById('study').classList.add('hidden');
  openBook(bookId);
}

// Open Max chat seeded with context for a specific practice question.
function askMaxAboutQ(ctx) {
  // The question text arrives already turned into math HTML; Max gets plain text.
  const plain = h => { const d = document.createElement('div'); d.innerHTML = String(h || ''); return d.textContent.trim(); };
  ctx = { ...ctx, q: plain(ctx.q), answer: plain(ctx.answer) };
  openChat();
  const input = document.getElementById('chatInput');
  if (!input) return;
  input.value = `I'm working on this practice question and need help understanding it:

> ${ctx.q}

The answer is: ${ctx.answer}

Can you walk me through how to get there — using simple language, a worked example, and a diagram or table if it helps? I'm studying the section "${ctx.topic}".`;
  input.focus();
  input.dispatchEvent(new Event('input'));
  if (typeof sendChat === 'function') sendChat();
}

function startCumulative(bookId) {
  const book = COURSE.books.find(b => b.id === bookId);
  const test = book.cumulativeTest;
  QUIZ = {
    book, sIdx: 'cum',
    section: { title: test.title || 'Cumulative Test', questions: test.questions },
    idx: 0,
    answers: test.questions.map(() => ({ user: '', correct: null, aiNote: '' })),
    isCumulative: true,
    startedAt: new Date().toISOString(),
  };
  renderQuizQuestion();
}

// IMPORTANT: do NOT declare a top-level `goHome` here. auth.js sets
// window.goHome to a session-aware async function on load, and a
// top-level `function goHome()` in app.js would shadow it because
// function declarations promote to the global. The logo's click handler
// reads window.goHome, so the shadowed version would short-circuit the
// "re-check the session" path. Always go through window.goHome.

// ================= QUIZ =================
let QUIZ = null;
let CHAT_CONTEXT = null;

// Heuristic difficulty in [0, 1]. Higher = harder. Used for adaptive
// quiz ordering — we don't have curated tags so we infer:
//   - Word problems are harder than "regular" exercises.
//   - Later questions in a section's seed list trend harder.
//   - Long question prompts (200+ chars) usually involve more reading
//     and parsing than short ones.
function questionDifficulty(q, indexInSection, totalInSection) {
  if (!q) return 0.5;
  let d = 0.4;
  if (q.type === 'word') d += 0.15;
  if (totalInSection > 1) d += (indexInSection / (totalInSection - 1)) * 0.2;
  if (typeof q.q === 'string' && q.q.length > 200) d += 0.1;
  return Math.min(1, Math.max(0, d));
}

async function startQuiz(bookId, sIdx, opts) {
  const book = COURSE.books.find(b => b.id === bookId);
  const origSection = book.sections[sIdx];
  // Practice-by-type: if opts.questionType is 'regular' or 'word',
  // run the quiz with only that subset. Wrapped section so the rest
  // of the quiz pipeline doesn't have to change.
  let section = origSection;
  if (opts && opts.questionType && origSection && Array.isArray(origSection.questions)) {
    const filtered = origSection.questions.filter(q => (q.type || 'regular') === opts.questionType);
    if (filtered.length === 0) {
      alert(`No ${opts.questionType === 'word' ? 'word problems' : 'regular questions'} in this section.`);
      return;
    }
    section = { ...origSection, questions: filtered, title: `${origSection.title} · ${opts.questionType === 'word' ? 'word problems' : 'regular only'}` };
  }
  // Curriculum synthetic sections start with an empty questions array
  // and a _curriculumKey pointer. Lazy-fetch (with the cached/generated
  // AI quiz) before kicking off the quiz UI. Subsequent runs hit the
  // server cache so this is only slow the very first time per lesson.
  if ((!section.questions || section.questions.length === 0) && section._curriculumKey) {
    const startBtn = document.querySelector('.start-btn');
    const origLabel = startBtn ? startBtn.textContent : null;
    if (startBtn) { startBtn.disabled = true; startBtn.textContent = 'Generating quiz…'; }
    try {
      const res = await fetch('/api/curriculum/quiz', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          courseId: section._curriculumKey.courseId,
          lessonNumber: section._curriculumKey.lessonNumber,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (res.status === 402 && typeof window.openUpgradeModal === 'function') window.openUpgradeModal();
        else alert(data.error || `Could not load quiz (${res.status})`);
        if (startBtn) { startBtn.disabled = false; startBtn.textContent = origLabel || 'Start Quiz →'; }
        return;
      }
      const data = await res.json();
      section.questions = data.questions || [];
    } catch (e) {
      alert(e.message || 'Could not load quiz.');
      if (startBtn) { startBtn.disabled = false; startBtn.textContent = origLabel || 'Start Quiz →'; }
      return;
    }
  }
  if (!section.questions || section.questions.length === 0) {
    alert('No questions available for this lesson yet.');
    return;
  }
  // Adaptive difficulty: reorder questions based on student mastery.
  try {
    const adRes = await fetch('/api/adaptive-difficulty?course_id=' + encodeURIComponent(COURSE.id) + '&book_id=' + encodeURIComponent(bookId) + '&section_idx=' + sIdx, { credentials: 'same-origin' });
    if (adRes.ok) {
      const { recommendation } = await adRes.json();
      if (recommendation && recommendation.level === 'easier') {
        // Struggling: regular questions first, word problems last
        section.questions.sort((a, b) => ((a.type || 'regular') === 'regular' ? 0 : 1) - ((b.type || 'regular') === 'regular' ? 0 : 1));
      } else if (recommendation && recommendation.level === 'harder') {
        // Advanced: word problems first for a challenge, then regular
        section.questions.sort((a, b) => ((a.type || 'regular') === 'word' ? 0 : 1) - ((b.type || 'regular') === 'word' ? 0 : 1));
      }
      if (recommendation) section._adaptiveLevel = recommendation.level;
    }
  } catch (_e) { /* adaptive is best-effort */ }
  QUIZ = {
    book, sIdx, section,
    idx: 0,
    answers: section.questions.map(() => ({ user: '', correct: null, aiNote: '' })),
    startedAt: new Date().toISOString(),
  };
  if (typeof logUserActivity === 'function') {
    logUserActivity('quiz_started', {
      courseId: COURSE.id,
      bookId: book.id,
      sectionIdx: sIdx,
      sectionTitle: section && section.title,
    });
  }
  if (typeof window._behaviorQuizStart === 'function') window._behaviorQuizStart(book.id, sIdx, section.questions.length);
  renderQuizQuestion();
}

function renderQuizQuestion() {
  const { book, section, idx, answers } = QUIZ;
  const q = section.questions[idx];
  const total = section.questions.length;
  // Sequential position shown to the student. The engine is adaptive —
  // nextQuestion() may jump idx to an easier/harder *unanswered* question —
  // so `idx + 1` made the displayed question number appear to jump around.
  // Count how many are already answered instead; the current (unanswered)
  // question is simply the next one, so the counter climbs 1, 2, 3, … in order.
  const answeredCount = answers.filter(a => a.correct !== null).length;
  const displayNum = Math.min(answeredCount + 1, total);
  const detail = document.getElementById('detail');
  detail.style.setProperty('--a1', book.accent);
  detail.style.setProperty('--a2', book.accent2);

  CHAT_CONTEXT = {
    topic: `${book.title} → ${section.title}`,
    question: q.q,
    correctAnswer: q.answer
  };

  detail.innerHTML = `
    <button class="back-btn" onclick="openBook('${book.id}')">← Back to ${book.title}</button>
    <div class="quiz-shell">
      <div class="quiz-top">
        <div class="quiz-meta">
          <div class="quiz-section-name">${section.title}${section._adaptiveLevel && section._adaptiveLevel !== 'normal' ? ` <span class="adaptive-chip adaptive-${section._adaptiveLevel}">${section._adaptiveLevel === 'easier' ? 'Adapted: Building up' : 'Adapted: Challenge mode'}</span>` : ''}</div>
          <div class="quiz-progress-text">Question ${displayNum} of ${total}</div>
        </div>
        <div class="quiz-progress-bar">
          <div style="width:${100 * answeredCount / total}%"></div>
        </div>
      </div>
      <div class="quiz-card">
        <div class="q-type ${q.type}">${q.type === 'word' ? 'Word Problem' : 'Problem'}</div>
        <div class="quiz-q">${q.q}</div>
        <label class="quiz-label">Your answer</label>
        <textarea class="quiz-input" id="qInput" rows="2" placeholder="Type your answer here…">${answers[idx].user || ''}</textarea>
        <div id="revealBox"></div>
        <div id="hintBox" class="quiz-hint-box hidden"></div>
        <div class="quiz-actions" id="quizActions">
          <button class="cta submit-btn" id="submitBtn">Submit Answer</button>
          <button class="q-btn hint-btn" id="hintBtn" title="Get a hint without revealing the answer">I'm stuck</button>
          <button class="q-btn ask-inline" onclick="openChat()">Ask Max</button>
        </div>
      </div>
    </div>
  `;

  document.getElementById('submitBtn').onclick = submitAnswer;
  const hintBtn = document.getElementById('hintBtn');
  if (hintBtn) hintBtn.onclick = requestNextHint;
  QUIZ.hintLevel = 0;
  const input = document.getElementById('qInput');
  input.focus();
  // Track answer changes (indecision detection)
  let _lastInputVal = input.value || '';
  input.addEventListener('blur', () => {
    const cur = (input.value || '').trim();
    if (cur && _lastInputVal && cur !== _lastInputVal && typeof window._behaviorAnswerChanged === 'function') {
      window._behaviorAnswerChanged(QUIZ.book.id, QUIZ.sIdx, idx);
    }
    _lastInputVal = cur;
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submitAnswer(); }
  });

  // Scope math typesetting to the question element only. typesetMath's
  // fallback path does `rootEl.innerHTML = html`, which wipes any event
  // listeners on descendants — passing `detail` would kill the onclick
  // we just bound on submitBtn.
  const qEl = detail.querySelector('.quiz-q');
  if (qEl) typesetMath(qEl);
}

// Three-tier hint ladder. Each click escalates: gentle nudge → scaffold
// → full walkthrough. Uses MODEL_FAST so it's cheap.
async function requestNextHint() {
  if (!QUIZ) return;
  const { book, section, sIdx, idx, answers } = QUIZ;
  const q = section.questions[idx];
  if (!q) return;
  QUIZ.hintLevel = Math.min(3, (QUIZ.hintLevel || 0) + 1);
  const level = QUIZ.hintLevel;

  const hintBox = document.getElementById('hintBox');
  const hintBtn = document.getElementById('hintBtn');
  if (!hintBox) return;
  hintBox.classList.remove('hidden');
  const labels = ['', 'Gentle nudge', 'Scaffolded hint', 'Full walkthrough'];
  hintBox.innerHTML = `
    <div class="hint-head">${labels[level]} (level ${level} of 3)</div>
    <div class="hint-body"><div class="typing"><span></span><span></span><span></span></div></div>
  `;
  const bodyEl = hintBox.querySelector('.hint-body');
  if (hintBtn) hintBtn.disabled = true;

  // Behavior tracking: hint request
  if (typeof window._behaviorHintRequest === 'function') {
    window._behaviorHintRequest(book.id, sIdx, idx);
  }
  // Log so parents / dashboards can see how often the student is asking.
  logUserActivity('hint_used', {
    courseId: COURSE.id,
    bookId: book.id,
    sectionIdx: typeof sIdx === 'number' ? sIdx : 0,
    sectionTitle: section.title,
    questionNumber: idx + 1,
    hintLevel: level,
  });

  let buf = '';
  try {
    const userAns = (answers[idx] && answers[idx].user) || '';
    for await (const chunk of AI.streamHint(q.q, userAns, q.answer, level)) {
      buf += chunk;
      bodyEl.innerHTML = mdToHtml(buf);
      typesetMath(bodyEl);
    }
  } catch (e) {
    bodyEl.innerHTML = `<div class="ai-err">Couldn't fetch a hint: ${escapeHtml(e.message)}</div>`;
  }

  if (hintBtn) {
    hintBtn.disabled = false;
    hintBtn.textContent = level < 3
      ? (level === 1 ? 'More specific hint' : 'Show me the walkthrough')
      : 'Done — no more hints';
    if (level >= 3) hintBtn.disabled = true;
  }
}

async function submitAnswer() {
  const { section, idx, answers } = QUIZ;
  const q = section.questions[idx];
  const input = document.getElementById('qInput');
  const user = input.value.trim();
  answers[idx].user = user;
  input.disabled = true;

  const actions = document.getElementById('quizActions');
  actions.innerHTML = `<div class="grading-spinner"><div class="spinner"></div><span>Grading…</span></div>`;

  const reveal = document.getElementById('revealBox');
  reveal.innerHTML = '';

  let isCorrect = false;
  let aiNote = '';
  let usedAI = false;
  let usedFallback = false;

  if (user) {
    try {
      const graded = await AI.gradeAnswer(q.q, user, q.answer);
      isCorrect = graded.correct;
      aiNote = graded.note || '';
      usedAI = true;
    } catch (e) {
      console.warn('AI grading failed, using local check:', e.message);
      isCorrect = localCheck(user, q.answer);
      usedFallback = true;
    }
  }

  answers[idx].correct = isCorrect;
  answers[idx].aiNote = aiNote;

  // Server-side log for each graded question so partial quiz attempts
  // appear in the activity timeline even if the student leaves before
  // finishing the whole quiz.
  if (typeof logUserActivity === 'function' && QUIZ && QUIZ.book) {
    logUserActivity('quiz_question_answered', {
      courseId: COURSE.id,
      bookId: QUIZ.book.id,
      sectionIdx: typeof QUIZ.sIdx === 'number' ? QUIZ.sIdx : 0,
      sectionTitle: QUIZ.section && QUIZ.section.title,
      questionNumber: idx + 1,
      questionTotal: QUIZ.section && QUIZ.section.questions ? QUIZ.section.questions.length : null,
      correct: !!isCorrect,
    });
  }
  if (typeof window._behaviorQuizAnswer === 'function') {
    window._behaviorQuizAnswer(QUIZ.book.id, QUIZ.sIdx, idx, !!isCorrect, section.questions.length);
  }

  reveal.innerHTML = `
    <div class="reveal-block ${isCorrect ? 'good' : 'bad'}">
      <div class="verdict ${isCorrect ? 'good' : 'bad'}">
        ${isCorrect ? '✓ Correct!' : '✗ Not quite.'}
        ${usedAI ? '<span class="ai-tag">AI-graded</span>' : ''}
      </div>
      <div class="reveal-row"><span class="lbl">Your answer</span><span class="val">${user ? escapeHtml(user) : '<em>(blank)</em>'}</span></div>
      <div class="reveal-row"><span class="lbl">Correct answer</span><span class="val correct">${q.answer}</span></div>
      ${aiNote ? `<div class="ai-note">${aiNote}</div>` : ''}
      ${usedFallback ? `<div class="ai-note">Max couldn't grade this one, so it was checked against the answer key exactly. ${isCorrect ? '' : 'If yours means the same thing, use the button below.'}</div>` : ''}
      ${!isCorrect ? `<button class="override-btn" id="overrideBtn">I actually had it right — count it →</button>` : ''}
    </div>
  `;

  // Last question = every other question is already answered (adaptive order
  // means the final one isn't necessarily the last array index).
  const isLast = answers.every((a, i) => i === idx || a.correct !== null);
  actions.innerHTML = `
    <button class="cta next-btn">${isLast ? 'Finish Test →' : 'Next Question →'}</button>
    <button class="q-btn ask-inline" onclick="openChat()">Ask Max</button>
  `;
  actions.querySelector('.next-btn').onclick = nextQuestion;

  const overrideBtn = document.getElementById('overrideBtn');
  if (overrideBtn) {
    overrideBtn.onclick = () => {
      answers[idx].correct = true;
      answers[idx].overridden = true; // still counts for the score, not for points
      reveal.classList.remove('bad'); reveal.classList.add('good');
      const v = reveal.querySelector('.verdict');
      v.classList.remove('bad'); v.classList.add('good');
      v.innerHTML = '✓ Correct!';
      overrideBtn.remove();
    };
  }

  // Scope math typesetting to the elements that actually contain LaTeX,
  // not the whole reveal box — typesetMath's fallback path rewrites
  // innerHTML and would wipe the overrideBtn onclick bound above.
  reveal.querySelectorAll('.val.correct, .ai-note').forEach(el => typesetMath(el));
}

function nextQuestion() {
  const { section, answers, idx } = QUIZ;
  const total = section.questions.length;
  // Indices the student hasn't yet answered (correct === null).
  const remaining = answers
    .map((a, i) => (a.correct === null ? i : -1))
    .filter(i => i >= 0 && i !== idx);
  if (!remaining.length) return finishQuiz();

  // Adaptive: peek the recent answer streak. If 2 wrong in a row, swap to
  // the easiest unanswered question. If 3 right in a row, swap to the
  // hardest. Otherwise advance in natural order.
  let rightStreak = 0, wrongStreak = 0;
  for (let i = idx; i >= 0; i--) {
    const c = answers[i].correct;
    if (c === null) continue;
    if (c === true) { if (wrongStreak) break; rightStreak++; }
    else { if (rightStreak) break; wrongStreak++; }
  }

  function diffOf(i) { return questionDifficulty(section.questions[i], i, total); }
  let target;
  if (wrongStreak >= 2) {
    target = remaining.reduce((best, i) => diffOf(i) < diffOf(best) ? i : best, remaining[0]);
  } else if (rightStreak >= 3) {
    target = remaining.reduce((best, i) => diffOf(i) > diffOf(best) ? i : best, remaining[0]);
  } else {
    // Default: next index ahead, falling back to earliest unanswered.
    const ahead = remaining.filter(i => i > idx).sort((a, b) => a - b);
    target = ahead.length ? ahead[0] : Math.min(...remaining);
  }
  QUIZ.idx = target;
  renderQuizQuestion();
}

function finishQuiz() {
  const { book, sIdx, section, answers } = QUIZ;
  const correct = answers.filter(a => a.correct).length;
  const total = section.questions.length;
  const passed = correct / total >= 0.7;
  const scores = loadScores();
  scores[sKey(book.id, sIdx)] = { correct, total, passed, when: Date.now() };
  saveScores(scores);
  // Fire-and-forget: log this attempt server-side with per-question detail.
  // Failures here are silent (the user's localStorage progress is the
  // canonical UX state; the server record powers parent dashboards and
  // analytics).
  const sectionKind = (typeof sIdx === 'number') ? 'section' : (sIdx === 'cum' ? 'cumulative' : 'final');
  const sectionIdxNum = (typeof sIdx === 'number') ? sIdx : 0;
  const detailedAnswers = section.questions.map((q, i) => ({
    q: q.q,
    type: q.type === 'word' ? 'word' : 'regular',
    correctAnswer: q.answer,
    userAnswer: (answers[i] && answers[i].user) || null,
    correct: !!(answers[i] && answers[i].correct),
    overridden: !!(answers[i] && answers[i].overridden),
    note: (answers[i] && answers[i].aiNote) || undefined,
  }));
  fetch('/api/me/quiz-attempts', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      courseId: COURSE.id,
      bookId: book.id,
      sectionIdx: sectionIdxNum,
      sectionKind,
      score: correct,
      total,
      passed,
      startedAt: QUIZ && QUIZ.startedAt,
      answers: detailedAnswers,
    }),
  }).then(r => (r.ok ? r.json() : null)).then(data => {
    // Points feedback reflects what the server actually awarded (a section's
    // pass pays out once a day; see quiz-lib.js).
    if (!data || !data.points || typeof window.showPointToast !== 'function') return;
    if (data.pointsReason === 'passed') window.showPointToast(data.points, 'Quiz passed', { icon: '' });
    else window.showPointToast(data.points, 'Quiz attempt', { icon: '' });
  }).catch(() => { /* ignore — best-effort */ });
  if (typeof window._behaviorQuizSubmit === 'function') {
    window._behaviorQuizSubmit(book.id, sIdx, correct, total, passed);
  }
  // A pass might have triggered a new badge (Quiz Champion, First pass,
  // Sharpshooter, etc.). Check quietly and toast any new ones.
  if (typeof window.checkForNewBadges === 'function') setTimeout(window.checkForNewBadges, 800);
  const missedIdx = answers.map((a, i) => a.correct ? -1 : i).filter(i => i >= 0);

  const detail = document.getElementById('detail');
  const pct = Math.round(100 * correct / total);
  const grade = pct >= 90 ? 'A' : pct >= 80 ? 'B' : pct >= 70 ? 'C' : pct >= 60 ? 'D' : 'F';

  detail.innerHTML = `
    <button class="back-btn" onclick="openBook('${book.id}')">← Back to ${book.title}</button>
    <div class="results-card ${passed ? 'pass' : 'fail'}">
      <div class="grade-big">${grade}</div>
      <div class="results-score">${correct} / ${total}</div>
      <div class="results-pct">${pct}% correct</div>
      <div class="results-title">${section.title}</div>
      <div class="results-msg">${passed ? 'Nice work! You passed this quiz.' : 'Keep pushing — let\'s look at what you missed and fix it together.'}</div>
      <div class="results-actions">
        ${missedIdx.length ? `<button class="cta help-btn" id="helpBtn">Review my mistakes (${missedIdx.length})</button>` : ''}
        <button class="q-btn" onclick="startQuiz('${book.id}', ${sIdx})">Retake Quiz</button>
        <button class="q-btn" onclick="openBook('${book.id}')">Back to Sections</button>
      </div>
    </div>
  `;
  // Scope to .results-title only — typesetMath rewrites innerHTML when
  // it finds LaTeX, which would wipe the helpBtn onclick bound below.
  const titleEl = detail.querySelector('.results-title');
  if (titleEl) typesetMath(titleEl);
  renderProgressPill();
  if (missedIdx.length) {
    document.getElementById('helpBtn').onclick = () => openHelpPopup(missedIdx);
    setTimeout(() => openHelpPopup(missedIdx), 600);
  }

  // Stuck detection: if this is at least the 2nd consecutive failure on
  // this section, surface a gentle nudge to open the lesson before
  // retrying. Best-effort — fail silently.
  if (!passed) {
    checkStuckAndPrompt(book, section, sIdx).catch(() => { /* ignore */ });
  }
}

async function checkStuckAndPrompt(book, section, sIdx) {
  let attempts;
  try {
    const res = await fetch('/api/me/quiz-attempts', { credentials: 'same-origin' });
    if (!res.ok) return;
    const data = await res.json();
    attempts = data.attempts || [];
  } catch (_) { return; }
  // Filter to attempts on this specific section, newest first.
  const same = attempts.filter(a =>
    a.course_id === COURSE.id && a.book_id === book.id &&
    a.section_idx === (typeof sIdx === 'number' ? sIdx : 0) &&
    (a.section_kind || 'section') === 'section'
  );
  // We already wrote the latest attempt server-side just now, so we need
  // to see at least two failures (including this one).
  const consecutiveFails = (() => {
    let n = 0;
    for (const a of same) {
      if (!a.passed) n++;
      else break;
    }
    return n;
  })();
  if (consecutiveFails < 2) return;

  const detail = document.getElementById('detail');
  if (!detail) return;
  const callout = document.createElement('div');
  callout.className = 'stuck-callout';
  callout.innerHTML = `
    <div class="stuck-icon"></div>
    <div class="stuck-body">
      <div class="stuck-title">Stuck on ${escapeHtml(section.title)} — that's two in a row.</div>
      <div class="stuck-sub">Let's slow down. Want to walk through Max's lesson before another attempt? It's about 3 minutes and it'll likely save you time on the next try.</div>
      <div class="stuck-actions">
        <button class="cta stuck-open-lesson">Open the lesson</button>
        <button class="q-btn stuck-dismiss">Thanks, I'll retry</button>
      </div>
    </div>
  `;
  detail.prepend(callout);
  callout.querySelector('.stuck-open-lesson').addEventListener('click', () => {
    openBook(book.id);
    // Open the matching section's Learn panel after the book renders.
    setTimeout(() => {
      const cards = document.querySelectorAll('.section-card');
      const target = cards[sIdx];
      if (target) {
        const learn = target.querySelector('.learn-btn');
        if (learn) learn.click();
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 100);
  });
  callout.querySelector('.stuck-dismiss').addEventListener('click', () => callout.remove());
}

// ================= HELP POPUP =================
const FALLBACK_FIX = {
  concept: { headline: "Let's nail the concept.", steps: ["Read the walkthrough slowly.", "Reproduce each step on paper.", "Redo earlier sections if shaky."] },
  algebra: { headline: "An algebra slip.", steps: ["Watch signs when moving terms.", "Distribute into every term.", "\\((a+b)^2 = a^2+2ab+b^2\\).", "Write every step — don't skip."] },
  read: { headline: "Careful reading is half the battle.", steps: ["Underline what's given.", "Circle what's asked.", "Translate each sentence into math."] },
  blank: { headline: "Here's how to start.", steps: ["Name variables.", "Write one equation per condition.", "Pick the simplest method."] }
};

function openHelpPopup(missedIdx) {
  const { section, answers, book } = QUIZ;
  const modal = document.getElementById('modal');
  const backdrop = document.getElementById('modalBackdrop');
  modal.classList.remove('hidden');
  backdrop.classList.remove('hidden');

  let step = 0;
  const renderStep = () => {
    if (step >= missedIdx.length) {
      modal.innerHTML = `
        <button class="modal-close" onclick="closeModal()" aria-label="Close">✕</button>
        <div class="modal-content">
          <div class="tutor-avatar big">M</div>
          <h2>You're ready for round two.</h2>
          <p class="tutor-text">You walked through every mistake. Retake the quiz and lock it in.</p>
          <div class="modal-actions">
            <button class="cta" onclick="closeModal(); startQuiz('${QUIZ.book.id}', ${QUIZ.sIdx})">Retake Quiz</button>
            <button class="q-btn" onclick="closeModal()">Close</button>
          </div>
        </div>
      `;
      typesetMath(modal);
      return;
    }

    const qi = missedIdx[step];
    const q = section.questions[qi];
    const user = answers[qi].user;

    modal.innerHTML = `
      <button class="modal-close" onclick="closeModal()" aria-label="Close">✕</button>
      <div class="modal-content">
        <div class="tutor-row">
          <div class="tutor-avatar">M</div>
          <div>
            <div class="tutor-name">Max, your tutor</div>
            <div class="tutor-sub">Reviewing mistake ${step + 1} of ${missedIdx.length}</div>
          </div>
        </div>
        <div class="modal-qblock"><div class="lbl">The question</div><div class="modal-q">${q.q}</div></div>
        <div class="modal-qblock two-col">
          <div><div class="lbl">You wrote</div><div class="modal-you">${user || '<em>(blank)</em>'}</div></div>
          <div><div class="lbl">Correct answer</div><div class="modal-correct">${q.answer}</div></div>
        </div>
        <div class="modal-step" id="modalStep">
          <div class="tutor-bubble">
            <p>In your own words, what do you think went wrong here?</p>
            <textarea id="whyInput" class="why-input" rows="3" placeholder="e.g. I forgot to flip the inequality when dividing by a negative, or I wasn't sure what the question was asking…"></textarea>
            <div class="why-actions">
              <button class="cta why-submit" id="whySubmitBtn">Tell me →</button>
              <button class="q-btn why-skip" id="whySkipBtn">Skip and show me</button>
            </div>
          </div>
        </div>
        <div class="modal-actions" id="modalActions"></div>
      </div>
    `;
    const input = document.getElementById('whyInput');
    input.focus();
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        document.getElementById('whySubmitBtn').click();
      }
    });
    document.getElementById('whySubmitBtn').onclick = () => {
      const reason = input.value.trim() || '(student did not describe)';
      showFix(reason, q, user);
    };
    document.getElementById('whySkipBtn').onclick = () => {
      showFix('(student skipped describing — go straight to the walkthrough)', q, user);
    };
    typesetMath(modal);
  };

  const showFix = async (why, q, user) => {
    const step_el = document.getElementById('modalStep');
    const topic = `${book.title} → ${section.title}`;
    const reviewOpts = {
      profile: loadProfile() || undefined,
      sectionStats: {
        total: section.questions.length,
        wrong: missedIdx.length,
        current: step + 1
      }
    };

    step_el.innerHTML = `
      <div class="tutor-bubble ai-bubble">
        <div class="ai-tag-row">Max is thinking…</div>
        <div class="ai-output" id="aiOutput"><div class="typing"><span></span><span></span><span></span></div></div>
      </div>
    `;
    const out = document.getElementById('aiOutput');
    let buf = '';
    try {
      for await (const chunk of AI.streamExplainMistake(q.q, user, q.answer, why, topic, reviewOpts)) {
        buf += chunk;
        out.innerHTML = mdToHtml(buf);
        typesetMath(out);
        out.scrollIntoView({ block: 'nearest' });
      }
      step_el.querySelector('.ai-tag-row').textContent = 'Personalized by Max';
    } catch (e) {
      step_el.innerHTML = renderFallbackFix(q) + `<div class="ai-err">AI unavailable: ${e.message}. Showing offline guide.</div>`;
    }

    document.getElementById('modalActions').innerHTML = `
      <button class="cta next-help">Got it — next ✓</button>
      <button class="q-btn" onclick="closeModal(); openChat();">Ask a follow-up</button>
    `;
    document.querySelector('.next-help').onclick = () => { step++; renderStep(); };
    typesetMath(step_el);
  };

  const renderFallbackFix = (q) => {
    return `
      <div class="tutor-bubble">
        <p><strong>Here's the walkthrough:</strong></p>
        <div class="fix-section">
          <div class="fix-heading">The walkthrough</div>
          <div class="walkthrough">${q.solution}</div>
        </div>
        <div class="final-line"><span class="lbl">Final answer:</span> ${q.answer}</div>
      </div>
    `;
  };

  renderStep();
}

function closeModal() {
  document.getElementById('modal').classList.add('hidden');
  document.getElementById('modalBackdrop').classList.add('hidden');
}

// ================= CHAT =================
let CHAT_HISTORY = [];

function openChat() {
  document.getElementById('chat').classList.add('open');
  document.getElementById('chatInput').focus();
  if (CHAT_HISTORY.length === 0) {
    const p = loadProfile();
    const name = p?.name ? p.name : 'there';
    const ctxLine = CHAT_CONTEXT
      ? `Hi ${escapeHtml(name)}! You're working on **${CHAT_CONTEXT.topic}**. I can explain the concept, talk through the technique, or walk you through this question step by step. Ask away!`
      : `Hey ${escapeHtml(name)}! I'm Max, your tutor at Atrium Institute. Ask me anything about math or English — algebra, geometry, calculus, grammar, writing, literature, whatever's on your mind.`;
    appendChat('assistant', ctxLine);
  }
}
function closeChat() { document.getElementById('chat').classList.remove('open'); }

function appendChat(role, text) {
  const log = document.getElementById('chatLog');
  const div = document.createElement('div');
  div.className = `chat-msg ${role}`;
  div.innerHTML = role === 'assistant'
    ? `<div class="chat-avatar">M</div><div class="chat-bubble">${mdToHtml(text)}</div>`
    : `<div class="chat-bubble">${escapeHtml(text)}</div>`;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
  typesetMath(div);
  return div.querySelector('.chat-bubble');
}

async function sendChat() {
  const input = document.getElementById('chatInput');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  input.style.height = 'auto';
  appendChat('user', text);

  CHAT_HISTORY.push({ role: 'user', content: text });
  if (typeof window._behaviorChatMessage === 'function') window._behaviorChatMessage(text.length);
  maybeBreakReminder();

  const bubble = appendChat('assistant', '');
  bubble.innerHTML = `<div class="typing"><span></span><span></span><span></span></div>`;

  const p = loadProfile() || {};
  const studentBlurb = (p.name || p.grade) ? `Student profile: name=${p.name || '?'}, math class=${p.mathClass || 'n/a'}, English class=${p.englishClass || 'n/a'}, age=${p.age || '?'}, grade=${p.grade || '?'}, current class=${p.currentClass || '?'}, confidence=${p.confidence || '?'}/5, goal=${p.goal || '?'}, pace=${p.pace || '?'}, hardest topics=${(p.hardest || []).join(', ') || 'none listed'}` : '';

  const ctxBlurb = CHAT_CONTEXT
    ? `${studentBlurb}\n\nTopic: ${CHAT_CONTEXT.topic}\nCurrent question: ${CHAT_CONTEXT.question}\nCorrect answer: ${CHAT_CONTEXT.correctAnswer}`
    : studentBlurb;

  let buf = '';
  try {
    for await (const chunk of AI.streamChat(CHAT_HISTORY, ctxBlurb)) {
      buf += chunk;
      bubble.innerHTML = mdToHtml(buf);
      typesetMath(bubble);
      document.getElementById('chatLog').scrollTop = document.getElementById('chatLog').scrollHeight;
    }
    CHAT_HISTORY.push({ role: 'assistant', content: buf });
  } catch (e) {
    bubble.innerHTML = `<span class="ai-err">Error: ${e.message}</span>`;
  }
}

// Break reminder (CA SB 243 asks for one at least every 3 hours for minors;
// we nudge every hour): shown in the chat log, never sent to the model.
const BREAK_EVERY_MS = 60 * 60 * 1000;
function maybeBreakReminder() {
  let start;
  try { start = Number(sessionStorage.getItem('atrium_chat_started')) || 0; } catch (_) { start = 0; }
  const now = Date.now();
  if (!start) {
    try { sessionStorage.setItem('atrium_chat_started', String(now)); } catch (_) {}
    return;
  }
  if (now - start < BREAK_EVERY_MS) return;
  try { sessionStorage.setItem('atrium_chat_started', String(now)); } catch (_) {}
  const log = document.getElementById('chatLog');
  const note = document.createElement('div');
  note.className = 'chat-notice';
  note.setAttribute('role', 'status');
  note.textContent = "You've been working with Max for a while. Time for a short break? Stretch, get some water, look away from the screen. Reminder: Max is an AI, not a person.";
  log.appendChild(note);
}

function clearChat() {
  CHAT_HISTORY = [];
  document.getElementById('chatLog').innerHTML = '';
  openChat();
}

// ================= ONBOARDING =================
// The setup survey right after sign-up (Nov 27 2026): age, name, grade, what to
// study, and the math and/or English class the student is in. Age comes
// first and can't be skipped: it's the COPPA age screen, and an under-13
// answer stops here and hands over to the parent-consent screen.
const MATH_CLASSES = ["Grade 6 Math", "Grade 7 Math", "Grade 8 Math / Pre-Algebra", "Algebra 1", "Geometry", "Algebra 2",
  "Precalculus", "AP Precalculus", "Calculus (AP Calc AB / BC)", "Statistics / AP Stats", "Not sure"];
const ENGLISH_CLASSES = ["Grade 6 English", "Grade 7 English", "Grade 8 English", "Grade 9 English", "Grade 10 English",
  "Grade 11 English", "Grade 12 English", "AP Language", "AP Literature", "Not sure"];
const studiesMath = p => /^(math|both)$/i.test(p.subject || '');
const studiesEnglish = p => /^(english|both)$/i.test(p.subject || '');
const ONBOARD_QUESTIONS = [
  {
    id: 'age', kind: 'number', required: true, noSkip: true, min: 4, max: 120,
    when: () => !!(ONBOARD && ONBOARD.needAge),
    title: "How old are you?",
    hint: "We ask everyone. If you're under 13, a parent or guardian approves your account before you start.",
    placeholder: "e.g. 14"
  },
  {
    // Asked after the age, so nothing beyond the age is collected from an
    // under-13 student before a parent has consented.
    id: 'name', kind: 'text', required: true, maxLength: 40,
    title: "What should we call you?",
    hint: "Just your first name is fine. Max will use it when helping you.",
    placeholder: "e.g. Alex"
  },
  {
    id: 'grade', kind: 'choice', required: true,
    title: (p) => p.name ? `Nice to meet you, ${escapeHtml(p.name)}. What grade are you in?` : "What grade are you in?",
    options: ["6th", "7th", "8th", "9th", "10th", "11th", "12th", "Other"]
  },
  {
    id: 'subject', kind: 'choice', required: true,
    title: "What do you want to study?",
    hint: "This sets what shows up on your course picker. You can switch anytime.",
    options: ["Math", "English", "Both"]
  },
  {
    id: 'mathClass', kind: 'choice', required: true,
    when: studiesMath,
    title: "Which math class are you in right now?",
    hint: "Pick the closest one. It sets where your courses start.",
    options: MATH_CLASSES
  },
  {
    id: 'englishClass', kind: 'choice', required: true,
    when: studiesEnglish,
    title: "Which English class are you in right now?",
    hint: "Pick the closest one.",
    options: ENGLISH_CLASSES
  },
  {
    id: 'confidence', kind: 'scale',
    title: (p) => studiesMath(p) && studiesEnglish(p) ? "How confident do you feel overall?"
      : studiesEnglish(p) ? "How confident do you feel in English?" : "How confident do you feel in math?",
    hint: "1 = shaky · 5 = solid",
    min: 1, max: 5
  }
];
// Steps that apply to these answers (skipped steps drop out of the count).
function onboardSteps() {
  // Before a subject is picked, count it as one class question so the
  // "Step x of y" total doesn't jump.
  const ans = { subject: 'Math', ...((ONBOARD && ONBOARD.answers) || {}) };
  if (ONBOARD && ONBOARD.ageOnly) return ONBOARD_QUESTIONS.filter(q => q.id === 'age');
  return ONBOARD_QUESTIONS.filter(q => !q.when || q.when(ans));
}

let ONBOARD = null;

function startOnboarding(opts = {}) {
  ONBOARD = { idx: 0, answers: {}, needAge: !!opts.needAge, ageOnly: !!opts.ageOnly };
  document.getElementById('home').classList.add('hidden');
  document.getElementById('detail').classList.add('hidden');
  document.getElementById('courses-home').classList.add('hidden');
  const landingEl = document.getElementById('landing');
  if (landingEl) landingEl.classList.add('hidden');
  const studyEl = document.getElementById('study');
  if (studyEl) studyEl.classList.add('hidden');
  const aboutEl = document.getElementById('about');
  if (aboutEl) aboutEl.classList.add('hidden');
  document.getElementById('onboard').classList.remove('hidden');
  document.getElementById('askFab').classList.add('hidden');
  renderOnboardStep();
}

function renderOnboardStep() {
  const { idx, answers } = ONBOARD;
  const steps = onboardSteps();
  const q = steps[idx];
  const total = steps.length;
  const pct = (idx / total) * 100;
  const title = typeof q.title === 'function' ? q.title(answers) : q.title;
  const host = document.getElementById('onboard');

  host.innerHTML = `
    <div class="onboard-shell">
      <div class="onboard-top">
        <div class="logo-small">
          <div class="logo-dot">∑</div>
          <span>Atrium Institute</span>
        </div>
        ${q.noSkip ? '<span></span>' : '<button class="skip-btn" onclick="skipOnboarding()">Skip for now</button>'}
      </div>
      <div class="onboard-progress">
        <div class="onboard-progress-bar"><div style="width:${pct}%"></div></div>
        <div class="onboard-step-text">Step ${idx + 1} of ${total}</div>
      </div>
      <div class="onboard-card">
        <div class="onboard-q-label">Quick setup</div>
        <h1 class="onboard-title">${title}</h1>
        ${q.hint ? `<p class="onboard-hint">${q.hint}</p>` : ''}
        <div id="onboardBody"></div>
      </div>
      <div class="onboard-actions">
        ${idx > 0 && !(steps[idx - 1].noSkip && ONBOARD.ageSaved) ? `<button class="q-btn" id="backStep">← Back</button>` : `<span></span>`}
        <button class="cta" id="nextStep">${idx === total - 1 ? 'Finish →' : 'Continue →'}</button>
      </div>
    </div>
  `;

  const body = document.getElementById('onboardBody');
  const current = answers[q.id];

  if (q.kind === 'number') {
    body.innerHTML = `<input type="text" inputmode="numeric" pattern="[0-9]*" maxlength="3" class="onboard-input" id="onboardField" placeholder="${q.placeholder || ''}" value="${current || ''}" autocomplete="off" />
      <p class="onboard-error hidden" id="onboardErr" role="alert"></p>`;
    const input = document.getElementById('onboardField');
    input.focus();
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); commitOnboardStep(); }
    });
  } else if (q.kind === 'text') {
    body.innerHTML = `<input type="text" class="onboard-input" id="onboardField" placeholder="${q.placeholder || ''}" value="${String(current || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))}" maxlength="${q.maxLength || 80}" autocomplete="given-name" />
      <p class="onboard-error hidden" id="onboardErr" role="alert"></p>`;
    const input = document.getElementById('onboardField');
    input.focus();
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); commitOnboardStep(); }
    });
  } else if (q.kind === 'choice') {
    const opts = typeof q.options === 'function' ? q.options(answers) : q.options;
    body.innerHTML = `<div class="onboard-options">
      ${opts.map(o => `
        <button class="onboard-option ${current === o ? 'selected' : ''}" data-val="${o}">${o}</button>
      `).join('')}
    </div>`;
    body.querySelectorAll('.onboard-option').forEach(btn => {
      btn.onclick = () => {
        body.querySelectorAll('.onboard-option').forEach(b => b.classList.remove('selected'));
        btn.classList.add('selected');
        answers[q.id] = btn.dataset.val;
      };
    });
  } else if (q.kind === 'multi') {
    const selected = current || [];
    const opts = typeof q.options === 'function' ? q.options(answers) : q.options;
    body.innerHTML = `<div class="onboard-options">
      ${opts.map(o => `
        <button class="onboard-option ${selected.includes(o) ? 'selected' : ''}" data-val="${o}">${o}</button>
      `).join('')}
    </div>`;
    body.querySelectorAll('.onboard-option').forEach(btn => {
      btn.onclick = () => {
        btn.classList.toggle('selected');
        const vals = Array.from(body.querySelectorAll('.onboard-option.selected')).map(b => b.dataset.val);
        answers[q.id] = vals;
      };
    });
  } else if (q.kind === 'scale') {
    const sel = current || 0;
    body.innerHTML = `<div class="onboard-scale">
      ${Array.from({length: q.max - q.min + 1}, (_, i) => {
        const v = q.min + i;
        return `<button class="scale-pt ${sel === v ? 'selected' : ''}" data-val="${v}">${v}</button>`;
      }).join('')}
    </div>`;
    body.querySelectorAll('.scale-pt').forEach(btn => {
      btn.onclick = () => {
        body.querySelectorAll('.scale-pt').forEach(b => b.classList.remove('selected'));
        btn.classList.add('selected');
        answers[q.id] = parseInt(btn.dataset.val);
      };
    });
  }

  document.getElementById('nextStep').onclick = commitOnboardStep;
  const back = document.getElementById('backStep');
  if (back) back.onclick = () => { ONBOARD.idx--; renderOnboardStep(); };
}

async function commitOnboardStep() {
  const { idx, answers } = ONBOARD;
  const steps = onboardSteps();
  const q = steps[idx];
  const field = document.getElementById('onboardField');
  const errEl = document.getElementById('onboardErr');
  const fail = (msg) => {
    if (field) { field.classList.add('error'); field.focus(); }
    if (errEl) { errEl.textContent = msg; errEl.classList.remove('hidden'); }
  };

  if (q.kind === 'number') {
    const raw = field.value.trim();
    const n = parseInt(raw, 10);
    if (!/^\d{1,3}$/.test(raw) || n < q.min || n > q.max) return fail('Enter your age as a number.');
    answers[q.id] = n;
  }
  if (q.kind === 'text') {
    const val = field.value.trim().replace(/\s+/g, ' ').slice(0, q.maxLength || 80);
    if (q.required && !val) return fail('Type your name, or press Skip for now.');
    answers[q.id] = val;
  }
  if (q.required && answers[q.id] == null && q.kind !== 'multi') {
    const opts = document.querySelector('#onboardBody .onboard-options');
    if (opts) { opts.classList.remove('shake'); void opts.offsetWidth; opts.classList.add('shake'); }
    return;
  }

  // The age goes to the server straight away. Under 13: stop here and show
  // the parent-consent screen; nothing else is asked or stored until then.
  if (q.id === 'age' && !ONBOARD.ageSaved) {
    const btn = document.getElementById('nextStep');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    try {
      const r = await fetch('/api/me/profile', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ age: answers.age }) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || 'Could not save. Try again.');
      ONBOARD.ageSaved = true;
      if (data.user && typeof window.setCurrentUser === 'function') window.setCurrentUser(data.user);
      if (data.user && data.user.consent_required && !data.user.consent_granted_at) {
        document.getElementById('onboard').classList.add('hidden');
        if (typeof window.atriumShowConsentGate === 'function') window.atriumShowConsentGate(data.user);
        return;
      }
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = 'Continue →'; }
      return fail(e.message);
    }
  }

  const after = onboardSteps();
  if (idx >= after.length - 1) finishOnboarding();
  else { ONBOARD.idx++; renderOnboardStep(); }
}

const GRADE_NUM = { '6th': 6, '7th': 7, '8th': 8, '9th': 9, '10th': 10, '11th': 11, '12th': 12 };
function finishOnboarding() {
  const a = { ...ONBOARD.answers };
  const ageOnly = ONBOARD.ageOnly;
  if (!ageOnly) {
    // Tutor prompts read currentClass: the math class if there is one.
    a.currentClass = a.mathClass || a.englishClass || null;
    if (!studiesMath(a)) delete a.mathClass;
    if (!studiesEnglish(a)) delete a.englishClass;
    // Grade also lives on the account, where it sets the starting courses.
    if (GRADE_NUM[a.grade]) {
      fetch('/api/me/profile', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gradeLevel: GRADE_NUM[a.grade] }) })
        .then(r => r.ok ? r.json() : null)
        .then(d => { if (d && d.user && typeof window.setCurrentUser === 'function') window.setCurrentUser(d.user); })
        .catch(() => {});
    }
  }
  const prev = loadProfile() || {};
  const profile = ageOnly ? { ...prev, age: a.age } : { ...prev, ...a, setupV2: true, completedAt: Date.now() };
  delete profile.skipped;
  saveProfile(profile);
  document.getElementById('onboard').classList.add('hidden');
  document.getElementById('askFab').classList.remove('hidden');
  if (typeof window.goHome === 'function') window.goHome();
  else goToCourses();
  if (resumeCheckoutAfterOnboarding()) return;
  if (!ageOnly) showWelcome(profile);
}

// A new student who clicked "Start your free month" before signing up gives
// their age here, so carry on to Stripe Checkout once setup is done.
function resumeCheckoutAfterOnboarding() {
  const u = typeof window.getCurrentUser === 'function' ? window.getCurrentUser() : null;
  let pending = null;
  try { pending = sessionStorage.getItem('atrium_pending_checkout'); } catch (_) { /* ignore */ }
  if (!u || !pending || typeof window.resumePendingCheckout !== 'function') return false;
  window.resumePendingCheckout(u);
  return true;
}

function skipOnboarding() {
  if (ONBOARD && ONBOARD.needAge && !ONBOARD.ageSaved) return; // the age question can't be skipped
  const prev = loadProfile() || {};
  saveProfile({ ...prev, ...(ONBOARD ? ONBOARD.answers : {}), skipped: true, completedAt: Date.now() });
  document.getElementById('onboard').classList.add('hidden');
  document.getElementById('askFab').classList.remove('hidden');
  if (typeof window.goHome === 'function') window.goHome();
  else goToCourses();
  resumeCheckoutAfterOnboarding();
}

function showWelcome(profile) {
  const toast = document.createElement('div');
  toast.className = 'welcome-toast';
  toast.innerHTML = profile.name
    ? `<span class="welcome-wave"></span> Welcome, <strong>${escapeHtml(profile.name)}</strong>! Let's get started.`
    : `<span class="welcome-wave"></span> You're all set. Let's get started.`;
  document.body.appendChild(toast);
  setTimeout(() => toast.classList.add('show'), 50);
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 400);
  }, 3500);
}

function editProfile() {
  startOnboarding();
  // Preload existing answers (age isn't asked again; it's set once).
  const p = loadProfile();
  if (p) ONBOARD.answers = { ...p };
  renderOnboardStep();
}

function renderGreeting() {
  const p = loadProfile();
  const greet = document.getElementById('greeting');
  if (!greet) return;
  if (p && (p.name || p.grade) && window.__atriumSignedIn) {
    greet.innerHTML = p.name ? `Hi, <strong>${escapeHtml(p.name)}</strong>` : 'Your setup';
    greet.classList.remove('hidden');
    greet.onclick = editProfile;
    greet.title = 'Click to update your profile';
  } else {
    greet.classList.add('hidden');
  }

  // Personalize hero
  const hero = document.querySelector('.hero h1');
  if (hero && p && p.name) {
    hero.innerHTML = `Welcome back, <em>${escapeHtml(p.name)}</em>.`;
  }
  const heroP = document.querySelector('.hero p');
  if (heroP && p && p.name) {
    heroP.textContent = `Pick a course, take a quiz, and I'll walk you through anything that trips you up.`;
  }
}

// ================= INIT =================
document.addEventListener('DOMContentLoaded', () => {
  const profile = loadProfile();
  // Note: onboarding is now triggered by clicking "Start learning" on the landing
  // (via auth.js's openAuth handler), not auto-run on page load.
  if (profile) renderGreeting();

  renderCourses();
  renderProgressPill();
  const sb = document.getElementById('startBtn');
  if (sb) sb.onclick = () => document.getElementById('coursesGrid').scrollIntoView({ behavior: 'smooth' });
  document.getElementById('askFab').onclick = () => openChat();
  document.getElementById('chatClose').onclick = closeChat;
  document.getElementById('chatClear').onclick = clearChat;
  document.getElementById('chatExpand').onclick = () => {
    const panel = document.getElementById('chat');
    const btn = document.getElementById('chatExpand');
    const isFull = panel.classList.toggle('fullscreen');
    btn.textContent = isFull ? '⤡' : '⤢';
    btn.title = isFull ? 'Shrink' : 'Full screen';
  };
  const chatForm = document.getElementById('chatForm');
  chatForm.onsubmit = (e) => { e.preventDefault(); sendChat(); };
  const ci = document.getElementById('chatInput');
  ci.addEventListener('input', () => {
    ci.style.height = 'auto';
    ci.style.height = Math.min(ci.scrollHeight, 140) + 'px';
  });
  ci.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
  });

  // ----- Dark mode toggle (persists to localStorage) -----
  const THEME_KEY = 'atrium_theme_v1';
  const THEME_MOON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
  const THEME_SUN = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  const themeBtn = document.getElementById('themeToggle');
  const savedTheme = localStorage.getItem(THEME_KEY) || 'light';
  if (savedTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', 'dark');
    if (themeBtn) themeBtn.innerHTML = THEME_SUN;
  }
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      if (isDark) {
        document.documentElement.removeAttribute('data-theme');
        localStorage.setItem(THEME_KEY, 'light');
        themeBtn.innerHTML = THEME_MOON;
      } else {
        document.documentElement.setAttribute('data-theme', 'dark');
        localStorage.setItem(THEME_KEY, 'dark');
        themeBtn.innerHTML = THEME_SUN;
      }
    });
  }

  // ----- Back-to-top button -----
  const backBtn = document.getElementById('backToTop');
  if (backBtn) {
    backBtn.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
    window.addEventListener('scroll', () => {
      if (window.scrollY > 600) backBtn.classList.add('visible');
      else backBtn.classList.remove('visible');
    });
  }

  // ----- Course search in nav -----
  const search = document.getElementById('navSearch');
  if (search) {
    let lastQ = '';
    search.addEventListener('input', () => {
      const q = search.value.trim().toLowerCase();
      if (q === lastQ) return;
      lastQ = q;
      // Filter the visible courses on the courses-home grid.
      const grid = document.getElementById('coursesGrid');
      if (!grid) return;
      grid.querySelectorAll('.course-card').forEach(card => {
        const title = (card.querySelector('.course-title')?.textContent || '').toLowerCase();
        const sub = (card.querySelector('.course-subtitle')?.textContent || '').toLowerCase();
        const match = !q || title.includes(q) || sub.includes(q);
        card.style.display = match ? '' : 'none';
      });
    });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { search.value = ''; search.dispatchEvent(new Event('input')); search.blur(); }
    });
  }

  // ----- Contact form (opens user's mail client via mailto:) -----
  const cf = document.getElementById('contactForm');
  if (cf) {
    cf.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = document.getElementById('contactName').value.trim();
      const email = document.getElementById('contactEmail').value.trim();
      const subject = document.getElementById('contactSubject').value;
      const msg = document.getElementById('contactMessage').value.trim();
      const body = `${msg}\n\n—\nFrom: ${name} <${email}>`;
      window.location.href = `mailto:hello@atriuminstitute.com?subject=${encodeURIComponent('[Atrium] ' + subject)}&body=${encodeURIComponent(body)}`;
    });
  }
});
