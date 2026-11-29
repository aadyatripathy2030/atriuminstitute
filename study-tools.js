// Study tools page (#studyToolsPage, route /study-tools).
// The nav "Study Tools" dropdown keeps only the main tools; its last item,
// "All study tools", opens this page with every tool on it.
// - Cards with a real id (e.g. #calculatorNavBtn) are the tools' own buttons;
//   each tool script binds to that id, so nothing else needed changing.
// - Cards with data-tool="<id>" stand in for a tool still in the dropdown and
//   just click that button.
(function () {
  function el(id) { return document.getElementById(id); }

  function openStudyTools() {
    if (typeof window.hideAllTopLevel === 'function') window.hideAllTopLevel();
    var page = el('studyToolsPage');
    if (!page) return;
    page.classList.remove('hidden');
    window.scrollTo(0, 0);
  }
  window.openStudyTools = openStudyTools;

  function init() {
    var more = el('allToolsNavBtn');
    if (more) more.addEventListener('click', openStudyTools);
    var back = el('stBack');
    if (back) back.addEventListener('click', function () {
      if (typeof window.goHome === 'function') window.goHome();
    });
    var page = el('studyToolsPage');
    if (!page) return;
    page.addEventListener('click', function (e) {
      var card = e.target.closest('[data-tool]');
      if (!card) return;
      var target = el(card.getAttribute('data-tool'));
      if (target) target.click();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
