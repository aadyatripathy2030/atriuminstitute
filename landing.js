// Marketing home page behaviour (index.html #landing).
// - Chat demos: play once when scrolled into view (about 4-5 s), then stop
//   and show Replay. Under reduced motion, or with no JS, the full
//   conversation is simply shown as static text.
// - Subject tabs (WAI-ARIA tabs pattern, arrow keys + Home/End).
// - Sample daily problem and flashcard flip.
// - "I'm a parent" link scrolls to #parents without changing the SPA route.
// Self-contained: a failure here never affects the rest of the app.
(function () {
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  // ---------- Chat demos ----------
  // Every message keeps its place in the layout (visibility, not display),
  // so the card is its final size from the first paint and nothing jumps.
  var animOn = document.documentElement.classList.contains('lp-anim');
  function setupChat(fig) {
    var body = fig.querySelector('.lp-chat-body');
    var replay = fig.querySelector('[data-lp-replay]');
    if (!body) return;
    var msgs = $$('.lp-msg', body);
    var timers = [];
    var played = false;
    function at(ms, fn) { timers.push(setTimeout(fn, ms)); }
    function finish() {
      timers.forEach(clearTimeout); timers = [];
      msgs.forEach(function (m) { m.classList.remove('lp-typing-now'); m.classList.add('lp-shown'); });
      body.classList.add('lp-done');
      if (replay) replay.hidden = !played;
    }
    function reveal(m) {
      m.classList.remove('lp-typing-now'); m.classList.add('lp-shown');
      if (m.animate) m.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: 'cubic-bezier(.2,.8,.2,1)' });
      $$('.lp-mark', m).forEach(function (mk) { mk.classList.remove('lp-draw'); void mk.offsetWidth; mk.classList.add('lp-draw'); });
    }
    function play() {
      timers.forEach(clearTimeout); timers = [];
      played = true;
      if (replay) replay.hidden = true;
      body.classList.remove('lp-done');
      msgs.forEach(function (m) { m.classList.remove('lp-shown', 'lp-typing-now'); });
      var t = 300;
      msgs.forEach(function (m) {
        if (m.classList.contains('lp-max')) {
          at(t, function () { m.classList.add('lp-typing-now'); });
          t += 600;
        }
        at(t, function () { reveal(m); });
        t += 450;
      });
      at(t, finish);
    }
    if (replay) replay.addEventListener('click', play);
    if (!animOn || reduce || !('IntersectionObserver' in window)) { finish(); return; }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting && !played) { io.disconnect(); play(); }
      });
    }, { threshold: 0.45 });
    io.observe(fig);
  }

  // ---------- Tabs ----------
  function setupTabs(list) {
    var tabs = $$('[role="tab"]', list);
    function select(tab, focus) {
      tabs.forEach(function (t) {
        var on = t === tab;
        t.setAttribute('aria-selected', on ? 'true' : 'false');
        t.tabIndex = on ? 0 : -1;
        var p = document.getElementById(t.getAttribute('aria-controls'));
        if (p) {
          p.hidden = !on;
          if (on && !reduce) { p.classList.remove('lp-fade'); void p.offsetWidth; p.classList.add('lp-fade'); }
        }
      });
      if (focus) tab.focus();
    }
    tabs.forEach(function (t, i) {
      t.addEventListener('click', function () { select(t); });
      t.addEventListener('keydown', function (e) {
        var n = null;
        if (e.key === 'ArrowRight') n = tabs[(i + 1) % tabs.length];
        else if (e.key === 'ArrowLeft') n = tabs[(i - 1 + tabs.length) % tabs.length];
        else if (e.key === 'Home') n = tabs[0];
        else if (e.key === 'End') n = tabs[tabs.length - 1];
        if (n) { e.preventDefault(); select(n, true); }
      });
    });
  }

  // ---------- Sample problem ----------
  function setupPod() {
    var btns = $$('[data-lp-pod]');
    var fb = document.getElementById('lpPodFeedback');
    if (!btns.length || !fb) return;
    btns.forEach(function (b) {
      b.addEventListener('click', function () {
        btns.forEach(function (x) { x.classList.remove('is-right', 'is-wrong'); x.removeAttribute('aria-pressed'); });
        var right = b.getAttribute('data-lp-pod') === '1';
        b.classList.add(right ? 'is-right' : 'is-wrong');
        b.setAttribute('aria-pressed', 'true');
        if (right) {
          fb.textContent = 'Correct. 25% of $60 is $15, and $60 minus $15 is $45.';
        } else {
          btns.forEach(function (x) { if (x.getAttribute('data-lp-pod') === '1') x.classList.add('is-right'); });
          fb.textContent = b.textContent === '$15'
            ? 'Not quite. $15 is the discount, not the price. Take it off: $60 minus $15 is $45.'
            : 'Not quite. The answer is $45: 25% of $60 is $15, and $60 minus $15 is $45.';
        }
      });
    });
  }

  // ---------- Flashcard ----------
  function setupFlip() {
    $$('[data-lp-flip]').forEach(function (b) {
      b.addEventListener('click', function () {
        b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
      });
    });
  }

  // ---------- In-page jump (keeps the SPA route at /) ----------
  function setupJumps() {
    $$('[data-lp-jump]').forEach(function (a) {
      a.addEventListener('click', function (e) {
        var t = document.getElementById(a.getAttribute('data-lp-jump'));
        if (!t) return;
        e.preventDefault();
        t.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
        try { t.focus({ preventScroll: true }); } catch (_) { t.focus(); }
      });
    });
  }

  function start() {
    window.__lpReady = true;
    try {
      $$('[data-lp-chat], [data-lp-review]').forEach(setupChat);
      $$('.lp-tabs[role="tablist"]').forEach(setupTabs);
      setupPod(); setupFlip(); setupJumps();
    } catch (e) { if (window.console) console.warn('landing.js', e); }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
