/**
 * init.js
 * App initialisation — runs after all other scripts are loaded.
 */

// ── Service worker registration (Phase 8, task 8.1) ───────────────────────────
if ('serviceWorker' in navigator) {
  // When a newer service worker takes over an already-open page, reload once so the page
  // shows the new version. Not on the first visit, when there was no worker before.
  const hadServiceWorker = Boolean(navigator.serviceWorker.controller);
  let reloadingForUpdate = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadServiceWorker || reloadingForUpdate) return;
    reloadingForUpdate = true;
    window.location.reload();
  });

  navigator.serviceWorker
    .register('/sw.js')
    .then((registration) => {
      console.log('Service worker registered:', registration.scope);
      // Check for a newer sw.js on every load instead of waiting for the browser's own check.
      registration.update().catch(() => {});
    })
    .catch((error) => {
      console.error('Service worker registration failed:', error);
    });
}

// ── Existing initialisation ───────────────────────────────────────────────────
renderProviderSchedule();
setLoginRole('patient');
const landingSection = location.hash.slice(1);
if (['home', 'about', 'features', 'community', 'contact', 'help'].includes(landingSection)) {
  showLandingPage(landingSection);
}
