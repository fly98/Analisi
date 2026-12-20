/**
 * fisco-worker — riconciliazione ricevute AdE <-> prenotazioni Amenitiz
 *
 * Fonti:
 *   - Ricevute (Documenti Commerciali Online): API DataCash/TelnetData
 *     che legge il cassetto fiscale AdE (il login diretto e' bloccato
 *     da Akamai sugli IP datacenter).
 *   - Prenotazioni: API Amenitiz via worker little-shadow-145e.
 *
 * Secrets: DATACASH_KEY, ADE_CRED_ENC, API_TOKEN
 *
 * Endpoint:
 *   GET /health
 *   GET /infouser
 *   GET /dco?dal=&al=            ricevute (chunking automatico 31gg)
 *   GET /prenotazioni?dal=&al=   prenotazioni Amenitiz normalizzate
 *   GET /riconcilia?dal=&al=[&margine=30]   match completo
 */

const DC_BASE = 'https://dwadmin.telnetdata.it/api/dco';
const LS_BASE = 'https://little-shadow-145e.f-castiglioni.workers.dev';

// Tassa di soggiorno Roma: 5 EUR per adulto per notte, max 10 notti
const CITY_TAX_NOTTE = 5;
const CITY_TAX_MAX_NOTTI = 10;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'X-Token, Content-Type',
      // i dati cambiano a ogni abbinamento: il browser non deve riusarli
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    },
  });

/* ---------------------------------------------------------------- */
/* Utility date                                                      */
/* ---------------------------------------------------------------- */
const giorno = (d) => d.toISOString().slice(0, 10);
const addGiorni = (iso, n) => {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return giorno(d);
};
const notti = (ci, co) =>
  Math.max(1, Math.round((new Date(co) - new Date(ci)) / 86400000));

// "23/07/2026 12:37:41" -> Date
function parseItDate(str) {
  const m = String(str).match(
    /(\d{2})\/(\d{2})\/(\d{4})(?:[ T](\d{2}):(\d{2}):(\d{2}))?/
  );
  if (!m) return null;
  const [, d, mo, y, hh = '00', mi = '00', ss = '00'] = m;
  return new Date(`${y}-${mo}-${d}T${hh}:${mi}:${ss}Z`);
}

/* ---------------------------------------------------------------- */
/* DataCash                                                          */
/* ---------------------------------------------------------------- */
function credenziali(env) {
  const raw = (env.ADE_CRED_ENC || '').trim();
  return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
}

// estrae i codici di errore da qualunque forma di risposta
function codiciErrore(data) {
  const cod = [];
  if (!data || typeof data !== 'object') return cod;
  if (Array.isArray(data.errori)) {
    for (const e of data.errori) if (e && e.codice) cod.push(String(e.codice));
  }
  if (data.errore && data.errore.codice) cod.push(String(data.errore.codice));
  if (data.codice) cod.push(String(data.codice));
  return cod;
}

// 01 = credenziali rifiutate, 03 = password scaduta
const ERRORI_CREDENZIALI = ['01', '03', '1', '3'];

async function chiamaDatacash(env, path, payload) {
  const res = await fetch(DC_BASE + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Datacash-Key': env.DATACASH_KEY,
      Accept: 'application/json',
    },
    body: JSON.stringify({ ade_credentials_encrypted: credenziali(env), ...payload }),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* risposta non JSON */
  }
  return { res, text, data };
}

async function datacash(env, path, payload, riprova = true) {
  let { res, text, data } = await chiamaDatacash(env, path, payload);

  const credenzialiKo =
    codiciErrore(data).some((c) => ERRORI_CREDENZIALI.includes(c)) ||
    /password scadut|autenticazione fallita/i.test(text);

  // password scaduta o credenziali rifiutate: la rinnovo e ritento una volta
  if (credenzialiKo && riprova && path !== '/resetPassword/') {
    try {
      await chiamaDatacash(env, '/resetPassword/', {});
    } catch {
      /* se il rinnovo fallisce si prosegue e l'errore originale viene riportato */
    }
    ({ res, text, data } = await chiamaDatacash(env, path, payload));
  }

  if (!data) {
    throw new Error(`DataCash ${path} HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const msg =
      data?.errore?.descrizione ||
      (data.errori || []).map((e) => `${e.codice || ''} ${e.descrizione || ''}`.trim()).join('; ') ||
      data.message ||
      JSON.stringify(data);
    throw new Error(`DataCash ${path} HTTP ${res.status}: ${String(msg).slice(0, 200)}`);
  }
  return data;
}

// l'API accetta al massimo 31 giorni per chiamata: spezzo in blocchi
async function fetchRicevute(env, dal, al) {
  // l'API DataCash accetta al massimo 31 giorni: spezzo in blocchi paralleli
  const blocchi = [];
  let cursore = dal;
  while (cursore <= al) {
    let fine = addGiorni(cursore, 30);
    if (fine > al) fine = al;
    blocchi.push({ start: cursore, end: fine });
    if (fine === al) break;
    cursore = addGiorni(fine, 1);
  }

  const risposte = await Promise.all(
    blocchi.map((b) =>
      datacash(env, '/findDocuments/', b).catch(() => ({ results: [] }))
    )
  );

  const documenti = [];
  for (const data of risposte) {
    const results = Array.isArray(data) ? data : data.results || [];
    for (const r of results) {
      const dt = parseItDate(r.data);
      documenti.push({
        id: r.idtrx,
        numero: r.numeroProgressivo,
        dataRaw: r.data,
        data: dt ? dt.toISOString() : null,
        giorno: dt ? giorno(dt) : null,
        importo: r.ammontareComplessivo,
        centesimi: Math.round(r.ammontareComplessivo * 100),
        tipo: r.tipoOperazione,
      });
    }
  }

  const visti = new Set();
  const unici = documenti.filter((d) => {
    if (visti.has(d.id)) return false;
    visti.add(d.id);
    return true;
  });
  unici.sort((a, b) => (a.data < b.data ? 1 : -1));

  // A = annullo, R = reso: compensano una vendita di pari importo emessa
  // in precedenza. Quella vendita non e' piu' un documento valido.
  const vendite = unici.filter((d) => d.tipo === 'V');
  const rettifiche = unici.filter((d) => d.tipo !== 'V');

  // annulli eseguiti dall'app: so con certezza quale documento hanno colpito
  const registrate = await leggiAnnullate(env);
  let daCompensare = rettifiche.length;
  for (const v of vendite) {
    if (registrate.includes(String(v.id))) {
      v.annullata = true;
      v.annullataDa = 'annullo registrato';
      daCompensare--;
    }
  }

  // dalla piu' vecchia alla piu' recente, per abbinare in ordine
  const venditeCron = [...vendite].sort((a, b) => (a.data > b.data ? 1 : -1));
  const rettCron = [...rettifiche].sort((a, b) => (a.data > b.data ? 1 : -1));

  for (const r of rettCron) {
    if (daCompensare <= 0) break; // gia' coperti dagli annulli registrati
    // la vendita annullata e' quella di pari importo piu' vicina nel tempo
    let scelta = null;
    for (const v of venditeCron) {
      if (v.annullata) continue;
      if (v.centesimi !== r.centesimi) continue;
      if (v.data > r.data) continue;
      scelta = v; // scorrendo in ordine resta l'ultima precedente
    }
    if (scelta) {
      scelta.annullata = true;
      scelta.annullataDa = r.numero;
      r.annulla = scelta.numero;
      daCompensare--;
    }
  }

  const valide = vendite.filter((v) => !v.annullata);

  return {
    count: unici.length,
    countVendite: valide.length,
    countAnnullate: vendite.length - valide.length,
    countRettifiche: rettifiche.length,
    totale: Math.round(valide.reduce((s, x) => s + x.centesimi, 0)) / 100,
    documenti: unici,
  };
}

/* ---------------------------------------------------------------- */
/* Amenitiz                                                          */
/* ---------------------------------------------------------------- */
async function fetchPrenotazioni(env, dal, al) {
  // L'API filtra per data di arrivo, ma il periodo richiesto si riferisce
  // alla partenza: allargo l'inizio per intercettare i soggiorni lunghi
  // gia' in corso, poi tengo solo quelli che terminano nel periodo.
  const dalEsteso = addGiorni(dal, -45);

  // Amenitiz rifiuta intervalli superiori a ~1 mese: spezzo e parallelizzo
  const blocchi = [];
  let cursore = dalEsteso;
  while (cursore <= al) {
    let fine = addGiorni(cursore, 27);
    if (fine > al) fine = al;
    blocchi.push({ from: cursore, to: fine });
    if (fine === al) break;
    cursore = addGiorni(fine, 1);
  }

  const risposte = await Promise.all(
    blocchi.map(async (b) => {
      const target = `${LS_BASE}/?action=debugBooking&from=${b.from}&to=${b.to}`;
      try {
        const res = env.LS
          ? await env.LS.fetch(new Request(target, { headers: { 'User-Agent': 'fisco-worker', 'X-App-Key': env.API_TOKEN || '' } }))
          : await fetch(target, { headers: { 'User-Agent': 'fisco-worker' } });
        if (!res.ok) return [];
        let raw = await res.json();
        if (raw && !Array.isArray(raw)) raw = raw.bookings || raw.results || [];
        if (typeof raw === 'string') raw = JSON.parse(raw);
        return Array.isArray(raw) ? raw : [];
      } catch {
        return [];
      }
    })
  );

  const prenotazioni = [];
  const visti = new Set();

  for (const batch of risposte) {
    for (const b of batch) {
      const stato = String(b.status || '').toLowerCase();
      if (stato === 'cancelled' || stato === 'canceled') continue;
      if (!b.checkin || !b.checkout) continue;
      // tengo solo i soggiorni che si concludono dentro il periodo
      if (b.checkout < dal || b.checkout > al) continue;
      if (visti.has(b.booking_id)) continue;
      visti.add(b.booking_id);

      const n = notti(b.checkin, b.checkout);
      const adulti = b.adults || 1;
      const totale = Math.round((parseFloat(b.total_amount_after_tax) || 0) * 100);
      const nottiTax = Math.min(n, CITY_TAX_MAX_NOTTI);
      const cityTax = adulti * nottiTax * CITY_TAX_NOTTE * 100;
      // Amenitiz a volte conteggia la tassa anche sui bambini
      const cityTaxTutti = (adulti + (b.children || 0)) * nottiTax * CITY_TAX_NOTTE * 100;
      const booker = b.booker || {};
      // Amenitiz a volte non valorizza il prenotante: ricado sull'ospite
      // della prima camera e, per le aziende, sul dominio dell'email
      const primoOspite =
        (b.rooms && b.rooms[0] && b.rooms[0].guests && b.rooms[0].guests[0]) || {};
      const nomeProprio = (booker.first_name || '').trim() || (primoOspite.first_name || '').trim();
      const cognomeProprio = (booker.last_name || '').trim() || (primoOspite.last_name || '').trim();

      const RAGIONI = /^(s\.?r\.?l\.?s?|s\.?p\.?a\.?|s\.?a\.?s\.?|s\.?n\.?c\.?|s\.?s\.?|ltd|llc|inc|gmbh|bv|sa|srl|spa)$/i;
      const eRagione = (x) => RAGIONI.test(String(x || '').replace(/\./g, '').trim());
      const emailBooker = (booker.email || '').trim();

      const nomeDaDominio = (() => {
        if (!emailBooker.includes('@')) return '';
        const dom = emailBooker.split('@')[1] || '';
        // i portali e le caselle personali non identificano un'azienda
        const generici =
          /guest\.booking\.com|expedia|airbnb|amenitiz|gmail|hotmail|outlook|live\.|yahoo|libero|icloud|virgilio|alice\.|tiscali|tin\.it|fastwebnet|me\.com|pec\./i;
        if (!dom || generici.test(dom)) return '';
        const base = dom.split('.')[0] || '';
        return base ? base.charAt(0).toUpperCase() + base.slice(1) : '';
      })();

      const senzaNome = !nomeProprio && !cognomeProprio;
      let nomeFinale;
      if ((eRagione(nomeProprio) || eRagione(cognomeProprio))) {
        // ricompone "BSF Srl" invece di "Srl BSF"
        nomeFinale = [cognomeProprio, nomeProprio].filter(Boolean).join(' ').trim();
      } else if (senzaNome && nomeDaDominio) {
        nomeFinale = nomeDaDominio;
      } else {
        nomeFinale = `${nomeProprio} ${cognomeProprio}`.trim();
      }
      const camere = (b.rooms || [])
        .map((r) => r.individual_room_name)
        .filter(Boolean);

      prenotazioni.push({
        id: String(b.booking_id),
        nome: nomeFinale,
        email: booker.email || '',
        telefono: booker.phone || '',
        lingua: (booker.language || '').toUpperCase(),
        canale: b.source || '',
        checkin: b.checkin,
        checkout: b.checkout,
        notti: n,
        adulti,
        bambini: b.children || 0,
        camere,
        totale: totale / 100,
        // Airbnb incassa e versa la tassa di soggiorno per conto nostro:
        // su questi canali certifichiamo l'intero importo, senza scorporarla
        cityTax: /airbnb/i.test(b.source || '') ? 0 : cityTax / 100,
        attesoCents: /airbnb/i.test(b.source || '') ? totale : totale - cityTax,
        atteso: (/airbnb/i.test(b.source || '') ? totale : totale - cityTax) / 100,
        // varianti usate solo dal motore di abbinamento:
        // la tassa puo' essere stata calcolata su un numero di persone
        // diverso da quello registrato in Amenitiz
        attesoBimbiCents: totale - cityTaxTutti,
        attesoAltCents: totale,
        cityTaxTutti: cityTaxTutti / 100,
        variantiCents: (() => {
          const out = [];
          const camereN = Math.max(1, (b.rooms || []).length);
          // nelle prenotazioni multi-camera la tassa e' contata per camera
          const maxPersone = (adulti + (b.children || 0)) * camereN + 2;
          for (let k = 0; k <= maxPersone; k++) {
            const v = totale - k * nottiTax * CITY_TAX_NOTTE * 100;
            if (v > 0) out.push({ persone: k, cents: v });
          }
          return out;
        })(),
      });
    }
  }

  prenotazioni.sort((a, b) => (a.checkin < b.checkin ? 1 : -1));
  return prenotazioni;
}

/* ---------------------------------------------------------------- */
/* Motore di match                                                   */
/* ---------------------------------------------------------------- */
// Il motore lavora a ondate: prima abbina le ricevute emesse a ridosso
// del soggiorno, poi allarga progressivamente. Cosi' una prenotazione
// lontana non "ruba" la ricevuta a quella giusta.
const ONDATE = [3, 10, 15, 30];

// giorni oltre il periodo entro cui cercare le ricevute: identico
// in tutte le viste, altrimenti il motore vede insiemi diversi
// e produce abbinamenti incoerenti fra una schermata e l'altra
const MARGINE_RICEVUTE = 45;

// Sulle prenotazioni diretse il pagamento puo' arrivare prima dell'arrivo,
// quindi la ricevuta puo' precedere il soggiorno. Sui portali no.
// clienti per cui emetti sempre fattura: le loro prenotazioni non vanno
// mai abbinate a una ricevuta, altrimenti spariscono da quelle da fatturare
const SEMPRE_FATTURA = ['associativo@fic.it', 'mzuccarelli@cafitalia.net'];
const daFatturare = (p) =>
  SEMPRE_FATTURA.includes(String(p.email || '').toLowerCase().trim());

const CANALI_DIRETTI = ['manual', 'amenitiz', ''];
function anticipoConsentito(canale) {
  const c = String(canale || '').toLowerCase();
  // sui canali diretti il pagamento anticipato e' frequente;
  // sui portali capita solo a ridosso dell'arrivo
  return CANALI_DIRETTI.includes(c) ? 10 : 3;
}

function riconcilia(prenotazioni, ricevute) {
  const disponibili = ricevute
    .filter((r) => r.tipo === 'V' && !r.annullata)
    .map((r) => ({ ...r }));
  const perImporto = new Map();
  for (const r of disponibili) {
    if (!perImporto.has(r.centesimi)) perImporto.set(r.centesimi, []);
    perImporto.get(r.centesimi).push(r);
  }

  const abbinamenti = [];
  const usate = new Set();
  const daAbbinare = prenotazioni.map((p) => ({ ...p, ricevuta: null, metodo: null }));

  // distanza in giorni fra emissione e soggiorno: zero se la ricevuta
  // cade fra arrivo e partenza, altrimenti scarto dall'estremo piu' vicino
  const distanza = (ric, pren) => {
    const g = ric.giorno;
    if (!g) return 999;
    // anticipo ammesso solo per le prenotazioni diretse
    if (g < addGiorni(pren.checkin, -anticipoConsentito(pren.canale))) return 999;
    if (g <= pren.checkout) return 0;
    return Math.round((new Date(g) - new Date(pren.checkout)) / 86400000);
  };

  // Sui soggiorni conclusi da poco (o non ancora conclusi) le ricevute
  // nascono dall'app e il collegamento è già registrato: qui il motore
  // accetta solo importi identici, per non inventare abbinamenti.
  const LIMITE_EURISTICA = addGiorni(giorno(new Date()), -20);

  function assegna(pren, ric, metodo) {
    if (pren.checkout >= LIMITE_EURISTICA) {
      const scarto = Math.abs(Number(ric.importo) - Number(pren.atteso));
      // accetto l'esatto, oppure uno scarto che sia tassa di soggiorno
      // (multiplo di 5, fino a 10 notti): quello è legittimo, le altre no
      const multiploTassa =
        scarto > 0.01 &&
        Math.abs(scarto % 5) < 0.01 &&
        scarto <= 50;
      if (scarto > 0.01 && !multiploTassa) return;
    }
    usate.add(ric.id);
    pren.ricevuta = ric;
    pren.metodo = metodo;
    abbinamenti.push({ prenotazione: pren, ricevuta: ric, metodo });
  }

  // abbina su un dato criterio di importo, entro una soglia di giorni
  function passata(campoCents, etichetta, soglia) {
    const gruppi = new Map();
    for (const p of daAbbinare) {
      if (p.ricevuta) continue;
      const c = p[campoCents];
      if (c == null) continue;
      if (!gruppi.has(c)) gruppi.set(c, []);
      gruppi.get(c).push(p);
    }

    for (const [cents, prens] of gruppi) {
      const cand = (perImporto.get(cents) || []).filter((r) => !usate.has(r.id));
      if (!cand.length) continue;

      const coppie = [];
      for (const p of prens)
        for (const r of cand) {
          const d = distanza(r, p);
          if (d > soglia) continue;
          // una ricevuta si emette quasi sempre a soggiorno concluso:
          // chi è già partito viene prima di chi deve ancora arrivare
          const anticipata = r.giorno < p.checkout ? 1 : 0;
          const dArrivo = Math.abs(
            (new Date(r.giorno) - new Date(p.checkin)) / 86400000
          );
          coppie.push({ p, r, d, anticipata, dArrivo });
        }
      coppie.sort(
        (a, b) => a.anticipata - b.anticipata || a.d - b.d || a.dArrivo - b.dArrivo
      );

      for (const { p, r, d } of coppie) {
        if (p.ricevuta || usate.has(r.id)) continue;
        const unico = prens.length === 1 && cand.length === 1;
        assegna(p, r, unico ? `${etichetta}-univoco` : `${etichetta}-data(${d}gg)`);
      }
    }
  }

  // tassa calcolata su un numero di persone diverso da quello registrato
  const oggiIso = giorno(new Date());

  function passataVarianti(soglia) {
    for (const p of daAbbinare) {
      if (p.ricevuta || !p.variantiCents) continue;
      const trovati = [];
      for (const v of p.variantiCents) {
        for (const r of perImporto.get(v.cents) || []) {
          if (usate.has(r.id)) continue;
          const d = distanza(r, p);
          if (d <= soglia) trovati.push({ r, d, persone: v.persone });
        }
      }
      if (!trovati.length) continue;
      trovati.sort(
        (a, b) =>
          a.d - b.d ||
          Math.abs(new Date(a.r.giorno) - new Date(p.checkin)) -
            Math.abs(new Date(b.r.giorno) - new Date(p.checkin))
      );
      const t = trovati[0];
      assegna(p, t.r, `tassa-${t.persone}-persone${t.d ? `(${t.d}gg)` : ''}`);
    }
  }

  // una prenotazione puo' essere coperta da piu' ricevute:
  // tipico delle prenotazioni multi-camera, dove viene emesso
  // un documento per ogni camera
  function passataSomme(soglia) {
    for (const p of daAbbinare) {
      if (p.ricevuta) continue;

      const vicine = disponibili.filter(
        (r) => !usate.has(r.id) && distanza(r, p) <= soglia
      );
      if (vicine.length < 2) continue;

      // Solo i bersagli "naturali": con piu' ricevute le combinazioni casuali
      // sono frequentissime, quindi non uso tutte le varianti di tassa.
      const camereN = Math.max(1, (p.camere || []).length);
      const nottiTax = Math.min(p.notti, CITY_TAX_MAX_NOTTI);
      const tassaPerCamera =
        (p.adulti + (p.bambini || 0)) * camereN * nottiTax * CITY_TAX_NOTTE * 100;
      const bersagli = new Set([
        p.attesoCents, // tassa sugli adulti
        p.attesoBimbiCents, // tassa su adulti e bambini
        p.attesoAltCents, // nessuno scorporo
        Math.round(p.totale * 100) - tassaPerCamera, // tassa per ogni camera
      ]);

      // tolleranza di pochi centesimi: con piu' ricevute le combinazioni
      // casuali sono frequenti, quindi accetto solo somme quasi esatte
      const combacia = (somma) => {
        for (const b of bersagli) if (Math.abs(somma - b) <= 25) return b;
        return null;
      };

      let scelta = null;

      // coppie, dando la precedenza a importi uguali fra loro
      const ordinate = [...vicine].sort(
        (a, b) => distanza(a, p) - distanza(b, p)
      );
      for (let i = 0; i < ordinate.length && !scelta; i++) {
        for (let j = i + 1; j < ordinate.length && !scelta; j++) {
          const b = combacia(ordinate[i].centesimi + ordinate[j].centesimi);
          if (b !== null) scelta = [ordinate[i], ordinate[j]];
        }
      }
      // terne, solo se le coppie non bastano
      if (!scelta && ordinate.length >= 3) {
        for (let i = 0; i < ordinate.length && !scelta; i++)
          for (let j = i + 1; j < ordinate.length && !scelta; j++)
            for (let k = j + 1; k < ordinate.length && !scelta; k++) {
              const b = combacia(
                ordinate[i].centesimi + ordinate[j].centesimi + ordinate[k].centesimi
              );
              if (b !== null) scelta = [ordinate[i], ordinate[j], ordinate[k]];
            }
      }

      if (scelta) {
        const [prima, ...altre] = scelta;
        for (const r of scelta) usate.add(r.id);
        p.ricevuta = prima;
        p.ricevuteExtra = altre;
        p.metodo = `somma-${scelta.length}-ricevute`;
        abbinamenti.push({
          prenotazione: p,
          ricevuta: prima,
          extra: altre,
          metodo: p.metodo,
        });
      }
    }
  }

  // ondate progressive: prima le corrispondenze piu' vicine nel tempo
  for (const soglia of ONDATE) {
    passata('attesoCents', 'senza-tassa', soglia);
    passata('attesoBimbiCents', 'tassa-con-bambini', soglia);
    passata('attesoAltCents', 'con-tassa', soglia);
    passataVarianti(soglia);
    if (soglia <= 10) passataSomme(soglia);
  }

  const senzaRicevuta = daAbbinare.filter((p) => !p.ricevuta);
  const ricevuteOrfane = disponibili.filter((r) => !usate.has(r.id));

  const somma = (arr, f) => Math.round(arr.reduce((s, x) => s + f(x), 0)) / 100;

  return {
    riepilogo: {
      prenotazioni: prenotazioni.length,
      ricevuteVendita: disponibili.length,
      abbinate: abbinamenti.length,
      prenotazioniSenzaRicevuta: senzaRicevuta.length,
      ricevuteSenzaPrenotazione: ricevuteOrfane.length,
      percentualeMatch: prenotazioni.length
        ? Math.round((abbinamenti.length / prenotazioni.length) * 100)
        : 0,
      totaleAttesoPrenotazioni: somma(prenotazioni, (p) => p.attesoCents),
      totaleRicevute: somma(disponibili, (r) => r.centesimi),
      totaleNonCoperto: somma(senzaRicevuta, (p) => p.attesoCents),
      totaleOrfane: somma(ricevuteOrfane, (r) => r.centesimi),
    },
    abbinamenti: abbinamenti.map((a) => ({
      metodo: a.metodo,
      prenotazione: {
        id: a.prenotazione.id,
        nome: a.prenotazione.nome,
        canale: a.prenotazione.canale,
        checkin: a.prenotazione.checkin,
        checkout: a.prenotazione.checkout,
        totale: a.prenotazione.totale,
        cityTax: a.prenotazione.cityTax,
        atteso: a.prenotazione.atteso,
      },
      ricevuta: {
        numero: a.ricevuta.numero,
        id: a.ricevuta.id,
        data: a.ricevuta.dataRaw,
        importo: a.ricevuta.importo,
      },
      extra: (a.extra || []).map((r) => ({
        numero: r.numero,
        id: r.id,
        data: r.dataRaw,
        importo: r.importo,
      })),
    })),
    senzaRicevuta: senzaRicevuta.map((p) => ({
      id: p.id,
      nome: p.nome,
      canale: p.canale,
      checkin: p.checkin,
      checkout: p.checkout,
      notti: p.notti,
      adulti: p.adulti,
      totale: p.totale,
      cityTax: p.cityTax,
      atteso: p.atteso,
    })),
    ricevuteOrfane: ricevuteOrfane.map((r) => ({
      numero: r.numero,
      id: r.id,
      data: r.dataRaw,
      importo: r.importo,
    })),
  };
}

/* ---------------------------------------------------------------- */
/* Stato prenotazioni (KV)                                           */
/* ---------------------------------------------------------------- */
// stato: 'emessa' | 'fattura' | 'esclusa'
const chiaveStato = (id) => `fisco:st:${id}`;
const CHIAVE_INDICE = 'fisco:indice';

// Gli stati stanno in un unico documento: leggere centinaia di chiavi
// separate supera il limite di operazioni per invocazione e fallisce
// in silenzio. Le chiavi singole restano come copia di sicurezza.
async function leggiIndice(env) {
  if (!env.FISCO_KV) return {};
  try {
    return (await env.FISCO_KV.get(CHIAVE_INDICE, 'json')) || {};
  } catch {
    return {};
  }
}

async function leggiStati(env, ids) {
  const indice = await leggiIndice(env);
  if (!ids) return indice;
  const out = {};
  for (const id of ids) if (indice[id]) out[id] = indice[id];
  return out;
}

async function scriviStato(env, id, dati) {
  if (!env.FISCO_KV) throw new Error('KV non configurato');
  const indice = await leggiIndice(env);

  if (dati === null) {
    delete indice[id];
    await env.FISCO_KV.put(CHIAVE_INDICE, JSON.stringify(indice));
    await env.FISCO_KV.delete(chiaveStato(id));
    return null;
  }

  const record = { ...dati, aggiornato: new Date().toISOString() };
  indice[id] = record;
  await env.FISCO_KV.put(CHIAVE_INDICE, JSON.stringify(indice));
  await env.FISCO_KV.put(chiaveStato(id), JSON.stringify(record));
  return record;
}

// ricostruisce l'indice dalle chiavi singole (una tantum)
async function ricostruisciIndice(env) {
  if (!env.FISCO_KV) throw new Error('KV non configurato');
  const indice = await leggiIndice(env);
  let cursore, letti = 0, aggiunti = 0;
  do {
    const res = await env.FISCO_KV.list({ prefix: 'fisco:st:', cursor: cursore, limit: 1000 });
    for (const k of res.keys) {
      const id = k.name.replace('fisco:st:', '');
      letti++;
      if (indice[id]) continue;
      try {
        const v = await env.FISCO_KV.get(k.name, 'json');
        if (v) { indice[id] = v; aggiunti++; }
      } catch {
        /* chiave illeggibile: la salto */
      }
    }
    cursore = res.list_complete ? null : res.cursor;
  } while (cursore);
  await env.FISCO_KV.put(CHIAVE_INDICE, JSON.stringify(indice));
  return { chiaviTrovate: letti, aggiunte: aggiunti, totaleIndice: Object.keys(indice).length };
}

/* ---------------------------------------------------------------- */
/* Emissione e annullo documento                                     */
/* ---------------------------------------------------------------- */
// pagamento: PC contanti, PE elettronico, NR_EF segue fattura
// "2026-07-22" -> "22/07/2026"
function dataIt(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y.slice(2)}`;
}

function descrizioneStandard(pren) {
  const nome = (pren.nome || '').trim();
  return (
    `Soggiorno dal ${dataIt(pren.checkin)} al ${dataIt(pren.checkout)}` +
    (nome ? ` del Sig./Sig.ra ${nome}` : '')
  );
}

async function emettiDocumento(env, pren, opzioni = {}) {
  const {
    pagamento = 'PE',
    aliquota = '10',
    descrizione: descrizionePers,
    includiTassa = false,
    cityTax = 0,
    naturaTassa = 'N1', // imposta di soggiorno: fuori campo IVA (art. 15)
  } = opzioni;

  const descrizione = (descrizionePers || '').trim() || descrizioneStandard(pren);

  // con atteso = 0 (ricevuta di sola imposta di soggiorno) la riga del
  // soggiorno non c'e': resta solo la riga della tassa
  const elementi = [];
  if (pren.atteso > 0) {
    elementi.push({
      aliquotaIVA: String(aliquota),
      percentualeIVA: parseInt(aliquota, 10),
      descrizioneProdotto: descrizione.slice(0, 100),
      prezzoLordo: pren.atteso,
      quantita: 1,
      scontoLordo: 0,
      omaggioElemento: false,
    });
  }

  // la tassa di soggiorno e' riscossa per conto del Comune: niente IVA
  const tassa = includiTassa ? Math.round(Number(cityTax) * 100) / 100 : 0;
  if (tassa > 0) {
    elementi.push({
      aliquotaIVA: naturaTassa,
      percentualeIVA: 0,
      descrizioneProdotto: pren.atteso > 0 ? 'Imposta di soggiorno' : (descrizione || 'Imposta di soggiorno').slice(0, 100),
      prezzoLordo: tassa,
      quantita: 1,
      scontoLordo: 0,
      omaggioElemento: false,
    });
  }

  if (!elementi.length) throw new Error('nessun importo da documentare');
  const totale = Math.round((pren.atteso + tassa) * 100) / 100;

  const documento = {
    elementiContabili: elementi,
    totaleScontiAPagare: 0,
    omaggio: false,
    codiceLotteria: '',
    pagamento,
    pagamenti: [{ tipo: pagamento, importo: totale }],
    ticketRestaurant: [],
    documentoCommercialeCollegato: '',
    multisede: {},
  };

  const res = await datacash(env, '/sendDocument/', { document: documento });
  if (res.esito === false) {
    const err = (res.errori || [])
      .map((e) => `${e.codice || ''} ${e.descrizione || ''}`.trim())
      .join('; ');
    throw new Error(err || 'emissione rifiutata');
  }
  return { ...res, totale };
}

const CHIAVE_ANNULLATE = 'fisco:annullate';

async function leggiAnnullate(env) {
  if (!env.FISCO_KV) return [];
  try {
    return (await env.FISCO_KV.get(CHIAVE_ANNULLATE, 'json')) || [];
  } catch {
    return [];
  }
}

async function annullaDocumento(env, idtrx) {
  let res;
  try {
    res = await datacash(env, `/voidDocument/${idtrx}/`, {});
  } catch (err) {
    // "annullo impossibile" significa che il documento e' gia' annullato:
    // lo registro comunque, altrimenti continuerebbe a comparire fra le orfane
    if (/impossibile|gia.? annullat/i.test(err.message)) {
      if (env.FISCO_KV) {
        const lista = await leggiAnnullate(env);
        if (!lista.includes(String(idtrx))) {
          lista.push(String(idtrx));
          await env.FISCO_KV.put(CHIAVE_ANNULLATE, JSON.stringify(lista));
        }
      }
      return { esito: true, gia_annullato: true };
    }
    throw err;
  }
  // tengo traccia: con piu' ricevute di pari importo non sarebbe
  // possibile capire quale e' stata annullata
  if (env.FISCO_KV) {
    const lista = await leggiAnnullate(env);
    if (!lista.includes(String(idtrx))) {
      lista.push(String(idtrx));
      await env.FISCO_KV.put(CHIAVE_ANNULLATE, JSON.stringify(lista));
    }
  }
  return res;
}

/* ---------------------------------------------------------------- */
/* Elenco operativo: prenotazioni + stato + ricevuta                 */
/* ---------------------------------------------------------------- */
async function elenco(env, dal, al, margine) {
  // le ricevute si emettono anche in anticipo: allargo indietro la ricerca,
  // altrimenti su periodi brevi una prenotazione sembra scoperta
  const ricDal = addGiorni(dal, -15);
  const ricAl = addGiorni(al, margine);

  const [prenotazioni, ricevute] = await Promise.all([
    fetchPrenotazioni(env, dal, al),
    fetchRicevute(env, ricDal, ricAl),
  ]);

  const stati = await leggiStati(env, prenotazioni.map((p) => p.id));

  // match euristico solo per le prenotazioni senza stato registrato
  const senzaStato = prenotazioni.filter(
    (p) => !stati[p.id] && !daFatturare(p) && String(p.checkout || '') < SOGLIA_MATCH
  );

  // le ricevute gia' collegate a una decisione registrata sono impegnate:
  // se restassero disponibili verrebbero assegnate una seconda volta
  const impegnateDaStati = new Set();
  for (const s of Object.values(stati)) {
    if (!s) continue;
    if (s.idtrx) impegnateDaStati.add(String(s.idtrx));
    for (const e of s.extra || []) impegnateDaStati.add(String(e.idtrx || e.id));
  }
  const esito = riconcilia(
    senzaStato,
    ricevute.documenti.filter((r) => !impegnateDaStati.has(String(r.id)))
  );
  const perId = new Map(esito.abbinamenti.map((a) => [a.prenotazione.id, a]));

  const righe = prenotazioni.map((p) => {
    p = { ...p, descrizioneDefault: descrizioneStandard(p) };
    const st = stati[p.id];
    if (st) {
      return {
        ...p,
        stato: st.stato,
        origine: 'registrato',
        ricevuta:
          st.idtrx
            ? { id: st.idtrx, numero: st.numero, data: st.data, importo: st.importo }
            : null,
        nota: st.nota || '',
      };
    }
    const m = perId.get(p.id);
    if (m) {
      return {
        ...p,
        stato: 'emessa',
        origine: `match:${m.metodo}`,
        ricevuta: {
          id: m.ricevuta.id,
          numero: m.ricevuta.numero,
          data: m.ricevuta.data,
          importo: m.ricevuta.importo,
        },
        ricevuteExtra: m.extra || [],
        nota: '',
      };
    }
    const oggiIso = giorno(new Date());
    if (p.checkin > oggiIso) {
      return { ...p, stato: 'futura', origine: null, ricevuta: null, nota: '' };
    }
    return { ...p, stato: 'da_emettere', origine: null, ricevuta: null, nota: '' };
  });

  righe.sort((a, b) =>
    a.checkout !== b.checkout
      ? (a.checkout < b.checkout ? 1 : -1)
      : (a.checkin < b.checkin ? 1 : -1)
  );

  const impegnateKV = new Set();
  for (const s of Object.values(stati)) {
    if (s && s.idtrx) impegnateKV.add(String(s.idtrx));
    for (const e of (s && s.extra) || []) impegnateKV.add(String(e.idtrx || e.id));
  }

  // una ricevuta emessa in anticipo appartiene a un soggiorno che si conclude
  // dopo la fine del periodo: la confronto anche con quelli, altrimenti
  // risulterebbe senza prenotazione solo per effetto del filtro
  let orfaneReali = esito.ricevuteOrfane.filter((r) => !impegnateKV.has(String(r.id)));
  if (orfaneReali.length) {
    try {
      const dopo = await fetchPrenotazioni(env, addGiorni(al, 1), addGiorni(al, margine));
      const statiDopo = await leggiStati(env, dopo.map((p) => p.id));
      const libereDopo = dopo.filter((p) => !statiDopo[p.id]);
      for (const s of Object.values(statiDopo)) {
        if (s && s.idtrx) impegnateKV.add(String(s.idtrx));
      }
      const esitoDopo = riconcilia(libereDopo, ricevute.documenti);
      for (const a of esitoDopo.abbinamenti) {
        impegnateKV.add(String(a.ricevuta.id));
        for (const e of a.extra || []) impegnateKV.add(String(e.id));
      }
      orfaneReali = orfaneReali.filter((r) => !impegnateKV.has(String(r.id)));
    } catch {
      /* se il controllo aggiuntivo fallisce resta il conteggio precedente */
    }
  }

  const conta = (s) => righe.filter((r) => r.stato === s).length;
  return {
    periodo: { prenotazioni: { dal, al }, ricevute: { dal: ricDal, al: ricAl } },
    riepilogo: {
      totali: righe.length,
      daEmettere: conta('da_emettere'),
      emesse: conta('emessa'),
      fattura: conta('fattura'),
      escluse: conta('esclusa'),
      future: conta('futura'),
      ricevuteOrfane: orfaneReali.length,
    },
    righe,
    orfane: orfaneReali,
  };
}

/* ---------------------------------------------------------------- */
/* Condivisione ricevuta (PDF ufficiale AdE)                         */
/* ---------------------------------------------------------------- */
async function scaricaPdf(env, idtrx, regalo = false) {
  const res = await fetch(`${DC_BASE}/downloadDocument/${idtrx}/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Datacash-Key': env.DATACASH_KEY,
    },
    body: JSON.stringify({ ade_credentials_encrypted: credenziali(env), regalo }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`download PDF HTTP ${res.status}: ${t.slice(0, 150)}`);
  }
  return res.arrayBuffer();
}

function tokenCasuale() {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(36).padStart(2, '0')).join('').slice(0, 18);
}

// link pubblico valido 180 giorni
async function creaLink(env, idtrx, nome) {
  if (!env.FISCO_KV) throw new Error('KV non configurato');
  const token = tokenCasuale();
  await env.FISCO_KV.put(
    `fisco:pub:${token}`,
    JSON.stringify({ idtrx, nome: nome || '', creato: new Date().toISOString() }),
    { expirationTtl: 60 * 60 * 24 * 180 }
  );
  return token;
}

// Lingua dedotta dal prefisso telefonico: il campo language di Amenitiz
// non e' affidabile (stessa logica usata in arrivi.html)
function linguaDa(telefono, dichiarata) {
  const t = String(telefono || '').replace(/[^0-9+]/g, '');
  const p = [
    ['IT', ['+39']],
    ['ES', ['+34', '+52', '+54', '+56', '+57', '+58', '+51', '+591', '+593', '+595', '+598']],
    ['FR', ['+33', '+32', '+352']],
    ['PT', ['+351', '+55']],
    ['DE', ['+49', '+43', '+41']],
    ['ZH', ['+86', '+852', '+853', '+886']],
  ];
  for (const [lang, prefissi] of p) {
    if (prefissi.some((x) => t.startsWith(x))) return lang;
  }
  const d = String(dichiarata || '').toUpperCase();
  if (['IT', 'EN', 'ES', 'FR', 'DE', 'PT', 'ZH'].includes(d)) return d;
  return 'EN';
}

const MESSAGGI = {
  IT: {
    oggetto: 'La sua ricevuta - InternoUno',
    corpo: (n, d1, d2, l) =>
      `Gentile ${n},\n\ndi seguito la ricevuta del suo soggiorno dal ${d1} al ${d2}:\n${l}\n\nGrazie per aver scelto InternoUno.`,
  },
  EN: {
    oggetto: 'Your receipt - InternoUno',
    corpo: (n, d1, d2, l) =>
      `Dear ${n},\n\nhere is the receipt for your stay from ${d1} to ${d2}:\n${l}\n\nThank you for choosing InternoUno.`,
  },
  ES: {
    oggetto: 'Su recibo - InternoUno',
    corpo: (n, d1, d2, l) =>
      `Estimado/a ${n},\n\na continuación el recibo de su estancia del ${d1} al ${d2}:\n${l}\n\nGracias por elegir InternoUno.`,
  },
  FR: {
    oggetto: 'Votre reçu - InternoUno',
    corpo: (n, d1, d2, l) =>
      `Cher/Chère ${n},\n\nvoici le reçu de votre séjour du ${d1} au ${d2} :\n${l}\n\nMerci d'avoir choisi InternoUno.`,
  },
  DE: {
    oggetto: 'Ihre Quittung - InternoUno',
    corpo: (n, d1, d2, l) =>
      `Sehr geehrte/r ${n},\n\nhier ist die Quittung für Ihren Aufenthalt vom ${d1} bis ${d2}:\n${l}\n\nVielen Dank, dass Sie sich für InternoUno entschieden haben.`,
  },
  PT: {
    oggetto: 'O seu recibo - InternoUno',
    corpo: (n, d1, d2, l) =>
      `Caro/a ${n},\n\nsegue o recibo da sua estadia de ${d1} a ${d2}:\n${l}\n\nObrigado por escolher InternoUno.`,
  },
  ZH: {
    oggetto: '您的收据 - InternoUno',
    corpo: (n, d1, d2, l) =>
      `尊敬的 ${n}：\n\n以下是您 ${d1} 至 ${d2} 住宿的收据：\n${l}\n\n感谢您选择 InternoUno。`,
  },
};

function testoInvio(pren, link, lingua) {
  const lang = linguaDa(pren.telefono, lingua || pren.lingua);
  const m = MESSAGGI[lang] || MESSAGGI.EN;
  return {
    lingua: lang,
    oggetto: m.oggetto,
    testo: m.corpo(pren.nome || '', dataIt(pren.checkin), dataIt(pren.checkout), link),
  };
}

async function inviaEmail(env, destinatario, oggetto, testo) {
  const html = testo
    .split('\n')
    .map((r) => (r ? `<p style="margin:0 0 10px">${r}</p>` : ''))
    .join('');
  const target =
    `${LS_BASE}/?action=send`;
  const req = new Request(target, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'fisco-worker', 'X-App-Key': env.API_TOKEN || '' },
    body: JSON.stringify({ to: destinatario, subject: oggetto, html, account: 'business' }),
  });
  const res = env.LS ? await env.LS.fetch(req) : await fetch(req);
  const t = await res.text();
  if (!res.ok) throw new Error(`invio email HTTP ${res.status}: ${t.slice(0, 150)}`);
  return t.slice(0, 200);
}

/* ---------------------------------------------------------------- */
/* Proposte di abbinamento (match approssimato da validare)          */
/* ---------------------------------------------------------------- */
async function proposte(env, dal, al, opzioni = {}) {
  const margine = opzioni.margine ?? MARGINE_RICEVUTE;
  const maxGiorni = opzioni.giorni ?? 45;     // distanza max dall'arrivo
  const maxScarto = opzioni.scarto ?? 0.25;   // scarto max sull'importo (25%)
  const maxCand = opzioni.candidati ?? 5;

  const ricDal = dal;
  const ricAl = addGiorni(al, margine);

  const [prenotazioni, ricevute] = await Promise.all([
    fetchPrenotazioni(env, dal, al),
    fetchRicevute(env, ricDal, ricAl),
  ]);

  const stati = await leggiStati(env, prenotazioni.map((p) => p.id));

  // ricevute gia' impegnate da una decisione registrata
  const impegnate = new Set();
  for (const s of Object.values(stati)) {
    if (!s) continue;
    if (s.idtrx) impegnate.add(String(s.idtrx));
    for (const e of s.extra || []) impegnate.add(String(e.idtrx || e.id));
  }

  // il match esatto viene applicato prima: resta da proporre solo il resto
  const libere = prenotazioni.filter((p) => !stati[p.id] && !daFatturare(p));

  // le ricevute gia' collegate a una decisione registrata sono impegnate:
  // se restassero disponibili il motore potrebbe assegnarle una seconda volta
  const giaUsate = new Set();
  for (const s of Object.values(stati)) {
    if (!s) continue;
    if (s.idtrx) giaUsate.add(String(s.idtrx));
    for (const e of s.extra || []) giaUsate.add(String(e.idtrx || e.id));
  }
  const disponibiliPerMotore = ricevute.documenti.filter((r) => !giaUsate.has(String(r.id)));

  const esito = riconcilia(libere, disponibiliPerMotore);
  const abbinateOk = new Set(esito.abbinamenti.map((a) => a.prenotazione.id));
  for (const a of esito.abbinamenti) {
    impegnate.add(String(a.ricevuta.id));
    for (const e of a.extra || []) impegnate.add(String(e.id));
  }

  const scoperte = libere.filter((p) => !abbinateOk.has(p.id));
  const orfane = ricevute.documenti.filter(
    (r) => r.tipo === 'V' && !r.annullata && !impegnate.has(String(r.id))
  );

  // la ricevuta non precede mai l'arrivo: zero durante il soggiorno,
  // altrimenti giorni trascorsi dalla partenza
  const distanzaSoggiorno = (giornoRic, p) => {
    if (giornoRic < addGiorni(p.checkin, -anticipoConsentito(p.canale))) return 999;
    if (giornoRic <= p.checkout) return 0;
    return Math.round((new Date(giornoRic) - new Date(p.checkout)) / 86400000);
  };

  const lista = [];
  for (const p of scoperte) {
    const cand = [];
    for (const r of orfane) {
      const dGiorni = distanzaSoggiorno(r.giorno, p);
      if (Math.abs(dGiorni) > maxGiorni) continue; // ricevuta troppo lontana

      // confronto con la variante di tassa piu' vicina
      let base = p.attesoCents;
      let personeTassa = null;
      for (const v of p.variantiCents || []) {
        if (Math.abs(r.centesimi - v.cents) < Math.abs(r.centesimi - base)) {
          base = v.cents;
          personeTassa = v.persone;
        }
      }
      const dImporto = (r.centesimi - base) / 100;
      const scarto = Math.abs(r.centesimi - base) / Math.max(base, 1);
      if (scarto > maxScarto) continue;

      // punteggio: 100 = perfetto. Pesa piu' l'importo della data.
      const dArrivo = Math.abs(
        (new Date(r.giorno) - new Date(p.checkin)) / 86400000
      );
      const punti = Math.round(
        100 - scarto * 200 - Math.min(Math.abs(dGiorni), maxGiorni) * 0.8 -
          Math.min(dArrivo, 20) * 0.1
      );

      cand.push({
        idtrx: r.id,
        numero: r.numero,
        data: r.dataRaw,
        giorno: r.giorno,
        importo: r.importo,
        deltaImporto: Math.round(dImporto * 100) / 100,
        deltaGiorni: dGiorni,
        scartoPerc: Math.round(scarto * 1000) / 10,
        punti,
        // se lo scarto coincide con la tassa di soggiorno e' un indizio forte
        base: base / 100,
        personeTassa,
        indizio:
          Math.abs(dImporto) < 0.02 && personeTassa != null && personeTassa !== p.adulti
            ? `tassa per ${personeTassa} person${personeTassa === 1 ? 'a' : 'e'}`
            : Math.abs(dImporto) < 0.02
            ? 'importo esatto'
            : Math.abs(r.centesimi - p.attesoAltCents) < 2
            ? 'tassa inclusa'
            : Math.abs(dImporto) <= 50
            ? 'scarto di pochi centesimi'
            : '',
      });
    }
    if (!cand.length) continue;
    cand.sort((a, b) => b.punti - a.punti);
    lista.push({
      prenotazione: {
        id: p.id,
        nome: p.nome,
        canale: p.canale,
        checkin: p.checkin,
        checkout: p.checkout,
        notti: p.notti,
        camere: p.camere,
        totale: p.totale,
        cityTax: p.cityTax,
        atteso: p.atteso,
      },
      candidati: cand.slice(0, maxCand),
      migliore: cand[0].punti,
    });
  }

  lista.sort((a, b) => b.migliore - a.migliore);

  return {
    parametri: { giorni: maxGiorni, scarto: maxScarto },
    riepilogo: {
      scoperte: scoperte.length,
      conProposta: lista.length,
      senzaProposta: scoperte.length - lista.length,
      orfaneDisponibili: orfane.length,
    },
    proposte: lista,
  };
}

/* ---------------------------------------------------------------- */
/* Vista inversa: dalla ricevuta orfana alle prenotazioni candidate  */
/* ---------------------------------------------------------------- */
async function orfaneConCandidati(env, dal, al, opzioni = {}) {
  const margine = opzioni.margine ?? MARGINE_RICEVUTE;
  const maxGiorni = opzioni.giorni ?? 30;
  const maxScarto = opzioni.scarto ?? 0.3;
  const maxCand = opzioni.candidati ?? 8;

  const ricDal = dal;
  const ricAl = addGiorni(al, margine);

  const [prenotazioni, ricevute] = await Promise.all([
    fetchPrenotazioni(env, dal, al),
    fetchRicevute(env, ricDal, ricAl),
  ]);

  const stati = await leggiStati(env, prenotazioni.map((p) => p.id));
  const impegnate = new Set();
  for (const s of Object.values(stati)) {
    if (!s) continue;
    if (s.idtrx) impegnate.add(String(s.idtrx));
    for (const e of s.extra || []) impegnate.add(String(e.idtrx || e.id));
  }

  const libere = prenotazioni.filter((p) => !stati[p.id] && !daFatturare(p));

  // le ricevute gia' collegate a una decisione registrata sono impegnate:
  // se restassero disponibili il motore potrebbe assegnarle una seconda volta
  const giaUsate = new Set();
  for (const s of Object.values(stati)) {
    if (!s) continue;
    if (s.idtrx) giaUsate.add(String(s.idtrx));
    for (const e of s.extra || []) giaUsate.add(String(e.idtrx || e.id));
  }
  const disponibiliPerMotore = ricevute.documenti.filter((r) => !giaUsate.has(String(r.id)));

  const esito = riconcilia(libere, disponibiliPerMotore);
  const abbinate = new Set(esito.abbinamenti.map((a) => a.prenotazione.id));
  for (const a of esito.abbinamenti) {
    impegnate.add(String(a.ricevuta.id));
    for (const e of a.extra || []) impegnate.add(String(e.id));
  }

  const scoperte = libere.filter((p) => !abbinate.has(p.id));

  // le ricevute emesse in anticipo appartengono a soggiorni che finiscono
  // dopo il periodo: le confronto anche con quelli
  try {
    const dopo = await fetchPrenotazioni(env, addGiorni(al, 1), addGiorni(al, margine));
    const statiDopo = await leggiStati(env, dopo.map((p) => p.id));
    for (const s of Object.values(statiDopo)) if (s && s.idtrx) impegnate.add(String(s.idtrx));
    const esitoDopo = riconcilia(
      dopo.filter((p) => !statiDopo[p.id]),
      ricevute.documenti
    );
    for (const a of esitoDopo.abbinamenti) {
      impegnate.add(String(a.ricevuta.id));
      for (const e of a.extra || []) impegnate.add(String(e.id));
    }
  } catch {
    /* controllo aggiuntivo non riuscito: proseguo con i dati del periodo */
  }

  const orfane = ricevute.documenti.filter(
    (r) => r.tipo === 'V' && !r.annullata && !impegnate.has(String(r.id))
  );

  const distanza = (giornoRic, p) => {
    if (giornoRic < addGiorni(p.checkin, -anticipoConsentito(p.canale))) return 999;
    if (giornoRic <= p.checkout) return 0;
    return Math.round((new Date(giornoRic) - new Date(p.checkout)) / 86400000);
  };

  const lista = orfane.map((r) => {
    const cand = [];
    for (const p of scoperte) {
      const d = distanza(r.giorno, p);
      if (Math.abs(d) > maxGiorni) continue;

      // cerco la variante di tassa che meglio spiega l'importo
      let base = p.attesoCents;
      let personeTassa = null;
      for (const v of p.variantiCents || []) {
        if (Math.abs(r.centesimi - v.cents) < Math.abs(r.centesimi - base)) {
          base = v.cents;
          personeTassa = v.persone;
        }
      }
      const dImporto = (r.centesimi - base) / 100;
      const scarto = Math.abs(r.centesimi - base) / Math.max(base, 1);
      if (scarto > maxScarto) continue;

      const dArrivo = Math.abs(
        (new Date(r.giorno) - new Date(p.checkin)) / 86400000
      );
      const punti = Math.round(
        100 - scarto * 200 - Math.min(Math.abs(d), maxGiorni) * 0.9 -
          Math.min(dArrivo, 20) * 0.1
      );

      cand.push({
        id: p.id,
        nome: p.nome,
        canale: p.canale,
        checkin: p.checkin,
        checkout: p.checkout,
        notti: p.notti,
        adulti: p.adulti,
        bambini: p.bambini,
        camere: p.camere,
        totale: p.totale,
        atteso: p.atteso,
        base: base / 100,
        personeTassa,
        deltaImporto: Math.round(dImporto * 100) / 100,
        deltaGiorni: d,
        scartoPerc: Math.round(scarto * 1000) / 10,
        punti,
        indizio:
          Math.abs(dImporto) < 0.02 && personeTassa != null && personeTassa !== p.adulti
            ? `tassa per ${personeTassa} person${personeTassa === 1 ? 'a' : 'e'}`
            : Math.abs(dImporto) < 0.02
            ? 'importo esatto'
            : Math.abs(dImporto) <= 0.5
            ? 'scarto di centesimi'
            : '',
      });
    }
    cand.sort((a, b) => b.punti - a.punti);
    return {
      ricevuta: {
        idtrx: r.id,
        numero: r.numero,
        data: r.dataRaw,
        giorno: r.giorno,
        importo: r.importo,
      },
      candidati: cand.slice(0, maxCand),
      migliore: cand.length ? cand[0].punti : 0,
    };
  });

  lista.sort((a, b) => b.migliore - a.migliore);

  return {
    riepilogo: {
      orfane: orfane.length,
      conCandidati: lista.filter((x) => x.candidati.length).length,
      senzaCandidati: lista.filter((x) => !x.candidati.length).length,
      scoperteDisponibili: scoperte.length,
      totaleOrfane:
        Math.round(orfane.reduce((s, r) => s + r.centesimi, 0)) / 100,
    },
    orfane: lista,
    // elenco completo, per la ricerca manuale quando gli importi non tornano
    scoperte: scoperte.map((p) => ({
      id: p.id,
      nome: p.nome,
      canale: p.canale,
      checkin: p.checkin,
      checkout: p.checkout,
      notti: p.notti,
      camere: p.camere,
      totale: p.totale,
      atteso: p.atteso,
    })),
  };
}

/* ---------------------------------------------------------------- */
/* Ricevute duplicate (stesso importo a breve distanza)              */
/* ---------------------------------------------------------------- */
function oraDi(dataRaw) {
  const m = String(dataRaw).match(
    /(\d{2})\/(\d{2})\/(\d{4})[ T](\d{2}):(\d{2}):(\d{2})/
  );
  if (!m) return null;
  return new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6]}Z`).getTime();
}

async function duplicati(env, dal, al, opzioni = {}) {
  const margine = opzioni.margine ?? MARGINE_RICEVUTE;
  const ricevute = await fetchRicevute(env, dal, addGiorni(al, margine));
  const valide = ricevute.documenti.filter((r) => r.tipo === 'V' && !r.annullata);

  // per sapere quali sono gia' abbinate
  const prenotazioni = await fetchPrenotazioni(env, dal, al);
  const stati = await leggiStati(env, prenotazioni.map((p) => p.id));
  const usate = new Map();
  for (const [id, s] of Object.entries(stati)) {
    if (!s) continue;
    if (s.idtrx) usate.set(String(s.idtrx), id);
    for (const e of s.extra || []) usate.set(String(e.idtrx || e.id), id);
  }
  const libere = prenotazioni.filter((p) => !stati[p.id] && !daFatturare(p));

  // le ricevute gia' collegate a una decisione registrata sono impegnate:
  // se restassero disponibili il motore potrebbe assegnarle una seconda volta
  const giaUsate = new Set();
  for (const s of Object.values(stati)) {
    if (!s) continue;
    if (s.idtrx) giaUsate.add(String(s.idtrx));
    for (const e of s.extra || []) giaUsate.add(String(e.idtrx || e.id));
  }
  const disponibiliPerMotore = ricevute.documenti.filter((r) => !giaUsate.has(String(r.id)));

  const esito = riconcilia(libere, disponibiliPerMotore);
  for (const a of esito.abbinamenti) {
    usate.set(String(a.ricevuta.id), a.prenotazione.id);
    for (const e of a.extra || []) usate.set(String(e.id), a.prenotazione.id);
  }

  const nomi = new Map(prenotazioni.map((p) => [p.id, p]));

  const perImporto = new Map();
  for (const r of valide) {
    if (!perImporto.has(r.centesimi)) perImporto.set(r.centesimi, []);
    perImporto.get(r.centesimi).push(r);
  }

  const gruppi = [];
  for (const [cents, lista] of perImporto) {
    if (lista.length < 2) continue;
    const ord = [...lista].sort((a, b) => (oraDi(a.dataRaw) || 0) - (oraDi(b.dataRaw) || 0));

    // spezzo in blocchi di documenti ravvicinati (max 36 ore fra uno e l'altro)
    let blocco = [ord[0]];
    const chiudi = () => {
      if (blocco.length < 2) return;
      const t0 = oraDi(blocco[0].dataRaw);
      const t1 = oraDi(blocco[blocco.length - 1].dataRaw);
      const secondi = (t1 - t0) / 1000;
      const livello = secondi <= 300 ? 'certo' : secondi <= 90000 ? 'probabile' : 'dubbio';
      const abbinateN = blocco.filter((r) => usate.has(String(r.id))).length;
      gruppi.push({
        importo: cents / 100,
        conteggio: blocco.length,
        abbinate: abbinateN,
        // se ogni documento ha la sua prenotazione non e' un duplicato:
        // tipicamente sono emissioni separate per camera
        legittimo: abbinateN === blocco.length,
        eccedenza: Math.round(((blocco.length - 1) * cents) / 100 * 100) / 100,
        distanzaSecondi: Math.round(secondi),
        livello,
        ricevute: blocco.map((r) => {
          const idPren = usate.get(String(r.id));
          const p = idPren ? nomi.get(idPren) : null;
          return {
            idtrx: r.id,
            numero: r.numero,
            data: r.dataRaw,
            importo: r.importo,
            abbinata: !!idPren,
            prenotazione: p
              ? { id: p.id, nome: p.nome, checkin: p.checkin, checkout: p.checkout }
              : null,
          };
        }),
      });
      blocco = [];
    };
    for (let i = 1; i < ord.length; i++) {
      const gap = (oraDi(ord[i].dataRaw) - oraDi(ord[i - 1].dataRaw)) / 1000;
      if (gap <= 129600) blocco.push(ord[i]);
      else {
        chiudi();
        blocco = [ord[i]];
      }
    }
    chiudi();
  }

  gruppi.sort((a, b) => b.eccedenza - a.eccedenza);

  const sospetti = gruppi.filter((g) => !g.legittimo);
  const perLivello = (l) => sospetti.filter((g) => g.livello === l);
  return {
    riepilogo: {
      gruppi: sospetti.length,
      certi: perLivello('certo').length,
      probabili: perLivello('probabile').length,
      dubbi: perLivello('dubbio').length,
      legittimi: gruppi.length - sospetti.length,
      eccedenzaTotale:
        Math.round(sospetti.reduce((s, g) => s + g.eccedenza, 0) * 100) / 100,
      eccedenzaCerti:
        Math.round(perLivello('certo').reduce((s, g) => s + g.eccedenza, 0) * 100) / 100,
    },
    gruppi: sospetti,
    legittimi: gruppi.filter((g) => g.legittimo),
  };
}

/* ---------------------------------------------------------------- */
/* Emissione automatica giornaliera                                   */
/* ---------------------------------------------------------------- */

// Clienti ricorrenti con trattamento fisso, riconosciuti dall'indirizzo
// email o dal nome quando l'email manca.
// FIC e CAF non sono piu' chiusi in automatico: le fatture si emettono da qui,
// quindi devono restare in elenco finche' non vengono fatturate davvero
const REGOLE_CLIENTI = [
  { email: 'cladio@gimail.com', stato: 'esclusa', nota: 'Ballatore: nessuna ricevuta' },
  { nome: 'felici', stato: 'esclusa', nota: 'Felici: nessuna ricevuta' },
];

function regolaCliente(p) {
  const em = String(p.email || '').toLowerCase().trim();
  const nm = String(p.nome || '').toLowerCase();
  for (const r of REGOLE_CLIENTI) {
    if (r.email && em === r.email) return r;
    if (r.nome && nm.includes(r.nome)) return r;
  }
  return null;
}

// Canali dove il pagamento è garantito dal portale
// Dal 24 luglio 2026 le ricevute vengono emesse dall'automatismo o a mano, e lo
// stato viene sempre scritto in KV. Prima di quella data le ricevute venivano
// fatte a mano e il match per importo e' l'unico modo di ritrovarle, quindi resta
// attivo. Oltre la soglia non si abbina piu' nulla: un falso positivo farebbe
// saltare l'emissione automatica senza che nessuno se ne accorga.
const SOGLIA_MATCH = '2026-07-24';

const CANALI_GARANTITI = ['booking.com', 'airbnb', 'expedia', 'expedia affiliate network', 'hotels.com'];

// Somma i pagamenti registrati per una prenotazione leggendo le notifiche
// di Amenitiz nella casella di posta (acconti e saldi possono essere piu' d'uno)
async function pagamentiRegistrati(env, bookingId) {
  if (!env.LS) return null;
  const q = `subject:"Nuovo pagamento AmenitizPay" "${bookingId}"`;
  const target = `${LS_BASE}/?action=gmailCerca&q=${encodeURIComponent(q)}&max=20`;
  try {
    const res = await env.LS.fetch(new Request(target, { headers: { 'User-Agent': 'fisco-worker', 'X-App-Key': env.API_TOKEN || '' } }));
    if (!res.ok) return null;
    const d = await res.json();
    if (!d.ok) return null;

    let totale = 0;
    const voci = [];
    for (const m of d.messaggi || []) {
      // la notifica riguarda questa prenotazione?
      const rif = m.testo.match(/ID pagamento:\s*(\d+)/);
      if (!rif || rif[1] !== String(bookingId)) continue;
      const imp = m.testo.match(/Importo pagamento:\s*([\d.,]+)/);
      if (!imp) continue;
      const val = parseFloat(imp[1].replace(/\./g, '').replace(',', '.'));
      if (!isFinite(val)) continue;
      totale += val;
      voci.push({ importo: val, data: m.data });
    }
    return { totale: Math.round(totale * 100) / 100, voci };
  } catch {
    return null;
  }
}

// Verifica che non esista gia' un documento per quella prenotazione:
// controlla sia le decisioni registrate sia le ricevute del cassetto fiscale

function haGiaDocumento(riga) {
  return riga.stato !== 'da_emettere' && riga.stato !== 'futura';
}

// controllo giornaliero: avvisa su Telegram solo se qualcosa non torna
async function controlloConsegne(env) {
  try {
    const r = await verificaConsegne(env, 15);
    if (r && r.errore && env.FISCO_KV) {
      await env.FISCO_KV.put(
        'fisco:verifica:ultima',
        JSON.stringify({ istante: new Date().toISOString(), esito: 'errore', errore: r.errore, daControllare: [] })
      );
    }
    if (!r || r.errore || !r.daControllare || !r.daControllare.length) return;
    const righe = r.daControllare
      .map((x) => `• *${x.numero}* — ${x.stato}${x.idSdi ? ` (SdI ${x.idSdi})` : ', mai trasmessa'}, da ${x.giorni} gg`)
      .join('\n');
    await avvisaTelegram(
      env,
      `⚠️ *Fatture da controllare*\n\nQueste risultano nel registro ma non nel cassetto:\n\n${righe}`
    );
  } catch {
    /* il controllo non deve mai far fallire il cron */
  }
}


const TG_BASE = 'https://tg-worker.f-castiglioni.workers.dev';

// avviso su Telegram per le ricevute che restano da fare a mano
async function avvisaTelegram(env, testo) {
  // l'avviso parte come notifica push; Telegram resta solo come ripiego se nessun dispositivo lo riceve
  try {
    const pulito = String(testo).replace(/[*_`]/g, '');
    const righe = pulito.split('\n');
    const r = await inviaPush(env, { title: righe.length > 1 && righe[0].length < 60 ? righe[0] : 'Cassa', body: righe.length > 1 && righe[0].length < 60 ? righe.slice(1).join('\n') : pulito });
    if (r && r.inviati > 0) return true;
  } catch { /* se la push non parte, si usa Telegram */ }
  if (!env.TELEGRAM_BOT_TOKEN) return false;
  try {
    const req = new Request(`${TG_BASE}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth': env.TELEGRAM_BOT_TOKEN },
      body: JSON.stringify({
        text: testo,
        parse_mode: 'Markdown',
        buttons: [{ label: 'Apri Cassa', url: 'https://fly98.github.io/Analisi/fisco.html' }],
      }),
    });
    const res = env.TG ? await env.TG.fetch(req) : await fetch(req);
    const d = await res.json();
    return !!d.sent;
  } catch {
    return false;
  }
}

async function emissioneAutomatica(env, giornoRif, soloProva = false) {
  const oggi = giornoRif || giorno(new Date());
  // guardo i checkout degli ultimi giorni, per recuperare eventuali salti
  const dal = addGiorni(oggi, -3);
  const dati = await elenco(env, addGiorni(dal, -20), oggi, MARGINE_RICEVUTE);

  const daTrattare = dati.righe.filter(
    (p) => p.checkout >= dal && p.checkout <= oggi && !haGiaDocumento(p)
  );

  const esito = { data: oggi, esaminate: daTrattare.length, emesse: [], segnate: [], sospese: [], errori: [], daMano: [] };

  for (const p of daTrattare) {
    try {
      // 1. clienti con trattamento fisso
      const reg = regolaCliente(p);
      if (reg) {
        if (!soloProva) await scriviStato(env, p.id, { stato: reg.stato, nota: reg.nota + ' (automatico)' });
        esito.segnate.push({ id: p.id, nome: p.nome, stato: reg.stato, motivo: reg.nota });
        continue;
      }

      const canale = String(p.canale || '').toLowerCase();
      let procedi = false;
      let motivo = '';

      // 2. portali: pagamento garantito
      if (CANALI_GARANTITI.includes(canale)) {
        procedi = true;
        motivo = 'canale con pagamento garantito';
      } else {
        // 3. dirette: emetto solo se risulta saldata
        const pag = await pagamentiRegistrati(env, p.id);
        if (pag && pag.totale > 0) {
          const scarto = Math.abs(pag.totale - p.totale);
          if (scarto <= 0.5) {
            procedi = true;
            motivo = `saldata (${pag.voci.length} pagament${pag.voci.length === 1 ? 'o' : 'i'} per ${pag.totale.toFixed(2)} €)`;
          } else {
            esito.sospese.push({
              id: p.id, nome: p.nome, canale: p.canale,
              motivo: `pagamento parziale: ${pag.totale.toFixed(2)} su ${p.totale.toFixed(2)} €`,
            });
            continue;
          }
        } else {
          esito.sospese.push({
            id: p.id, nome: p.nome, canale: p.canale,
            motivo: 'nessun pagamento registrato nelle notifiche',
          });
          continue;
        }
      }

      if (!procedi) continue;

      if (soloProva) {
        esito.emesse.push({ id: p.id, nome: p.nome, importo: p.atteso, motivo, prova: true });
        continue;
      }

      const res = await emettiDocumento(env, p, { pagamento: 'PE' });
      await scriviStato(env, p.id, {
        stato: 'emessa',
        idtrx: res.idtrx,
        numero: res.progressivo,
        data: oggi,
        importo: res.totale,
        nota: `emessa automaticamente: ${motivo}`,
      });

      // invio al cliente se ho un recapito
      let inviata = false;
      if (p.email) {
        try {
          const token = await creaLink(env, res.idtrx, p.nome);
          const link = `https://fisco-worker.f-castiglioni.workers.dev/r/${token}`;
          const msg = testoInvio(p, link, p.lingua);
          await inviaEmail(env, p.email, msg.oggetto, msg.testo);
          inviata = true;
        } catch {
          /* la ricevuta resta emessa anche se l'invio fallisce */
        }
      }

      esito.emesse.push({
        id: p.id, nome: p.nome, numero: res.progressivo,
        importo: res.totale, motivo, emailInviata: inviata,
      });
    } catch (err) {
      esito.errori.push({ id: p.id, nome: p.nome, errore: err.message });
    }
  }

  // quello che il giro non ha risolto resta da fare a mano
  const risolte = new Set([...esito.emesse, ...esito.segnate].map((x) => String(x.id)));
  for (const p of daTrattare) {
    if (risolte.has(String(p.id))) continue;
    const sos = esito.sospese.find((s2) => String(s2.id) === String(p.id));
    const err = esito.errori.find((e) => String(e.id) === String(p.id));
    esito.daMano.push({
      id: p.id, nome: p.nome, canale: p.canale, checkout: p.checkout,
      importo: Number(p.atteso || 0),
      motivo: (sos && sos.motivo) || (err && `errore: ${err.errore}`) || 'non trattata dall\u2019automatismo',
      oggi: p.checkout === oggi,
    });
  }

  // riepilogo giornaliero a me stesso
  if (!soloProva && (esito.emesse.length || esito.sospese.length || esito.errori.length || esito.daMano.length)) {
    const righe = [];
    righe.push(`Emissione automatica del ${dataIt(oggi)}`);
    righe.push('');
    if (esito.emesse.length) {
      righe.push(`RICEVUTE EMESSE: ${esito.emesse.length}`);
      for (const e of esito.emesse) {
        righe.push(`· ${e.numero} — ${e.nome || 'senza nome'} — ${e.importo.toFixed(2)} €${e.emailInviata ? ' (inviata al cliente)' : ''}`);
      }
      righe.push('');
    }
    if (esito.segnate.length) {
      righe.push(`CHIUSE SENZA RICEVUTA: ${esito.segnate.length}`);
      for (const s of esito.segnate) righe.push(`· ${s.nome || 'senza nome'} — ${s.motivo}`);
      righe.push('');
    }
    if (esito.daMano.length) {
      const diOggi = esito.daMano.filter((x) => x.oggi);
      const arretrate = esito.daMano.filter((x) => !x.oggi);
      righe.push(`DA EMETTERE A MANO: ${esito.daMano.length}`);
      if (diOggi.length) {
        righe.push(`Partenze di oggi rimaste senza ricevuta: ${diOggi.length}`);
        for (const x of diOggi) {
          righe.push(`· ${x.nome || 'senza nome'} (${x.canale}) — ${x.importo.toFixed(2)} € — ${x.motivo}`);
        }
      }
      if (arretrate.length) {
        righe.push(`Partenze dei giorni scorsi ancora aperte: ${arretrate.length}`);
        for (const x of arretrate) {
          righe.push(`· ${x.nome || 'senza nome'} (${x.canale}) — partenza ${dataIt(x.checkout)} — ${x.importo.toFixed(2)} € — ${x.motivo}`);
        }
      }
      righe.push('');
    }
    if (esito.errori.length) {
      righe.push(`ERRORI: ${esito.errori.length}`);
      for (const e of esito.errori) righe.push(`· ${e.nome || e.id} — ${e.errore}`);
    }
    try {
      await inviaEmail(env, 'info@interno1.it', `Cassa · ${esito.emesse.length} ricevute emesse${esito.daMano.length ? ` · ${esito.daMano.length} da fare a mano` : ''}`, righe.join('\n'));
    } catch {
      /* il riepilogo è secondario rispetto all'emissione */
    }

    // gli errori li segnalo subito, il resto confluisce nel promemoria delle 13
    if (esito.errori.length) {
      const m = [`🧾 *Cassa · ${dataIt(oggi)}*`, ''];
      m.push(`❌ *${esito.errori.length} emissioni non riuscite:*`);
      for (const e of esito.errori.slice(0, 5)) m.push(`· ${e.nome || e.id} — ${e.errore}`);
      await avvisaTelegram(env, m.join('\n'));
    }
  }

  return esito;
}

/* ---------------------------------------------------------------- */
/* Fatture elettroniche                                              */
/* ---------------------------------------------------------------- */
const FE_BASE = 'https://dwadmin.telnetdata.it/api/invoiceApi';
const FE_SERIE = 'FE';          // serie separata da quella di Aruba (FPR)
const FE_REGIME = 'RF11';       // agenzie viaggi e turismo, art. 74-ter
const FE_REGIME_TESTO = 'RF11 · Agenzie viaggi e turismo (art. 74-ter, DPR 633/72)';
const CONTO = {
  iban: 'IT19S0326803207052335873720',
  bic: 'SELBIT2BXXX',
  banca: 'Banca Sella',
};
const RECAPITI = { telefono: '3331543234', email: 'info@interno1.it' };

async function datacashFE(env, path, payload) {
  const res = await fetch(FE_BASE + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Datacash-Key': env.DATACASH_KEY,
      Accept: 'application/json',
    },
    body: JSON.stringify({ ade_credentials_encrypted: credenziali(env), ...payload }),
  });
  const testo = await res.text();
  let dati = null;
  try {
    dati = JSON.parse(testo);
  } catch {
    /* alcune risposte non sono JSON */
  }
  if (!dati) throw new Error(`Fatture ${path} HTTP ${res.status}: ${testo.slice(0, 200)}`);
  if (dati.errore) {
    throw new Error(`${dati.errore.codice || ''} ${dati.errore.descrizione || ''}`.trim());
  }
  // La documentazione Telnet Data descrive la risposta di /sendInvoice/ con i
  // campi annidati dentro "fatture": { nome, idSdi, esito, errori,
  // invoiceXmlSeal }. In pratica alcune risposte li espongono al primo
  // livello. Normalizzo entrambe le forme, altrimenti errori e idSdi
  // finiscono ignorati e una trasmissione fallita passa per riuscita.
  const dettaglio = Array.isArray(dati.fatture)
    ? dati.fatture[0] || {}
    : dati.fatture && typeof dati.fatture === 'object'
      ? dati.fatture
      : null;
  const piatto = dettaglio ? { ...dati, ...dettaglio } : dati;
  if (Array.isArray(piatto.errori) && piatto.errori.length) {
    const d = piatto.errori
      .map((e) => (typeof e === 'string' ? e : `${e.codice || ''} ${e.descrizione || e.messaggio || ''}`.trim()))
      .join('; ');
    throw new Error(d || 'documento rifiutato senza dettagli');
  }
  if (!res.ok) {
    throw new Error(`Fatture ${path} HTTP ${res.status}: ${testo.slice(0, 200)}`);
  }
  piatto.__grezza = testo.slice(0, 800);
  return piatto;
}

// Confronta il registro locale col cassetto e marca cio' che risulta davvero
// arrivato. Il cassetto e' lento di giorni: un documento recente che non c'e'
// ancora NON e' un problema, lo diventa dopo GIORNI_TOLLERANZA.
// Con identificativo SdI il documento e' gia' arrivato al Sistema di
// Interscambio: l'assenza dal cassetto e' solo lentezza dell'Agenzia, che puo'
// superare la settimana (le FE 4-7/26 del 27/07 sono comparse il 5/08, 9 giorni).
// Senza identificativo, invece, non c'e' prova di nulla e va guardato subito.
const GIORNI_TOLLERANZA = 15;
const GIORNI_TOLLERANZA_SENZA_SDI = 1;

async function verificaConsegne(env, giorni) {
  const fine = giorno(new Date());
  const inizio = addGiorni(fine, -(giorni || 10));
  let nelCassetto = new Map();
  try {
    const r = await fetch(`${FE_BASE}/findInvoices/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Datacash-Key': env.DATACASH_KEY },
      body: JSON.stringify({
        ade_credentials_encrypted: credenziali(env),
        tipo: 'emesse',
        start: inizio,
        end: fine,
      }),
    });
    const d = await r.json();
    nelCassetto = new Map(((d && d.fatture) || []).map((f) => [String(f.numeroFattura || '').trim(), f]));
  } catch (e) {
    return { errore: 'cassetto non raggiungibile: ' + String(e.message || e) };
  }

  const el = await env.FISCO_KV.list({ prefix: 'fisco:fenum:' });
  const confermate = [];
  const attesa = [];
  const daControllare = [];
  for (const k of el.keys) {
    const num = k.name.replace('fisco:fenum:', '');
    const rec = (await env.FISCO_KV.get(k.name, 'json')) || {};
    if (!rec.data || rec.data < inizio) continue;
    const trovata = nelCassetto.get(num);
    if (trovata) {
      await env.FISCO_KV.put(k.name, JSON.stringify({ ...rec, confermata: true, idFattura: trovata.idFattura }));
      confermate.push(num);
      continue;
    }
    const eta = Math.round((Date.parse(fine) - Date.parse(rec.data)) / 86400000);
    const voce = { numero: num, stato: rec.stato, data: rec.data, idSdi: rec.idSdi || null, giorni: eta };
    // senza identificativo SdI il documento non e' mai partito: da vedere subito.
    // Con identificativo, si aspetta che il cassetto si aggiorni.
    const limite = rec.idSdi ? GIORNI_TOLLERANZA : GIORNI_TOLLERANZA_SENZA_SDI;
    if (rec.stato === 'incerta' || rec.stato === 'errore' || eta >= limite) {
      daControllare.push(voce);
    } else {
      attesa.push(voce);
    }
  }
  const esito = { periodo: [inizio, fine], confermate, attesa, daControllare };
  // ogni esecuzione lascia traccia, sia dal cron sia richiamata a mano
  await env.FISCO_KV.put(
    'fisco:verifica:ultima',
    JSON.stringify({
      istante: new Date().toISOString(),
      esito: 'ok',
      confermate: confermate.length,
      attesa: attesa.length,
      daControllare,
    })
  );
  return esito;
}


// numerazione della serie FE, indipendente da quella usata su Aruba
async function prossimoNumeroFE(env, anno) {
  const chiave = `fisco:numeroFE:${anno}`;
  const attuale = parseInt((await env.FISCO_KV.get(chiave)) || '0', 10);
  let n = attuale + 1;
  // Salto i numeri gia' impegnati: quelli con una copia conservata (emessi) e
  // quelli con un invio rimasto in sospeso, di cui non possiamo sapere se sia
  // partito. Un buco nella numerazione e' innocuo, un doppione no.
  for (let i = 0; i < 50; i++) {
    const num = `${FE_SERIE} ${n}/${anno}`;
    if (await env.FISCO_KV.get(`fisco:fatt:${num}`)) { n++; continue; }
    const marc = await env.FISCO_KV.get(`fisco:fenum:${num}`, 'json');
    if (marc && ['inviata','in corso','incerta'].includes(marc.stato)) { n++; continue; }
    break;
  }
  return { chiave, numero: n };
}

async function confermaNumeroFE(env, chiave, numero) {
  await env.FISCO_KV.put(chiave, String(numero));
}

async function emettiFattura(env, dati) {
  const cliente = dati.cliente || {};
  if (!cliente.denominazione && !(cliente.nome && cliente.cognome)) {
    throw new Error('dati del cliente incompleti');
  }
  // Privato senza partita IVA: il tracciato prevede codice destinatario
  // '0000000', il SDI deposita la fattura nella sua area riservata e noi gli
  // consegniamo la copia di cortesia.
  if (!cliente.codiceDestinatario && !cliente.pec && cliente.cf && !cliente.piva) {
    cliente.codiceDestinatario = '0000000';
  }
  // Cliente estero: il tracciato prevede sette X come codice destinatario.
  // L'invio al SDI assolve anche la comunicazione delle operazioni
  // transfrontaliere che una volta era l'esterometro.
  const estero = String(cliente.nazione || 'IT').toUpperCase() !== 'IT';
  if (estero && !cliente.codiceDestinatario && !cliente.pec) {
    cliente.codiceDestinatario = 'XXXXXXX';
  }
  if (!cliente.codiceDestinatario && !cliente.pec) {
    throw new Error('serve il codice destinatario oppure la PEC');
  }

  const righe = (dati.righe || []).filter((r) => Number(r.prezzo) > 0);
  if (!righe.length) throw new Error('nessuna riga da fatturare');

  const anno = String(new Date().getFullYear()).slice(2);
  const { chiave, numero } = await prossimoNumeroFE(env, anno);
  const proposto = `${FE_SERIE} ${numero}/${anno}`;
  const numeroDoc = dati.numero || proposto;

  // il numero arriva dal modulo: se è quello proposto il contatore deve avanzare,
  // se è stato cambiato a mano tengo comunque traccia del progressivo più alto
  const usato = numeroDoc.match(/(\d+)\/(\d{2})$/);
  const progressivo = usato && usato[2] === anno ? parseInt(usato[1], 10) : numero;

  // Nel tracciato della fattura il prezzo unitario e' l'IMPONIBILE:
  // gli importi inseriti sono comprensivi di IVA, quindi la scorporo.
  const elementiContabili = righe.map((r) => {
    const al = String(r.aliquota || '10');
    const esente = /^N/.test(al);
    const perc = esente ? 0 : parseInt(al, 10);
    const lordo = Number(r.prezzo);
    const imponibile = esente ? lordo : Math.round((lordo / (1 + perc / 100)) * 100) / 100;
    return {
      aliquotaIVA: al,
      percentualeIva: perc,
      descrizione: String(r.descrizione || 'Soggiorno').slice(0, 200),
      prezzoUnitario: imponibile,
      quantita: Number(r.quantita || 1),
    };
  });

  // il totale che il cliente paga resta quello inserito
  const totale =
    Math.round(righe.reduce((s, r) => s + Number(r.prezzo) * Number(r.quantita || 1), 0) * 100) / 100;

  const corpo = {
    test: !!dati.prova,
    customer: {
      // campo vuoto = file scartato, la lezione della causale
      ...(cliente.denominazione ? { denominazione: cliente.denominazione } : {}),
      ...(cliente.nome ? { nome: cliente.nome } : {}),
      ...(cliente.cognome ? { cognome: cliente.cognome } : {}),
      codiceFiscale: cliente.cf || cliente.piva || '',
      // i due recapiti si escludono: un campo vuoto fa scartare il file
      ...(cliente.codiceDestinatario
        ? { codiceDestinatario: cliente.codiceDestinatario }
        : { pec: cliente.pec }),
      indirizzoCompleto: {
        indirizzo: cliente.indirizzo || '',
        // per l'estero il CAP convenzionale e' 00000 e la provincia,
        // che e' un dato italiano, non va indicata
        cap: cliente.cap || (estero ? '00000' : ''),
        comune: cliente.comune || '',
        ...(estero || !cliente.provincia ? {} : { provincia: cliente.provincia }),
        nazione: (cliente.nazione || 'IT').toUpperCase(),
      },
    },
    fiscalRegime: FE_REGIME,
    elementsInvoice: [
      {
        datiGenerali: {
          valuta: 'EUR',
          numero: numeroDoc,
          tipoDocumento: dati.tipoDocumento || 'TD01',
          // Testo puro, mai un array (uscirebbe con parentesi e apici) e mai
          // stringa vuota: <Causale></Causale> fa scartare il file dal SDI
          // con codice 00200. Se non c'e' causale, il campo non si manda.
          ...(dati.causale ? { causale: String(dati.causale).slice(0, 200) } : {}),
        },
        elementiContabili,
        datiPagamento: [
          {
            condizioniPagamento: 'TP02',
            dettaglioPagamento: [
              {
                importoPagamento: totale,
                modalitaPagamento: dati.modalitaPagamento || 'MP08',
                ...((dati.modalitaPagamento || '') === 'MP05'
                  ? { iban: dati.iban || CONTO.iban }
                  : {}),
              },
            ],
          },
        ],
      },
    ],
  };

  // --- Paracadute prima di trasmettere --------------------------------
  // 1) coerenza aritmetica: la somma di imponibili e imposta deve fare
  //    esattamente il totale dichiarato. Senza questo controllo e' uscita
  //    la FE 1/26, che dichiarava 200,00 ma sommava 218,00.
  const calcolato =
    Math.round(
      elementiContabili.reduce(
        (s, e) => s + e.prezzoUnitario * e.quantita * (1 + e.percentualeIva / 100),
        0
      ) * 100
    ) / 100;
  if (Math.abs(calcolato - totale) > 0.02) {
    throw new Error(
      `documento incoerente: le righe sommano ${calcolato.toFixed(2)} ma il totale e' ${totale.toFixed(2)}`
    );
  }

  // 2) il numero non deve essere gia' stato usato: e' il difetto che ha
  //    fatto uscire due FE 2/26 con contenuti diversi
  if (env.FISCO_KV) {
    const gia = await env.FISCO_KV.get(`fisco:fenum:${numeroDoc}`, 'json');
    if (gia && gia.stato === 'inviata') {
      throw new Error(
        `il numero ${numeroDoc} risulta gia' trasmesso il ${gia.data} per ${gia.totale} EUR: usa un numero nuovo`
      );
    }
    if (gia && gia.stato === 'incerta') {
      throw new Error(
        `il numero ${numeroDoc} ha una trasmissione non confermata del ${gia.data}: verifica sul portale dell'Agenzia, poi usa un numero nuovo`
      );
    }
    if (gia && gia.stato === 'in corso') {
      // Il cassetto AdE ci mette giorni a mostrare le fatture appena inviate,
      // quindi la sua assenza NON prova che il documento non sia partito.
      // Meglio bruciare il numero: l'app ne propone gia' uno nuovo da sola.
      throw new Error(
        `il numero ${numeroDoc} ha un invio rimasto in sospeso del ${gia.data} e non e' possibile sapere se sia partito: usa il numero successivo, che l'app propone da sola`
      );
    }
    // i numeri emessi prima che esistessero i marcatori si riconoscono
    // dalla copia di cortesia conservata
    const copiaVecchia = await env.FISCO_KV.get(`fisco:fatt:${numeroDoc}`);
    if (!gia && copiaVecchia) {
      throw new Error(`il numero ${numeroDoc} risulta gia' emesso: usa un numero nuovo`);
    }
  }

  // 3) in prova non si trasmette nulla: la modalita' test dell'API
  //    consegnava comunque il documento al destinatario reale
  if (dati.prova) {
    return {
      ok: true,
      numero: numeroDoc,
      totale,
      prova: true,
      verificato: true,
      messaggio: 'Controlli superati. Nessun documento e\u2019 stato trasmesso.',
    };
  }

  // REGISTRO LOCALE — e' questo, non il cassetto AdE, la fonte di verita' su
  // cosa abbiamo trasmesso. L'Agenzia ci mette giorni a mostrare le fatture
  // appena inviate, quindi la sua assenza non prova nulla.
  // Scrivo tutto PRIMA della chiamata: se l'esecuzione si interrompe dopo che
  // DataCash ha gia' accettato il documento, la traccia resta comunque.
  const copia = {
    numero: numeroDoc,
    data: giorno(new Date()),
    tipoDocumento: dati.tipoDocumento || 'TD01',
    cliente,
    righe: righe.map((r) => ({
      descrizione: r.descrizione,
      quantita: Number(r.quantita || 1),
      prezzo: Number(r.prezzo),
      aliquota: String(r.aliquota || '10'),
    })),
    riepilogo: elementiContabili.map((e) => ({
      aliquota: e.aliquotaIVA,
      imponibile: Math.round(e.prezzoUnitario * e.quantita * 100) / 100,
      imposta: Math.round(e.prezzoUnitario * e.quantita * (e.percentualeIva / 100) * 100) / 100,
    })),
    totale,
    modalitaPagamento: dati.modalitaPagamento || 'MP08',
    iban: (dati.modalitaPagamento || '') === 'MP05' ? dati.iban || CONTO.iban : '',
  };

  const scriviRegistro = async (stato, extra) => {
    if (!env.FISCO_KV) return;
    await env.FISCO_KV.put(
      `fisco:fenum:${numeroDoc}`,
      JSON.stringify({
        stato,
        data: giorno(new Date()),
        istante: new Date().toISOString(),
        tipoDocumento: dati.tipoDocumento || 'TD01',
        cliente: cliente.denominazione || `${cliente.nome || ''} ${cliente.cognome || ''}`.trim(),
        totale,
        ...(extra || {}),
      })
    );
  };

  if (env.FISCO_KV) {
    await scriviRegistro('in corso');
    // non sovrascrivo mai una copia esistente
    const esistente = await env.FISCO_KV.get(`fisco:fatt:${numeroDoc}`);
    if (!esistente) await env.FISCO_KV.put(`fisco:fatt:${numeroDoc}`, JSON.stringify(copia));
  }

  let res;
  try {
    res = await datacashFE(env, '/sendInvoice/', corpo);
  } catch (e) {
    await scriviRegistro('errore', { errore: String(e.message || e) });
    // niente e' stato trasmesso: tolgo la copia scritta prima dell'invio,
    // altrimenti il numero risulta impegnato e viene saltato per sempre
    if (env.FISCO_KV) await env.FISCO_KV.delete(`fisco:fatt:${numeroDoc}`);
    throw e;
  }
  // Senza identificativo SdI non abbiamo alcuna prova che il documento sia
  // arrivato al Sistema di Interscambio: non lo dichiaro riuscito. Lo stato
  // resta 'incerta' e il numero resta bloccato, perche' non sappiamo se sia
  // partito o no.
  const idSdi = res && (res.idSdi || res.idsdi || res.id_sdi);
  if (!idSdi) {
    await scriviRegistro('incerta', { risposta: (res && res.__grezza) || JSON.stringify(res || {}).slice(0, 500) });
    if (!dati.prova) await confermaNumeroFE(env, chiave, Math.max(progressivo, numero));
    throw new Error(
      `${numeroDoc}: il fornitore ha risposto senza identificativo SdI, quindi non e' possibile confermare la trasmissione. Verifica sul portale dell'Agenzia prima di riemettere: il numero resta bloccato.`
    );
  }
  await scriviRegistro('inviata', { idSdi, file: res && res.nome, risposta: res && res.__grezza });

  // il numero si consuma solo se la fattura è stata davvero trasmessa
  if (!dati.prova) await confermaNumeroFE(env, chiave, Math.max(progressivo, numero));

  // la copia di cortesia e' gia' stata scritta nel registro, prima dell'invio

  // memorizzo il cliente per le volte successive
  const chiaveAna = cliente.piva || cliente.cf;
  if (chiaveAna && env.FISCO_KV) {
    const ana = (await env.FISCO_KV.get('fisco:clienti', 'json')) || {};
    ana[chiaveAna] = { ...(ana[chiaveAna] || {}), ...cliente };
    await env.FISCO_KV.put('fisco:clienti', JSON.stringify(ana));
  }

  return { ...res, numero: numeroDoc, totale, prova: !!dati.prova };
}

/* ---------------------------------------------------------------- */
/* Copia leggibile della fattura                                     */
/* ---------------------------------------------------------------- */

// nell'XML firmato il contenuto è racchiuso nella busta PKCS#7:
// estraggo la parte testuale e la leggo con espressioni regolari
function testoXml(buf) {
  const t = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  const i = t.indexOf('<?xml');
  if (i < 0) return t;
  // la busta firmata contiene byte binari dopo il documento:
  // taglio esattamente alla chiusura della fattura
  const chiusure = ['</FatturaElettronica>', '</ns2:FatturaElettronica>', '</p:FatturaElettronica>'];
  let x = t.slice(i);
  for (const c of chiusure) {
    const j = t.indexOf(c, i);
    if (j > 0) { x = t.slice(i, j + c.length); break; }
  }
  // la busta spezza il contenuto in segmenti e vi intercala byte di controllo,
  // che finiscono anche dentro i tag: li tolgo prima di leggere
  return x.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/g, '');
}

const tagUno = (x, tag) => {
  const m = x.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`));
  return m ? m[1] : '';
};
const tagTutti = (x, tag) => {
  const out = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, 'g');
  let m;
  while ((m = re.exec(x))) out.push(m[1]);
  return out;
};
const blocchi = (x, tag) => {
  const out = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  let m;
  while ((m = re.exec(x))) out.push(m[1]);
  return out;
};

const eur = (n) =>
  Number(n || 0).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
const dataIso = (s) => (s && s.length >= 10 ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : s || '');

const NATURE = {
  N1: 'Escluse ex art. 15',
  'N2.1': 'Non soggette artt. 7-7septies',
  'N2.2': 'Non soggette - altri casi',
  'N3.1': 'Non imponibili - esportazioni',
  'N3.2': 'Non imponibili - cessioni intracomunitarie',
  N4: 'Esenti',
  N5: 'Regime del margine',
};

function fatturaDaDati(f) {
  const MOD = { MP01: 'Contanti', MP05: 'Bonifico', MP08: 'Carta di pagamento' };
  const cl = f.cliente || {};
  const totImponibile = (f.riepilogo || []).reduce((s, r) => s + r.imponibile, 0);
  const totImposta = (f.riepilogo || []).reduce((s, r) => s + r.imposta, 0);

  const perAliquota = {};
  for (const r of f.riepilogo || []) {
    const k = r.aliquota;
    if (!perAliquota[k]) perAliquota[k] = { aliquota: k, imponibile: 0, imposta: 0 };
    perAliquota[k].imponibile += r.imponibile;
    perAliquota[k].imposta += r.imposta;
  }

  return paginaFattura({
    numero: f.numero,
    data: dataIso(f.data),
    tipoDocumento: f.tipoDocumento,
    cliente: cl,
    righe: (f.righe || []).map((r) => ({
      descrizione: r.descrizione,
      quantita: r.quantita,
      prezzo: r.prezzo,
      totale: Math.round(r.prezzo * r.quantita * 100) / 100,
      aliquota: r.aliquota,
    })),
    riepilogo: Object.values(perAliquota),
    totale: f.totale,
    pagamento: MOD[f.modalitaPagamento] || f.modalitaPagamento,
    iban: f.iban,
  });
}

function paginaFattura(f) {
  const cl = f.cliente || {};
  const em = {
    denominazione: 'Azienda Castiglioni di C.F. S.a.s.',
    piva: '09336091005',
    indirizzo: 'Via Campaldino 6',
    cap: '00162',
    comune: 'Roma',
    provincia: 'RM',
  };
  const recapito = cl.codiceDestinatario
    ? 'Codice destinatario ' + cl.codiceDestinatario
    : cl.pec ? 'PEC ' + cl.pec : '';
  const etichetta = (al) => (/^N/.test(String(al)) ? NATURE[al] || al : parseInt(al, 10) + '%');
  const nomeCliente = cl.denominazione || `${cl.cognome || ''} ${cl.nome || ''}`.trim();
  const nota = f.tipoDocumento === 'TD04' ? 'Nota di credito' : 'Fattura';

  return `<!DOCTYPE html><html lang="it"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${nota} ${f.numero} · InternoUno</title>
<style>
  :root{--inchiostro:#1c2b39;--salvia:#5c6b52;--pietra:#8a9199;--filo:#e6e8e4;--fondo:#f2f3f0}
  *{box-sizing:border-box}
  body{margin:0;padding:28px 16px;background:var(--fondo);color:var(--inchiostro);
    font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
    -webkit-font-smoothing:antialiased}
  .foglio{max-width:720px;margin:0 auto;background:#fff;border-top:3px solid var(--salvia);
    box-shadow:0 1px 3px rgba(28,43,57,.06),0 12px 32px rgba(28,43,57,.07);padding:40px 44px 34px}
  .testata{display:flex;justify-content:space-between;align-items:flex-start;gap:24px;
    padding-bottom:22px;border-bottom:1px solid var(--filo)}
  .marchio img{width:190px;height:auto;display:block}
  .documento{text-align:right;flex:0 0 auto}
  .documento .tipo{font-size:10px;letter-spacing:1.4px;text-transform:uppercase;color:var(--salvia);font-weight:700}
  .documento .numero{font-family:Georgia,"Times New Roman",serif;font-size:25px;line-height:1.1;margin-top:4px}
  .documento .data{font-size:12.5px;color:var(--pietra);margin-top:3px}
  .parti{display:flex;gap:36px;margin:26px 0 0;flex-wrap:wrap}
  .parte{flex:1;min-width:210px}
  .et{font-size:10px;letter-spacing:1.2px;text-transform:uppercase;color:var(--pietra);font-weight:700;margin-bottom:7px}
  .parte .rag{font-size:15.5px;font-weight:600;margin-bottom:4px;line-height:1.3}
  .parte .riga{font-size:13.5px;color:#4a5763;line-height:1.5}
  .parte .rec{font-size:12px;color:var(--pietra);margin-top:6px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  table{width:100%;border-collapse:collapse;margin-top:28px}
  thead th{text-align:left;font-size:10px;letter-spacing:1.1px;text-transform:uppercase;color:var(--pietra);
    font-weight:700;padding:0 8px 9px;border-bottom:1.5px solid var(--inchiostro)}
  thead th.num{text-align:right}
  tbody td{padding:13px 8px;border-bottom:1px solid var(--filo);font-size:14px;vertical-align:top}
  tbody td.num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
  .aliq{font-size:11.5px;color:var(--pietra);margin-top:2px}
  .chiusura{display:flex;justify-content:flex-end;margin-top:22px}
  .totali{min-width:300px}
  .totali .r{display:flex;justify-content:space-between;padding:6px 8px;font-size:13.5px;color:#4a5763}
  .totali .r span:last-child{font-variant-numeric:tabular-nums}
  .totali .finale{display:flex;justify-content:space-between;align-items:baseline;
    margin-top:10px;padding:13px 8px 0;border-top:2px solid var(--inchiostro)}
  .totali .finale .voce{font-size:11px;letter-spacing:1.1px;text-transform:uppercase;color:var(--pietra);font-weight:700}
  .totali .finale .cifra{font-family:Georgia,"Times New Roman",serif;font-size:26px;font-variant-numeric:tabular-nums}
  .pagamento{margin-top:26px;padding:14px 16px;background:#f7f8f5;border-left:2px solid var(--salvia);
    font-size:13.5px;color:#4a5763}
  .piede{margin-top:30px;padding-top:16px;border-top:1px solid var(--filo);font-size:11.5px;
    color:var(--pietra);line-height:1.65}
  .piede b{color:#4a5763;font-weight:600}
  @media(max-width:640px){
    body{padding:0}
    .foglio{padding:26px 20px;box-shadow:none}
    .marchio img{width:150px}
    .testata{flex-direction:column;gap:16px}
    .documento{text-align:left}
    .chiusura{justify-content:stretch}.totali{min-width:0;width:100%}
    thead th:nth-child(2),tbody td:nth-child(2){display:none}
  }
  @media print{body{background:#fff;padding:0}.foglio{box-shadow:none;max-width:none;padding:0 4mm}}
</style></head><body><div class="foglio">

  <div class="testata">
    <div class="marchio">
      <img src="https://fly98.github.io/Analisi/logo-internouno.png" alt="InternoUno">
    </div>
    <div class="documento">
      <div class="tipo">${nota}</div>
      <div class="numero">${f.numero}</div>
      <div class="data">${f.data}</div>
    </div>
  </div>

  <div class="parti">
    <div class="parte">
      <div class="et">Emessa da</div>
      <div class="rag">${em.denominazione}</div>
      <div class="riga">${em.indirizzo}</div>
      <div class="riga">${em.cap} ${em.comune} (${em.provincia})</div>
      <div class="rec">P.IVA ${em.piva}</div>
      <div class="riga" style="margin-top:5px;font-size:12.5px">${RECAPITI.telefono} · ${RECAPITI.email}</div>
    </div>
    <div class="parte">
      <div class="et">Intestata a</div>
      <div class="rag">${nomeCliente}</div>
      ${cl.indirizzo ? `<div class="riga">${cl.indirizzo}</div>` : ''}
      <div class="riga">${[cl.cap, cl.comune, cl.provincia ? '(' + cl.provincia + ')' : ''].filter(Boolean).join(' ')}</div>
      <div class="rec">P.IVA ${cl.piva || cl.cf || ''}</div>
      ${recapito ? `<div class="rec">${recapito}</div>` : ''}
    </div>
  </div>

  <table>
    <thead><tr><th>Prestazione</th><th class="num">Q.tà</th><th class="num">Totale</th></tr></thead>
    <tbody>
      ${(f.righe || []).map((r) => `<tr>
        <td>${r.descrizione}<div class="aliq">${etichetta(r.aliquota)}</div></td>
        <td class="num">${Number(r.quantita).toLocaleString('it-IT')}</td>
        <td class="num">${eur(r.totale)}</td>
      </tr>`).join('')}
    </tbody>
  </table>

  <div class="chiusura"><div class="totali">
    ${(f.riepilogo || []).map((r) => `<div class="r"><span>Imponibile ${etichetta(r.aliquota)}</span><span>${eur(r.imponibile)}</span></div>${r.imposta > 0 ? `<div class="r"><span>IVA ${parseInt(r.aliquota, 10)}%</span><span>${eur(r.imposta)}</span></div>` : ''}`).join('')}
    <div class="finale"><span class="voce">Totale</span><span class="cifra">${eur(f.totale)}</span></div>
  </div></div>

  ${f.pagamento
      ? `<div class="pagamento">
           <div class="et">Pagamento</div>
           ${f.pagamento} · in unica soluzione
           ${f.iban
             ? `<div style="margin-top:7px;font-size:12.5px;line-height:1.65">
                  ${CONTO.banca}<br>
                  <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace">IBAN ${f.iban}</span><br>
                  <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace">BIC ${CONTO.bic}</span>
                </div>`
             : ''}
         </div>`
      : ''}

  <div style="margin-top:22px;font-size:11.5px;color:var(--pietra)">
    Regime fiscale: ${FE_REGIME_TESTO}
  </div>

  <div class="piede">
    <b>Questa è una copia di cortesia.</b> La fattura elettronica originale è stata trasmessa al
    Sistema di Interscambio dell'Agenzia delle Entrate e le sarà recapitata all'indirizzo telematico
    che ci ha comunicato. Il documento con validità fiscale è consultabile nella sua area riservata
    Fatture e Corrispettivi.
  </div>

</div></body></html>`;
}

async function scaricaFatturaXml(env, idFattura) {
  const res = await fetch(`${FE_BASE}/downloadInvoices/${idFattura}/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Datacash-Key': env.DATACASH_KEY,
    },
    body: JSON.stringify({ ade_credentials_encrypted: credenziali(env) }),
  });
  if (!res.ok) throw new Error(`download fattura HTTP ${res.status}`);
  return res.arrayBuffer();
}

/* ---------------------------------------------------------------- */
/* Handler                                                           */
/* ---------------------------------------------------------------- */
// Controllo di metà giornata: se restano partenze senza documento
// manda un promemoria, senza emettere nulla.
async function promemoriaSospese(env, giornoRif) {
  const oggi = giornoRif || giorno(new Date());
  const dal = addGiorni(oggi, -3);
  const dati = await elenco(env, addGiorni(dal, -45), oggi, MARGINE_RICEVUTE);
  const restano = dati.righe.filter(
    (p) => p.checkout >= dal && p.checkout <= oggi && p.stato === 'da_emettere'
  );
  if (!restano.length) return { sospese: 0, avvisato: false };

  const tot = restano.reduce((s, p) => s + p.atteso, 0);
  const m = [];
  m.push(`🧾 *Cassa · ${dataIt(oggi)}*`);
  m.push('');
  m.push(`⚠️ *${restano.length} ricevute da emettere a mano* — ${tot.toFixed(2)} €`);
  m.push('');
  for (const p of restano.slice(0, 15)) {
    const cam = (p.camere || []).join('+');
    m.push(`· ${dataIt(p.checkout)} ${cam} — ${p.nome || 'senza nome'} — ${p.atteso.toFixed(2)} € (${p.canale})`);
  }
  if (restano.length > 15) m.push(`…e altre ${restano.length - 15}`);
  const avvisato = await avvisaTelegram(env, m.join('\n'));
  return { sospese: restano.length, totale: Math.round(tot * 100) / 100, avvisato };
}

/* ---------------------------------------------------------------- */
/* Notifiche push di Cassa (Web Push, VAPID + cifratura RFC 8291)    */
/* Iscrizioni e chiave stanno in KV: Cassa e' indipendente da InChat. */
/* ---------------------------------------------------------------- */
const wpB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const wpDaB64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const wpUnisci = (...p) => {
  const r = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of p) { r.set(x, i); i += x.length; }
  return r;
};
const wpByte = (s) => new TextEncoder().encode(s);
const WP_VAPID = 'fisco:push:vapid';
const WP_SUBS = 'fisco:push:subs';
const CASSA_URL = 'https://cassa.interno1.it/';

async function wpVapid(env) {
  let r = await env.FISCO_KV.get(WP_VAPID, 'json');
  if (!r) {
    const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    r = {
      jwk: await crypto.subtle.exportKey('jwk', k.privateKey),
      pubblica: wpB64u(await crypto.subtle.exportKey('raw', k.publicKey)),
    };
    await env.FISCO_KV.put(WP_VAPID, JSON.stringify(r));
  }
  return r;
}
// si scrive solo ai server di notifiche veri, mai a un indirizzo qualsiasi
function wpIndirizzoValido(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com)$/.test(x.hostname);
  } catch { return false; }
}
async function wpCifra(isc, chiaro) {
  const destPub = wpDaB64u(isc.p256dh), segretoAuth = wpDaB64u(isc.auth);
  const mie = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const miaPub = new Uint8Array(await crypto.subtle.exportKey('raw', mie.publicKey));
  const loro = await crypto.subtle.importKey('raw', destPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const comune = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: loro }, mie.privateKey, 256));
  const hkdf = async (ikm, salt, info, n) =>
    new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info },
      await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), n * 8));
  const ikm = await hkdf(comune, segretoAuth, wpUnisci(wpByte('WebPush: info\0'), destPub, miaPub), 32);
  const sale = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, sale, wpByte('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, sale, wpByte('Content-Encoding: nonce\0'), 12);
  const chiave = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cifrato = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, chiave, wpUnisci(chiaro, new Uint8Array([2]))));
  return wpUnisci(sale, new Uint8Array([0, 0, 16, 0]), new Uint8Array([miaPub.length]), miaPub, cifrato);
}
async function wpFirma(vapid, endpoint) {
  const testa = wpB64u(wpByte(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const corpo = wpB64u(wpByte(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://interno1.it' })));
  const k = await crypto.subtle.importKey('jwk', vapid.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const f = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k, wpByte(testa + '.' + corpo));
  return `vapid t=${testa}.${corpo}.${wpB64u(f)}, k=${vapid.pubblica}`;
}
// manda a tutti i dispositivi iscritti; chi non esiste piu' viene tolto
async function inviaPush(env, { title, body, navigate }) {
  const subs = (await env.FISCO_KV.get(WP_SUBS, 'json')) || [];
  if (!subs.length) return { inviati: 0, dispositivi: 0 };
  const vapid = await wpVapid(env);
  const morti = new Set();
  let ok = 0;
  const msg = { web_push: 8030, notification: { title: String(title || 'Cassa').slice(0, 80), body: String(body || '').slice(0, 240), navigate: navigate || CASSA_URL } };
  await Promise.all(subs.map(async (s) => {
    try {
      const corpo = await wpCifra(s, wpByte(JSON.stringify(msg)));
      const r = await fetch(s.endpoint, {
        method: 'POST', body: corpo, signal: AbortSignal.timeout(20000),
        headers: { Authorization: await wpFirma(vapid, s.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '3600', Urgency: 'high' },
      });
      if (r.status === 404 || r.status === 410) morti.add(s.endpoint);
      else if (r.ok) ok++;
    } catch { /* un dispositivo irraggiungibile non ferma gli altri */ }
  }));
  if (morti.size) await env.FISCO_KV.put(WP_SUBS, JSON.stringify(subs.filter((s) => !morti.has(s.endpoint))));
  return { inviati: ok, dispositivi: subs.length };
}

async function pushRotta(url, request, env) {
  if (url.pathname === '/pushChiave') return json({ ok: true, chiave: (await wpVapid(env)).pubblica });
  if (url.pathname === '/pushIscrivi' && request.method === 'POST') {
    const b = await request.json();
    const ok = wpIndirizzoValido(b.endpoint) && /^[\w-]{80,100}$/.test(b.p256dh || '') && /^[\w-]{16,40}$/.test(b.auth || '');
    if (!ok) return json({ ok: false, error: 'iscrizione non valida' }, 400);
    const subs = ((await env.FISCO_KV.get(WP_SUBS, 'json')) || []).filter((s) => s.endpoint !== b.endpoint);
    subs.push({ endpoint: String(b.endpoint).slice(0, 800), p256dh: b.p256dh, auth: b.auth, creato: Date.now() });
    await env.FISCO_KV.put(WP_SUBS, JSON.stringify(subs.slice(-10)));
    return json({ ok: true, dispositivi: subs.length });
  }
  if (url.pathname === '/pushTogli' && request.method === 'POST') {
    const b = await request.json();
    const subs = ((await env.FISCO_KV.get(WP_SUBS, 'json')) || []).filter((s) => s.endpoint !== b.endpoint);
    await env.FISCO_KV.put(WP_SUBS, JSON.stringify(subs));
    return json({ ok: true });
  }
  if (url.pathname === '/pushProva') {
    const r = await inviaPush(env, { title: 'Cassa · prova', body: 'Se leggi questo, le notifiche di Cassa funzionano.' });
    return json({ ok: r.inviati > 0, ...r, error: r.inviati > 0 ? undefined : 'nessun dispositivo ha ricevuto la notifica' });
  }
  return null;
}

/* ---------------------------------------------------------------- */
/* Scadenzario pagamenti (terza scheda di Cassa)                     */
/* Le voci stanno in KV (mai nel codice: il repo e' pubblico).       */
/* I pagamenti si cercano fra i movimenti di Quadra, nello stesso    */
/* namespace KV (chiavi icompta:tx:{anno}).                          */
/* ---------------------------------------------------------------- */
const SC_KEY = 'fisco:scad:voci';
const SC_IGNORA = 'fisco:scad:ignora';
// conti da cui partono i pagamenti: InternoUno Banca (azienda) e Banca Sella (personale)
const SC_BANCHE = {
  '096A8C46-6DE9-4702-A1C6-BA14100EA800': 'azienda',
  'ED76E207-D0E8-447E-B023-535FEEE165C1': 'personale',
};
const SC_TOLL = 0.02; // tolleranza in euro nel confronto degli importi

const scCent = (x) => Math.round(Number(x) * 100);

async function scLeggi(env) {
  const v = await env.FISCO_KV.get(SC_KEY, 'json');
  return Array.isArray(v) ? v : [];
}
async function scScrivi(env, lista) {
  lista.sort((a, b) => String(a.scadenza || '').localeCompare(String(b.scadenza || '')));
  await env.FISCO_KV.put(SC_KEY, JSON.stringify(lista));
}

// ripulisce una voce arrivata dal client
function scVoce(v, vecchia) {
  const imp = v.importo === null || v.importo === '' || v.importo === undefined ? null : Number(v.importo);
  return {
    ...(vecchia || {}),
    id: String(v.id || (vecchia && vecchia.id) || `s-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`),
    tipo: String(v.tipo || 'altro').slice(0, 30),
    struttura: v.struttura === 'personale' ? 'personale' : 'azienda',
    titolo: String(v.titolo || '').slice(0, 120),
    scadenza: String(v.scadenza || '').slice(0, 10),
    importo: imp !== null && isFinite(imp) ? Math.round(imp * 100) / 100 : null,
    stima: !!v.stima,
    stato: ['da_pagare', 'pagato', 'proposta'].includes(v.stato) ? v.stato : 'da_pagare',
    canale: ['f24', 'pagopa', 'bonifico', 'altro'].includes(v.canale) ? v.canale : 'altro',
    kw: String(v.kw || '').slice(0, 120), // parole che compaiono nella causale del bonifico
    nota: String(v.nota || '').slice(0, 300),
    avviso: String(v.avviso || '').slice(0, 60),
    cond: v.cond === 'lm' || v.cond === 'cam' ? v.cond : '', // condominio: lm = Lorenzo il Magnifico, cam = Campaldino
    descr: String(v.descr || '').slice(0, 400), // descrizione della richiesta (riscaldamento, ordinaria, ...)
    pagamenti: Array.isArray(v.pagamenti)
      ? v.pagamenti.map((p) => ({
          txId: String(p.txId || ''),
          data: String(p.data || '').slice(0, 10),
          quota: Math.round(Number(p.quota) * 100) / 100,
          fonte: p.fonte === 'auto' ? 'auto' : 'manuale',
          desc: String(p.desc || '').slice(0, 200), // causale del bonifico
          tot: Number(p.tot) || 0, // importo complessivo del bonifico
        }))
      : [],
  };
}

const scPagato = (v) => (v.pagamenti || []).reduce((s, p) => s + (Number(p.quota) || 0), 0);

// una voce e' saldata quando i pagamenti coprono l'importo
function scAggiornaStato(v) {
  if (v.importo !== null && v.importo !== undefined && v.pagamenti.length) {
    v.stato = scCent(scPagato(v)) >= scCent(v.importo) - scCent(SC_TOLL) ? 'pagato' : 'da_pagare';
  } else if (!v.pagamenti.length && v.stato === 'pagato' && !v.pagatoAMano) {
    v.stato = 'da_pagare';
  }
  return v;
}

// movimenti in uscita dai due conti, dal 'dal' in poi, senza le commissioni
async function scMovimenti(env, dal) {
  const anni = [];
  for (let y = Number(dal.slice(0, 4)); y <= new Date().getUTCFullYear(); y++) anni.push(y);
  const out = [];
  for (const y of anni) {
    const arr = await env.FISCO_KV.get(`icompta:tx:${y}`, 'json');
    if (!Array.isArray(arr)) continue;
    for (const t of arr) {
      if (!SC_BANCHE[t.accountId] || t.date < dal) continue;
      const a =
        t.amount !== null && t.amount !== undefined
          ? Number(t.amount)
          : (t.splits || []).reduce((s, x) => s + (Number(x.amount) || 0), 0);
      if (!(a < -2.01)) continue; // entrate e commissioni (0,50 - 2 euro) non contano
      out.push({
        id: t.id,
        data: t.date,
        importo: Math.round(-a * 100) / 100,
        conto: SC_BANCHE[t.accountId],
        testo: `${t.name || ''} ${t.comment || ''}`.replace(/\s+/g, ' ').trim(),
      });
    }
  }
  return out;
}

// il movimento puo' essere il pagamento di questa voce?
function scCompatibile(v, m) {
  const T = m.testo.toUpperCase();
  const isF24 = /DELEGA F24/.test(T);
  const isPagopa = /PAGOPA|MOONEY/.test(T);
  if (v.kw) {
    try {
      if (!new RegExp(v.kw, 'i').test(m.testo)) return false;
    } catch {
      return false;
    }
  } else if (v.canale === 'f24') {
    if (!isF24) return false;
  } else if (v.canale === 'pagopa') {
    if (!isPagopa) return false;
  } else {
    return false; // senza parole chiave non si abbina nulla da soli
  }
  // finestra: da 45 giorni prima della scadenza a 4 mesi dopo
  if (v.scadenza) {
    if (m.data < addGiorni(v.scadenza, -45)) return false;
    if (m.data > addGiorni(v.scadenza, 120)) return false;
  }
  return true;
}

// tutte le combinazioni di voci (max 6) la cui somma fa l'importo del movimento
function scSottoinsiemi(voci, totaleCent) {
  const sol = [];
  const n = voci.length;
  const imp = voci.map((v) => scCent(v.importo - scCent(scPagato(v)) / 100));
  const tol = scCent(SC_TOLL);
  function dfs(i, scelte, somma) {
    if (Math.abs(somma - totaleCent) <= tol && scelte.length) sol.push(scelte.slice());
    if (sol.length > 40 || scelte.length >= 6 || i >= n) return;
    for (let j = i; j < n; j++) {
      if (somma + imp[j] > totaleCent + tol) continue;
      scelte.push(j);
      dfs(j + 1, scelte, somma + imp[j]);
      scelte.pop();
    }
  }
  dfs(0, [], 0);
  return sol;
}

// cerca i pagamenti: applica da solo quelli sicuri, il resto torna come proposta
async function scAbbina(env, { applica = true, voci: override = null } = {}) {
  const voci = override ? override.map((v) => scVoce(v)) : await scLeggi(env);
  const ignorati = new Set((await env.FISCO_KV.get(SC_IGNORA, 'json')) || []);
  const usati = new Set();
  voci.forEach((v) => v.pagamenti.forEach((p) => usati.add(p.txId)));

  const aperte = voci.filter((v) => v.stato === 'da_pagare' && v.importo !== null && v.importo > 0);
  if (!aperte.length) return { applicati: [], proposte: [], controllati: 0 };

  const dal = aperte.map((v) => v.scadenza).filter(Boolean).sort()[0] || giorno(new Date());
  const movimenti = (await scMovimenti(env, addGiorni(dal, -75))).filter(
    (m) => !usati.has(m.id) && !ignorati.has(m.id)
  );
  movimenti.sort((a, b) => a.data.localeCompare(b.data));

  const applicati = [];
  const proposte = [];
  let toccato = false;

  for (const m of movimenti) {
    const cand = aperte
      .filter((v) => v.stato === 'da_pagare' && scCompatibile(v, m))
      .sort((a, b) => String(a.scadenza).localeCompare(String(b.scadenza)));
    if (!cand.length) continue;
    const tot = scCent(m.importo);
    let sol = scSottoinsiemi(cand, tot);
    // pagoPA: la commissione di 1 o 1,50 euro e' un movimento a parte, ma a volte e' inclusa
    let alta = false;
    let scelta = null;
    if (sol.length) {
      sol.sort((a, b) => a.length - b.length || a.reduce((s, x) => s + x, 0) - b.reduce((s, x) => s + x, 0));
      const pari = sol.filter((s) => s.length === sol[0].length);
      scelta = sol[0];
      // sicuro solo se la soluzione e' una sola, oppure se tutte le combinazioni equivalenti
      // toccano voci identiche per importo
      alta = pari.length === 1 || (scelta.length === 1 && pari.every((s) => cand[s[0]].importo === cand[scelta[0]].importo));
    }
    if (scelta) {
      const lista = scelta.map((i) => ({ id: cand[i].id, titolo: cand[i].titolo, quota: cand[i].importo - scPagato(cand[i]) }));
      const rec = { txId: m.id, data: m.data, importo: m.importo, conto: m.conto, testo: m.testo.slice(0, 110), voci: lista };
      if (alta && applica) {
        for (const i of scelta) {
          const v = cand[i];
          v.pagamenti.push({ txId: m.id, data: m.data, quota: Math.round((v.importo - scPagato(v)) * 100) / 100, fonte: 'auto', desc: String(m.testo || m.nota || m.comment || '').slice(0, 200), tot: m.importo || 0 });
          scAggiornaStato(v);
        }
        applicati.push(rec);
        toccato = true;
      } else {
        proposte.push({ ...rec, confidenza: alta ? 'alta' : 'media', alternative: Math.max(0, sol.length - 1) });
      }
      continue;
    }
    // nessuna combinazione esatta: pagamento cumulativo o parziale, lo propongo a mano
    // solo se la causale nomina davvero la voce (parola chiave), altrimenti sarebbe rumore
    const conKw = cand.filter((v) => v.kw);
    if (!conKw.length) continue;
    let resto = tot;
    const lista = [];
    for (const v of conKw) {
      if (resto <= 0) break;
      const dovuto = scCent(v.importo - scCent(scPagato(v)) / 100);
      const q = Math.min(resto, dovuto);
      if (q > 0) {
        lista.push({ id: v.id, titolo: v.titolo, quota: q / 100 });
        resto -= q;
      }
    }
    if (lista.length) {
      proposte.push({
        txId: m.id, data: m.data, importo: m.importo, conto: m.conto, testo: m.testo.slice(0, 110),
        voci: lista, confidenza: 'bassa', avanzo: resto / 100,
      });
    }
  }

  if (toccato && !override) await scScrivi(env, voci);
  return { applicati, proposte, controllati: movimenti.length };
}

// avvisi su Telegram: 7 giorni prima, il giorno prima, il giorno stesso e se scaduta
async function scPromemoria(env) {
  const oggi = giorno(new Date());
  const voci = await scLeggi(env);
  const righe = [];
  for (const v of voci) {
    if (v.stato !== 'da_pagare' || !v.scadenza) continue;
    const giorniA = Math.round((Date.parse(v.scadenza) - Date.parse(oggi)) / 86400000);
    let tappa = null;
    if (giorniA === 7) tappa = '7';
    else if (giorniA === 1) tappa = '1';
    else if (giorniA === 0) tappa = '0';
    else if (giorniA === -1) tappa = 'scaduta';
    if (!tappa) continue;
    const chiave = `fisco:scad:avv:${v.id}:${tappa}`;
    if (await env.FISCO_KV.get(chiave)) continue;
    await env.FISCO_KV.put(chiave, '1', { expirationTtl: 60 * 60 * 24 * 40 });
    const quando = tappa === '7' ? 'tra 7 giorni' : tappa === '1' ? 'domani' : tappa === '0' ? 'oggi' : 'scaduta ieri';
    const imp = v.importo !== null ? ` ${Number(v.importo).toFixed(2).replace('.', ',')} euro${v.stima ? ' (stima)' : ''}` : '';
    righe.push(`${v.titolo}:${imp} ${quando} (${v.scadenza.slice(8, 10)}/${v.scadenza.slice(5, 7)})`);
  }
  if (!righe.length) return { avvisati: 0 };
  const ok = await avvisaTelegram(env, ['*Scadenze in arrivo*', ...righe].join('\n'));
  return { avvisati: righe.length, ok };
}

// scansione delle mail: nuove richieste di pagamento -> voci "proposta" da confermare.
// La prima volta segna solo cio' che c'e' gia', senza proporre nulla.
const SC_MAIL_Q =
  'newer_than:4d -category:promotions -category:social -from:me ' +
  '(subject:(bollettino OR "avviso di pagamento" OR "richiesta di pagamento" OR "estratto conto" OR rata OR TARI OR IMU OR F24 OR cartella OR condominio OR sollecito) ' +
  'OR from:(avvocatolaurapalombo@gmail.com OR mailsender OR domustudio)) -subject:"effettuato con successo" -subject:"esito" -subject:"ricevuta di pagamento" -from:(facile.it OR bancasella.it OR amazon OR paypal)';
function scTipoDa(t) {
  const x = t.toLowerCase();
  if (/condomin|amministrat|palomb|palumb/.test(x)) return 'condominio';
  if (/\btari\b|rifiuti|\bama\b/.test(x)) return 'tari';
  if (/\bimu\b/.test(x)) return 'imu';
  if (/f24|granata|masciocchi|iva\b/.test(x)) return 'f24';
  if (/riscossione|cartella|canone rai|canone tv/.test(x)) return 'canone_tv';
  if (/assicur/.test(x)) return 'assicurazione';
  if (/acea|enel|luce|gas|energia|bolletta/.test(x)) return 'utenze';
  return 'altro';
}
async function scScansionaMail(env) {
  if (!env.LS) return { nuove: 0 };
  const visteChiave = 'fisco:scad:mail:viste';
  const prima = !(await env.FISCO_KV.get(visteChiave));
  const viste = new Set((await env.FISCO_KV.get(visteChiave, 'json')) || []);
  const voci = await scLeggi(env);
  const nuove = [];
  for (const conto of ['personal', 'business']) {
    let d = null;
    try {
      const res = await env.LS.fetch(new Request(`${LS_BASE}/?action=searchMail&account=${conto}&max=15&q=${encodeURIComponent(SC_MAIL_Q)}`,
        { headers: { 'User-Agent': 'fisco-worker', 'X-App-Key': env.API_TOKEN || '' } }));
      d = res.ok ? await res.json() : null;
    } catch { d = null; }
    for (const m of (d && d.results) || []) {
      const id = `${conto}:${m.id}`;
      if (viste.has(id)) continue;
      viste.add(id);
      if (prima) continue;
      const testo = `${m.subject || ''} ${m.snippet || ''} ${m.from || ''}`;
      const imp = (String(m.snippet || '').match(/(?:€|euro|EUR)\s*([\d.]+,\d{2})|([\d.]+,\d{2})\s*(?:€|euro|EUR)/i) || []);
      const importo = imp[1] || imp[2] ? parseFloat((imp[1] || imp[2]).replace(/\./g, '').replace(',', '.')) : null;
      const data = String(m.date || '').slice(0, 10) || giorno(new Date());
      const v = scVoce({
        id: 'm-' + id.replace(/[^\w:-]/g, '').slice(0, 40),
        tipo: scTipoDa(testo), struttura: conto === 'personal' ? 'personale' : 'azienda',
        titolo: String(m.subject || 'Richiesta di pagamento').slice(0, 100),
        scadenza: addGiorni(data, 15), importo, stima: true, stato: 'proposta', canale: 'bonifico',
        cond: /palomb/i.test(m.from || '') ? 'cam' : /domus|mailsender|g&r|studio ?g/i.test(`${m.from || ''}`) ? 'lm' : '',
        descr: /palomb|domus|mailsender|g&r/i.test(m.from || '') ? String(m.subject || '').replace(/\s+/g, ' ').slice(0, 200) : '',
        nota: `Da mail del ${data.slice(8, 10)}/${data.slice(5, 7)} · ${String(m.from || '').slice(0, 60)}. Scadenza e importo da verificare.`,
      });
      if (!voci.some((x) => x.id === v.id)) { voci.push(v); nuove.push(v); }
    }
  }
  await env.FISCO_KV.put(visteChiave, JSON.stringify([...viste].slice(-600)));
  if (nuove.length) {
    await scScrivi(env, voci);
    await avvisaTelegram(env, ['*Nuove richieste di pagamento*', ...nuove.slice(0, 6).map((v) => `${v.titolo}`), 'Apri Scadenze per confermarle.'].join('\n'));
  }
  return { nuove: nuove.length, prima };
}

// cerca i pagamenti e avvisa di quelli trovati o da confermare (una sola volta ciascuno)
async function scRicerca(env) {
  const r = await scAbbina(env, { applica: true });
  if (r.applicati.length) {
    const tot = r.applicati.reduce((a, x) => a + x.importo, 0);
    await avvisaTelegram(env, ['*Pagamenti trovati*', ...r.applicati.slice(0, 6).map((x) => `${x.voci.map((v) => v.titolo).join(' + ')}: ${x.importo.toFixed(2).replace('.', ',')} euro`),
      r.applicati.length > 1 ? `Totale ${tot.toFixed(2).replace('.', ',')} euro` : ''].filter(Boolean).join('\n'));
  }
  const daDire = [];
  for (const p of r.proposte) {
    const k = `fisco:scad:propnot:${p.txId}`;
    if (await env.FISCO_KV.get(k)) continue;
    await env.FISCO_KV.put(k, '1', { expirationTtl: 60 * 60 * 24 * 30 });
    daDire.push(`${p.importo.toFixed(2).replace('.', ',')} euro del ${p.data.slice(8, 10)}/${p.data.slice(5, 7)}: ${p.voci.map((v) => v.titolo).join(' + ')}`);
  }
  if (daDire.length) await avvisaTelegram(env, ['*Pagamenti da confermare*', ...daDire.slice(0, 5)].join('\n'));
  return r;
}

// ciclo notturno: mail nuove e pagamenti
async function scCicloLeggero(env) {
  try { await scScansionaMail(env); } catch (e) { /* il cron non deve mai fallire */ }
  try { await scRicerca(env); } catch (e) { /* idem */ }
}

// ogni giorno alle 13: ricerca dei pagamenti e promemoria delle scadenze (le mail si leggono di notte)
async function scGiornaliero(env) {
  try { await scRicerca(env); } catch (e) { /* il cron non deve mai fallire */ }
  try { await scPromemoria(env); } catch (e) { /* idem */ }
}

async function scRotta(url, request, env) {
  if (url.pathname === '/scad') {
    let lista = await scLeggi(env);
    if (request.method === 'POST') {
      const b = await request.json();
      if (b.importa) {
        // carico iniziale: salta le voci con id gia' presente
        const ids = new Set(lista.map((v) => v.id));
        let nuove = 0;
        for (const v of b.importa) {
          if (v.id && ids.has(v.id)) continue;
          lista.push(scAggiornaStato(scVoce(v)));
          nuove++;
        }
        await scScrivi(env, lista);
        return json({ ok: true, aggiunte: nuove, totale: lista.length });
      }
      if (b.salva) {
        const i = lista.findIndex((v) => v.id === b.salva.id);
        const nuova = scVoce(b.salva, i >= 0 ? lista[i] : null);
        scAggiornaStato(nuova);
        if (i >= 0) lista[i] = nuova;
        else lista.push(nuova);
      } else if (b.rimuovi) {
        lista = lista.filter((v) => v.id !== b.rimuovi);
      } else if (b.pagato) {
        // pagamento segnato a mano
        const v = lista.find((x) => x.id === b.pagato.id);
        if (!v) return json({ ok: false, error: 'voce non trovata' }, 404);
        const data = String(b.pagato.data || giorno(new Date())).slice(0, 10);
        const resto = v.importo !== null ? Math.max(0, v.importo - scPagato(v)) : Number(b.pagato.importo) || 0;
        v.pagamenti.push({ txId: '', data, quota: Math.round((Number(b.pagato.importo) || resto) * 100) / 100, fonte: 'manuale' });
        v.pagatoAMano = true;
        v.stato = 'pagato';
        if (v.importo === null && b.pagato.importo) v.importo = Number(b.pagato.importo);
      } else if (b.annullaPagato) {
        const v = lista.find((x) => x.id === b.annullaPagato);
        if (!v) return json({ ok: false, error: 'voce non trovata' }, 404);
        // i movimenti staccati tornano disponibili per un nuovo abbinamento
        v.pagamenti = [];
        v.pagatoAMano = false;
        v.stato = 'da_pagare';
      } else if (b.confermaAbbina) {
        // applica una proposta: { txId, data, voci:[{id,quota}] }
        const c = b.confermaAbbina;
        for (const q of c.voci || []) {
          const v = lista.find((x) => x.id === q.id);
          if (!v) continue;
          v.pagamenti.push({ txId: String(c.txId || ''), data: String(c.data || '').slice(0, 10), quota: Math.round(Number(q.quota) * 100) / 100, fonte: 'manuale' });
          scAggiornaStato(v);
        }
      } else if (b.ignora) {
        const ig = (await env.FISCO_KV.get(SC_IGNORA, 'json')) || [];
        if (!ig.includes(b.ignora)) ig.push(b.ignora);
        await env.FISCO_KV.put(SC_IGNORA, JSON.stringify(ig));
        return json({ ok: true });
      } else {
        return json({ ok: false, error: 'operazione non riconosciuta' }, 400);
      }
      await scScrivi(env, lista);
    }
    return json({ ok: true, voci: lista });
  }

  if (url.pathname === '/scadAbbina') {
    let b = {};
    if (request.method === 'POST') b = await request.json().catch(() => ({}));
    const r = await scAbbina(env, {
      applica: b.applica !== false && !b.prova,
      voci: b.prova && Array.isArray(b.voci) ? b.voci : null,
    });
    return json({ ok: true, ...r });
  }

  if (url.pathname === '/scadMail') {
    return json({ ok: true, ...(await scScansionaMail(env)) });
  }

  if (url.pathname === '/scadPromemoria') {
    return json({ ok: true, ...(await scPromemoria(env)) });
  }
  return null;
}

export default {
  // 08:00 UTC (10:00) emissione · 11:00 UTC (13:00) promemoria
  async scheduled(event, env, ctx) {
    const ora = new Date(event.scheduledTime).getUTCHours();
    // di notte (03:30 italiane): mail e pagamenti, senza toccare ricevute e promemoria
    if (event.cron === '30 1 * * *') { ctx.waitUntil(scCicloLeggero(env)); return; }
    ctx.waitUntil(
      ora >= 10
        ? Promise.all([promemoriaSospese(env), controlloConsegne(env), scGiornaliero(env)])
        : emissioneAutomatica(env)
    );
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return json({ ok: true });

    if (url.pathname === '/health') {
      return json({
        ok: true,
        worker: 'fisco-worker',
        versione: '2.0',
        fonti: { ricevute: 'DataCash/TelnetData', prenotazioni: 'Amenitiz via little-shadow' },
        secrets: {
          DATACASH_KEY: !!env.DATACASH_KEY,
          ADE_CRED_ENC: !!env.ADE_CRED_ENC,
          API_TOKEN: !!env.API_TOKEN,
          LS_binding: !!env.LS,
          KV: !!env.FISCO_KV,
          TELEGRAM: !!env.TELEGRAM_BOT_TOKEN,
        },
      });
    }

    // copia di cortesia della fattura, indirizzo riservato
    if (url.pathname.startsWith('/f/')) {
      const token = url.pathname.slice(3).replace(/[^a-z0-9]/gi, '');
      if (!token || !env.FISCO_KV) return new Response('Link non valido', { status: 404 });
      const rec = await env.FISCO_KV.get(`fisco:pubf:${token}`, 'json');
      if (!rec) return new Response('Fattura non disponibile o link scaduto', { status: 404 });
      const salvata = await env.FISCO_KV.get(`fisco:fatt:${rec.numero}`, 'json');
      if (!salvata) return new Response('Copia non disponibile per questa fattura', { status: 404 });
      return new Response(fatturaDaDati(salvata), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'private, max-age=3600',
        },
      });
    }

    // link pubblico alla ricevuta: nessun token, l'indirizzo stesso e' il segreto
    // documenti generici pubblicati con link diretto (prospetti, note, allegati)
    if (url.pathname.startsWith('/d/')) {
      const token = url.pathname.slice(3).replace(/[^a-z0-9]/gi, '');
      if (!token || !env.FISCO_KV) return new Response('Link non valido', { status: 404 });
      const rec = await env.FISCO_KV.get(`fisco:doc:${token}`, 'json');
      if (!rec) return new Response('Documento non disponibile o link scaduto', { status: 404 });
      const bin = Uint8Array.from(atob(rec.b64), (c) => c.charCodeAt(0));
      return new Response(bin, {
        headers: {
          'Content-Type': rec.mime || 'application/pdf',
          'Content-Disposition': `inline; filename="${rec.nome || 'documento.pdf'}"`,
          'Cache-Control': 'private, max-age=3600',
        },
      });
    }

    if (url.pathname.startsWith('/r/')) {
      const token = url.pathname.slice(3).replace(/[^a-z0-9]/gi, '');
      if (!token || !env.FISCO_KV) return new Response('Link non valido', { status: 404 });
      const rec = await env.FISCO_KV.get(`fisco:pub:${token}`, 'json');
      if (!rec) return new Response('Ricevuta non disponibile o link scaduto', { status: 404 });
      try {
        const pdf = await scaricaPdf(env, rec.idtrx);
        return new Response(pdf, {
          headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': `inline; filename="ricevuta-${rec.idtrx}.pdf"`,
            'Cache-Control': 'private, max-age=3600',
          },
        });
      } catch (e) {
        return new Response('Ricevuta non recuperabile: ' + e.message, { status: 502 });
      }
    }

    if (env.API_TOKEN && request.headers.get('X-Token') !== env.API_TOKEN) {
      return json({ error: 'non autorizzato' }, 401);
    }

    const adesso = new Date();
    const oggi = giorno(adesso);
    // esercizio in corso: si parte sempre dal 1 gennaio dell'anno corrente
    const inizioAnno = `${adesso.getUTCFullYear()}-01-01`;
    const dal = url.searchParams.get('dal') || inizioAnno;
    const al = url.searchParams.get('al') || oggi;

    try {
      if (url.pathname === '/debugls') {
        const target = `${LS_BASE}/?action=debugBooking&from=${dal}&to=${al}`;
        const viaBinding = env.LS
          ? await env.LS.fetch(new Request(target, { headers: { 'User-Agent': 'fisco-worker', 'X-App-Key': env.API_TOKEN || '' } }))
          : null;
        const viaPubblico = await fetch(target, { headers: { 'User-Agent': 'fisco-worker' } });
        return json({
          target,
          binding: viaBinding
            ? { status: viaBinding.status, body: (await viaBinding.text()).slice(0, 300) }
            : 'assente',
          pubblico: { status: viaPubblico.status, body: (await viaPubblico.text()).slice(0, 300) },
        });
      }

      if (url.pathname === '/condividi' && request.method === 'POST') {
        const body = await request.json();
        if (!body.idtrx) return json({ ok: false, error: 'idtrx mancante' }, 400);
        const token = await creaLink(env, body.idtrx, body.nome);
        const link = `${url.origin}/r/${token}`;
        return json({ ok: true, link });
      }

      // invio libero, usato per la copia di cortesia della fattura
      if (url.pathname === '/inviaMail' && request.method === 'POST') {
        const body = await request.json();
        if (!body.a || !body.oggetto) return json({ ok: false, error: 'destinatario o oggetto mancanti' }, 400);
        const esito = await inviaEmail(env, body.a, body.oggetto, body.testo || '');
        return json({ ok: true, esito });
      }

      if (url.pathname === '/invia' && request.method === 'POST') {
        const body = await request.json();
        if (!body.idtrx || !body.email)
          return json({ ok: false, error: 'idtrx o email mancanti' }, 400);
        const token = await creaLink(env, body.idtrx, body.nome);
        const link = `${url.origin}/r/${token}`;
        const msg = testoInvio(body, link, body.lingua);
        const esito = await inviaEmail(env, body.email, msg.oggetto, msg.testo);
        return json({ ok: true, link, lingua: msg.lingua, esito });
      }

      if (url.pathname === '/elenco') {
        const margine = parseInt(url.searchParams.get('margine') || '45', 10);
        return json({ ok: true, ...(await elenco(env, dal, al, margine)) });
      }

      if (url.pathname === '/stato' && request.method === 'POST') {
        const body = await request.json();
        if (!body.id) return json({ ok: false, error: 'id mancante' }, 400);
        const rec = await scriviStato(
          env,
          body.id,
          body.stato
            ? {
                stato: body.stato,
                nota: body.nota || '',
                idtrx: body.idtrx || null,
                numero: body.numero || null,
                data: body.data || null,
                importo: body.importo ?? null,
              }
            : null
        );
        return json({ ok: true, id: body.id, stato: rec });
      }

      if (url.pathname === '/emetti' && request.method === 'POST') {
        const body = await request.json();
        if (!body.id) return json({ ok: false, error: 'id prenotazione mancante' }, 400);

        // recupero la prenotazione: se conosco l'arrivo cerco in una
        // finestra stretta, altrimenti ricado sull'intero periodo
        let pren = null;
        if (body.checkin) {
          const da = addGiorni(body.checkin, -2);
          const a = addGiorni(body.checkin, 2);
          pren = (await fetchPrenotazioni(env, da, a)).find((p) => p.id === String(body.id));
        }
        if (!pren) {
          pren = (await fetchPrenotazioni(env, body.dal || dal, body.al || al)).find(
            (p) => p.id === String(body.id)
          );
        }
        if (!pren) return json({ ok: false, error: 'prenotazione non trovata' }, 404);

        const importo = body.importo != null ? Number(body.importo) : pren.atteso;
        const res = await emettiDocumento(env, { ...pren, atteso: importo }, {
          pagamento: body.pagamento || 'PE',
          aliquota: body.aliquota || '10',
          descrizione: body.descrizione,
          includiTassa: !!body.includiTassa,
          cityTax: body.cityTax != null ? Number(body.cityTax) : pren.cityTax,
          naturaTassa: body.naturaTassa || 'N1',
        });

        const rec = await scriviStato(env, pren.id, {
          stato: 'emessa',
          idtrx: res.idtrx,
          numero: res.progressivo,
          data: new Date().toISOString(),
          importo: res.totale,
          tassaInclusa: !!body.includiTassa,
          nota: body.nota || '',
        });
        return json({ ok: true, prenotazione: pren.id, documento: res, stato: rec });
      }

      if (url.pathname === '/emettiLibera' && request.method === 'POST') {
        const body = await request.json();
        const importo = Number(body.importo || 0);
        const soloTassa = !!body.includiTassa && Number(body.cityTax || 0) > 0;
        if ((!importo || importo <= 0) && !soloTassa) return json({ ok: false, error: 'importo mancante' }, 400);

        const finto = {
          nome: body.nome || '',
          checkin: body.checkin || '',
          checkout: body.checkout || '',
          atteso: importo,
          cityTax: Number(body.cityTax || 0),
        };
        const descr =
          (body.descrizione || '').trim() ||
          (body.checkin && body.checkout ? descrizioneStandard(finto) : importo > 0 ? 'Soggiorno' : 'Imposta di soggiorno');

        const res = await emettiDocumento(env, finto, {
          pagamento: body.pagamento || 'PE',
          aliquota: body.aliquota || '10',
          descrizione: descr,
          includiTassa: !!body.includiTassa,
          cityTax: Number(body.cityTax || 0),
        });
        return json({ ok: true, documento: res, descrizione: descr });
      }

      if (url.pathname === '/annulla' && request.method === 'POST') {
        const body = await request.json();
        if (!body.idtrx) return json({ ok: false, error: 'idtrx mancante' }, 400);
        const res = await annullaDocumento(env, body.idtrx);
        if (body.id) await scriviStato(env, body.id, null);
        return json({ ok: true, annullato: body.idtrx, risposta: res });
      }

      if (url.pathname === '/duplicati') {
        return json({ ok: true, periodo: { dal, al }, ...(await duplicati(env, dal, al)) });
      }

      if (url.pathname === '/orfane') {
        const opz = {
          margine: parseInt(url.searchParams.get('margine') || '45', 10),
          giorni: parseInt(url.searchParams.get('giorni') || '30', 10),
          scarto: parseFloat(url.searchParams.get('scarto') || '0.3'),
        };
        return json({ ok: true, periodo: { dal, al }, ...(await orfaneConCandidati(env, dal, al, opz)) });
      }

      if (url.pathname === '/proposte') {
        const opz = {
          margine: parseInt(url.searchParams.get('margine') || '45', 10),
          giorni: parseInt(url.searchParams.get('giorni') || '45', 10),
          scarto: parseFloat(url.searchParams.get('scarto') || '0.25'),
        };
        return json({ ok: true, periodo: { dal, al }, ...(await proposte(env, dal, al, opz)) });
      }

      if (url.pathname === '/promemoria') {
        return json({ ok: true, ...(await promemoriaSospese(env, url.searchParams.get('giorno'))) });
      }

      if (url.pathname === '/automatico') {
        const prova = url.searchParams.get('prova') === '1';
        const g = url.searchParams.get('giorno') || null;
        return json({ ok: true, ...(await emissioneAutomatica(env, g, prova)) });
      }

      // mappa dei pagamenti registrati, caricata dal rapporto Amenitiz
      // anagrafica clienti per la fatturazione
      // prenotazioni escluse manualmente dall'analisi per il commercialista
      if (url.pathname === '/fattura' && request.method === 'POST') {
        const body = await request.json();
        const res = await emettiFattura(env, body);
        // segno come fatturate tutte le prenotazioni comprese nel documento
        if (!body.prova) {
          const ids = [
            ...(body.prenotazione ? [body.prenotazione] : []),
            ...(body.prenotazioni || []),
          ].filter((v, i, a) => v && a.indexOf(v) === i);
          for (const id of ids) {
            await scriviStato(env, id, {
              stato: 'fattura',
              numero: res.numero,
              data: giorno(new Date()),
              importo: res.totale,
              nota:
                ids.length > 1
                  ? `fattura ${res.numero} (${ids.length} prenotazioni)`
                  : `fattura ${res.numero}`,
            });
          }
        }
        return json({ ok: true, ...res });
      }

      // prossimo numero disponibile della serie
      if (url.pathname === '/condividiFattura' && request.method === 'POST') {
        const body = await request.json();
        if (!body.numero) return json({ ok: false, error: 'numero fattura mancante' }, 400);
        const token = tokenCasuale();
        await env.FISCO_KV.put(
          `fisco:pubf:${token}`,
          JSON.stringify({ numero: body.numero }),
          { expirationTtl: 60 * 60 * 24 * 365 }
        );
        return json({ ok: true, link: `${url.origin}/f/${token}` });
      }

      // l'annullo di una fattura si fa con una nota di credito di pari importo
      if (url.pathname === '/notaCredito' && request.method === 'POST') {
        const b = await request.json();
        if (!b.numero) return json({ ok: false, error: 'numero fattura mancante' }, 400);
        // La copia in KV puo' non coincidere con il file trasmesso: lo storno
        // deve ricalcare l'XML realmente consegnato al SDI. Se il chiamante
        // passa l'id del cassetto lo leggo da li', altrimenti uso la copia
        // locale ma solo dopo aver verificato che gli importi combacino.
        let orig = await env.FISCO_KV.get(`fisco:fatt:${b.numero}`, 'json');
        if (b.idFattura) {
          const xml = testoXml(await scaricaFatturaXml(env, b.idFattura));
          const righeXml = blocchi(xml, 'DettaglioLinee').map((r) => ({
            descrizione: tagUno(r, 'Descrizione'),
            quantita: Number(tagUno(r, 'Quantita') || 1),
            prezzo:
              Math.round(
                Number(tagUno(r, 'PrezzoUnitario') || 0) *
                  (1 + Number(tagUno(r, 'AliquotaIVA') || 0) / 100) *
                  100
              ) / 100,
            aliquota: tagUno(r, 'Natura') || String(parseInt(tagUno(r, 'AliquotaIVA') || '10', 10)),
          }));
          if (!righeXml.length) {
            return json({ ok: false, error: 'XML della fattura non leggibile' }, 502);
          }
          const ces = (blocchi(xml, 'CessionarioCommittente')[0] || '');
          const sede = (blocchi(ces, 'Sede')[0] || '');
          const clienteXml = {
            denominazione: tagUno(ces, 'Denominazione'),
            nome: tagUno(ces, 'Nome'),
            cognome: tagUno(ces, 'Cognome'),
            cf: tagUno(ces, 'CodiceFiscale'),
            piva: tagUno(ces, 'IdCodice'),
            indirizzo: tagUno(sede, 'Indirizzo'),
            cap: tagUno(sede, 'CAP'),
            comune: tagUno(sede, 'Comune'),
            provincia: tagUno(sede, 'Provincia'),
            nazione: tagUno(sede, 'Nazione') || 'IT',
            codiceDestinatario: tagUno(blocchi(xml, 'DatiTrasmissione')[0] || '', 'CodiceDestinatario'),
            pec: tagUno(blocchi(xml, 'DatiTrasmissione')[0] || '', 'PECDestinatario'),
          };
          orig = {
            numero: tagUno(xml, 'Numero') || b.numero,
            data: tagUno(xml, 'Data'),
            // il destinatario dello storno deve essere quello che ha davvero
            // ricevuto l'originale, non quello scritto nella copia locale
            cliente: clienteXml,
            righe: righeXml,
            modalitaPagamento: (orig && orig.modalitaPagamento) || b.modalitaPagamento || 'MP05',
          };
          if (!orig.cliente.denominazione && !orig.cliente.cognome) {
            return json({ ok: false, error: 'cliente non leggibile dall\u2019XML' }, 502);
          }
        }
        if (!orig) return json({ ok: false, error: 'fattura non trovata fra quelle emesse da qui' }, 404);

        const res = await emettiFattura(env, {
          prova: !!b.prova,
          tipoDocumento: 'TD04',
          cliente: orig.cliente,
          righe: orig.righe,
          causale: `Storno integrale della fattura ${orig.numero} del ${dataIso(orig.data)}`,
          modalitaPagamento: orig.modalitaPagamento,
        });

        // Libero da solo ogni prenotazione agganciata alla fattura stornata:
        // prima dipendeva dal fatto che il chiamante passasse l'id, e bastava
        // dimenticarlo per lasciare soggiorni legati a un documento annullato.
        let liberate = [];
        if (!b.prova) {
          const indice = await leggiIndice(env);
          const bersaglio = String(orig.numero || '').trim();
          for (const [id, rec] of Object.entries(indice)) {
            const num = String((rec && rec.numero) || '').trim();
            if (num && num === bersaglio) liberate.push(id);
          }
          if (b.prenotazione && !liberate.includes(String(b.prenotazione))) {
            liberate.push(String(b.prenotazione));
          }
          for (const id of liberate) await scriviStato(env, id, null);
        }
        return json({ ok: true, ...res, stornata: orig.numero, liberate });
      }

      // Rifacimento di una fattura gia' emessa con la partita IVA del cliente.
      // L'API sendInvoice non ha un campo per la P.IVA del cessionario (manda
      // solo il codice fiscale): per i professionisti/ditte individuali si
      // parte dall'XML realmente trasmesso e si aggiunge IdFiscaleIVA.
      if (url.pathname === '/fatturaXml' && request.method === 'POST') {
        const b = await request.json();
        const iva = String(b.ivaCliente || '').replace(/\D/g, '');
        if (iva.length !== 11) return json({ ok: false, error: 'partita IVA non valida' }, 400);
        if (!b.idModello || !b.numero) return json({ ok: false, error: 'idModello e numero obbligatori' }, 400);
        const mn = String(b.numero).match(/^(\w+) (\d+)\/(\d{2})$/);
        if (!mn) return json({ ok: false, error: 'numero non valido' }, 400);

        const marc = await env.FISCO_KV.get(`fisco:fenum:${b.numero}`, 'json');
        if (marc && ['inviata', 'in corso', 'incerta'].includes(marc.stato)) {
          return json({ ok: false, error: `il numero ${b.numero} e' gia' impegnato (${marc.stato})` }, 409);
        }
        if (await env.FISCO_KV.get(`fisco:fatt:${b.numero}`)) {
          return json({ ok: false, error: `il numero ${b.numero} risulta gia' emesso` }, 409);
        }

        let x = testoXml(await scaricaFatturaXml(env, b.idModello));
        if (!/<CessionarioCommittente>/.test(x)) return json({ ok: false, error: 'XML modello non leggibile' }, 502);
        const ces0 = blocchi(x, 'CessionarioCommittente')[0] || '';
        const sost = !!(b.cliente && Array.isArray(b.righe) && b.righe.length);
        if (!sost && /<IdFiscaleIVA>/.test(ces0)) return json({ ok: false, error: 'il modello ha gia’ la partita IVA' }, 400);
        const oggi = giorno(new Date());
        const orig0 = await env.FISCO_KV.get(`fisco:fatt:${tagUno(x, 'Numero')}`, 'json');
        const alfabeto = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
        const prog = Array.from({ length: 5 }, () => alfabeto[Math.floor(Math.random() * alfabeto.length)]).join('');
        const numOrig = tagUno(x, 'Numero');
        // la firma del modello non vale piu' dopo le modifiche: la toglie e la rifa' il fornitore
        x = x
          .replace(/<ds:Signature[\s\S]*?<\/ds:Signature>/, '')
          .replace(/<DataRiferimentoTerminiPagamento>[^<]*<\/DataRiferimentoTerminiPagamento>/g, `<DataRiferimentoTerminiPagamento>${oggi}</DataRiferimentoTerminiPagamento>`)
          .replace(/<ProgressivoInvio>[^<]*<\/ProgressivoInvio>/, `<ProgressivoInvio>${prog}</ProgressivoInvio>`)
          .replace(
            /(<DatiGeneraliDocumento>[\s\S]*?<Data>)[^<]*(<\/Data>\s*<Numero>)[^<]*(<\/Numero>)/,
            `$1${oggi}$2${b.numero}$3`
          )
          .replace(
            /(<CessionarioCommittente>\s*<DatiAnagrafici>)/,
            `$1<IdFiscaleIVA><IdPaese>IT</IdPaese><IdCodice>${iva}</IdCodice></IdFiscaleIVA>`
          );
        let copiaSost = null;
        if (sost) {
          const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
          const f2 = (n) => (Math.round(n * 100) / 100).toFixed(2);
          const c = b.cliente;
          const ana = c.denominazione ? `<Denominazione>${esc(c.denominazione)}</Denominazione>` : `<Nome>${esc(c.nome)}</Nome><Cognome>${esc(c.cognome)}</Cognome>`;
          const cf = String(c.cf || '').toUpperCase();
          const blocco = `<CessionarioCommittente><DatiAnagrafici><IdFiscaleIVA><IdPaese>IT</IdPaese><IdCodice>${iva}</IdCodice></IdFiscaleIVA>${cf ? `<CodiceFiscale>${esc(cf)}</CodiceFiscale>` : ''}<Anagrafica>${ana}</Anagrafica></DatiAnagrafici><Sede><Indirizzo>${esc(String(c.indirizzo || '').toUpperCase())}</Indirizzo><CAP>${esc(c.cap)}</CAP><Comune>${esc(c.comune)}</Comune>${c.provincia ? `<Provincia>${esc(c.provincia)}</Provincia>` : ''}<Nazione>${esc(c.nazione || 'IT')}</Nazione></Sede></CessionarioCommittente>`;
          x = x.replace(/<CessionarioCommittente>[\s\S]*?<\/CessionarioCommittente>/, blocco);
          const dest = String(c.codiceDestinatario || '0000000').toUpperCase();
          x = x.replace(/<CodiceDestinatario>[^<]*<\/CodiceDestinatario>(<PECDestinatario>[^<]*<\/PECDestinatario>)?/, `<CodiceDestinatario>${esc(dest)}</CodiceDestinatario>${dest === '0000000' && c.pec ? `<PECDestinatario>${esc(c.pec)}</PECDestinatario>` : ''}`);
          let tot = 0;
          const linee = [];
          const riep = {};
          b.righe.forEach((r, i) => {
            const al = String(r.aliquota || '10');
            const esente = /^N/.test(al);
            const perc = esente ? 0 : parseInt(al, 10);
            const q = Number(r.quantita || 1);
            const lordo = Math.round(Number(r.prezzo) * q * 100) / 100;
            const netto1 = esente ? Number(r.prezzo) : Number(r.prezzo) / (1 + perc / 100);
            const imp = esente ? lordo : Math.round((lordo / (1 + perc / 100)) * 100) / 100;
            tot += lordo;
            linee.push(`<DettaglioLinee><NumeroLinea>${i + 1}</NumeroLinea><Descrizione>${esc(r.descrizione)}</Descrizione><Quantita>${f2(q)}</Quantita><PrezzoUnitario>${f2(netto1)}</PrezzoUnitario><PrezzoTotale>${f2(imp)}</PrezzoTotale><AliquotaIVA>${f2(perc)}</AliquotaIVA>${esente ? `<Natura>${esc(al)}</Natura>` : ''}</DettaglioLinee>`);
            const k = al;
            riep[k] = riep[k] || { perc, esente, nat: al, imponibile: 0, lordo: 0 };
            riep[k].imponibile += imp;
            riep[k].lordo += lordo;
          });
          tot = Math.round(tot * 100) / 100;
          const rieps = Object.values(riep).map((r) => `<DatiRiepilogo><AliquotaIVA>${f2(r.perc)}</AliquotaIVA>${r.esente ? `<Natura>${esc(r.nat)}</Natura>` : ''}<ImponibileImporto>${f2(r.imponibile)}</ImponibileImporto><Imposta>${f2(r.esente ? 0 : r.lordo - r.imponibile)}</Imposta></DatiRiepilogo>`);
          x = x
            .replace(/<DatiBeniServizi>[\s\S]*?<\/DatiBeniServizi>/, `<DatiBeniServizi>${linee.join('')}${rieps.join('')}</DatiBeniServizi>`)
            .replace(/<ImportoTotaleDocumento>[^<]*<\/ImportoTotaleDocumento>/, `<ImportoTotaleDocumento>${f2(tot)}</ImportoTotaleDocumento>`)
            .replace(/<ImportoPagamento>[^<]*<\/ImportoPagamento>/g, `<ImportoPagamento>${f2(tot)}</ImportoPagamento>`);
          copiaSost = {
            numero: b.numero, data: oggi, tipoDocumento: 'TD01', cliente: { ...c, piva: iva },
            righe: b.righe.map((r) => ({ descrizione: r.descrizione, quantita: Number(r.quantita || 1), prezzo: Number(r.prezzo), aliquota: String(r.aliquota || '10') })),
            riepilogo: Object.values(riep).map((r) => ({ aliquota: r.esente ? r.nat : f2(r.perc), imponibile: Math.round(r.imponibile * 100) / 100, imposta: r.esente ? 0 : Math.round((r.lordo - r.imponibile) * 100) / 100 })),
            totale: tot, modalitaPagamento: (orig0 && orig0.modalitaPagamento) || 'MP05', iban: (orig0 && orig0.iban) || '',
          };
        }
        if (tagUno(x, 'Numero') !== b.numero || !/<IdFiscaleIVA><IdPaese>IT<\/IdPaese><IdCodice>/.test(blocchi(x, 'CessionarioCommittente')[0] || '')) {
          return json({ ok: false, error: 'trasformazione dell’XML non riuscita' }, 500);
        }
        const totale = Number(tagUno(x, 'ImportoTotaleDocumento') || 0);
        if (b.prova) {
          return json({ ok: true, prova: true, numero: b.numero, modelloNumero: numOrig, totale, xml: x });
        }

        const orig = await env.FISCO_KV.get(`fisco:fatt:${numOrig}`, 'json');
        const chiave = `fisco:numeroFE:${mn[3]}`;
        const scrivi = async (stato, extra) =>
          env.FISCO_KV.put(
            `fisco:fenum:${b.numero}`,
            JSON.stringify({
              stato, data: oggi, istante: new Date().toISOString(), tipoDocumento: 'TD01',
              cliente: (() => { const cc = (copiaSost && copiaSost.cliente) || (orig && orig.cliente) || {}; return cc.denominazione || `${cc.nome || ''} ${cc.cognome || ''}`.trim(); })(),
              totale, ...(extra || {}),
            })
          );
        await scrivi('in corso');
        if (copiaSost) {
          await env.FISCO_KV.put(`fisco:fatt:${b.numero}`, JSON.stringify(copiaSost));
        } else if (orig) {
          await env.FISCO_KV.put(
            `fisco:fatt:${b.numero}`,
            JSON.stringify({ ...orig, numero: b.numero, data: oggi, cliente: { ...orig.cliente, piva: iva } })
          );
        }
        const bytes = new TextEncoder().encode(x);
        let bin = '';
        for (const c of bytes) bin += String.fromCharCode(c);
        let res;
        try {
          res = await datacashFE(env, '/sendXmlInvoice/', {
            xml_base64: btoa(bin),
            nome_file: `IT09336091005_${prog}.xml`,
          });
        } catch (e) {
          await scrivi('errore', { errore: String(e.message || e) });
          await env.FISCO_KV.delete(`fisco:fatt:${b.numero}`);
          throw e;
        }
        const idSdi = res && (res.idSdi || res.idsdi || res.id_sdi);
        if (!idSdi) {
          await scrivi('incerta', { risposta: (res && res.__grezza) || JSON.stringify(res || {}).slice(0, 500) });
          const att = parseInt((await env.FISCO_KV.get(chiave)) || '0', 10);
          await env.FISCO_KV.put(chiave, String(Math.max(att, parseInt(mn[2], 10))));
          return json({ ok: false, error: `${b.numero}: risposta senza identificativo SdI, numero bloccato: verifica sul portale`, risposta: res && res.__grezza }, 502);
        }
        await scrivi('inviata', { idSdi, file: res && res.nome, risposta: res && res.__grezza });
        const att = parseInt((await env.FISCO_KV.get(chiave)) || '0', 10);
        await env.FISCO_KV.put(chiave, String(Math.max(att, parseInt(mn[2], 10))));
        for (const id of [b.prenotazione].filter(Boolean)) {
          await scriviStato(env, id, {
            stato: 'fattura', numero: b.numero, data: oggi, importo: totale, nota: `fattura ${b.numero}`,
          });
        }
        return json({ ok: true, numero: b.numero, idSdi, totale, nome: res && res.nome });
      }

      if (url.pathname === '/anteprimaFattura' && request.method === 'POST') {
        const b = await request.json();
        const righe = (b.righe || []).filter((r) => Number(r.prezzo) > 0);
        const riepilogo = righe.map((r) => {
          const al = String(r.aliquota || '10');
          const esente = /^N/.test(al);
          const perc = esente ? 0 : parseInt(al, 10);
          const lordo = Number(r.prezzo) * Number(r.quantita || 1);
          const imponibile = esente ? lordo : Math.round((lordo / (1 + perc / 100)) * 100) / 100;
          return { aliquota: al, imponibile, imposta: Math.round((lordo - imponibile) * 100) / 100 };
        });
        const MOD = { MP01: 'Contanti', MP05: 'Bonifico', MP08: 'Carta di pagamento' };
        const html = paginaFattura({
          numero: b.numero || 'anteprima',
          data: dataIso(giorno(new Date())),
          tipoDocumento: b.tipoDocumento || 'TD01',
          cliente: b.cliente || {},
          righe: righe.map((r) => ({
            descrizione: r.descrizione,
            quantita: Number(r.quantita || 1),
            prezzo: Number(r.prezzo),
            totale: Math.round(Number(r.prezzo) * Number(r.quantita || 1) * 100) / 100,
            aliquota: String(r.aliquota || '10'),
          })),
          riepilogo,
          totale: Math.round(righe.reduce((s, r) => s + Number(r.prezzo) * Number(r.quantita || 1), 0) * 100) / 100,
          pagamento: MOD[b.modalitaPagamento || 'MP08'],
          iban: (b.modalitaPagamento || '') === 'MP05' ? b.iban || CONTO.iban : '',
        });
        return new Response(html, {
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
        });
      }

      // fatture ricevute (passive) dal cassetto, via DataCash
      if (url.pathname === '/pulisciForn' && request.method === 'POST') {
        if (!env.FISCO_KV) return json({ ok: false });
        let cur = null, tolte = 0;
        do {
          const l = await env.FISCO_KV.list({ prefix: 'fisco:forn:', cursor: cur });
          for (const k of l.keys) { await env.FISCO_KV.delete(k.name); tolte++; }
          cur = l.list_complete ? null : l.cursor;
        } while (cur);
        return json({ ok: true, tolte });
      }

      if (url.pathname === '/pagamentiBooking') {
        // Booking invia il pagamento il giovedi, per i checkout della settimana
        // che finisce il mercoledi. Importo = soggiorno senza tassa (la tassa la
        // incassa il gestore dai clienti). Struttura: G/M/R/V/A = InternoUno,
        // camere 1-5 = Deluxe.
        // arretro di 7 giorni: altrimenti la settimana piu' vecchia mostrata
        // e' troncata (mancano i checkout precedenti a "dal" che appartengono
        // alla stessa finestra di pagamento) e risulta sottostimata
        const pren = await fetchPrenotazioni(env, addGiorni(dal, -7), addGiorni(al, 40));
        const booking = pren.filter((p) => /booking/i.test(p.canale || ''));
        // "altri" = tutto cio' che non e' Booking (Airbnb, Expedia, manual, ecc.)
        const altri = pren.filter((p) => !/booking/i.test(p.canale || ''));

        const DELUXE = new Set(['Uno', 'Due', 'Tre', 'Quattro', 'Cinque']);
        const struttura = (p) =>
          (p.camere || []).some((c) => DELUXE.has(c)) ? 'deluxe' : 'campaldino';

        // Finestra Booking: checkout dal giovedi INCLUSO al mercoledi
        // successivo; il pagamento parte il giovedi seguente e si vede in
        // banca il venerdi. Verificato sui pagamenti reali: il pagamento del
        // 23/07 raccoglie i checkout dal 16 al 22 luglio.
        // Quindi il giovedi di pagamento e' il primo giovedi STRETTAMENTE
        // successivo al checkout (un checkout di giovedi apre la settimana,
        // non la chiude).
        const giovediPagamento = (data) => {
          const d = new Date(data + 'T12:00:00');
          d.setDate(d.getDate() + 1);
          while (d.getDay() !== 4) d.setDate(d.getDate() + 1);
          return giorno(d);
        };

        const settimane = {};
        const vuota = (v) => ({
          giovedi: v,
          campaldino: 0, deluxe: 0, n: 0,          // Booking
          altriCampaldino: 0, altriDeluxe: 0, altriN: 0,  // altri canali
        });
        for (const p of booking) {
          const v = giovediPagamento(p.checkout);
          if (!settimane[v]) settimane[v] = vuota(v);
          const s = settimane[v];
          s[struttura(p) === 'deluxe' ? 'deluxe' : 'campaldino'] += p.atteso;
          s.n++;
        }
        for (const p of altri) {
          // gli altri canali pagano al check-in: raggruppo sull'arrivo
          const v = giovediPagamento(p.checkin);
          if (!settimane[v]) settimane[v] = vuota(v);
          const s = settimane[v];
          s[struttura(p) === 'deluxe' ? 'altriDeluxe' : 'altriCampaldino'] += p.atteso;
          s.altriN++;
        }

        const oggi = giorno(new Date());
        const r2 = (x) => Math.round(x * 100) / 100;
        const lista = Object.values(settimane)
          // le settimane con giovedi < dal si appoggiano su checkout fuori
          // periodo: le ho calcolate solo per completare la prima riga utile
          .filter((s) => s.giovedi >= dal)
          .map((s) => ({
            giovedi: s.giovedi,
            n: s.n,
            campaldino: r2(s.campaldino),
            deluxe: r2(s.deluxe),
            totale: r2(s.campaldino + s.deluxe),
            altriN: s.altriN,
            altriCampaldino: r2(s.altriCampaldino),
            altriDeluxe: r2(s.altriDeluxe),
            altriTotale: r2(s.altriCampaldino + s.altriDeluxe),
            totaleGenerale: r2(s.campaldino + s.deluxe + s.altriCampaldino + s.altriDeluxe),
            futuro: s.giovedi >= oggi,
          }))
          .sort((a, b) => (a.giovedi < b.giovedi ? 1 : -1));

        // il prossimo pagamento: il primo giovedi di invio >= oggi
        const prossimo = lista.filter((s) => s.futuro).sort((a, b) => (a.giovedi < b.giovedi ? -1 : 1))[0] || null;
        const passati = lista.filter((s) => !s.futuro);

        return json({ ok: true, periodo: { dal, al }, prossimo, passati });
      }

      if (url.pathname === '/passive') {
        const cred = credenziali(env);
        const blocchi = [];
        let cur = dal;
        while (cur <= al) {
          let ultimo = cur.slice(0, 8) + '01';
          const dtmp = new Date(ultimo);
          dtmp.setMonth(dtmp.getMonth() + 1);
          ultimo = addGiorni(giorno(dtmp), -1);
          const a = ultimo > al ? al : ultimo;
          blocchi.push([cur, a]);
          cur = addGiorni(a, 1);
        }
        const risposte = await Promise.all(
          blocchi.map(async ([d1, d2]) => {
            try {
              const r = await fetch(`${FE_BASE}/findInvoices/`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Datacash-Key': env.DATACASH_KEY },
                body: JSON.stringify({
                  ade_credentials_encrypted: cred,
                  tipo: 'ricevute',
                  start: d1,
                  end: d2,
                }),
              });
              const d = await r.json();
              return d.fatture || [];
            } catch {
              return [];
            }
          })
        );
        const viste = new Set();
        const grezze = [];
        for (const g of risposte)
          for (const f of g) {
            if (viste.has(f.idFattura)) continue;
            viste.add(f.idFattura);
            const imp = parseFloat(String(f.imponibile || '0').replace(/[+]/g, '').replace(',', '.'));
            const iva = parseFloat(String(f.imposta || '0').replace(/[+]/g, '').replace(',', '.'));
            const isNota = /TD04/i.test(f.tipoDocumento || '') || (imp < 0);
            grezze.push({
              id: f.idFattura,
              numero: f.numeroFattura,
              data: f.dataFattura,
              imponibile: Math.round(imp * 100) / 100,
              imposta: Math.round(iva * 100) / 100,
              totale: Math.round((imp + iva) * 100) / 100,
              nota: isNota,
            });
          }

        // il nome del fornitore sta solo nel dettaglio: lo recupero una volta
        // e lo tengo in cache, cosi' le volte dopo e' immediato
        const fatture = await Promise.all(
          grezze.map(async (f) => {
            const chiave = `fisco:forn:${f.id}`;
            // se l'ho gia' vista bene, la prendo dalla cache
            let cache = null;
            if (env.FISCO_KV) {
              const raw = await env.FISCO_KV.get(chiave);
              if (raw && raw[0] === '{') {
                try {
                  const c = JSON.parse(raw);
                  if (c.nome && c.nome !== 'Fornitore') cache = c;
                } catch {}
              }
            }
            if (cache && cache.nome && cache.nome !== 'Fornitore')
              return { ...f, fornitore: cache.nome, piva: cache.piva || '' };
            {
              try {
                const r = await fetch(`${FE_BASE}/detailInvoices/${f.id}/`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'Datacash-Key': env.DATACASH_KEY },
                  body: JSON.stringify({ ade_credentials_encrypted: cred }),
                });
                const d = await r.json();
                const nome = (
                  d.denominazioneEmittente ||
                  `${d.nomeEmittente || ''} ${d.cognomeEmittente || ''}`.trim()
                ).trim();
                const piva = d.pivaEmittente || d.cfEmittente || '';
                if (env.FISCO_KV)
                  await env.FISCO_KV.put(chiave, JSON.stringify({ nome, piva }));
                return { ...f, fornitore: nome, piva };
              } catch {
                return { ...f, fornitore: '', piva: '' };
              }
            }
          })
        );
        fatture.sort((a, b) => (a.data < b.data ? 1 : -1));
        return json({
          ok: true,
          periodo: { dal, al },
          count: fatture.length,
          imponibile: Math.round(fatture.reduce((s, f) => s + f.imponibile, 0) * 100) / 100,
          ivaDetraibile: Math.round(fatture.reduce((s, f) => s + f.imposta, 0) * 100) / 100,
          totale: Math.round(fatture.reduce((s, f) => s + f.totale, 0) * 100) / 100,
          fatture,
        });
      }

      if (url.pathname === '/fatture') {
        const cred = credenziali(env);
        const blocchi = [];
        let cur = dal;
        while (cur <= al) {
          const fine = [cur.slice(0, 7), '28'].join('-');
          let ultimo = addGiorni(fine, 4);
          ultimo = ultimo.slice(0, 8) + '01';
          ultimo = addGiorni(ultimo, -1);
          const a = ultimo > al ? al : ultimo;
          blocchi.push([cur, a]);
          cur = addGiorni(a, 1);
        }
        const risposte = await Promise.all(
          blocchi.map(async ([d1, d2]) => {
            try {
              const r = await fetch(`${FE_BASE}/findInvoices/`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Datacash-Key': env.DATACASH_KEY },
                body: JSON.stringify({
                  ade_credentials_encrypted: cred,
                  tipo: 'emesse',
                  start: d1,
                  end: d2,
                }),
              });
              const d = await r.json();
              return d.fatture || [];
            } catch {
              return [];
            }
          })
        );
        const viste = new Set();
        const fatture = [];
        for (const g of risposte)
          for (const f of g) {
            if (viste.has(f.idFattura)) continue;
            viste.add(f.idFattura);
            const imp = parseFloat(String(f.imponibile || '0').replace(/[+]/g, '').replace(',', '.'));
            const iva = parseFloat(String(f.imposta || '0').replace(/[+]/g, '').replace(',', '.'));
            fatture.push({
              id: f.idFattura,
              numero: f.numeroFattura,
              data: f.dataFattura,
              cliente: f.denominazioneCliente,
              piva: f.pivaCliente,
              imponibile: Math.round(imp * 100) / 100,
              imposta: Math.round(iva * 100) / 100,
              totale: Math.round((imp + iva) * 100) / 100,
              stato: f.stato,
              consegna: f.testoFattureConsegnate || '',
              tipo: f.tipoDocumento,
            });
          }
        // aggiungo le nostre, che possono non essere ancora nel cassetto
        const numeriAde = new Set(fatture.map((f) => (f.numero || '').trim()));
        for (const f of fatture) f.confermata = true;

        if (env.FISCO_KV) {
          const lista = await env.FISCO_KV.list({ prefix: 'fisco:fatt:' });
          for (const k of lista.keys) {
            const num = k.name.replace('fisco:fatt:', '');
            if (numeriAde.has(num)) continue;
            const d = await env.FISCO_KV.get(k.name, 'json');
            if (!d) continue;
            if (d.data < dal || d.data > al) continue;
            const reg = await env.FISCO_KV.get(`fisco:fenum:${d.numero}`, 'json');
            fatture.push({
              id: '',
              numero: d.numero,
              data: d.data,
              cliente: (d.cliente || {}).denominazione || '',
              piva: (d.cliente || {}).piva || '',
              imponibile: (d.riepilogo || []).reduce((s, r) => s + r.imponibile, 0),
              imposta: (d.riepilogo || []).reduce((s, r) => s + r.imposta, 0),
              totale: d.totale,
              // Il cassetto e' lento di giorni: la sua assenza non significa
              // "non trasmessa". Uso il registro, che conserva l'identificativo
              // SdI restituito al momento dell'invio.
              stato: reg && reg.idSdi ? 'Trasmessa' : 'Non confermata',
              consegna: '',
              idSdi: (reg && reg.idSdi) || '',
              tipo: d.tipoDocumento === 'TD04' ? 'Nota di credito' : 'Fattura',
              confermata: false,
              trasmessa: !!(reg && reg.idSdi),
            });
          }
        }

        fatture.sort((a, b) => (a.data < b.data ? 1 : -1));
        const ultimaVerifica = await env.FISCO_KV.get('fisco:verifica:ultima', 'json');
        const tot = fatture.reduce((s, f) => s + f.totale, 0);
        return json({
          ok: true,
          periodo: { dal, al },
          count: fatture.length,
          totale: Math.round(tot * 100) / 100,
          fatture,
          ultimaVerifica,
        });
      }

      // diagnostica: restituisce l'XML realmente trasmesso al SDI,
      // per confrontarlo con la copia di cortesia conservata in KV
      if (url.pathname === '/xmlFattura') {
        const id = url.searchParams.get('id');
        if (!id) return json({ ok: false, error: 'id mancante' }, 400);
        const buf = await scaricaFatturaXml(env, id);
        return new Response(testoXml(buf), {
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
        });
      }

      // libera un numero il cui invio non e' mai stato confermato.
      // Vietato se nel registro risulta un identificativo SdI: quello prova
      // che il documento e' arrivato al Sistema di Interscambio.
      if (url.pathname === '/liberaNumero' && request.method === 'POST') {
        const b = await request.json();
        const num = String(b.numero || '').trim();
        if (!num || b.conferma !== true) {
          return json({ ok: false, error: 'servono numero e conferma esplicita' }, 400);
        }
        const rec = await env.FISCO_KV.get(`fisco:fenum:${num}`, 'json');
        if (rec && rec.idSdi) {
          return json(
            { ok: false, error: `${num} ha identificativo SdI ${rec.idSdi}: e' stato trasmesso, non si libera` },
            409
          );
        }
        await env.FISCO_KV.delete(`fisco:fenum:${num}`);
        await env.FISCO_KV.delete(`fisco:fatt:${num}`);
        // riporto indietro il contatore, cosi' il numero torna disponibile
        const m = num.match(/(\d+)\/(\d+)$/);
        if (m) {
          const chiave = `fisco:numeroFE:${m[2]}`;
          const attuale = parseInt((await env.FISCO_KV.get(chiave)) || '0', 10);
          const n = parseInt(m[1], 10);
          if (attuale >= n) await env.FISCO_KV.put(chiave, String(n - 1));
        }
        // libero anche le prenotazioni che erano agganciate
        const indice = await leggiIndice(env);
        const liberate = [];
        for (const [id, r] of Object.entries(indice)) {
          if (String((r && r.numero) || '').trim() === num) liberate.push(id);
        }
        for (const id of liberate) await scriviStato(env, id, null);
        return json({ ok: true, numero: num, liberato: true, prenotazioniLiberate: liberate });
      }

      // confronta il registro locale col cassetto e marca cio' che risulta
      // effettivamente arrivato. Da lanciare il giorno dopo le emissioni.
      // correzione manuale di un record del registro, per documenti gia'
      // verificati sul portale dell'Agenzia
      if (url.pathname === '/annotaRegistro' && request.method === 'POST') {
        const b = await request.json();
        const num = String(b.numero || '').trim();
        if (!num) return json({ ok: false, error: 'numero mancante' }, 400);
        const rec = (await env.FISCO_KV.get(`fisco:fenum:${num}`, 'json')) || {};
        const agg = { ...rec };
        if (b.idSdi) agg.idSdi = b.idSdi;
        if (b.confermata !== undefined) agg.confermata = !!b.confermata;
        if (b.nota) agg.nota = String(b.nota).slice(0, 200);
        await env.FISCO_KV.put(`fisco:fenum:${num}`, JSON.stringify(agg));
        return json({ ok: true, numero: num, record: agg });
      }

      if (url.pathname === '/verificaConsegne') {
        const giorni = parseInt(url.searchParams.get('giorni') || '10', 10);
        return json({ ok: true, ...(await verificaConsegne(env, giorni)) });
      }

      if (url.pathname === '/pubblicaDoc' && request.method === 'POST') {
        const b = await request.json();
        if (!b.b64 || !b.nome) return json({ ok: false, error: 'servono nome e b64' }, 400);
        const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
        await env.FISCO_KV.put(
          `fisco:doc:${token}`,
          JSON.stringify({ nome: b.nome, mime: b.mime || 'application/pdf', b64: b.b64 }),
          { expirationTtl: 60 * 60 * 24 * 365 }
        );
        return json({ ok: true, token, link: `${url.origin}/d/${token}` });
      }

      // Registro dei versamenti IVA (F24): serve allo scadenziario e a confrontare
      // la stima con quanto effettivamente pagato.
      if (url.pathname === '/ivaVersamenti') {
        const CH = 'fisco:iva:versamenti';
        let lista = await env.FISCO_KV.get(CH, 'json');
        if (!Array.isArray(lista)) {
          // prima lettura: parto dai versamenti noti, ricavati dagli F24
          lista = [
            { id: 'acc-2025', data: '2025-12-29', codice: '6035', periodo: 'ACC-2025', importo: 2570.83,
              nota: 'Acconto IVA 2025 (trimestrali)' },
            { id: 'saldo-2025', data: '2026-03-16', codice: '6099', periodo: 'Q4-2025', importo: 1684.0,
              nota: 'Saldo IVA annuale 2025, rateazione 0101' },
            { id: 'q2-2026', data: '2026-08-20', codice: '6032', periodo: 'Q2-2026', importo: 5412.75,
              interessi: 53.59, nota: 'IVA 2° trimestre 2026, comprensivo di 1%' },
          ];
          await env.FISCO_KV.put(CH, JSON.stringify(lista));
        }
        if (request.method === 'POST') {
          const b = await request.json();
          if (b.rimuovi) {
            lista = lista.filter((v) => v.id !== b.rimuovi);
          } else if (b.aggiungi) {
            const v = b.aggiungi;
            const imp = Number(v.importo);
            if (!v.data || !v.periodo || !isFinite(imp) || imp <= 0) {
              return json({ ok: false, error: 'servono data, periodo e importo' }, 400);
            }
            lista = lista.filter((x) => x.id !== v.id);
            lista.push({
              id: v.id || `v-${Date.now().toString(36)}`,
              data: String(v.data).slice(0, 10),
              codice: String(v.codice || ''),
              periodo: String(v.periodo),
              importo: Math.round(imp * 100) / 100,
              ...(v.interessi ? { interessi: Number(v.interessi) } : {}),
              nota: String(v.nota || '').slice(0, 200),
            });
          } else {
            return json({ ok: false, error: 'usa aggiungi o rimuovi' }, 400);
          }
          lista.sort((a, b) => (a.data < b.data ? -1 : 1));
          await env.FISCO_KV.put(CH, JSON.stringify(lista));
        }
        return json({ ok: true, versamenti: lista });
      }

      {
        const sc = await scRotta(url, request, env);
        if (sc) return sc;
      }
      {
        const pr = await pushRotta(url, request, env);
        if (pr) return pr;
      }

      if (url.pathname === '/registro') {
        const num = url.searchParams.get('numero');
        if (num) {
          return json({ ok: true, numero: num, record: await env.FISCO_KV.get(`fisco:fenum:${num}`, 'json') });
        }
        const el = await env.FISCO_KV.list({ prefix: 'fisco:fenum:' });
        const out = [];
        for (const k of el.keys) {
          out.push({ numero: k.name.replace('fisco:fenum:', ''), ...(await env.FISCO_KV.get(k.name, 'json')) });
        }
        return json({ ok: true, registro: out });
      }

      if (url.pathname === '/numeroFattura') {
        const anno = String(new Date().getFullYear()).slice(2);
        const { numero } = await prossimoNumeroFE(env, anno);
        return json({ ok: true, numero: `${FE_SERIE} ${numero}/${anno}`, serie: FE_SERIE });
      }

      if (url.pathname === '/esclusioni') {
        if (request.method === 'POST') {
          const body = await request.json();
          const lista = Array.isArray(body) ? body : body.esclusi || [];
          await env.FISCO_KV.put('fisco:esclusioni', JSON.stringify(lista));
          return json({ ok: true, esclusi: lista.length });
        }
        const lista = (await env.FISCO_KV.get('fisco:esclusioni', 'json')) || [];
        return json({ ok: true, count: lista.length, esclusi: lista });
      }

      if (url.pathname === '/clienti') {
        if (request.method === 'POST') {
          const body = await request.json();
          let ana = (await env.FISCO_KV.get('fisco:clienti', 'json')) || {};
          if (body && body.__sostituisci) {
            // l'elenco inviato diventa l'archivio: serve per le eliminazioni
            const { __sostituisci, ...resto } = body;
            ana = resto;
          } else if (Array.isArray(body)) {
            for (const c of body) if (c && c.piva) ana[c.piva] = c;
          } else if (body && body.piva) {
            ana[body.piva] = body;
          } else if (body && typeof body === 'object') {
            Object.assign(ana, body);
          }
          await env.FISCO_KV.put('fisco:clienti', JSON.stringify(ana));
          return json({ ok: true, clienti: Object.keys(ana).length });
        }
        const ana = (await env.FISCO_KV.get('fisco:clienti', 'json')) || {};
        return json({ ok: true, count: Object.keys(ana).length, clienti: ana });
      }

      // dati anagrafici da partita IVA (servizio VIES della Commissione Europea)
      if (url.pathname === '/cercaPiva') {
        const piva = (url.searchParams.get('piva') || '').replace(/[^0-9]/g, '');
        if (piva.length !== 11) return json({ ok: false, error: 'partita IVA non valida' }, 400);
        try {
          const r = await fetch(
            `https://ec.europa.eu/taxation_customs/vies/rest-api/ms/IT/vat/${piva}`,
            { headers: { Accept: 'application/json' } }
          );
          const d = await r.json();
          if (!d.isValid) return json({ ok: false, error: 'partita IVA non trovata' }, 404);
          // l'indirizzo arriva su piu' righe: "VIA X 1 \n00100 ROMA RM"
          const righe = String(d.address || '').split('\n').map((s) => s.trim()).filter(Boolean);
          const via = righe[0] || '';
          const loc = righe[1] || '';
          const m = loc.match(/^(\d{5})\s+(.*?)\s*([A-Z]{2})?$/);
          return json({
            ok: true,
            piva,
            denominazione: (d.name || '').trim(),
            indirizzo: via,
            cap: m ? m[1] : '',
            comune: m ? m[2].trim() : loc,
            provincia: m && m[3] ? m[3] : '',
            nazione: 'IT',
          });
        } catch (e) {
          return json({ ok: false, error: 'servizio non raggiungibile' }, 502);
        }
      }

      if (url.pathname === '/pagamenti') {
        if (request.method === 'POST') {
          const body = await request.json();
          if (!body || typeof body !== 'object') return json({ ok: false, error: 'dati mancanti' }, 400);
          await env.FISCO_KV.put('fisco:pagamenti', JSON.stringify(body));
          return json({ ok: true, salvati: Object.keys(body).length });
        }
        const m = (await env.FISCO_KV.get('fisco:pagamenti', 'json')) || {};
        return json({ ok: true, count: Object.keys(m).length, pagamenti: m });
      }

      if (url.pathname === '/ricostruisci' && request.method === 'POST') {
        return json({ ok: true, ...(await ricostruisciIndice(env)) });
      }

      if (url.pathname === '/rinnova' && request.method === 'POST') {
        // rinnova la scadenza della password Fisconline mantenendola invariata
        const res = await datacash(env, '/resetPassword/', {});
        return json({ ok: true, ...res });
      }

      if (url.pathname === '/infouser') {
        return json({ ok: true, ...(await datacash(env, '/infoUser/', {})) });
      }

      if (url.pathname === '/dco') {
        return json({ ok: true, periodo: { dal, al }, ...(await fetchRicevute(env, dal, al)) });
      }

      if (url.pathname === '/prenotazioni') {
        const p = await fetchPrenotazioni(env, dal, al);
        return json({ ok: true, periodo: { dal, al }, count: p.length, prenotazioni: p });
      }

      if (url.pathname === '/riconcilia') {
        // margine: giorni di ricerca ricevute oltre il periodo delle prenotazioni,
        // perche' le ricevute vengono emesse anche molto dopo il checkout
        const margine = MARGINE_RICEVUTE;
        const ricDal = dal;
        const ricAl = addGiorni(al, margine);

        const [prenotazioni, ricevute] = await Promise.all([
          fetchPrenotazioni(env, dal, al),
          fetchRicevute(env, ricDal, ricAl),
        ]);

        const esito = riconcilia(prenotazioni, ricevute.documenti);
        return json({
          ok: true,
          periodo: { prenotazioni: { dal, al }, ricevute: { dal: ricDal, al: ricAl } },
          ...esito,
        });
      }
    } catch (err) {
      return json({ ok: false, error: err.message }, 500);
    }

    return json(
      {
        error: 'endpoint sconosciuto',
        disponibili: ['/health', '/infouser', '/dco', '/prenotazioni', '/riconcilia', '/elenco', '/stato', '/emetti', '/annulla', '/condividi', '/invia', '/rinnova', '/proposte', '/orfane', '/duplicati', '/automatico', '/promemoria', '/pagamenti', '/clienti', '/cercaPiva', '/esclusioni', '/fattura', '/numeroFattura', '/fatture', '/passive', '/pagamentiBooking', '/anteprimaFattura', '/notaCredito', '/condividiFattura', '/f/{token}', '/inviaMail', '/emettiLibera', '/r/{token}'],
      },
      404
    );
  },
};
