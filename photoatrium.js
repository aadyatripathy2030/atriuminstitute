// PhotoAtrium: scan a math problem with the phone camera (or file
// upload), get a Photomath-style step-by-step solution, and keep a
// history of every solve. Three views:
//   - photoAtriumScannerPage  (live camera + tap-to-capture + file fallback)
//   - photoAtriumResultPage   (problem + answer + collapsible steps)
//   - photoAtriumListPage     (history grid)
//
// The floating FAB () opens the scanner. Live camera uses getUserMedia;
// the file-input fallback uses capture="environment" so phones open the
// camera app directly.

(function () {
  function el(id) { return document.getElementById(id); }
  function show(node) { node && node.classList.remove('hidden'); }
  function hide(node) { node && node.classList.add('hidden'); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  // ---------- Homework Mode ----------

  const HW_KEY = 'atrium_homework_mode';
  // Default ON. Snap & Solve is a learning tool first; if a student
  // wants the bare answer they can flip the toggle off explicitly.
  // Stored in localStorage so it persists across reloads on the same
  // device.
  function isHomeworkMode() {
    try {
      const v = localStorage.getItem(HW_KEY);
      // Treat unset as ON so first-time users default to learn mode.
      return v === null ? true : v === '1';
    } catch (_e) { return true; }
  }
  function setHomeworkMode(v) {
    try { localStorage.setItem(HW_KEY, v ? '1' : '0'); } catch (_e) {}
    syncHomeworkToggles();
  }
  // Two toggle inputs (one on each page) need to stay in sync.
  function syncHomeworkToggles() {
    const on = isHomeworkMode();
    document.querySelectorAll('.pa-hw-checkbox').forEach(c => {
      c.checked = on;
    });
    // Re-render the currently-open result so the answer reveals / hides.
    const resultEl = el('photoAtriumResultPage');
    if (resultEl && !resultEl.classList.contains('hidden')) {
      const id = el('paResultMeta').dataset.id;
      if (id && _lastParsed && _lastItem) {
        renderResult(_lastParsed, _lastItem);
      }
    }
  }

  // ---------- Image capture + compression ----------

  let mediaStream = null;

  async function startCamera() {
    const video = el('paCameraVideo');
    if (!video) return;
    stopCamera();
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      video.srcObject = mediaStream;
      await video.play();
      el('paCameraError').classList.add('hidden');
    } catch (e) {
      el('paCameraError').textContent = `Camera unavailable: ${e.message}. Use the "Pick a photo" button below.`;
      el('paCameraError').classList.remove('hidden');
    }
  }

  function stopCamera() {
    if (mediaStream) {
      mediaStream.getTracks().forEach(t => t.stop());
      mediaStream = null;
    }
    const video = el('paCameraVideo');
    if (video) video.srcObject = null;
  }

  // Resize an image dataURL down to maxSize on the longest edge, JPEG q.
  function compressDataUrl(dataUrl, maxSize, quality) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const ratio = Math.min(1, maxSize / Math.max(img.width, img.height));
        const w = Math.round(img.width * ratio);
        const h = Math.round(img.height * ratio);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = reject;
      img.src = dataUrl;
    });
  }

  function captureFromVideo() {
    const video = el('paCameraVideo');
    if (!video || !video.videoWidth) return null;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0);
    return canvas.toDataURL('image/jpeg', 0.92);
  }

  function readFileAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  // ---------- Top-level navigation ----------

  // True for mouse-first devices (laptops, desktops, large monitors).
  // matchMedia('(pointer: coarse)') is true on phones / tablets with a
  // touchscreen as primary input. The negation isolates "the user is on
  // a real computer" so we can warn them PhotoAtrium is built for phones.
  function isDesktopPointer() {
    try {
      return window.matchMedia('(pointer: fine)').matches
          && !window.matchMedia('(pointer: coarse)').matches;
    } catch (_e) {
      // No matchMedia (old browser). Fall back to a screen-size check.
      return (window.innerWidth || 0) >= 1024;
    }
  }

  // Called by the FAB. On phones / tablets we go straight to the
  // scanner. On desktop we show the "PhotoAtrium works best on a phone"
  // confirmation first — Cancel aborts, Continue anyway opens the
  // scanner (which will fall back to the file-picker if the desktop
  // has no usable camera).
  function handleFabClick() {
    if (isDesktopPointer()) {
      showDesktopWarn();
    } else {
      openScanner();
    }
  }

  function showDesktopWarn() {
    const overlay = el('paDesktopWarn');
    if (!overlay) { openScanner(); return; }
    overlay.setAttribute('aria-hidden', 'false');
    overlay.classList.remove('hidden');
  }
  function hideDesktopWarn() {
    const overlay = el('paDesktopWarn');
    if (!overlay) return;
    overlay.setAttribute('aria-hidden', 'true');
    overlay.classList.add('hidden');
  }

  function openScanner() {
    hideDesktopWarn();
    if (typeof window.hideAllTopLevel === 'function') window.hideAllTopLevel();
    show(el('photoAtriumScannerPage'));
    window.scrollTo({ top: 0 });
    startCamera();
  }

  function closeScanner() {
    stopCamera();
    hide(el('photoAtriumScannerPage'));
    if (typeof window.goHome === 'function') window.goHome();
  }

  async function openList() {
    if (typeof window.hideAllTopLevel === 'function') window.hideAllTopLevel();
    show(el('photoAtriumListPage'));
    window.scrollTo({ top: 0 });
    const grid = el('paListGrid');
    grid.innerHTML = '<div class="parent-empty">Loading…</div>';
    try {
      const r = await fetch('/api/photo-atrium/list', { credentials: 'same-origin' });
      const data = await r.json();
      const items = data.items || [];
      if (!items.length) {
        grid.innerHTML = `
          <div class="pa-list-empty">
            <div class="pa-list-empty-icon"></div>
            <h3>No solves yet</h3>
            <p>Tap the Snap &amp; Solve button to take a photo of your first math problem. Every solve is saved here automatically.</p>
            <button class="cta-primary" onclick="openPhotoScanner()">Snap a problem</button>
          </div>
        `;
        return;
      }
      grid.innerHTML = items.map(item => `
        <button class="pa-card" data-id="${esc(item.id)}">
          <div class="pa-card-thumb">${item.thumbnail_data
            ? `<img src="${esc(item.thumbnail_data)}" alt="Scanned problem">`
            : `<div class="pa-card-thumb-fallback"></div>`}</div>
          <div class="pa-card-body">
            <div class="pa-card-problem">${renderLatexInline(item.detected_problem)}</div>
            <div class="pa-card-meta">
              <span class="pa-tag pa-tag-${esc(item.subject || 'other')}">${esc(item.subject || 'other')}</span>
              <span class="pa-card-date">${formatDate(item.created_at)}</span>
            </div>
          </div>
        </button>
      `).join('');
      // Typeset math previews.
      if (typeof window.typesetMath === 'function') {
        try { window.typesetMath(grid); } catch (_e) {}
      }
      grid.querySelectorAll('.pa-card').forEach(card => {
        card.addEventListener('click', () => openResult(card.dataset.id));
      });
    } catch (e) {
      grid.innerHTML = `<div class="parent-empty err">Could not load: ${esc(e.message)}</div>`;
    }
  }

  async function openResult(id) {
    window.__atriumPhotoId = id; // read by router.js for the URL
    if (typeof window.hideAllTopLevel === 'function') window.hideAllTopLevel();
    show(el('photoAtriumResultPage'));
    window.scrollTo({ top: 0 });
    const wrap = el('paResultContent');
    wrap.innerHTML = '<div class="parent-empty">Loading…</div>';
    el('paResultMeta').dataset.id = id;
    try {
      const r = await fetch(`/api/photo-atrium/${encodeURIComponent(id)}`, { credentials: 'same-origin' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      renderResult(data.parsed, data.item);
    } catch (e) {
      wrap.innerHTML = `<div class="parent-empty err">Could not load: ${esc(e.message)}</div>`;
    }
  }

  // ---------- Solve flow ----------

  let lastSolve = null; // { id, parsed }
  // Cached for the Homework Mode toggle: re-render without refetching.
  let _lastParsed = null;
  let _lastItem = null;

  async function doSolve(rawDataUrl) {
    if (typeof window.hideAllTopLevel === 'function') window.hideAllTopLevel();
    show(el('photoAtriumResultPage'));
    window.scrollTo({ top: 0 });
    stopCamera();

    const wrap = el('paResultContent');
    wrap.innerHTML = `
      <div class="pa-solving">
        <div class="pa-solving-thumb"><img src="${esc(rawDataUrl)}" alt="Scanned problem"></div>
        <div class="pa-solving-text">
          <div class="pa-spinner"></div>
          <h2>Reading the problem…</h2>
          <p>Max is reading the photo and writing the solution. This usually takes 10-20 seconds.</p>
        </div>
      </div>
    `;

    try {
      // Compress the captured image down before upload. Solve image is
      // sent at 1280px / q0.7 (~150KB). Thumbnail kept for the list view
      // is 200px / q0.55 (~5-15KB).
      const solveImg = await compressDataUrl(rawDataUrl, 1280, 0.7);
      const thumbImg = await compressDataUrl(rawDataUrl, 200, 0.55);

      const r = await fetch('/api/photo-atrium/solve', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: solveImg,
          thumbnailDataUrl: thumbImg,
        }),
      });
      const data = await r.json();
      if (r.status === 402 && typeof openUpgradeModal === 'function') openUpgradeModal();
      if (!r.ok || !data.ok) {
        const msg = data.message || data.error || 'Could not solve this image.';
        wrap.innerHTML = `
          <div class="pa-error">
            <div class="pa-error-icon"></div>
            <h3>Couldn't read that one</h3>
            <p>${esc(msg)}</p>
            <div class="pa-error-actions">
              <button class="cta-secondary" onclick="openPhotoScanner()">Try again</button>
            </div>
          </div>
        `;
        return;
      }
      lastSolve = { id: data.id, parsed: data.parsed, created_at: data.created_at };
      el('paResultMeta').dataset.id = data.id;
      renderResult(data.parsed, { id: data.id, created_at: data.created_at, thumbnail_data: thumbImg });
      // Reward toast
      if (typeof window.showPointToast === 'function') {
        window.showPointToast(10, 'Snap & Solve', { icon: '' });
      }
      if (typeof window.checkForNewBadges === 'function') {
        setTimeout(window.checkForNewBadges, 600);
      }
    } catch (e) {
      wrap.innerHTML = `<div class="pa-error"><div class="pa-error-icon"></div><h3>Network error</h3><p>${esc(e.message)}</p><button class="cta-secondary" onclick="openPhotoScanner()">Try again</button></div>`;
    }
  }

  // Re-solve when the user edits the recognised problem.
  async function reSolve(problemText) {
    const wrap = el('paResultContent');
    wrap.innerHTML = `<div class="pa-solving"><div class="pa-solving-text"><div class="pa-spinner"></div><h2>Solving your edit…</h2></div></div>`;
    try {
      const r = await fetch('/api/photo-atrium/re-solve', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ problemText }),
      });
      const data = await r.json();
      if (r.status === 402 && typeof openUpgradeModal === 'function') openUpgradeModal();
      if (!r.ok || !data.ok) {
        wrap.innerHTML = `<div class="pa-error"><h3>Could not solve</h3><p>${esc(data.error || 'Unknown error')}</p></div>`;
        return;
      }
      lastSolve = { id: data.id, parsed: data.parsed, created_at: data.created_at };
      el('paResultMeta').dataset.id = data.id;
      renderResult(data.parsed, { id: data.id, created_at: data.created_at, thumbnail_data: null });
    } catch (e) {
      wrap.innerHTML = `<div class="pa-error"><h3>Network error</h3><p>${esc(e.message)}</p></div>`;
    }
  }

  // ---------- Rendering ----------

  function renderResult(parsed, item) {
    const wrap = el('paResultContent');
    if (!parsed) {
      wrap.innerHTML = '<div class="pa-error"><h3>Empty result</h3></div>';
      return;
    }
    _lastParsed = parsed;
    _lastItem = item;
    const hw = isHomeworkMode();
    const subj = parsed.subject || 'other';
    const dateText = item && item.created_at ? formatDate(item.created_at) : '';
    const thumbHtml = item && item.thumbnail_data
      ? `<img class="pa-result-thumb" src="${esc(item.thumbnail_data)}" alt="Scanned problem">` : '';

    // Homework Mode = progressive disclosure. Every step is hidden
    // behind a reveal button. Only Step 1's button starts enabled; each
    // reveal enables the next step's button. After the last step is
    // revealed, the final answer button is enabled. Non-homework mode
    // shows everything immediately.
    const methodsHtml = (parsed.methods || []).map((m, i) => {
      const steps = m.steps || [];
      const total = steps.length;
      return `
        <details class="pa-method" ${i === 0 ? 'open' : ''}>
          <summary>${esc(m.name || `Method ${i + 1}`)}</summary>
          <ol class="pa-steps">
            ${steps.map((s, si) => {
              const hasEq = String(s.eq || '').trim().length > 0;
              if (!hw || !hasEq) {
                // Visible step (homework mode off, or step has no eq).
                return `
                  <li class="pa-step">
                    <div class="pa-step-eq">${renderLatexBlock(s.eq)}</div>
                    <details class="pa-step-why">
                      <summary>Why this step?</summary>
                      <div class="pa-step-why-body">${esc(s.why)}</div>
                    </details>
                  </li>
                `;
              }
              // Homework mode: hidden behind a per-step reveal button.
              const isFirst = si === 0;
              const lockLabel = isFirst
                ? `Got an idea for Step 1? Tap to reveal`
                : `Step ${si + 1} (reveal Step ${si} first)`;
              return `
                <li class="pa-step pa-step-locked" data-step="${si}" data-total="${total}">
                  <button type="button" class="pa-reveal-btn pa-step-reveal" data-step-idx="${si}" ${isFirst ? '' : 'disabled'}>
                    ${lockLabel}
                  </button>
                  <div class="pa-step-content pa-hidden">
                    <div class="pa-step-eq">${renderLatexBlock(s.eq)}</div>
                    <details class="pa-step-why" open>
                      <summary>Why this step?</summary>
                      <div class="pa-step-why-body">${esc(s.why)}</div>
                    </details>
                  </div>
                </li>
              `;
            }).join('')}
          </ol>
        </details>
      `;
    }).join('');

    wrap.innerHTML = `
      <div class="pa-result-head">
        ${thumbHtml}
        <div class="pa-result-meta">
          <span class="pa-tag pa-tag-${esc(subj)}">${esc(subj)}</span>
          ${dateText ? `<span class="pa-result-date">${dateText}</span>` : ''}
        </div>
      </div>

      <section class="pa-problem-block">
        <div class="pa-block-label">Problem</div>
        <div class="pa-problem-eq">${renderLatexBlock(parsed.problem)}</div>
        <details class="pa-edit-wrap">
          <summary>Not quite right? Edit and re-solve</summary>
          <textarea class="pa-edit-input" rows="2" placeholder="Type the corrected LaTeX">${esc(parsed.problem)}</textarea>
          <button class="cta-secondary pa-edit-btn" type="button">Re-solve</button>
        </details>
      </section>

      ${(hw && parsed.hint) ? `
        <section class="pa-hint-block">
          <div class="pa-block-label">Hint</div>
          <div class="pa-hint-body">${esc(parsed.hint)}</div>
          <div class="pa-hint-foot">Give the problem a real attempt before tapping any step below. Working it out is what builds the skill.</div>
        </section>
      ` : ''}

      <section class="pa-answer-block${hw && parsed.answer ? ' pa-answer-hidden' : ''}">
        <div class="pa-block-label">Answer</div>
        ${(hw && parsed.answer && String(parsed.answer).trim())
          ? `<button type="button" class="pa-reveal-btn pa-reveal-answer" data-reveal="answer" disabled>Answer locked — reveal every step first</button>
             <div class="pa-answer-eq pa-hidden">${renderLatexBlock(parsed.answer)}</div>`
          : `<div class="pa-answer-eq">${renderLatexBlock(parsed.answer || '(no final answer)')}</div>`
        }
      </section>

      ${parsed.illustration ? `<section class="pa-illustration">${parsed.illustration}</section>` : ''}

      <section class="pa-steps-block">
        <div class="pa-block-label">Step-by-step</div>
        ${methodsHtml || '<div class="parent-empty">No steps were generated.</div>'}
      </section>

      ${parsed.note ? `<section class="pa-note"><strong>Note:</strong> ${esc(parsed.note)}</section>` : ''}

      <div class="pa-result-actions">
        <button class="cta-secondary" id="paAnotherBtn" type="button">Snap another</button>
        <button class="cta-link" id="paHistoryBtn" type="button">See history</button>
        <button class="pa-delete-btn" id="paDeleteBtn" type="button">Delete</button>
      </div>
    `;

    // Wire dynamic buttons.
    const editBtn = wrap.querySelector('.pa-edit-btn');
    if (editBtn) editBtn.addEventListener('click', () => {
      const ta = wrap.querySelector('.pa-edit-input');
      const txt = (ta && ta.value || '').trim();
      if (txt) reSolve(txt);
    });
    wrap.querySelector('#paAnotherBtn').addEventListener('click', openScanner);
    wrap.querySelector('#paHistoryBtn').addEventListener('click', openList);
    wrap.querySelector('#paDeleteBtn').addEventListener('click', deleteCurrentSolve);

    // Reveal click handlers live on document-level delegation (see
    // wireOnce) so they survive every renderResult() innerHTML swap.
    // What we do HERE is the one-time post-render bookkeeping:
    //   - If the model returned no per-step <eq> content at all,
    //     unlock the answer immediately so the student isn't stuck
    //     behind a button that no Step click can ever unlock.
    if (wrap.querySelectorAll('.pa-step-reveal').length === 0) {
      const ans = wrap.querySelector('.pa-reveal-answer');
      if (ans) {
        ans.disabled = false;
        ans.textContent = 'Tap to reveal the final answer.';
      }
    }

    if (typeof window.typesetMath === 'function') {
      try { window.typesetMath(wrap); } catch (_e) {}
    }
  }

  async function deleteCurrentSolve() {
    const id = el('paResultMeta').dataset.id;
    if (!id) return;
    if (!confirm('Delete this solve from your Snap & Solve history?')) return;
    try {
      const r = await fetch(`/api/photo-atrium/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      openList();
    } catch (e) {
      alert('Could not delete: ' + e.message);
    }
  }

  // ---------- LaTeX rendering helpers ----------
  // The site's MathJax is configured for \(...\) and \[...\] only
  // (dollar delimiters were converted away sitewide in an earlier
  // commit). Claude sometimes includes $...$ / $$...$$ inside <eq>
  // anyway, so we strip ALL delimiters first then re-wrap consistently
  // in our own. Escape HTML special chars at the end so legitimate
  // inequalities (x < 5) and align ampersands don't get parsed as
  // tags.
  function _stripLatexDelimiters(s) {
    let t = String(s == null ? '' : s).trim();
    // Strip a leading + trailing $$ block delimiter.
    if (/^\$\$[\s\S]*\$\$$/.test(t)) t = t.slice(2, -2).trim();
    // Or a leading + trailing single $.
    else if (/^\$[\s\S]*\$$/.test(t)) t = t.slice(1, -1).trim();
    // Or a backslash-bracket block.
    else if (/^\\\[[\s\S]*\\\]$/.test(t)) t = t.slice(2, -2).trim();
    // Or a backslash-paren inline.
    else if (/^\\\([\s\S]*\\\)$/.test(t)) t = t.slice(2, -2).trim();
    return t;
  }
  function renderLatexInline(latex) {
    const t = _stripLatexDelimiters(latex);
    if (!t) return '';
    return `\\(${esc(t)}\\)`;
  }
  function renderLatexBlock(latex) {
    const t = _stripLatexDelimiters(latex);
    if (!t) return '';
    return `\\[${esc(t)}\\]`;
  }

  function formatDate(iso) {
    try {
      const d = new Date(iso);
      return d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch (_e) { return ''; }
  }

  // ---------- Wiring ----------

  // Document-level reveal handlers. We listen on document because the
  // result page's innerHTML is replaced every time renderResult runs
  // (initial render + homework-toggle re-renders), and any per-button
  // listeners attached inside renderResult would only catch clicks
  // that landed before the next re-render. Delegating on document
  // means the click is matched against the CURRENT DOM each time.
  function _handleRevealClick(e) {
    const stepBtn = e.target.closest && e.target.closest('.pa-step-reveal');
    if (stepBtn) {
      if (stepBtn.disabled) return;
      e.preventDefault();
      e.stopPropagation();
      const li = stepBtn.closest('.pa-step');
      if (!li) return;
      const content = li.querySelector('.pa-step-content');
      if (!content) return;
      content.classList.remove('pa-hidden');
      stepBtn.classList.add('pa-hidden');
      li.classList.remove('pa-step-locked');
      if (typeof window.typesetMath === 'function') {
        try { window.typesetMath(content); } catch (_err) {}
      }
      // Unlock the next locked step OR (if this was the last in the
      // method) the answer button.
      const nextLi = li.nextElementSibling;
      if (nextLi && nextLi.classList.contains('pa-step-locked')) {
        const nextBtn = nextLi.querySelector('.pa-step-reveal');
        if (nextBtn) {
          const nextIdx = parseInt(nextLi.dataset.step, 10);
          nextBtn.disabled = false;
          nextBtn.textContent = `Ready for Step ${nextIdx + 1}? Tap to reveal`;
        }
      } else {
        const ans = document.querySelector('.pa-reveal-answer');
        if (ans) {
          ans.disabled = false;
          ans.textContent = 'You worked through every step. Tap to reveal the final answer.';
        }
      }
      return;
    }
    const ansBtn = e.target.closest && e.target.closest('.pa-reveal-answer');
    if (ansBtn) {
      if (ansBtn.disabled) return;
      e.preventDefault();
      e.stopPropagation();
      const block = ansBtn.closest('.pa-answer-block');
      if (!block) return;
      const eq = block.querySelector('.pa-answer-eq');
      if (eq) {
        eq.classList.remove('pa-hidden');
        if (typeof window.typesetMath === 'function') {
          try { window.typesetMath(eq); } catch (_err) {}
        }
      }
      ansBtn.classList.add('pa-hidden');
    }
  }

  function wireOnce() {
    if (wireOnce._done) return;
    wireOnce._done = true;

    // Document-level reveal click delegation. Wired ONCE so we don't
    // double-fire on subsequent renderResult calls.
    document.addEventListener('click', _handleRevealClick);

    // FAB
    const fab = el('photoAtriumFab');
    if (fab) fab.addEventListener('click', handleFabClick);

    // Homework Mode toggles (one per page, kept in sync via storage).
    document.querySelectorAll('.pa-hw-checkbox').forEach(c => {
      c.addEventListener('change', () => setHomeworkMode(c.checked));
    });
    syncHomeworkToggles();

    // Desktop "best on phone" confirmation
    const dCancel = el('paDesktopCancel');
    const dContinue = el('paDesktopContinue');
    const dUpload = el('paDesktopUpload');
    const dFile = el('paDesktopFileInput');
    if (dCancel) dCancel.addEventListener('click', hideDesktopWarn);
    if (dContinue) dContinue.addEventListener('click', openScanner);
    // "Upload an image" opens the OS file picker without going through
    // the camera-first scanner page. Saves desktop users a step.
    if (dUpload && dFile) {
      dUpload.addEventListener('click', () => dFile.click());
      dFile.addEventListener('change', async (e) => {
        const f = e.target.files && e.target.files[0];
        e.target.value = '';
        if (!f) return;
        hideDesktopWarn();
        try {
          const data = await readFileAsDataURL(f);
          await doSolve(data);
        } catch (err) {
          alert('Could not read that image: ' + (err && err.message || err));
        }
      });
    }
    // Click on the dim backdrop also dismisses.
    const dOverlay = el('paDesktopWarn');
    if (dOverlay) dOverlay.addEventListener('click', (e) => {
      if (e.target === dOverlay) hideDesktopWarn();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && dOverlay && !dOverlay.classList.contains('hidden')) {
        hideDesktopWarn();
      }
    });

    // Scanner controls
    const shutter = el('paShutterBtn');
    if (shutter) shutter.addEventListener('click', async () => {
      const data = captureFromVideo();
      if (!data) return;
      await doSolve(data);
    });
    const filePicker = el('paFileInput');
    if (filePicker) filePicker.addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const data = await readFileAsDataURL(f);
      e.target.value = '';
      await doSolve(data);
    });
    const closeBtn = el('paScannerClose');
    if (closeBtn) closeBtn.addEventListener('click', closeScanner);

    // Result page back / scan-another wiring
    const backBtn = el('paResultBack');
    if (backBtn) backBtn.addEventListener('click', openList);

    // List page back + scan button
    const listBack = el('paListBack');
    if (listBack) listBack.addEventListener('click', () => {
      hide(el('photoAtriumListPage'));
      if (typeof window.goHome === 'function') window.goHome();
    });
    const listScan = el('paListScanBtn');
    if (listScan) listScan.addEventListener('click', openScanner);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireOnce);
  } else {
    wireOnce();
  }

  window.openPhotoScanner = openScanner;
  window.openPhotoAtriumList = openList;
  window.openPhotoAtriumResult = openResult;
})();
