// app-proxy: da un nome facile (quadra.interno1.it) mostra una web app che sta su fly98.github.io, SENZA redirect.
// L'indirizzo resta quello facile, cosi' Safari salva un'icona per ogni app. I vecchi indirizzi fly98.github.io non cambiano.
// Per aggiungere un'app basta una riga in APPS. Il dominio va collegato nel file wrangler_app_proxy.toml.
const ORIGINE = 'https://fly98.github.io';

const APPS = {
  'quadra.interno1.it': {
    nome: 'Quadra',
    base: '/Analisi/',            // cartella su GitHub Pages
    home: 'icompta.html',         // pagina mostrata su "/"
    icona: '/Analisi/icons/icon-180.png',
    favicon: '/Analisi/icons/icon-192.png',
    colore: '#6d28d9',
  },
};

// da percorso richiesto a percorso su GitHub Pages
function percorsoOrigine(app, p) {
  if (p === '/apple-touch-icon.png' || p === '/apple-touch-icon-precomposed.png') return app.icona;
  if (p === '/favicon.ico') return app.favicon;
  if (p === '/' || p === '/index.html') return app.base + app.home;
  if (p.startsWith(app.base)) return p;           // la pagina chiede gia' /Analisi/... (icone, manifest)
  return app.base + p.replace(/^\//, '');          // qualunque altro file della cartella (es. /analisi.html)
}

function manifest(app) {
  return {
    name: app.nome, short_name: app.nome, description: app.nome + ' — InternoUno',
    start_url: '/', scope: '/', display: 'standalone',
    background_color: app.colore, theme_color: app.colore, orientation: 'any',
    icons: [
      { src: app.base + 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: app.base + 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
  };
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const app = APPS[url.hostname];
    if (!app) return new Response('Non trovato', { status: 404 });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Metodo non consentito', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }

    if (url.pathname === '/manifest.json') {
      return new Response(JSON.stringify(manifest(app)), {
        headers: { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
      });
    }

    const p = percorsoOrigine(app, url.pathname);
    const eImmagine = /\.(png|jpe?g|ico|webp|svg|woff2?)$/i.test(p);
    const su = await fetch(ORIGINE + p + url.search, {
      method: request.method,
      headers: { Accept: request.headers.get('Accept') || '*/*' },
      cf: { cacheEverything: true, cacheTtl: eImmagine ? 86400 : 60 },
    });

    const h = new Headers(su.headers);
    h.delete('set-cookie');
    h.set('X-Robots-Tag', 'noindex, nofollow');     // un solo indirizzo nei motori di ricerca: quello vecchio
    h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    const out = { status: su.status, statusText: su.statusText, headers: h };

    const tipo = h.get('content-type') || '';
    if (su.ok && tipo.includes('text/html')) {
      // titolo breve e icona propria dell'app: stesso aspetto su ogni dispositivo
      const html = new Response(su.body, out);
      return new HTMLRewriter()
        .on('link[rel="apple-touch-icon"]', { element(e) { e.remove(); } })
        .on('link[rel="icon"]', { element(e) { e.remove(); } })
        .on('link[rel="shortcut icon"]', { element(e) { e.remove(); } })
        .on('link[rel="manifest"]', { element(e) { e.setAttribute('href', '/manifest.json'); } })
        .on('head', { element(e) {
          e.append('<link rel="apple-touch-icon" href="/apple-touch-icon.png">' +
                   '<link rel="icon" type="image/png" href="/favicon.ico">', { html: true });
        } })
        .transform(html);
    }
    return new Response(request.method === 'HEAD' ? null : su.body, out);
  },
};
