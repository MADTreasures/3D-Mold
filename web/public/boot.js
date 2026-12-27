// Classic script without modern syntax: it still runs where the app itself cannot start
// (outdated Android System WebView) and then says what to do instead of leaving a blank screen.
(function () {
  var shown = false;
  function show() {
    if (shown || window.__moldReady) return;
    shown = true;
    var de = /^de/i.test(navigator.language || '');
    var box = document.createElement('div');
    box.id = 'boot-note';
    box.setAttribute('role', 'alert');
    box.style.cssText = 'position:fixed;left:16px;right:16px;top:30%;z-index:99;padding:18px;border-radius:14px;background:#1b212a;color:#e8edf2;font:16px/1.45 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.5)';
    var h = document.createElement('b');
    h.textContent = de ? '3D-Mold kann nicht starten' : '3D-Mold cannot start';
    var p = document.createElement('p');
    p.style.margin = '8px 0 0';
    p.textContent = de
      ? 'Die Systemkomponente „Android System WebView“ ist zu alt oder deaktiviert. Bitte im Play Store „Android System WebView“ und „Chrome“ aktualisieren und die App neu öffnen.'
      : 'The system component "Android System WebView" is outdated or disabled. Please update "Android System WebView" and "Chrome" in the Play Store and open the app again.';
    box.appendChild(h); box.appendChild(p);
    document.body.appendChild(box);
  }
  window.__bootFailed = show;
  window.addEventListener('error', function () { if (!window.__moldReady) setTimeout(show, 300); }, true);
  window.addEventListener('unhandledrejection', function () { if (!window.__moldReady) setTimeout(show, 300); });
  setTimeout(show, 12000);
})();
