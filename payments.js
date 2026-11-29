// Stripe-side frontend glue: pricing toggle, upgrade modal, checkout / portal calls.
// Talks to /api/stripe/* on our own server (which talks to Stripe).

(function () {
  const PRICES = {
    monthly: { label: '$30', sub: '/month',
               trial: 'Billed monthly · cancel anytime · 14-day free trial',
               fine:  'After trial: $30/month. Cancel anytime.' },
    yearly:  { label: '$199.99', sub: '/year',
               trial: 'Just $16.67/month, billed annually · save 44% · cancel anytime · 14-day free trial',
               fine:  'After trial: $199.99/year — that\'s $16.67/month. Cancel anytime.' },
  };

  // Summer promo copy, shown in place of the live prices while the paywall
  // kill switch is off. The list price is struck through rather than hidden so
  // the promo reads as a discount instead of as "this was always free".
  const SUMMER = {
    monthly: { trial: 'Free for now · no card required',
               fine:  'Free for now. Later: $30/month or $199.99/year.' },
    yearly:  { trial: 'Free for now · no card required',
               fine:  'Free for now. Later: $199.99/year (≈$16.67/mo).' },
  };

  let selectedPlanCard = 'monthly';
  let selectedPlanModal = 'monthly';
  let summerMode = false;

  function el(id) { return document.getElementById(id); }
  // The Pro card appears twice (home page and /pricing); its parts are
  // marked data-pro="amount|trial|fine|badge|cta".
  function pro(part) { return document.querySelectorAll('[data-pro="' + part + '"]'); }
  const PENDING_KEY = 'atrium_pending_checkout';

  // ---- Pricing card toggle ----
  function syncPricingCard() {
    const p = PRICES[selectedPlanCard];
    pro('amount').forEach(n => {
      n.innerHTML = summerMode
        ? `<s class="price-was">${p.label}<span>${p.sub}</span></s> <em class="price-now">Free</em>`
        : `${p.label}<span>${p.sub}</span>`;
    });
    pro('trial').forEach(n => { n.textContent = (summerMode ? SUMMER : PRICES)[selectedPlanCard].trial; });
    if (summerMode) pro('fine').forEach(n => { n.textContent = SUMMER[selectedPlanCard].fine; });
    document.querySelectorAll('.pricing-toggle-btn[data-plan]').forEach(b => {
      const active = b.dataset.plan === selectedPlanCard;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  // ---- Upgrade modal ----
  function openUpgradeModal(initialPlan) {
    if (initialPlan === 'monthly' || initialPlan === 'yearly') selectedPlanModal = initialPlan;
    syncUpgradeModal();
    const ov = el('upgradeOverlay');
    if (ov) ov.classList.remove('hidden');
  }
  function closeUpgradeModal() {
    const ov = el('upgradeOverlay');
    if (ov) ov.classList.add('hidden');
  }
  function syncUpgradeModal() {
    const amount = el('upgradeAmount');
    const fine = el('upgradeFine');
    const p = PRICES[selectedPlanModal];
    if (amount) amount.innerHTML = summerMode
      ? `<s class="price-was">${p.label}<span>${p.sub}</span></s> <em class="price-now">Free</em>`
      : `${p.label}<span>${p.sub}</span>`;
    if (fine) fine.textContent = (summerMode ? SUMMER : PRICES)[selectedPlanModal].fine;
    document.querySelectorAll('.pricing-toggle-btn[data-plan-modal]').forEach(b => {
      const active = b.dataset.planModal === selectedPlanModal;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  // Expose for inline onclick on buttons.
  window.openUpgradeModal = openUpgradeModal;
  window.closeUpgradeModal = closeUpgradeModal;

  // ---- Subscription flow ----
  // Every "Start your free month" / "Start free trial" button lands here.
  // Signed out: remember the plan, sign up or in, and auth.js calls
  // resumePendingCheckout() afterwards to carry on to Stripe.
  // Already subscribed: open Billing instead of a second checkout.
  async function startCheckout(plan) {
    if (summerMode) { if (typeof openAuth === 'function') openAuth('signup'); return; }
    const user = typeof getCurrentUser === 'function' ? getCurrentUser() : null;
    if (!user) {
      try { sessionStorage.setItem(PENDING_KEY, plan === 'yearly' ? 'yearly' : 'monthly'); } catch (_) { /* no storage: they click again after signing in */ }
      if (typeof openAuth === 'function') openAuth('signup');
      return;
    }
    if (user.subscription_status === 'active' || user.subscription_status === 'trialing') {
      openBillingPortal();
      return;
    }
    await goToCheckout(plan);
  }

  // Returns true once the browser is on its way to Stripe.
  async function goToCheckout(plan) {
    pro('cta').forEach(b => { b.disabled = true; });
    const sub = el('upgradeSubscribeBtn'); if (sub) sub.disabled = true;
    try {
      const res = await fetch('/api/stripe/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ plan }),
      });
      const data = await res.json();
      if (res.status === 409 && data.code === 'already_pro') { openBillingPortal(); return true; }
      if (!res.ok || !data.url) throw new Error(data.error || 'Could not start checkout');
      window.location.href = data.url;
      return true;
    } catch (e) {
      alert(e.message || 'Could not start checkout');
      return false;
    } finally {
      pro('cta').forEach(b => { b.disabled = false; });
      if (sub) sub.disabled = false;
    }
  }

  // Called by auth.js right after sign-in. Students under 13 have already
  // passed the parent-consent gate by this point.
  window.resumePendingCheckout = async function (user) {
    let plan = null;
    try { plan = sessionStorage.getItem(PENDING_KEY); } catch (_) { /* ignore */ }
    if (!plan || !user) return false;
    if (user.role === 'student' && user.age == null) return false; // age screen first; keep the plan for later
    try { sessionStorage.removeItem(PENDING_KEY); } catch (_) { /* ignore */ }
    if (user.role !== 'student' || summerMode) return false;
    if (user.subscription_status === 'active' || user.subscription_status === 'trialing') return false;
    return goToCheckout(plan);
  };

  async function openBillingPortal() {
    try {
      const res = await fetch('/api/stripe/portal', {
        method: 'POST',
        credentials: 'same-origin',
      });
      const data = await res.json();
      if (!res.ok || !data.url) throw new Error(data.error || 'Could not open billing portal');
      window.location.href = data.url;
    } catch (e) {
      alert(e.message || 'Could not open billing portal');
    }
  }

  // Wire up the buttons defined in index.html (onclick="startProCheckout()" etc.)
  window.startProCheckout = () => startCheckout(selectedPlanCard);
  window.openBillingPortal = openBillingPortal;

  // Returning from Stripe Checkout — refresh /me so subscription_status shows up.
  function handleReturnFromStripe() {
    const params = new URLSearchParams(window.location.search);
    if (params.get('upgrade') === 'success') {
      // Strip query params from URL for cleanliness
      history.replaceState(null, '', window.location.pathname);
      // Stripe's webhook can land a moment after the redirect, so check /me
      // a few times until the subscription shows up, then push the fresh user
      // into auth.js so Pro features and the Billing menu item unlock.
      const t = document.createElement('div');
      t.className = 'welcome-toast show';
      t.innerHTML = '<strong>Welcome to Atrium Pro!</strong> Max and the AI features are unlocked.';
      document.body.appendChild(t);
      setTimeout(() => t.remove(), 5000);
      let tries = 0;
      const poll = () => {
        tries++;
        fetch('/api/auth/me', { credentials: 'same-origin' })
          .then(r => r.ok ? r.json() : null)
          .then(d => {
            const u = d && d.user;
            if (u && typeof window.setCurrentUser === 'function') window.setCurrentUser(u);
            if (!(u && u.is_pro) && tries < 8) setTimeout(poll, 1500);
          }).catch(() => { if (tries < 8) setTimeout(poll, 1500); });
      };
      poll();
    } else if (params.get('upgrade') === 'cancelled') {
      history.replaceState(null, '', window.location.pathname);
    } else if (params.get('from') === 'portal') {
      history.replaceState(null, '', window.location.pathname);
    }
  }

  // When the paywall kill switch is off (PAYWALL_DISABLED=1 on the host) the
  // pricing section stays visible but switches to the summer promo: list price
  // struck through, "Free" beside it. Checkout would 503 in this state, so the
  // Pro CTA points at signup instead. Fail-open: if /api/config doesn't
  // respond, leave the existing UI alone.
  async function applyPaywallVisibility() {
    try {
      const r = await fetch('/api/config', { credentials: 'same-origin' });
      const cfg = await r.json();
      if (cfg && cfg.paywall_active === true && cfg.trial_days >= 30) applyLaunchOffer();
      if (cfg && cfg.paywall_active === false) {
        summerMode = true;
        document.querySelectorAll('.landing-pricing').forEach(n => n.classList.add('is-summer'));
        document.querySelectorAll('.pricing-usage').forEach(n => { n.hidden = true; });

        pro('badge').forEach(b => { b.textContent = 'Pro · free for now'; });

        const sub = document.querySelector('.landing-pricing .landing-section-sub');
        if (sub) sub.textContent = 'Pro is free for every student right now. No card, no trial to cancel.';

        pro('cta').forEach(b => { b.textContent = 'Get Pro free →'; });

        syncPricingCard();
        // Override requirePro so any feature-gate caller just passes through.
        window.requirePro = function () { return true; };
        // Make sure the upgrade modal can never pop.
        window.openUpgradeModal = function () { /* paywall disabled */ };
      }
    } catch (_) { /* leave UI as-is */ }
  }

  // Launch offer: until New Year's, Pro starts with a free month instead of
  // the 14-day trial (the server decides the real trial length at checkout).
  function applyLaunchOffer() {
    PRICES.monthly.trial = 'Billed monthly · cancel anytime · first month free until Dec 31';
    PRICES.yearly.trial = 'Just $16.67/month, billed annually · save 44% · first month free until Dec 31';
    PRICES.monthly.fine = 'After your free month: $30/month. Cancel anytime.';
    PRICES.yearly.fine = 'After your free month: $199.99/year (≈$16.67/mo). Cancel anytime.';
    pro('badge').forEach(b => { b.textContent = 'Pro · first month free'; });
    const sub = el('upgradeSub');
    if (sub) sub.textContent = 'Max the AI tutor and the other AI features are part of Pro. Start before Dec 31 and your first month is free.';
    pro('cta').forEach(b => { b.textContent = 'Start your free month →'; });
    const up = el('upgradeSubscribeBtn'); if (up) up.textContent = 'Start your free month →';
    pro('fine').forEach(n => { n.textContent = 'Card required. First month free for anyone who starts before Dec 31, then $30/month or $199.99/year, plus tax where it applies. Cancel before the free month ends and you pay nothing.'; });
    syncPricingCard();
    syncUpgradeModal();
  }

  // Copy the home page's pricing cards onto /pricing (ids dropped, scroll
  // animation hooks dropped so the copy is visible at once).
  function buildPricingPage() {
    const src = document.querySelector('#landing .pricing-grid');
    const mount = el('pricingPageMount');
    if (!src || !mount || mount.firstChild) return;
    const copy = src.cloneNode(true);
    [copy].concat(Array.from(copy.querySelectorAll('*'))).forEach(n => {
      n.removeAttribute('id');
      n.removeAttribute('data-stagger');
      n.removeAttribute('data-anim');
      n.removeAttribute('data-step');
      n.classList.remove('reveal');
      if (n.style) { n.style.removeProperty('--i'); n.style.removeProperty('--step'); }
    });
    mount.appendChild(copy);
  }

  function init() {
    buildPricingPage();
    applyPaywallVisibility();
    syncPricingCard();
    syncUpgradeModal();

    // Pricing-card toggles and Pro buttons, on both copies of the card.
    document.addEventListener('click', (e) => {
      const t = e.target.closest('.pricing-toggle-btn[data-plan], [data-pro="cta"]');
      if (!t) return;
      if (t.matches('[data-pro="cta"]')) { startCheckout(selectedPlanCard); return; }
      selectedPlanCard = t.dataset.plan === 'yearly' ? 'yearly' : 'monthly';
      syncPricingCard();
    });
    const back = el('pricingPageBack');
    if (back) back.addEventListener('click', () => { if (typeof window.goHome === 'function') window.goHome(); });

    // Upgrade-modal toggle clicks
    document.querySelectorAll('.pricing-toggle-btn[data-plan-modal]').forEach(b => {
      b.addEventListener('click', () => {
        selectedPlanModal = b.dataset.planModal === 'yearly' ? 'yearly' : 'monthly';
        syncUpgradeModal();
      });
    });

    const closeBtn = el('upgradeClose');
    if (closeBtn) closeBtn.addEventListener('click', closeUpgradeModal);
    const subBtn = el('upgradeSubscribeBtn');
    if (subBtn) subBtn.addEventListener('click', () => startCheckout(selectedPlanModal));

    // Click outside the card closes the modal.
    const ov = el('upgradeOverlay');
    if (ov) ov.addEventListener('click', (e) => {
      if (e.target === ov) closeUpgradeModal();
    });

    // ---- Email-us modal (footer button) ----
    const emailOpen = el('footerEmailBtn');
    const emailOv = el('emailOverlay');
    const emailClose = el('emailClose');
    const emailCopy = el('emailCopyBtn');
    const emailHint = el('emailCopyHint');
    if (emailOpen && emailOv) {
      emailOpen.addEventListener('click', (e) => {
        e.preventDefault();
        emailOv.classList.remove('hidden');
      });
    }
    if (emailClose && emailOv) {
      emailClose.addEventListener('click', () => emailOv.classList.add('hidden'));
    }
    if (emailOv) {
      emailOv.addEventListener('click', (e) => { if (e.target === emailOv) emailOv.classList.add('hidden'); });
    }
    if (emailCopy && emailHint) {
      emailCopy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText('hello@atriuminstitute.ai');
          emailHint.classList.remove('hidden');
          setTimeout(() => emailHint.classList.add('hidden'), 1500);
        } catch (_) {
          alert('hello@atriuminstitute.ai');
        }
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && emailOv && !emailOv.classList.contains('hidden')) {
        emailOv.classList.add('hidden');
      }
    });

    const pricingNav = el('pricingNavBtn');
    if (pricingNav) pricingNav.addEventListener('click', () => window.showPricing());

    handleReturnFromStripe();
  }

  // The Pricing page (/pricing, and "Pricing" in the My Details menu).
  window.showPricing = function () {
    if (typeof window.hideAllTopLevel === 'function') window.hideAllTopLevel();
    buildPricingPage();
    const page = el('pricingPage');
    if (page) page.classList.remove('hidden');
    window.scrollTo(0, 0);
    return true;
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

// Helper any other code can call when a Pro-gated feature is clicked.
window.requirePro = function () {
  const user = (typeof getCurrentUser === 'function') ? getCurrentUser() : null;
  if (user && user.is_pro) return true;
  if (typeof openUpgradeModal === 'function') openUpgradeModal();
  return false;
};
