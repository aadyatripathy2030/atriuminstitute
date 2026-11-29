// Placement tests (math and English): the screen students see. The server
// holds the questions, keys and scoring (placement-math.js, placement-ela.js);
// this file only shows one question at a time, sends the answer, and shows
// the result.
//
// Design rules from the research (reports/Math and ELA placement test
// design.md): no right/wrong feedback during the test, no going back, untimed,
// can stop and resume, one gentle "slow down" pause after three rushed
// answers in a row, and a result that leads with strengths and calls itself
// a starting point, not a label.
(function () {
  const el = id => document.getElementById(id);
  const show = n => n && n.classList.remove('hidden');
  const hide = n => n && n.classList.add('hidden');
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const VIEWS = ['mpIntro', 'mpLoading', 'mpQuestion', 'mpPause', 'mpOffer', 'mpResult'];
  const view = id => VIEWS.forEach(v => (v === id ? show : hide)(el(v)));

  const SUBJECTS = {
    math: {
      title: 'Math placement test',
      sub: 'This decides where you start, so you don\'t spend time on what you already know and don\'t skip what you still need.',
      facts: [
        'About 24 questions, roughly 25 minutes. There\'s no timer.',
        'No calculator needed. Scrap paper helps.',
        'Questions get harder or easier depending on your answers, so it\'s normal to see some you haven\'t learned yet. Give your best answer, or press "I don\'t know".',
        'You can close it and come back later. Your answers are saved.',
      ],
      classKey: 'mathClass',
      eyebrow: 'Your math placement',
    },
    english: {
      title: 'English placement test',
      sub: 'This shows how you read and write right now, so your English work is the right level of challenge.',
      facts: [
        'About 26 questions, roughly 30 minutes. There\'s no timer.',
        'You\'ll read short passages and a few longer ones, then answer questions about them. Some questions are about grammar and revising sentences.',
        'The passages stay on screen, so look back at them as often as you like.',
        'Some passages may feel hard. That\'s on purpose. Give your best answer, or press "I don\'t know".',
        'You can close it and come back later. Your answers are saved.',
      ],
      classKey: 'englishClass',
      eyebrow: 'Your English placement',
    },
  };

  let subject = 'math';
  let current = null;    // the question on screen
  let choice = null;     // selected choice index (multiple choice)
  let busy = false;
  let lastResult = null;
  let pending = null;
  let shownPassage = null;
  const api_ = path => `/api/placement/${subject}${path}`;

  function profile() {
    try { return JSON.parse(localStorage.getItem('mathcourse_profile_v1')) || {}; } catch (_) { return {}; }
  }

  async function api(path, body) {
    const r = await fetch(path, body === undefined ? { credentials: 'same-origin' } : {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    let data = {};
    try { data = await r.json(); } catch (_) { /* empty */ }
    if (!r.ok) {
      const err = new Error(data.error || 'Something went wrong. Please try again.');
      err.code = data.code; err.status = r.status;
      throw err;
    }
    return data;
  }

  function typeset(node) {
    if (subject === 'math' && node && typeof window.typesetMath === 'function') window.typesetMath(node);
  }

  function setError(msg) {
    const e = el('mpError');
    if (!e) return;
    if (msg) { e.textContent = msg; show(e); } else { e.textContent = ''; hide(e); }
  }

  function setWide(on) {
    const panel = document.querySelector('#mpOverlay .mp-panel');
    if (panel) panel.classList.toggle('mp-wide', !!on);
  }

  // ---------- intro ----------
  function renderIntro(resumeAvailable) {
    const s = SUBJECTS[subject];
    const p = profile();
    el('mpTitle').textContent = s.title;
    el('mpIntroSub').textContent = s.sub;
    el('mpFacts').innerHTML = s.facts.map(f => `<li>${esc(f)}</li>`).join('');
    const raw = p[s.classKey];
    const cls = raw && raw !== 'Not sure' ? raw : '';
    el('mpIntroClass').textContent = cls
      ? `You told us you're in ${cls}. The test starts around there and moves up or down based on your answers.`
      : 'The test starts in the middle and moves up or down based on your answers.';
    el('mpStart').textContent = resumeAvailable ? 'Continue where you left off' : 'Start the placement test';
    el('mpStart').disabled = false;
    setError('');
    setWide(false);
    view('mpIntro');
  }

  // ---------- question ----------
  // Returns true when a new passage was drawn.
  function renderPassage(p) {
    const box = el('mpPassage');
    if (!p) { box.innerHTML = ''; hide(box); shownPassage = null; setWide(false); return true; }
    setWide(true);
    show(box);
    if (shownPassage === p.id) return false; // same passage: keep the student's scroll position
    shownPassage = p.id;
    const numbered = !p.short && !p.poem && p.paras.length > 1;
    // Authored, reviewed bank text (server-side file), not user input.
    const paras = p.paras.map((t, i) => {
      if (p.poem) return `<p class="mp-stanza">${t.split('\n').join('<br>')}</p>`;
      return `<p>${numbered ? `<span class="mp-pnum" aria-label="Paragraph ${i + 1}">${i + 1}</span>` : ''}${t}</p>`;
    }).join('');
    box.innerHTML = `${p.title ? `<h3 class="mp-ptitle">${esc(p.title)}</h3>` : ''}
      ${p.intro ? `<p class="mp-pintro">${p.intro}</p>` : ''}
      <div class="mp-ptext${p.poem ? ' mp-poem' : ''}">${paras}</div>`;
    box.scrollTop = 0;
    return true;
  }

  function renderQuestion(active) {
    if (active.progress && active.progress.offer) { renderOffer(); return; }
    current = active.item;
    choice = null;
    const pr = active.progress;
    const n = pr.answered + 1;
    el('mpCount').textContent = `Question ${n} of about ${pr.planned}`;
    el('mpSection').textContent = pr.label || '';
    el('mpBar').style.width = Math.min(100, Math.round(100 * pr.answered / pr.planned)) + '%';
    const newPassage = renderPassage(current.passage || null);
    const stem = el('mpStem');
    stem.innerHTML = current.stem; // authored, reviewed bank text (server-side file), not user input
    const body = el('mpAnswer');
    if (current.fmt === 'mc') {
      body.innerHTML = '<div class="mp-choices" role="radiogroup" aria-label="Answer choices">' +
        current.choices.map((c, i) => `<button type="button" class="mp-choice" role="radio" aria-checked="false" data-i="${i}">
          <span class="mp-letter">${'ABCD'[i]}</span><span class="mp-choice-text">${c}</span></button>`).join('') + '</div>';
      body.querySelectorAll('.mp-choice').forEach(b => b.addEventListener('click', () => {
        choice = Number(b.dataset.i);
        body.querySelectorAll('.mp-choice').forEach(x => {
          const on = x === b; x.classList.toggle('selected', on); x.setAttribute('aria-checked', on ? 'true' : 'false');
        });
        el('mpNext').disabled = false;
      }));
    } else {
      body.innerHTML = `<label class="mp-num-label" for="mpNum">Your answer</label>
        <div class="mp-num-row"><input id="mpNum" class="mp-num" type="text" inputmode="text" autocomplete="off" spellcheck="false" maxlength="30" placeholder="e.g. 12, -3, 3/4 or 2.5">
        ${current.unit ? `<span class="mp-unit">${esc(current.unit)}</span>` : ''}</div>
        <p class="mp-num-hint">Type a number. Fractions like 3/4 are fine.</p>`;
      const inp = el('mpNum');
      inp.addEventListener('input', () => { el('mpNext').disabled = !inp.value.trim(); });
      inp.addEventListener('keydown', e => { if (e.key === 'Enter' && inp.value.trim()) { e.preventDefault(); submit(false); } });
    }
    el('mpNext').disabled = true;
    el('mpNext').textContent = 'Next';
    setError('');
    view('mpQuestion');
    typeset(el('mpQuestion'));
    const focus = current.fmt === 'mc' ? body.querySelector('.mp-choice') : el('mpNum');
    if (focus) setTimeout(() => focus.focus({ preventScroll: true }), 40);
    // A new passage starts at the top; another question on the same passage
    // scrolls to the question (on a phone it sits under the passage).
    const panel = document.querySelector('#mpOverlay .mp-panel');
    if (panel && newPassage) panel.scrollTop = 0;
    else if (current.passage && window.matchMedia && window.matchMedia('(max-width: 859px)').matches) {
      el('mpCount').scrollIntoView({ block: 'start' });
    }
  }

  function handleStep(r) {
    if (r.done) { lastResult = r.result; renderResult(r.result); return; }
    if (r.pause) { pending = r.active; setWide(false); view('mpPause'); return; }
    renderQuestion(r.active);
  }

  async function submit(skip) {
    if (busy || !current) return;
    let answer = '';
    if (!skip) {
      if (current.fmt === 'mc') { if (choice == null) return; answer = choice; }
      else { answer = (el('mpNum').value || '').trim(); if (!answer) return; }
    }
    busy = true;
    el('mpNext').disabled = true; el('mpSkip').disabled = true;
    el('mpNext').textContent = 'Saving…';
    try {
      handleStep(await api(api_('/answer'), { id: current.id, answer }));
    } catch (e) {
      el('mpNext').disabled = false; el('mpNext').textContent = 'Next';
      if (e.status === 409) { await open(subject); return; } // out of sync: reload the current state
      setError(e.message);
    } finally {
      busy = false; el('mpSkip').disabled = false;
    }
  }

  // ---------- optional AP check (English) ----------
  function renderOffer() {
    current = null;
    shownPassage = null;
    setWide(false);
    setError('');
    view('mpOffer');
  }
  async function chooseAP(take) {
    if (busy) return;
    busy = true;
    el('mpOfferYes').disabled = true; el('mpOfferNo').disabled = true;
    try { handleStep(await api(api_('/ap'), { take })); }
    catch (e) { if (e.status === 409) { await open(subject); return; } setError(e.message); }
    finally { busy = false; el('mpOfferYes').disabled = false; el('mpOfferNo').disabled = false; }
  }

  // ---------- result ----------
  function unitLink(course, unit) { return `/curriculum/${encodeURIComponent(course)}/${unit}`; }

  function lowConfidenceResult(r) {
    const box = el('mpResultBody');
    box.innerHTML = `
      <h2 class="mp-h">Let's try that again</h2>
      <p class="mp-lead">A lot of answers came in faster than anyone can read the question, so this result can't tell us where you should start.
      That's okay. It only works if it's your real best, so take it again when you have about ${subject === 'english' ? 30 : 25} minutes.</p>
      <div class="mp-actions">
        <button type="button" class="cta-primary" id="mpRetake">Retake the test</button>
        ${r.enrolled ? '<button type="button" class="cta-secondary" id="mpUseClass">Just start with my class</button>' : ''}
      </div>`;
    el('mpRetake').addEventListener('click', start);
    const useClass = el('mpUseClass');
    if (useClass) useClass.addEventListener('click', () => go(r.course, 1));
    view('mpResult');
  }

  function renderResult(r) {
    setWide(false);
    if (r.lowConfidence) { lowConfidenceResult(r); return; }
    if (r.subject === 'english') { renderEnglishResult(r); return; }
    const box = el('mpResultBody');
    const strengths = r.strengths && r.strengths.length
      ? `You're solid on ${listText(r.strengths)}.`
      : 'You worked through every section. Nice job sticking with it.';
    const confidence = r.couldBe
      ? `Most likely ready for ${esc(r.levelName)}. It could also be ${esc(r.couldBe)}, and your first couple of weeks will settle it.`
      : `Very likely ready for ${esc(r.levelName)}.`;
    const reason = {
      ahead: `You're ready for more than ${esc(r.courseName)}. We'll start with your class so Max can help with what you're doing in school.`,
      ready: `You're ready for ${esc(r.courseName)}.`,
      'one-below': `A few skills from earlier courses will make ${esc(r.courseName)} easier, so we've added some quick power-ups.`,
      'two-below': `We recommend building up the skills underneath your class first. Your class is still open whenever you need homework help.`,
      'no-class': `This is where your skills are right now.`,
      below: `A few earlier skills will help with statistics, so we've added power-ups.`,
    }[r.why] || '';
    const powerUps = r.powerUps && r.powerUps.length ? `
      <h3 class="mp-h3">Power-ups to do first or alongside</h3>
      <p class="mp-small">Short units that fill in the skills the test found shaky.</p>
      <ul class="mp-powerups">${r.powerUps.map(unitItem).join('')}</ul>` : '';
    const extra = [];
    if (r.moveUp) extra.push(`<button type="button" class="cta-secondary" data-go="${esc(r.moveUp)}">Move up to ${esc(r.moveUpName)}</button>`);
    if (r.alt) extra.push(`<button type="button" class="cta-secondary" data-go="${esc(r.alt)}">Start ${esc(r.altName)} instead</button>`);
    box.innerHTML = `
      <p class="mp-eyebrow">${SUBJECTS.math.eyebrow}</p>
      <p class="mp-lead">${esc(strengths)}</p>
      ${startBox(r, reason, extra)}
      <p class="mp-small mp-confidence">${confidence}</p>
      ${powerUps}
      <p class="mp-note">This is a starting point, not a label. Max checks how your first units go and will suggest a change if it's too easy or too hard. You can retake this test in about 6 weeks.</p>`;
    wireResult(r);
  }

  function unitItem(p) {
    return `<li><a href="${unitLink(p.course, p.unit)}" data-course="${esc(p.course)}" data-unit="${p.unit}" class="mp-unit-link">${esc(p.label)}</a>
      <span class="mp-small">${esc(p.courseName)}, Unit ${p.unit}</span></li>`;
  }

  function startBox(r, reason, extra) {
    return `<div class="mp-start">
        <div class="mp-start-label">Your starting point</div>
        <div class="mp-start-course">${esc(r.courseName)}, Unit ${r.unit}</div>
        <p class="mp-small">${reason}</p>
        <div class="mp-actions">
          <button type="button" class="cta-primary" id="mpGo">Start here</button>
          ${extra.join('')}
        </div>
      </div>`;
  }

  function wireResult(r) {
    const box = el('mpResultBody');
    el('mpGo').addEventListener('click', () => go(r.course, r.unit));
    box.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => go(b.dataset.go, 1)));
    box.querySelectorAll('.mp-unit-link').forEach(a => a.addEventListener('click', e => {
      e.preventDefault(); go(a.dataset.course, Number(a.dataset.unit));
    }));
    view('mpResult');
  }

  function renderEnglishResult(r) {
    const box = el('mpResultBody');
    const strengths = r.strengths && r.strengths.length
      ? `You're strong at ${listText(r.strengths)}.`
      : 'You worked through every passage. Nice job sticking with it.';
    const confidence = r.couldBe
      ? `You read and write most like a ${esc(r.levelName)} student. It could also be ${esc(r.couldBe)}, and your first few weeks will settle it.`
      : `You read and write most like a ${esc(r.levelName)} student.`;
    const reason = {
      'ap-enrolled': `You're in ${esc(r.enrolled)}, so that's where we'll start.`,
      ahead: `You read above your grade, so we'll start with your class and give you stretch texts that push a little further.`,
      ready: `You're right on track for your class.`,
      below: `We'll start with your class and give you build-up texts, with Max helping you get ready before each reading.`,
      'two-below': `We recommend building up your reading with this course first. Your own class is still open whenever you need homework help.`,
      'no-class': `This matches how you read and write right now.`,
    }[r.why] || '';
    const textLevel = {
      stretch: '<strong>Reading level:</strong> stretch texts, a bit above your grade.',
      'on-grade': '<strong>Reading level:</strong> on-grade texts.',
      'build-up': '<strong>Reading level:</strong> build-up texts, with pre-reading help from Max.',
    }[r.textLevel] || '';
    const extra = [];
    if (r.moveUp) extra.push(`<button type="button" class="cta-secondary" data-go="${esc(r.moveUp)}">Try ${esc(r.moveUpName)}</button>`);
    if (r.alt) extra.push(`<button type="button" class="cta-secondary" data-go="${esc(r.alt)}">Start ${esc(r.altName)} instead</button>`);

    let apHtml = '';
    if (r.ap) {
      const ready = [r.ap.lang && 'AP Lang ready', r.ap.lit && 'AP Lit ready'].filter(Boolean);
      const parts = `Rhetoric questions: ${r.ap.rhetoric.right} of ${r.ap.rhetoric.of}. Poetry questions: ${r.ap.poetry.right} of ${r.ap.poetry.of}.`;
      if (ready.length) {
        const both = r.ap.lang && r.ap.lit;
        apHtml = `<div class="mp-ap"><div class="mp-h3">${esc(ready.join(' and '))}</div>
          <p class="mp-small">${esc(parts)}${both ? ' Most students take AP Lang first, then AP Lit.' : ''}${!r.ap.lit && r.ap.lang ? ' For AP Lit, focus on poetry.' : ''}</p></div>`;
      } else {
        const next = r.ap.gradeTooLow
          ? 'AP English is usually taken in 11th or 12th grade, and you\'re well on the way.'
          : 'Next step for AP: practice explaining <em>how</em> a writer makes their point, not just <em>what</em> they say.';
        apHtml = `<div class="mp-ap"><div class="mp-h3">AP check</div><p class="mp-small">${esc(parts)} ${next}</p></div>`;
      }
    }
    const addOns = (r.addOns || []).filter(a => !a.optional);
    const optional = (r.addOns || []).filter(a => a.optional);
    const addOnHtml = addOns.length ? `
      <h3 class="mp-h3">Short boosts to do alongside</h3>
      <p class="mp-small">A few lessons each, on the skills the test found shaky. You don't need to finish them before your course.</p>
      <ul class="mp-powerups">${addOns.map(unitItem).join('')}</ul>` : '';
    const optHtml = optional.length ? `<ul class="mp-powerups mp-optional">${optional.map(unitItem).join('')}</ul>` : '';

    box.innerHTML = `
      <p class="mp-eyebrow">${SUBJECTS.english.eyebrow}</p>
      <p class="mp-lead">${esc(strengths)}</p>
      ${startBox(r, reason, extra)}
      <p class="mp-small mp-confidence">${confidence} ${textLevel}</p>
      ${apHtml}
      ${addOnHtml}
      ${optHtml}
      <p class="mp-note">This is a starting point, not a label. Reading levels overlap a lot from grade to grade, so Max watches how your first readings and essays go and adjusts. You can retake this test in about 6 weeks.</p>`;
    wireResult(r);
  }

  function listText(arr) {
    const a = arr.map(esc);
    return a.length <= 1 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
  }

  function go(course, unit) {
    close();
    if (typeof window.atriumNavigate === 'function') window.atriumNavigate(unitLink(course, unit || 1));
    else window.location.href = unitLink(course, unit || 1);
  }

  // ---------- open / start ----------
  async function open(which) {
    const ov = el('mpOverlay');
    if (!ov) return;
    subject = which === 'english' ? 'english' : 'math';
    shownPassage = null; pending = null;
    show(ov);
    document.body.classList.add('mp-open');
    setWide(false);
    view('mpLoading');
    try {
      const r = await api(api_(''));
      if (r.active && (r.active.item || (r.active.progress && r.active.progress.offer))) { pending = r.active; renderIntro(true); }
      else if (r.result) { lastResult = r.result; renderResult(r.result); appendRetake(); }
      else renderIntro(false);
    } catch (e) {
      renderIntro(false);
      setError(e.code === 'consent_required' ? 'A parent needs to give consent before you can take the placement test.' : e.message);
      if (e.code === 'consent_required' || e.code === 'age_required') el('mpStart').disabled = true;
    }
  }

  function appendRetake() {
    const box = el('mpResultBody');
    if (!box || el('mpRetakeOld')) return;
    const when = lastResult && lastResult.finishedAt ? new Date(lastResult.finishedAt) : null;
    const days = when ? Math.floor((Date.now() - when.getTime()) / 86400000) : 99;
    const p = document.createElement('div');
    p.className = 'mp-retake';
    p.innerHTML = `<button type="button" class="fc-link" id="mpRetakeOld">Retake the placement test</button>
      ${days < 42 ? `<span class="mp-small">You took it ${days === 0 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago'}. Retaking after about 6 weeks gives the clearest picture.</span>` : ''}`;
    box.appendChild(p);
    el('mpRetakeOld').addEventListener('click', start);
  }

  async function start() {
    if (pending && el('mpStart').textContent.startsWith('Continue')) { const a = pending; pending = null; renderQuestion(a); return; }
    view('mpLoading');
    try {
      const p = profile();
      const body = subject === 'english'
        ? { englishClass: p.englishClass || null, grade: p.grade || null }
        : { mathClass: p.mathClass || null };
      const r = await api(api_('/start'), body);
      renderQuestion(r.active);
    } catch (e) { renderIntro(false); setError(e.message); }
  }

  function close() {
    hide(el('mpOverlay'));
    document.body.classList.remove('mp-open');
    setWide(false);
    if (typeof window.renderPlacementPrompt === 'function') window.renderPlacementPrompt();
  }

  // Home-page card: one per subject the student studies and hasn't placed in
  // yet (math first).
  async function renderPlacementPrompt() {
    const box = el('mpPromptBox');
    if (!box) return;
    const p = profile();
    if (!window.getCurrentUser || !window.getCurrentUser()) { box.innerHTML = ''; return; }
    const wants = [];
    if (/^(math|both)$/i.test(p.subject || '') || !p.subject) wants.push('math');
    if (/^(english|both)$/i.test(p.subject || '')) wants.push('english');
    const cards = [];
    for (const s of wants) {
      let r;
      try { r = await api(`/api/placement/${s}`); } catch (_) { continue; }
      if (r.result && !r.active) continue;
      const resume = !!r.active;
      const name = s === 'math' ? 'math' : 'English';
      const mins = s === 'math' ? 25 : 30;
      cards.push(`<div class="mp-prompt">
        <div><div class="mp-prompt-title">${resume ? `Finish your ${name} placement test` : `Find your starting point in ${name}`}</div>
        <div class="mp-small">${resume ? 'Pick up right where you stopped.' : `About ${mins} minutes. It decides where you start, so you don't waste time on what you already know.`}</div></div>
        <button type="button" class="cta-primary" data-mp-open="${s}">${resume ? 'Continue' : 'Take the placement test'}</button></div>`);
    }
    box.innerHTML = cards.join('');
    box.querySelectorAll('[data-mp-open]').forEach(b => b.addEventListener('click', () => open(b.dataset.mpOpen)));
  }

  function init() {
    if (!el('mpOverlay')) return;
    el('mpStart').addEventListener('click', start);
    el('mpNext').addEventListener('click', () => submit(false));
    el('mpSkip').addEventListener('click', () => submit(true));
    el('mpClose').addEventListener('click', close);
    el('mpPauseGo').addEventListener('click', () => { const a = pending; pending = null; if (a) renderQuestion(a); });
    el('mpOfferYes').addEventListener('click', () => chooseAP(true));
    el('mpOfferNo').addEventListener('click', () => chooseAP(false));
    document.addEventListener('keydown', e => {
      if (el('mpOverlay').classList.contains('hidden')) return;
      if (e.key === 'Escape') close();
    });
    const nav = el('mathPlacementNavBtn');
    if (nav) nav.addEventListener('click', () => open('math'));
    const navE = el('englishPlacementNavBtn');
    if (navE) navE.addEventListener('click', () => open('english'));
  }

  window.openMathPlacement = () => open('math');
  window.openEnglishPlacement = () => open('english');
  window.renderPlacementPrompt = renderPlacementPrompt;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
