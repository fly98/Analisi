// app-proxy: da un nome facile (quadra.interno1.it) mostra una web app che sta su fly98.github.io, SENZA redirect.
// L'indirizzo resta quello facile, cosi' Safari salva un'icona per ogni app. I vecchi indirizzi fly98.github.io non cambiano.
// Per aggiungere un'app basta una riga in APPS. Il dominio va collegato nel file wrangler_app_proxy.toml.
const ORIGINE = 'https://fly98.github.io';

const ic = (cartella, p = '') => ({ i180: `${cartella}${p}180.png`, i192: `${cartella}${p}192.png`, i512: `${cartella}${p}512.png` });

// Una riga per app. base = cartella su GitHub Pages; home = pagina mostrata su "/"; titolo = nome sotto l'icona in Home.
const APPS = {
  'quadra.interno1.it': { nome: 'Quadra', titolo: 'Quadra', base: '/Analisi/', home: 'icompta.html',
    icone: ic('/Analisi/icons/icon-'), colore: '#6d28d9' },
  'arrivi.interno1.it': { nome: 'Arrivi', titolo: 'Arrivi', base: '/Analisi/', home: 'arrivi.html',
    icone: ic('/Analisi/icons-arrivi/icon-'), colore: '#f5f5f7',
    // Arrivi apre InChat con un link relativo: sul nuovo indirizzo deve andare a quello di InChat, non restare qui
    sostituzioni: [['chati1.html?tel=', 'https://chat.interno1.it/?tel=']] },
  'chat.interno1.it': { nome: 'InChat', titolo: 'Chat', base: '/Analisi/', home: 'chati1.html',
    icone: ic('/Analisi/icons-inchat/icon-'), colore: '#eef1f4' },
  'recensioni.interno1.it': { nome: 'Recensioni', titolo: 'Recensioni', base: '/Analisi/', home: 'recensioni.html',
    icone: ic('/Analisi/icons-app/recensioni-'), colore: '#d9791c' },
  'utilizzo.interno1.it': { nome: 'Utilizzo', titolo: 'Utilizzo', base: '/Analisi/', home: 'analisi_utilizzo.html',
    icone: ic('/Analisi/icons-app/utilizzo-'), colore: '#176a80' },
  'clip.interno1.it': { nome: 'FlyClip', titolo: 'Clip', base: '/FlyClip/', home: 'index.html',
    icone: { i180: '/FlyClip/apple-touch-icon.png', i192: '/FlyClip/icon-192.png', i512: '/FlyClip/icon-512.png' }, colore: '#0e1116' },
  'cassa.interno1.it': { nome: 'InternoUno Cassa', titolo: 'Cassa', base: '/Analisi/', home: 'fisco.html',
    icone: ic('/Analisi/fisco-icon-'), colore: '#f2f2f7' },
  'buste.interno1.it': { nome: 'Buste paga', titolo: 'Buste', base: '/Badante/', home: 'index.html',
    icone: ic('/Analisi/icons-app/buste-'), colore: '#2a7a52' },
};

// da percorso richiesto a percorso su GitHub Pages
function percorsoOrigine(app, p) {
  if (p === '/apple-touch-icon.png' || p === '/apple-touch-icon-precomposed.png') return app.icone.i180;
  if (p === '/favicon.ico') return app.icone.i192;
  if (p === '/' || p === '/index.html') return app.base + app.home;
  if (p.startsWith(app.base) || p.startsWith('/Analisi/')) return p;   // la pagina chiede gia' un percorso completo (icone, manifest)
  return app.base + p.replace(/^\//, '');                             // qualunque altro file della cartella
}

function manifest(app) {
  return {
    name: app.nome, short_name: app.titolo, description: app.nome + ' — InternoUno',
    start_url: '/', scope: '/', display: 'standalone',
    background_color: app.colore, theme_color: app.colore, orientation: 'any',
    icons: [
      { src: app.icone.i192, sizes: '192x192', type: 'image/png' },
      { src: app.icone.i512, sizes: '512x512', type: 'image/png' },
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
      let corpo = su.body;
      if (app.sostituzioni) {
        let t = await su.text();
        for (const [da, a] of app.sostituzioni) t = t.split(da).join(a);
        corpo = t; h.delete('content-length');
      }
      const html = new Response(corpo, out);
      return new HTMLRewriter()
        .on('link[rel="apple-touch-icon"]', { element(e) { e.remove(); } })
        .on('link[rel="icon"]', { element(e) { e.remove(); } })
        .on('link[rel="shortcut icon"]', { element(e) { e.remove(); } })
        .on('link[rel="manifest"]', { element(e) { e.setAttribute('href', '/manifest.json'); } })
        .on('meta[name="apple-mobile-web-app-title"]', { element(e) { e.remove(); } })
        .on('head', { element(e) {
          e.append('<meta name="apple-mobile-web-app-title" content="' + app.titolo + '">' +
                   '<link rel="apple-touch-icon" href="/apple-touch-icon.png">' +
                   '<link rel="icon" type="image/png" href="/favicon.ico">', { html: true });
        } })
        .transform(html);
    }
    return new Response(request.method === 'HEAD' ? null : su.body, out);
  },
};
