// Math placement test: the screen students see. The server holds the
// questions, keys and scoring (placement-math.js); this file only shows one
// question at a time, sends the answer, and shows the result.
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
  const VIEWS = ['mpIntro', 'mpLoading', 'mpQuestion', 'mpPause', 'mpResult'];
  const view = id => VIEWS.forEach(v => (v === id ? show : hide)(el(v)));

  let current = null;    // the question on screen
  let choice = null;     // selected choice index (multiple choice)
  let busy = false;
  let lastResult = null;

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
    if (node && typeof window.typesetMath === 'function') window.typesetMath(node);
  }

  function setError(msg) {
    const e = el('mpError');
    if (!e) return;
    if (msg) { e.textContent = msg; show(e); } else { e.textContent = ''; hide(e); }
  }

  // ---------- intro ----------
  function renderIntro(resumeAvailable) {
    const p = profile();
    const cls = p.mathClass && p.mathClass !== 'Not sure' ? p.mathClass : '';
    el('mpIntroClass').textContent = cls
      ? `You told us you're in ${cls}. The test starts around there and moves up or down based on your answers.`
      : 'The test starts in the middle and moves up or down based on your answers.';
    el('mpStart').textContent = resumeAvailable ? 'Continue where you left off' : 'Start the placement test';
    setError('');
    view('mpIntro');
  }

  // ---------- question ----------
  function renderQuestion(active) {
    current = active.item;
    choice = null;
    const pr = active.progress;
    const n = pr.answered + 1;
    el('mpCount').textContent = `Question ${n} of about ${pr.planned}`;
    el('mpSection').textContent = pr.label || '';
    el('mpBar').style.width = Math.min(100, Math.round(100 * pr.answered / pr.planned)) + '%';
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
    if (focus) setTimeout(() => focus.focus(), 40);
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
      const r = await api('/api/placement/math/answer', { id: current.id, answer });
      if (r.done) { lastResult = r.result; renderResult(r.result); }
      else if (r.pause) { pending = r.active; view('mpPause'); }
      else renderQuestion(r.active);
    } catch (e) {
      el('mpNext').disabled = false; el('mpNext').textContent = 'Next';
      if (e.status === 409) { await open(); return; } // out of sync: reload the current state
      setError(e.message);
    } finally {
      busy = false; el('mpSkip').disabled = false;
    }
  }
  let pending = null;

  // ---------- result ----------
  function unitLink(course, unit) { return `/curriculum/${encodeURIComponent(course)}/${unit}`; }

  function renderResult(r) {
    const box = el('mpResultBody');
    if (r.lowConfidence) {
      box.innerHTML = `
        <h2 class="mp-h">Let's try that again</h2>
        <p class="mp-lead">A lot of answers came in faster than anyone can read the question, so this result can't tell us where you should start.
        That's okay. It only works if it's your real best, so take it again when you have about 25 minutes.</p>
        <div class="mp-actions">
          <button type="button" class="cta-primary" id="mpRetake">Retake the test</button>
          ${r.enrolled ? '<button type="button" class="cta-secondary" id="mpUseClass">Just start with my class</button>' : ''}
        </div>`;
      el('mpRetake').addEventListener('click', start);
      const useClass = el('mpUseClass');
      if (useClass) useClass.addEventListener('click', () => go(r.course, 1));
      view('mpResult');
      return;
    }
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
      <ul class="mp-powerups">${r.powerUps.map(p => `
        <li><a href="${unitLink(p.course, p.unit)}" data-course="${esc(p.course)}" data-unit="${p.unit}" class="mp-unit-link">${esc(p.label)}</a>
        <span class="mp-small">${esc(p.courseName)}, Unit ${p.unit}</span></li>`).join('')}</ul>` : '';
    const extra = [];
    if (r.moveUp) extra.push(`<button type="button" class="cta-secondary" data-go="${esc(r.moveUp)}">Move up to ${esc(r.moveUpName)}</button>`);
    if (r.alt) extra.push(`<button type="button" class="cta-secondary" data-go="${esc(r.alt)}">Start ${esc(r.altName)} instead</button>`);
    box.innerHTML = `
      <p class="mp-eyebrow">Your math placement</p>
      <p class="mp-lead">${esc(strengths)}</p>
      <div class="mp-start">
        <div class="mp-start-label">Your starting point</div>
        <div class="mp-start-course">${esc(r.courseName)}, Unit ${r.unit}</div>
        <p class="mp-small">${reason}</p>
        <div class="mp-actions">
          <button type="button" class="cta-primary" id="mpGo">Start here</button>
          ${extra.join('')}
        </div>
      </div>
      <p class="mp-small mp-confidence">${confidence}</p>
      ${powerUps}
      <p class="mp-note">This is a starting point, not a label. Max checks how your first units go and will suggest a change if it's too easy or too hard. You can retake this test in about 6 weeks.</p>`;
    el('mpGo').addEventListener('click', () => go(r.course, r.unit));
    box.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => go(b.dataset.go, 1)));
    box.querySelectorAll('.mp-unit-link').forEach(a => a.addEventListener('click', e => {
      e.preventDefault(); go(a.dataset.course, Number(a.dataset.unit));
    }));
    view('mpResult');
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
  async function open() {
    const ov = el('mpOverlay');
    if (!ov) return;
    show(ov);
    document.body.classList.add('mp-open');
    view('mpLoading');
    try {
      const r = await api('/api/placement/math');
      if (r.active && r.active.item) { pending = r.active; renderIntro(true); }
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
      const r = await api('/api/placement/math/start', { mathClass: p.mathClass || null });
      renderQuestion(r.active);
    } catch (e) { renderIntro(false); setError(e.message); }
  }

  function close() {
    hide(el('mpOverlay'));
    document.body.classList.remove('mp-open');
    if (typeof window.renderPlacementPrompt === 'function') window.renderPlacementPrompt();
  }

  // Home-page card: shown to students who study math and haven't placed yet.
  async function renderPlacementPrompt() {
    const box = el('mpPromptBox');
    if (!box) return;
    const p = profile();
    const studiesMath = /^(math|both)$/i.test(p.subject || '') || !p.subject;
    if (!studiesMath || !window.getCurrentUser || !window.getCurrentUser()) { box.innerHTML = ''; return; }
    let r;
    try { r = await api('/api/placement/math'); } catch (_) { box.innerHTML = ''; return; }
    if (r.result && !r.active) { box.innerHTML = ''; return; }
    const resume = !!(r.active && r.active.item);
    box.innerHTML = `<div class="mp-prompt">
      <div><div class="mp-prompt-title">${resume ? 'Finish your math placement test' : 'Find your starting point in math'}</div>
      <div class="mp-small">${resume ? 'Pick up right where you stopped.' : 'About 25 minutes. It decides where you start, so you don\'t waste time on what you already know.'}</div></div>
      <button type="button" class="cta-primary" id="mpPromptBtn">${resume ? 'Continue' : 'Take the placement test'}</button></div>`;
    el('mpPromptBtn').addEventListener('click', open);
  }

  function init() {
    if (!el('mpOverlay')) return;
    el('mpStart').addEventListener('click', start);
    el('mpNext').addEventListener('click', () => submit(false));
    el('mpSkip').addEventListener('click', () => submit(true));
    el('mpClose').addEventListener('click', close);
    el('mpPauseGo').addEventListener('click', () => { const a = pending; pending = null; if (a) renderQuestion(a); });
    document.addEventListener('keydown', e => {
      if (el('mpOverlay').classList.contains('hidden')) return;
      if (e.key === 'Escape') close();
    });
    const nav = el('mathPlacementNavBtn');
    if (nav) nav.addEventListener('click', open);
  }

  window.openMathPlacement = open;
  window.renderPlacementPrompt = renderPlacementPrompt;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
