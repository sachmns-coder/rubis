/*
 * Rubis 3DS — isolation cross-origin pour GitHub Pages
 * ----------------------------------------------------
 * Le vrai cœur d'émulation aura besoin des threads WebAssembly (SharedArrayBuffer).
 * Chrome ne les active que si la page est « cross-origin isolated », ce qui demande
 * deux en-têtes HTTP (COOP et COEP). GitHub Pages ne permet pas d'en ajouter :
 * ce service worker les ajoute donc lui-même à chaque réponse.
 *
 * Fonctionnement : au premier chargement, la page enregistre ce fichier comme
 * service worker puis se recharge une fois. Ensuite, window.crossOriginIsolated vaut true.
 * Dans un cadre qui refuse les service workers (aperçu Claude), rien ne se passe.
 */
if (typeof window === 'undefined') {
  /* ----- côté service worker ----- */
  self.addEventListener('install', () => self.skipWaiting());
  self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
  self.addEventListener('fetch', e => {
    const req = e.request;
    if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
    e.respondWith(fetch(req).then(res => {
      if (res.status === 0) return res; // réponse opaque : on ne peut pas la modifier
      const h = new Headers(res.headers);
      h.set('Cross-Origin-Opener-Policy', 'same-origin');
      h.set('Cross-Origin-Embedder-Policy', 'credentialless'); // laisse passer Google Fonts sans en-tête CORP
      h.set('Cross-Origin-Resource-Policy', 'cross-origin');
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    }));
  });
} else {
  /* ----- côté page ----- */
  (() => {
    const KEY = 'rubis.coiReload';
    if (window.crossOriginIsolated) { try { sessionStorage.removeItem(KEY); } catch (_) { } return; }
    if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
    // Dans un cadre (aperçu Claude), l'isolation est impossible : on ne fait rien.
    try { if (window.top !== window) return; } catch (_) { return; }
    let tried = true; try { tried = sessionStorage.getItem(KEY) === '1'; } catch (_) { } // sans stockage : jamais de rechargement
    const reloadOnce = () => {
      if (tried) return; // évite une boucle si le navigateur refuse l'isolation
      try { sessionStorage.setItem(KEY, '1'); } catch (_) { }
      location.reload();
    };
    navigator.serviceWorker.register(document.currentScript.src).then(reg => {
      if (reg.active && !navigator.serviceWorker.controller) reloadOnce();
      else if (!reg.active) {
        const sw = reg.installing || reg.waiting;
        sw?.addEventListener('statechange', () => { if (sw.state === 'activated') reloadOnce(); });
      } else if (navigator.serviceWorker.controller) reloadOnce(); // contrôlé mais pas encore isolé
    }).catch(() => { /* service workers refusés : on continue sans threads */ });
  })();
}
