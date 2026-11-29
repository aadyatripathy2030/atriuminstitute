// Scroll animations for the home page (#landing).
//
// Lazy by design: nothing animates until it scrolls into view. One
// IntersectionObserver watches every animated element; the first time an
// element is about 15% on screen it gets `.is-visible` (CSS plays the
// entrance) and is never watched again. Nothing runs on a timer, so
// sections far down the page are still waiting when you reach them.
//
// Markup hooks:
//   class="reveal"           fade + rise (the default entrance)
//   data-anim="left|right|scale|up|fade"   entrance for one element
//   data-stagger="<anim>"    the element's children enter one after another
//   data-step="ms"           gap between staggered children (default 80)
//   data-count="n"           inside an animated element: counts up 0 -> n
//
// Fail-safe: the hidden starting states apply only when this script adds
// `.js-reveal` to <html>. With no JS, no IntersectionObserver, or
// prefers-reduced-motion, everything simply renders in place. Anything you
// jump past (an anchor link, a fast scroll, a restored scroll position) is
// shown at once, finished, instead of animating behind you.
(function () {
  var root = document.documentElement;
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce || !('IntersectionObserver' in window)) return;

  root.classList.add('js-reveal');
  var SELECTOR = '.reveal, [data-anim], [data-stagger]';
  var MAX_STAGGER = 14; // later children share the last delay so long lists don't drag

  function prepStagger(el) {
    var step = parseInt(el.getAttribute('data-step'), 10) || 80;
    var kids = el.children;
    for (var i = 0; i < kids.length; i++) {
      kids[i].style.setProperty('--i', Math.min(i, MAX_STAGGER));
      kids[i].style.setProperty('--step', step + 'ms');
    }
  }

  function countUp(el) {
    var target = parseFloat(el.getAttribute('data-count'));
    if (!isFinite(target)) return;
    var suffix = el.getAttribute('data-suffix') || '';
    var dur = 900, delay = 200, t0 = null;
    el.textContent = '0' + suffix;
    function frame(ts) {
      if (t0 === null) t0 = ts + delay;
      var p = Math.min(1, Math.max(0, (ts - t0) / dur));
      var eased = 1 - Math.pow(1 - p, 3);
      el.textContent = Math.round(target * eased) + suffix;
      if (p < 1) requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }

  function show(el, instant) {
    if (el.classList.contains('is-visible')) return;
    if (instant) {
      el.classList.add('no-anim');
      el.classList.add('is-visible');
      // Let the finished state paint without a transition, then allow motion
      // again (hover effects, tab switches) on later interactions.
      requestAnimationFrame(function () { requestAnimationFrame(function () { el.classList.remove('no-anim'); }); });
      return;
    }
    el.classList.add('is-visible');
    var counters = el.querySelectorAll('[data-count]');
    for (var i = 0; i < counters.length; i++) countUp(counters[i]);
  }

  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      var el = e.target;
      // "In view" = 15% of it on screen, or a solid 160px of a tall block.
      if (e.isIntersecting && (e.intersectionRatio >= 0.15 || e.intersectionRect.height >= 160)) {
        show(el, false);
        io.unobserve(el);
      } else if (e.boundingClientRect.bottom < 0 && e.rootBounds) {
        // Already scrolled past it without it ever counting as "in view".
        show(el, true);
        io.unobserve(el);
      }
    });
  }, { root: null, rootMargin: '0px 0px -10% 0px', threshold: [0, 0.05, 0.1, 0.15, 0.2, 0.3, 0.5] });

  function observeAll() {
    var els = document.querySelectorAll(SELECTOR);
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.__revealWatched || el.classList.contains('is-visible')) continue;
      el.__revealWatched = true;
      if (el.hasAttribute('data-stagger')) prepStagger(el);
      io.observe(el);
    }
  }

  // Exposed for landing.js: replay a staggered list (subject tab switch).
  window.atriumReplayStagger = function (el) {
    if (!el) return;
    prepStagger(el);
    el.classList.remove('is-visible', 'no-anim');
    void el.offsetWidth; // commit the hidden state so the entrance plays again
    el.classList.add('is-visible');
  };

  // Printing shows everything.
  window.addEventListener('beforeprint', function () {
    var els = document.querySelectorAll(SELECTOR);
    for (var i = 0; i < els.length; i++) show(els[i], true);
  });

  function start() {
    observeAll();
    // #landing starts display:none for some visits; once it's shown, the
    // observer sees the real positions automatically. Watch for markup added
    // later, too.
    var landing = document.getElementById('landing');
    if (landing && 'MutationObserver' in window) {
      new MutationObserver(observeAll).observe(landing, { attributes: true, attributeFilter: ['class'] });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
