// Dark mode: follow the OS until the button is used, then remember the choice.
// Loaded in <head>, so the class is set before the page is painted.
(function () {
  var root = document.documentElement;
  var saved = null;
  try { saved = localStorage.getItem('ai-board-theme'); } catch (e) {}
  var dark = saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  root.classList.toggle('dark', dark);
  document.addEventListener('click', function (event) {
    if (!event.target.closest('[data-theme-toggle]')) return;
    var next = !root.classList.contains('dark');
    root.classList.toggle('dark', next);
    try { localStorage.setItem('ai-board-theme', next ? 'dark' : 'light'); } catch (e) {}
  });
})();
