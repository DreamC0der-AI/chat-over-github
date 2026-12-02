// The front page (/) also receives things meant for the app, which lives at /app/. Send them on
// before the page draws:
// - GitHub's sign-in answer (?code=… or ?error=…): the GitHub App's callback URL is the site's
//   address, so the sign-in comes back here. The app finishes it (redirect_uri stays "/").
// - links to the app from before it moved (#/c/…, #/settings, #/help), and notifications that
//   an older service worker opens at "/#/c/…"
// - the installed app: phones keep the start address from when the app was added ("/").
// A plain script (not bundled) loaded in <head>, because the Content-Security-Policy allows no
// inline scripts.
(function () {
  try {
    var l = location;
    var q = new URLSearchParams(l.search);
    var installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    if (q.has('code') || q.has('error') || l.hash.indexOf('#/') === 0 || installed) l.replace('/app/' + l.search + l.hash);
  } catch (e) {}
})();

// The front page has one look: light, whatever theme the app uses (theme-init.js ran first).
try {
  document.documentElement.dataset.theme = 'light';
  var tc = document.querySelector('meta[name="theme-color"]');
  if (tc) tc.setAttribute('content', '#ffffff');
} catch (e) {}
