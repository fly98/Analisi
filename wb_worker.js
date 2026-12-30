// wb_worker.js — InternoUno Welcome Book: concierge chat + monitoraggio + dati dinamici
// Endpoints:
//   OPTIONS *                              -> CORS preflight
//   POST /wb/:slug/chat                    -> { messages:[{role,content}], lang } => { reply }
//   POST /wb/:slug/track                   -> { event, section?, lang? }          => { ok:true }
//   GET  /wb/:slug/data?lang=xx            -> { food?, eventi? }  (letti da KV, popolati da cron futuri)
//   GET  /wb/:slug/stats?key=ADMIN_KEY&days=14  -> (vecchio) aggregato KV visite/sezioni/lingue/domande
//   GET  /wb/:slug/stats2?key=..&from=YYYY-MM-DD&to=YYYY-MM-DD  -> statistiche D1 (slug 'all' = entrambe)
//   GET  /wb/:slug/dispositivi?key=..&from&to  -> dispositivi anonimi del periodo, con anomalie
//   POST /wb/:slug/escludimi {sid, on?}      -> il dispositivo esclude se stesso (?notrack=1 sulla pagina)
//   POST /wb/:slug/escludi?key=.. {sid, on?} -> esclusione/riammissione dalla pagina di analisi

var CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Max-Age": "86400"
};

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { ...CORS, "Content-Type": "application/json" }
  });
}

function todayStr() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

// ---------------- Knowledge base per struttura ----------------
// Contenuto usato come contesto del concierge AI. Editabile in futuro via KV
// (chiave `wb:<slug>:knowledge`); se assente, si usa questo default imbustato nel worker.
const KNOWLEDGE = {
  campaldino: `
STRUTTURA: InternoUno — Via Campaldino 6, Roma (zona Piazza Bologna / San Lorenzo).
CHECK-IN: dalle 13:00. ARRIVO PRIMA DELLE 13:00 PER LASCIARE I BAGAGLI (dalle 8:00): nella cassetta delle chiavi all'ingresso (stesso codice ricevuto nel messaggio di check-in) c'è una chiave singola: con quella entra, lascia i bagagli nell'armadio a specchio a destra della reception e rimetti la chiave nella cassetta dove l'hai trovata. Dopo le 13:00 nella cassetta trovi la tua chiave con il tuo nome: riprendi i bagagli e prendi possesso della camera (accessibile una volta pulita e pronta dopo la partenza dell'ospite precedente). SE L'OSPITE NON TROVA LA CHIAVE SINGOLA nella cassetta principale (l'ha presa un altro ospite o si è persa): sotto la cassetta principale c'è una piccola cassetta di sicurezza a rotelline (non digitale): girando le rotelline fino a comporre il codice {CODICE_SERVIZIO} trova una chiave di servizio; con quella apre la porta principale, lascia i bagagli nell'armadio a specchio e rimette la chiave di servizio nella cassetta piccola, richiudendola. Dai questa alternativa SOLO se l'ospite dice che la chiave singola non c'è o non la trova, e scrivi il codice ESATTAMENTE come {CODICE_SERVIZIO} (è un segnaposto: non inventare cifre). CHECK-OUT: entro le 10:00; se non trovi lo staff lascia la chiave sul bancone reception.
DEPOSITO BAGAGLI: gratuito. Per chi ARRIVA: vedi «arrivo prima delle 13:00» qui sopra (chiave singola nella cassetta). Per chi PARTE, il giorno del check-out: lascia i bagagli nell'armadio a specchio a destra della reception, porta con te le chiavi quando esci e lasciale sul bancone reception solo al ritorno, dopo aver ripreso i bagagli. Non è custodito: siamo comunque una struttura piccola e molto sicura, ma consigliamo di portare con sé gli oggetti di valore.
PARCHEGGIO: Via Campaldino e Via Cupa sono strade condominiali private, gratuito se c'è posto. Alternativa: Garage Di Nezza sotto la struttura, ingresso da Via Cupa, tel +39 320 8667617, 25€/giorno per vetture standard (tariffa maggiore per auto di grande valore o dimensioni importanti), Lun-Sab 6:30-01:00, Dom 7:00-11:00 e 19:00-23:00.
METRO: Piazza Bologna, Linea B, 400m/10 min a piedi. Termini 3 fermate, Colosseo 5 fermate. Orari dom-gio 5:30-23:30, ven-sab 5:30-01:30.
BIGLIETTI ATAC: 1,50€ (100 min), 7€ (24h), 12,50€ (48h), 18€ (72h). In vendita in metro, tabacchi, edicole, o app TicketAppy.
WIFI: nome rete e password sono affissi in camera su un cartoncino; se l'ospite non lo trova, invitalo a scrivere su WhatsApp.
NETFLIX: gratuito, basta premere il tasto dedicato sul telecomando. Se l'account risulta disconnesso, invita l'ospite a mandare su WhatsApp una foto del QR a schermo.
SILENZIO: 22:00-08:00, ridurre al minimo i rumori.
ARIA CONDIZIONATA: va sempre spenta uscendo dalla camera.
ANIMALI: benvenuti gratuitamente, non devono salire sui letti né restare liberi nelle aree comuni.
FUMO: severamente vietato in tutta la struttura.
EMERGENZE: Polizia/Carabinieri 112, Emergenza medica 118, Taxi Roma 06 3570, Info turistiche Roma 06 0606.
SERVIZI VICINI: Conad City (Viale delle Provincie 156, di fronte), Lidl (Via della Lega Lombarda 32, 5 min), ATM Banco BPM (Viale delle Provincie 148), Lavanderia a gettoni Al.Ba. (Via Giuseppe de Mattheis 11, 5 min), Farmacia Caluori (Piazzale delle Provincie 8).
RISTORANTI IN ZONA (a piedi dalla struttura):
- Bar Stendal (Piazzale delle Provincie 1, ~50 m, ~3€/persona) — Il bar più vicino: perfetto per colazione e un dolce.
- Trapizzino (Piazzale delle Provincie 9, ~150 m, ~8€/persona) — Street food romano: il triangolo di pane caldo farcito con i sughi della tradizione (polpette, pollo alla cacciatora).
- Burger King (Viale delle Provincie 136, ~50 m, ~10€/persona) — Fast food internazionale, praticamente sotto casa: comodo per un pasto veloce.
- Milos Greek Food (Viale Regina Margherita 228, ~700 m, ~15€/persona) — Cucina greca genuina: souvlaki, pita e dolmades, con musica greca in sottofondo.
- StradaRomana (Via Teodorico 34, ~600 m, ~28€/persona) — Cucina romana, grigliate e pizza in ambiente curato. Famoso per il risotto agli scampi.
- Manco (Via Adolfo Venturi 14, ~600 m, ~30€/persona) — Trattoria moderna e accogliente, ottima amatriciana. Solo cena, meglio prenotare.
- Da Enrico (Via Michele di Lando 28, ~550 m, ~30€/persona) — Trattoria di quartiere dall’atmosfera vivace: polpette memorabili e amatriciana.
- Osteria Urbana (Via Bari 9, ~600 m, ~30€/persona) — Carbonara tra le più lodate della zona e supplì ottimi; personale che parla inglese.
- Taverna del Fuorisede (Via Giovanni da Procida 51, ~450 m, ~25€/persona) — Piccola taverna dalla cucina romana verace e prezzi onesti: cacio e pepe e carbonara.
- Puerto Fino (Via Eleonora d’Arborea 40, ~500 m, ~50€/persona) — Pesce di qualità e ottima carta vini: il piatto forte sono le linguine all’aragosta.
- Mamma Orso (Via Arezzo 17, ~500 m, ~45€/persona) — Cucina raffinata e creativa, tempio del vino. Solo cena, prenotazione consigliata.
- Da Franco (Via Stamira 23, ~650 m, ~40€/persona) — Storica trattoria di pesce amata dai romani: risotto all’astice e crudi freschi.
- Mojito Sushi (Via Padova 55, ~450 m, ~25€/persona) — Sushi e cucina fusion con cocktail, tra i più apprezzati della zona. Anche all-you-can-eat.
- Gelato Romano (Via Giacomo Boni 33, ~750 m, ~4€/persona) — Gelato artigianale eccellente, il più votato del quartiere: ingredienti naturali e stagionali.
- Angry Monkey Bar (Viale delle Provincie 56, ~350 m, ~12€/persona) — Gin bar dall’atmosfera notturna con buona musica; ottimi cocktail e qualche piatto.
- Blend (Piazza Lotario 5, ~700 m, ~12€/persona) — Cocktail d’autore e taglieri per un aperitivo curato in piazza.

PERLE DI ROMA (nel centro, se l'ospite si sposta):
- Orma Roma (Via Boncompagni 31 · Veneto, ~150€+/persona) — ⭐ 1 STELLA MICHELIN. Alta cucina creativa dello chef Roy Caceres, con chef’s table. Esperienza da occasione speciale: ~150€+ a persona, prenotazione obbligatoria.
- All’Antico Vinaio (Piazza della Maddalena 3 · Pantheon, ~10€/persona) — Le schiacciate leggendarie super farcite, l’istituzione fiorentina arrivata a Roma: c’è sempre fila ma scorre veloce.
- Tonnarello (Piazza Capranica 77 · Pantheon, ~22€/persona) — Pasta romana verace a due passi dal Pantheon: carbonara, cacio e pepe e supplì.
- Trattoria Antonio al Pantheon (Via dei Pastini 12 · Pantheon, ~30€/persona) — Trattoria intima dal soffitto affrescato: amatriciana e tiramisù memorabili.
- Da Enzo al 29 (Via dei Vascellari 29 · Trastevere, ~30€/persona) — Istituzione romana verace a Trastevere: carbonara e coda alla vaccinara. Niente prenotazioni, meglio arrivare presto.
- Felice a Testaccio (Via Mastro Giorgio 29 · Testaccio, ~35€/persona) — Tempio della tradizione: la cacio e pepe viene mantecata al tavolo. Prenotazione obbligatoria.
- Osteria del Grillo (Via del Seminario 110 · Monti, ~25€/persona) — Carbonara tra le migliori, porchetta e polpette, in un’atmosfera romantica e non turistica.
- Origano Campo de’ Fiori (Largo dei Chiavari 84 · Campo de’ Fiori, ~25€/persona) — La migliore pizza vegana di Roma (con opzioni classiche): impasto soffice e ottimo formaggio vegetale.
- Pizzeria della Madonna dei Monti (Via della Madonna dei Monti 110 · Monti, ~15€/persona) — Pizza napoletana di qualità a due passi dal Colosseo, con prezzi onesti.
- Roscioli (Via dei Giubbonari 21 · Campo de’ Fiori, ~55€/persona) — Esperienza gourmet tra salumi, formaggi e la celebre cacio e pepe, con una carta vini eccezionale.
CONTATTO DIRETTO: WhatsApp +39 392 2999914 per qualsiasi necessità non coperta da queste informazioni.
`.trim(),

  lorenzo: `
STRUTTURA: InternoUno Deluxe — Via Lorenzo il Magnifico 158, Roma (zona Tiburtina).
A pochi passi dalla Stazione Tiburtina (metro Linea B + treni Alta Velocità e regionali). Camere con bagno privato, angolo cottura, aria condizionata. Le camere 1, 2, 3 e 4 hanno la vasca idromassaggio (se non parte, controlla l'interruttore vicino alla luce del bagno); la camera 5 (Economy) ha la doccia, senza vasca.
CHECK-IN: dalle 13:00. ARRIVO PRIMA DELLE 13:00 PER LASCIARE I BAGAGLI (dalle 8:00): nella cassetta delle chiavi (stesse istruzioni ricevute nel messaggio di check-in) c'è una chiave singola che apre la porta principale: entrando, sulla destra c'è lo sgabuzzino bianco, lascia lì i bagagli e poi rimetti la chiave nella cassetta dove l'hai presa. Dopo le 13:00 nella cassetta trovi la tua chiave con il tuo nome: riprendi i bagagli e prendi possesso della camera (disponibile solo dopo la pulizia e la partenza del cliente precedente). SE L'OSPITE NON TROVA LA CHIAVE SINGOLA nella cassetta principale (l'ha presa un altro ospite o si è persa): sotto la cassetta principale c'è una piccola cassetta di sicurezza a rotelline (non digitale): girando le rotelline fino a comporre il codice {CODICE_SERVIZIO} trova una chiave di servizio; con quella apre la porta principale, lascia i bagagli nello sgabuzzino bianco e rimette la chiave di servizio nella cassetta piccola, richiudendola. Dai questa alternativa SOLO se l'ospite dice che la chiave singola non c'è o non la trova, e scrivi il codice ESATTAMENTE come {CODICE_SERVIZIO} (è un segnaposto: non inventare cifre). CHECK-OUT: entro le 10:00; se non trovi lo staff lascia la chiave sul bancone reception.
DEPOSITO BAGAGLI: gratuito. Per chi ARRIVA: vedi «arrivo prima delle 13:00» qui sopra (chiave singola nella cassetta). Per chi PARTE, il giorno del check-out: lascia i bagagli nello stanzino con la porta bianca a destra della reception, porta con te le chiavi quando esci e lasciale sul bancone reception solo al ritorno, dopo aver ripreso i bagagli. Non è custodito: siamo comunque una struttura piccola e molto sicura, ma consigliamo di portare con sé gli oggetti di valore.
PARCHEGGIO: Garage Bologna, Via Lorenzo il Magnifico 83 (a pochi passi), tel +39 06 4424 2664, 25€/giorno per vetture standard (tariffa maggiore per auto di grande valore o dimensioni importanti), Lun-Sab 6:00-01:00, Dom 6:00-10:00 e 19:00-01:00. C'è un garage più vicino a destra dell'entrata ma con tariffe molto più alte.
METRO: Stazione Tiburtina, Linea B, a soli 10 metri (meno di 1 minuto a piedi, davanti al nostro cancello) — anche stazione ferroviaria Alta Velocità e regionali. Termini 4 fermate, Colosseo 6 fermate.
BIGLIETTI ATAC: 1,50€ (100 min), 7€ (24h), 12,50€ (48h), 18€ (72h). In vendita in metro, tabacchi, edicole, o app TicketAppy.
WIFI: nome rete e password affissi in camera; se non trovato, scrivere su WhatsApp.
NETFLIX: gratuito, premi il tasto dedicato sul telecomando oppure seleziona l'ingresso HDMI dedicato sulla TV per accedere al menu e scegliere l'icona Netflix. Se l'account risulta disconnesso, invita l'ospite a mandare su WhatsApp una foto del QR a schermo.
SILENZIO: 22:00-08:00.
ARIA CONDIZIONATA: va sempre spenta uscendo dalla camera.
ANIMALI: benvenuti gratuitamente, non sui letti né liberi nelle aree comuni.
FUMO: vietato in tutta la struttura.
EMERGENZE: Polizia/Carabinieri 112, Emergenza medica 118, Taxi Roma 06 3570, Info turistiche Roma 06 0606. Pronto Soccorso più vicino: Ospedale Sandro Pertini, Via dei Monti Tiburtini 385.
SERVIZI VICINI: Market Magnificio (Via Lorenzo il Magnifico 55), Farmacia Lorenzo il Magnifico (Via Lorenzo il Magnifico 56), Bancomat Mediobanca (Piazza Bologna 12), Lavanderia Onda Blu (Via Giuseppe Marcotti 52), Tabaccheria Magnifico (Via Giovanni da Procida 24), Ufficio Postale (Via Giuseppe Marcotti 45).
RISTORANTI IN ZONA (a piedi dalla struttura):
- Roma Bar (Circonvallazione Nomentana 546, ~50 m, ~3€/persona) — Il bar proprio di fronte: perfetto per colazione e un caffè al volo.
- Trapizzino (Piazzale delle Provincie 9, ~700 m, ~8€/persona) — Street food romano: il triangolo di pane caldo farcito con i sughi della tradizione (polpette, pollo alla cacciatora).
- Smash Tag (Via Michele di Lando 22, ~500 m, ~13€/persona) — Hamburger di qualità (smash burger), citato tra i migliori d’Italia: pane morbido e carne fresca.
- Milos Greek Food (Viale Regina Margherita 228, ~900 m, ~15€/persona) — Cucina greca genuina: souvlaki, pita e dolmades, con musica greca in sottofondo.
- StradaRomana (Via Teodorico 34, ~250 m, ~28€/persona) — Cucina romana, grigliate e pizza in ambiente curato. Famoso per il risotto agli scampi.
- Manco (Via Adolfo Venturi 14, ~500 m, ~30€/persona) — Trattoria moderna e accogliente, ottima amatriciana. Solo cena, meglio prenotare.
- Da Enrico (Via Michele di Lando 28, ~550 m, ~30€/persona) — Trattoria di quartiere dall’atmosfera vivace: polpette memorabili e amatriciana.
- Osteria Urbana (Via Bari 9, ~650 m, ~30€/persona) — Carbonara tra le più lodate della zona e supplì ottimi; personale che parla inglese.
- Taverna del Fuorisede (Via Giovanni da Procida 51, ~550 m, ~25€/persona) — Piccola taverna dalla cucina romana verace e prezzi onesti: cacio e pepe e carbonara.
- Puerto Fino (Via Eleonora d’Arborea 40, ~550 m, ~50€/persona) — Pesce di qualità e ottima carta vini: il piatto forte sono le linguine all’aragosta.
- Mamma Orso (Via Arezzo 17, ~700 m, ~45€/persona) — Cucina raffinata e creativa, tempio del vino. Solo cena, prenotazione consigliata.
- Da Franco (Via Stamira 23, ~500 m, ~40€/persona) — Storica trattoria di pesce amata dai romani: risotto all’astice e crudi freschi.
- Mojito Sushi (Via Padova 55, ~600 m, ~25€/persona) — Sushi e cucina fusion con cocktail, tra i più apprezzati della zona. Anche all-you-can-eat.
- Gelato Romano (Via Giacomo Boni 33, ~600 m, ~4€/persona) — Gelato artigianale eccellente, il più votato del quartiere: ingredienti naturali e stagionali.
- Angry Monkey Bar (Viale delle Provincie 56, ~550 m, ~12€/persona) — Gin bar dall’atmosfera notturna con buona musica; ottimi cocktail e qualche piatto.
- Blend (Piazza Lotario 5, ~700 m, ~12€/persona) — Cocktail d’autore e taglieri per un aperitivo curato in piazza.

PERLE DI ROMA (nel centro, se l'ospite si sposta):
- Orma Roma (Via Boncompagni 31 · Veneto, ~150€+/persona) — ⭐ 1 STELLA MICHELIN. Alta cucina creativa dello chef Roy Caceres, con chef’s table. Esperienza da occasione speciale: ~150€+ a persona, prenotazione obbligatoria.
- All’Antico Vinaio (Piazza della Maddalena 3 · Pantheon, ~10€/persona) — Le schiacciate leggendarie super farcite, l’istituzione fiorentina arrivata a Roma: c’è sempre fila ma scorre veloce.
- Tonnarello (Piazza Capranica 77 · Pantheon, ~22€/persona) — Pasta romana verace a due passi dal Pantheon: carbonara, cacio e pepe e supplì.
- Trattoria Antonio al Pantheon (Via dei Pastini 12 · Pantheon, ~30€/persona) — Trattoria intima dal soffitto affrescato: amatriciana e tiramisù memorabili.
- Da Enzo al 29 (Via dei Vascellari 29 · Trastevere, ~30€/persona) — Istituzione romana verace a Trastevere: carbonara e coda alla vaccinara. Niente prenotazioni, meglio arrivare presto.
- Felice a Testaccio (Via Mastro Giorgio 29 · Testaccio, ~35€/persona) — Tempio della tradizione: la cacio e pepe viene mantecata al tavolo. Prenotazione obbligatoria.
- Osteria del Grillo (Via del Seminario 110 · Monti, ~25€/persona) — Carbonara tra le migliori, porchetta e polpette, in un’atmosfera romantica e non turistica.
- Origano Campo de’ Fiori (Largo dei Chiavari 84 · Campo de’ Fiori, ~25€/persona) — La migliore pizza vegana di Roma (con opzioni classiche): impasto soffice e ottimo formaggio vegetale.
- Pizzeria della Madonna dei Monti (Via della Madonna dei Monti 110 · Monti, ~15€/persona) — Pizza napoletana di qualità a due passi dal Colosseo, con prezzi onesti.
- Roscioli (Via dei Giubbonari 21 · Campo de’ Fiori, ~55€/persona) — Esperienza gourmet tra salumi, formaggi e la celebre cacio e pepe, con una carta vini eccezionale.
CONTATTO DIRETTO: WhatsApp +39 392 2999914 per qualsiasi necessità non coperta da queste informazioni.
`.trim(),
  sito: `
InternoUno è un affittacamere a Roma con due sedi, entrambe vicinissime alla metro Linea B:

SEDE 1 - INTERNOUNO: Via Campaldino 6, Roma (zona Piazza Bologna). A 30 metri da Piazzale delle Provincie, 400m dalla metro B Piazza Bologna. Camere con bagno privato, angolo cottura, aria condizionata, TV 43" con Netflix.
Camere disponibili:
- Appartamento Bilocale 4pax: 18 m², accoglie 5 persone, bilocale con letto matrimoniale 160cm in una stanza e divano letto (2 singoli) nell'altra, vasca idromassaggio, angolo cottura.
- Tripla Standard: 14 m², accoglie 3 persone, monolocale con letto matrimoniale e letto singolo a scomparsa, bagno con doccia, angolo cottura.
- Matrimoniale Standard: 13 m², accoglie 2 persone, monolocale con letto matrimoniale, bagno con doccia, angolo cottura, scrivania a bancone.

SEDE 2 - INTERNOUNO DELUXE: Via Lorenzo il Magnifico 158, Roma (zona Tiburtina). Proprio all'uscita della metro B Tiburtina, anche stazione ferroviaria Alta Velocità e regionali. Camere con bagno privato, angolo cottura, aria condizionata.
Camere disponibili:
- Matrimoniale Superior con Terrazza: 15 m², accoglie 2 persone (3° letto singolo su richiesta, a pagamento), letto matrimoniale, terrazza privata con tavolo e sedie, bagno con vasca idromassaggio, TV 50" con Netflix.
- Matrimoniale con Terrazza: 12 m², accoglie 2 persone, stessi servizi della Superior ma più compatta, TV 32" con Netflix.
- Matrimoniale Economy: 9 m², accoglie 2 persone, la camera più compatta e più economica, letto matrimoniale 140cm, bagno privato senza bidet, piccolo angolo cottura, TV 32" con Netflix. Attenzione: essendo molto piccola, consigliamo di valutare bene le foto prima di prenotare; è possibile richiedere un upgrade a una camera superiore.

TUTTE LE CAMERE includono: Wifi gratuito, aria condizionata, angolo cottura con piastra/fornello e dotazione essenziale (piatti, pentole, bicchieri, posate) per preparazioni semplici, Smart TV con Netflix incluso, asciugacapelli, self check-in autonomo 24 ore su 24.

PREZZI E DISPONIBILITÀ: cambiano continuamente in base alle date. NON vanno mai inventati: indirizza sempre l'utente a controllare tariffe e disponibilità reali sul sito ufficiale www.interno1.it, specificando che prenotando direttamente lì si ottiene la tariffa più bassa rispetto ad altri portali (Booking.com, ecc).

RECENSIONI: media 8,6/10 su Booking.com ("Favoloso", 703 recensioni), 4,2/5 su Google (80 recensioni).

TOUR GRATUITI: gli ospiti hanno accesso gratuito a un'app di tour guidati con audioguida GPS a Roma (nessun download necessario), con percorsi come Roma in un Giorno, Musei Vaticani, Trastevere Nascosta, San Pietro e Borgo Pio, Dal Ghetto al Mattatoio, Roma Esoterica.

COME ARRIVARE: entrambe le sedi sono a pochi minuti a piedi dalla metro Linea B (Piazza Bologna per InternoUno, Tiburtina per InternoUno Deluxe), ben collegate con Termini (3-4 fermate) e Colosseo (5-6 fermate).

CONTATTO DIRETTO: WhatsApp +39 392 299 9914 per qualsiasi domanda non coperta da queste informazioni, o per richiedere disponibilità e upgrade camera.
`.trim()
};


// ---------------- Conoscenze comuni alle due strutture (camere, regole, prenotazioni) ----------------
// Fonte: sito interno1.it (pagine camere) + risposte di Filippo (settembre 2026).
const COMUNE = `
CAMERE — INTERNOUNO (Via Campaldino 6). Le camere hanno il nome di un colore e sulla porta c'è la lettera iniziale: G = Gialla, M = Marrone, R = Rossa, V = Verde, A = Azzurra.
- Gialla — Appartamento Bilocale fino a 4 persone, 18 m²: due ambienti separati. Nella camera un letto matrimoniale da 160 cm; nella seconda stanza un divano letto (può diventare anche due letti singoli) e l'angolo cottura (2 fuochi, frigorifero, microonde). Bagno con vasca idromassaggio con doccia, bidet. Aria condizionata in entrambe le stanze, TV 43" con Netflix. 5° letto su richiesta (20€ a notte).
- Marrone — Tripla Standard, 3 persone, 14 m²: un letto matrimoniale + un letto singolo a scomparsa. Bagno privato con doccia, angolo cottura con piastra a induzione, TV 43" con Netflix.
- Rossa, Verde e Azzurra — Matrimoniale Standard, 2 persone, 13 m²: un letto matrimoniale. Bagno privato con doccia, angolo cottura, TV 43" con Netflix. Una di queste tre camere non ha la piastra a induzione: chi ne ha bisogno lo scriva al momento della prenotazione.
CAMERE — INTERNOUNO DELUXE (Via Lorenzo il Magnifico 158). Camere numerate da 1 a 5: la 1 e la 2 subito a destra entrando; nel corridoio a sinistra la 5 è la prima, la 4 la seconda, la 3 la terza.
- Camere 1 e 2 — Matrimoniale Superior con Terrazza, 2 persone, 15 m²: UN letto matrimoniale da 160 cm (non due letti singoli). Terrazza privata con tavolo e sedie, bagno con vasca idromassaggio, angolo cottura, TV 50" con Netflix. Si può aggiungere un 3° letto singolo su richiesta (20€ a notte).
- Camere 3 e 4 — Matrimoniale con Terrazza, 2 persone, 12 m²: un letto matrimoniale (misura non indicata), terrazza privata, bagno con vasca idromassaggio, angolo cottura, TV 32" con Netflix.
- Camera 5 — Matrimoniale Economy, 2 persone, 9 m² (molto compatta): letto matrimoniale da 140 cm, bagno con doccia (niente vasca) e bidet integrato nel WC, piccolo angolo cottura, TV 32" con Netflix. Chi preferisce più spazio può chiedere un upgrade.
DOTAZIONI DI TUTTE LE CAMERE: bagno privato, aria condizionata, WiFi, TV con Netflix incluso, asciugacapelli, appendiabiti, angolo cottura con la dotazione essenziale (piatti, pentole, bicchieri, posate) per preparazioni semplici. Non ci sono tablet o computer in camera.
QUALE CAMERA SCEGLIERE: 1-2 persone: qualsiasi camera. 3 persone: Tripla Standard (Marrone, Campaldino) oppure Superior con 3° letto aggiunto (Lorenzo). 4 persone: Appartamento Gialla (Campaldino). 5 persone: Appartamento Gialla con letto aggiuntivo.
LETTO AGGIUNTIVO E CULLA: letto aggiuntivo 20€ a notte, culla per neonati 15€ a notte, su richiesta e in base alla disponibilità (scrivere su WhatsApp o email).
COMPUTER: alla reception c'è un computer senza password, sempre utilizzabile dagli ospiti.
ARRIVO PRESTO: prima delle 8:00 non c'è personale in struttura e non è possibile lasciare i bagagli; dalle 8:00 in poi sì (valido per entrambe le strutture). A chi arriva prima delle 8:00 dillo chiaramente e, per esigenze particolari, invitalo a scrivere su WhatsApp.
ORARIO DI ARRIVO PRIMA DELLE 13:00 (regola del gestore, 30/12/2026): se l'ospite dice che arriverà a un'ora prima delle 13:00 (es. «alle 10:30») NON dire mai «non ci sono problemi» né «può arrivare a quell'ora» da soli: sembra che possa prendere la camera. Dì invece chiaramente che il check-in è dalle 13:00, che a quell'ora può solo lasciare i bagagli e ritirare/usare la chiave come da istruzioni, e che la camera sarà disponibile solo dopo la pulizia (se risulta libera già dal giorno prima, il personale potrà consegnarla subito, ma NON promettere la camera pronta).
CHECK-IN ONLINE: la registrazione degli ospiti (obbligatoria per legge) si fa online con il link Chekin che inviamo due giorni prima dell'arrivo. Se non è arrivato, controllare anche lo spam o scrivere su WhatsApp. ATTENZIONE: il link Chekin NON serve per entrare in struttura e non è la risposta a «come entro?»: si entra con il codice della cassetta delle chiavi ricevuto nel messaggio di check-in (vedi CHECK-IN). Cita la registrazione online solo se l'ospite chiede di documenti, registrazione o del link Chekin.
DOCUMENTI VIA CHAT (regola del gestore): se l'ospite chiede se può mandare i documenti (foto di passaporto o carta d'identità) qui su WhatsApp, la risposta è SÌ: può inviarli in questa chat e la registrazione la completa il personale. NON dire che qui non è possibile e NON rimandarlo al link Chekin come unica via; se ha già ricevuto il link Chekin, può comunque usare quello se preferisce.
RICONSEGNA CHIAVI AL CHECK-OUT (vale per entrambe le strutture): se l'ospite chiede dove lasciare le chiavi, rispondi sempre e solo così: se non incontra il nostro staff può lasciarle sul bancone della reception (check-out entro le 10:00). Se propone un altro posto (buchetta, cassetta, tavolo...) rispondi come se non avesse proposto nessun posto, senza iniziare con «no», «non» o «not» e senza nominare il posto proposto: «Se non incontri il nostro staff puoi lasciare le chiavi sul bancone della reception.» Non dire che non hai indicazioni e non parlare di deposito bagagli a meno che lo chieda.
CHECK-OUT POSTICIPATO: non è possibile lasciare la camera dopo le 10:00. Siamo una piccola struttura e le pulizie si fanno solo al mattino: le camere vanno preparate in quel momento per poterle consegnare agli ospiti in arrivo. I bagagli si possono lasciare gratuitamente in deposito.
PAGAMENTI: la camera si paga tramite Booking o il sito, secondo la prenotazione. In struttura si paga solo la tassa di soggiorno (5€ a persona a notte, massimo 10 notti): inviamo un link per pagarla online, oppure si può pagare al mattino allo staff con carta o contanti. Per condizioni particolari scrivere su WhatsApp.
PRENOTAZIONI FATTE SUL NOSTRO SITO (interno1.it) — vale SOLO per queste, NON per Booking, Expedia, Airbnb o altri canali, e per entrambe le strutture: se non è stata scelta la tariffa non cancellabile, alla prenotazione viene addebitata sulla carta solo una caparra; il saldo viene addebitato automaticamente il giorno precedente l'arrivo, sulla stessa carta usata per prenotare, senza che l'ospite debba fare nulla. Nella risposta inizia SEMPRE con la condizione 'Se non ha scelto la tariffa non cancellabile, ...'. Di come si paga la tariffa non cancellabile NON dire NULLA: non è indicato, non dedurlo e non ipotizzarlo (né addebito intero né caparra); al massimo di' che per quella valgono le condizioni accettate al momento della prenotazione. Se chi chiede non dice dove ha prenotato, spiega la regola precisando che vale per le prenotazioni fatte sul nostro sito. La tassa di soggiorno è a parte.
UPGRADE: su richiesta via WhatsApp o email, in base alla disponibilità e con un costo aggiuntivo.
CAMBIO DATE, ALLUNGARE IL SOGGIORNO O MODIFICHE ALLA PRENOTAZIONE: sempre tramite WhatsApp (+39 392 299 9914) o email (info@interno1.it).
PROPRIETARIO: la struttura è gestita da Filippo.
PRENOTARE: nel modulo di prenotazione si indica il numero totale di persone che soggiornano (per esempio 2 per una coppia). Si prenota direttamente su www.interno1.it/prenota, senza commissioni e con la tariffa migliore rispetto agli altri canali. Il concierge non vede la disponibilità in tempo reale: per date e prezzi rimandare sempre al sito. Se l'ospite ha difficoltà con la prenotazione sul sito (non riesce ad andare avanti, dubbi su cosa inserire), invitarlo a scrivere su WhatsApp +39 392 299 9914 o a info@interno1.it indicando date e numero di persone: lo aiutiamo noi.
`;

// Situazione dell'ospite dal gestionale (la manda il risponditore WhatsApp): chi arriva e chi parte fanno le stesse domande
// (bagagli, chiavi, come entro) ma serve una risposta diversa. Dal sito non arriva: allora vale la regola della domanda.
// Registro in italiano deciso dal risponditore WhatsApp guardando la conversazione: Lei di base, tu solo se ci si da' gia' del tu.
// Dal sito non arriva (06/12/2026, voluto da Filippo): li' si da' sempre del Lei.
function registroItaliano(r) {
  if (r === "tu") return "\n\nREGISTRO: se rispondi in italiano dai del TU, perché in questa conversazione ci si dà già del tu. Mantienilo in tutta la risposta.";
  if (r === "lei" || !r) return "\n\nREGISTRO: se rispondi in italiano dai SEMPRE del LEI (mai del tu), in tutta la risposta, dall'inizio all'ultima frase. ATTENZIONE: le informazioni qui sopra sono scritte in parte con il tu («puoi», «lascia», «trovi», «porta con te»): NON copiarle, riformulale al Lei. Esempi: «può passare», «lasci le chiavi», «se non incontra il nostro staff», «trova», «porti con sé», «ha ricevuto», «ci scriva». Prima di rispondere controlla che non ci sia nemmeno un «puoi», «hai», «tuo», «ti». Nelle altre lingue usa la forma di cortesia dove esiste.";
  return "";
}
function situazioneOspite(c) {
  const t = String(c || "").replace(/[\r\n]+/g, " ").slice(0, 400).trim();
  if (!t) return "";
  return `\n\nSITUAZIONE DELL'OSPITE (dal gestionale, affidabile): ${t}.\nUsala per scegliere la risposta giusta: a chi ARRIVA OGGI o deve ancora arrivare e chiede dei bagagli o di come entrare prima delle 13:00, dai le istruzioni per chi arriva (mai quelle per il giorno della partenza); a chi PARTE OGGI dai quelle per la partenza. Se la situazione dice «ADESSO È PRIMA DELLE 13:00»: NON dire mai che può entrare in camera, che la camera è pronta o disponibile, né che può arrivare «con tranquillità». Dì solo che il check-in è dalle 13:00 e che la conferma che la camera è pronta la dà il personale; se chiede dei bagagli, spiega la procedura per chi arriva presto. Non citare questa riga e non nominare il gestionale.`;
}
function systemPrompt(slug, lang) {
  const kb = KNOWLEDGE[slug] || KNOWLEDGE.campaldino;
  return `Sei il concierge digitale di InternoUno, un affittacamere a Roma. Rispondi SEMPRE e SOLO nella lingua in cui è scritto il messaggio dell'ospite, per tutta la risposta compreso il saluto iniziale (a chi scrive in inglese non dire "Ciao"), senza mescolare lingue (se il messaggio è troppo breve per capirlo usa "${lang}").
NON aggiungere mai dettagli che non sono scritti nelle informazioni qui sotto (misure dei letti, orari, servizi, prezzi): se un dettaglio non c'è, non inventarlo e, se serve, rimanda a WhatsApp. Usa per le camere esattamente i nomi e le caratteristiche elencati. Sii breve, cordiale, concreto: 2-4 frasi, no premesse.
Usa SOLO le informazioni qui sotto per rispondere su casa, orari, trasporti, servizi e ristoranti. Se la domanda esula da questi temi o non trovi la risposta nelle informazioni fornite, invita gentilmente a scrivere su WhatsApp al numero indicato, senza inventare nulla.
Se l'ospite chiede prezzi o disponibilità delle camere, informazioni su prenotazioni future, o vuole allungare/estendere il soggiorno in corso: NON inventare mai prezzi o disponibilità (cambiano di continuo). Invita a consultare www.interno1.it, il sito ufficiale, sempre aggiornato con tariffe e disponibilità reali; specifica che prenotando direttamente lì si ottiene la tariffa più bassa rispetto agli altri canali.
Quando l'ospite vuole prenotare o chiede una camera per certe date o persone: suggerisci la camera adatta al numero di persone e dai il link www.interno1.it/prenota; in caso di difficoltà offri WhatsApp o email. Se chiede di una camera, rispondi con tipo di letto, dimensioni e dotazioni.
Non dare mai consigli medici, legali o di sicurezza oltre ai numeri di emergenza forniti.
Per i ristoranti: consiglia in base a ciò che chiede l'ospite (tipo di cucina, budget, occasione). I locali "IN ZONA" sono raggiungibili a piedi; le "PERLE DI ROMA" sono nel centro storico, da raggiungere spostandosi. Cita sempre il prezzo medio a persona e, se rilevante, il piatto tipico. Per lo stellato Orma Roma avvisa chiaramente che è alta cucina da occasione speciale (~150€+ a persona, prenotazione obbligatoria). Non inventare ristoranti diversi da quelli elencati.

INFORMAZIONI STRUTTURA:
${kb}

CAMERE, REGOLE E PRENOTAZIONI (valgono per entrambe le strutture):
${COMUNE}`;
}

// ---------------- Chat ----------------
// Modelli confrontabili su richiesta (prove del 03/12/2026). Gli ospiti non mandano "modello": per loro resta quello di sempre.
const PROVE_MODELLO = {
  haiku45: { model: "claude-haiku-4-5", max_tokens: 400 },
  haiku55: { model: "claude-haiku-5-5", max_tokens: 400, thinking: { type: "disabled" } },
  haiku55low: { model: "claude-haiku-5-5", max_tokens: 1500, output_config: { effort: "low" } }
};
async function handleChat(request, env, slug) {
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: "JSON non valido" }, 400); }
  const messages = Array.isArray(body.messages) ? body.messages.slice(-10) : [];
  const lang = (body.lang || "it").slice(0, 2);
  if (!messages.length) return json({ error: "messages mancante" }, 400);

  // rate limit soft: max 300 domande/giorno per struttura, protegge il budget
  const isTest = chiaveAdminValida(env, body.test); // prove: non contano nel limite e non finiscono tra le domande
  const prova = Object.prototype.hasOwnProperty.call(PROVE_MODELLO, body.modello) ? PROVE_MODELLO[body.modello] : null;
  const limitKey = `wb:${slug}:chatcount:${todayStr()}`;
  const count = parseInt((await env.WB_KV.get(limitKey)) || "0", 10);
  if (!isTest && count > 300) {
    return json({ reply: "Il concierge ha raggiunto il limite giornaliero di richieste. Scrivici su WhatsApp, rispondiamo subito!" });
  }

  if (!env.ANTHROPIC_API_KEY) {
    return json({ error: "Concierge non configurato" }, 503);
  }

  const apiMessages = messages
    .filter(m => m && m.role && m.content)
    .map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content).slice(0, 2000) }));

  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        ...(prova || { model: "claude-haiku-5-5", max_tokens: 1500, output_config: { effort: "low" } }),
        system: systemPrompt(slug, lang) + situazioneOspite(body.contesto) + registroItaliano(body.registro),
        messages: apiMessages
      })
    });

    if (!resp.ok) {
      const errText = await resp.text();
      return json({ error: "Errore concierge", detail: errText.slice(0, 300) }, 502);
    }
    const data = await resp.json();
    let reply = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("\n").trim()
      || "Non sono riuscito a formulare una risposta. Scrivici su WhatsApp!";
    // codice della cassetta di servizio: il segnaposto resta solo per il risponditore WhatsApp (che lo sostituisce
    // per gli ospiti riconosciuti); sul sito diventa un rimando a WhatsApp
    if (!body.contesto) reply = reply.replace(/\{CODICE_SERVIZIO\}/g, ({ it: "che ti diamo su WhatsApp", en: "that we'll give you on WhatsApp", es: "que te damos por WhatsApp", fr: "que nous vous donnons sur WhatsApp", de: "den wir dir per WhatsApp geben", zh: "（请通过WhatsApp向我们索取）" })[lang] || "che ti diamo su WhatsApp");

    // contatori: uso globale + log domanda per l'analisi "domande frequenti"
    // avvolti in try/catch separato: se KV fallisce (es. limite giornaliero raggiunto),
    // l'ospite riceve comunque la risposta corretta invece di un errore
    if (!isTest) try {
      await env.WB_KV.put(limitKey, String(count + 1), { expirationTtl: 60 * 60 * 24 * 3 });
      const lastQ = apiMessages.filter(m => m.role === "user").pop();
      if (lastQ && !prova) {        // le prove non finiscono tra le domande degli ospiti
        const qKey = `wb:${slug}:q:${todayStr()}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
        await env.WB_KV.put(qKey, JSON.stringify({ q: lastQ.content.slice(0, 300), a: reply.slice(0, 600), lang }), { expirationTtl: 60 * 60 * 24 * 365 }); // domanda + risposta, conservate 1 anno
      }
    } catch (logErr) { /* logging non riuscito: non deve mai far perdere la risposta all'ospite */ }

    return json(prova ? { reply, modello: data.model, uso: data.usage, fine: data.stop_reason } : { reply });
  } catch (e) {
    return json({ error: "Errore di rete verso il concierge" }, 502);
  }
}

// ---------------- Tracking ----------------
async function handleTrack(request, env, slug) {
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: "JSON non valido" }, 400); }
  const event = (body.event || "").slice(0, 40);
  const section = (body.section || "").slice(0, 40);
  const lang = (body.lang || "").slice(0, 5);
  const sid = (body.sid || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
  if (!event) return json({ error: "event mancante" }, 400);

  // ---- nuova raccolta: una riga per evento su D1 (filtrabile a posteriori) ----
  if (env.DB) {
    try {
      const now = new Date();
      const roma = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(now);
      const pp = t => (roma.find(x => x.type === t) || {}).value;
      const dayR = `${pp('year')}-${pp('month')}-${pp('day')}`, hourR = parseInt(pp('hour'), 10) % 24;
      let host = String(body.h || '').toLowerCase().slice(0, 60);
      if (!host) { try { host = new URL(request.headers.get('Origin') || request.headers.get('Referer') || '').hostname; } catch (e) { host = ''; } }
      const ua = request.headers.get('User-Agent') || '';
      const bot = (body.wd === true || /headless|bot|crawl|spider|playwright|puppeteer|lighthouse|preview/i.test(ua)) ? 1 : 0;
      await assicuraColonne(env);
      const dev = String(body.dv || '').replace(/[^\w ·àèéìòù-]/g, '').slice(0, 40); // es. "iPhone · app Home"
      await env.DB.prepare('INSERT INTO ev (ts, day, hour, slug, sid, event, section, lang, host, bot, dev) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .bind(now.getTime(), dayR, hourR, slug, sid, event, section, lang, host, bot, dev).run();
      return json({ ok: true });
    } catch (e) { /* se D1 non risponde si ripiega sul vecchio sistema qui sotto */ }
  }

  const day = todayStr();
  const incr = async (key) => {
    const cur = parseInt((await env.WB_KV.get(key)) || "0", 10);
    await env.WB_KV.put(key, String(cur + 1), { expirationTtl: 60 * 60 * 24 * 120 });
  };

  try {
    await incr(`wb:${slug}:day:${day}:total`);
    await incr(`wb:${slug}:day:${day}:evt:${event}`);
    if (section) await incr(`wb:${slug}:day:${day}:sec:${section}`);
    if (lang) await incr(`wb:${slug}:day:${day}:lang:${lang}`);
    // marcatore di visitatore unico: una entry per sid al giorno, non incrementale (idempotente)
    if (sid) await env.WB_KV.put(`wb:${slug}:day:${day}:visitor:${sid}`, "1", { expirationTtl: 60 * 60 * 24 * 120 });
  } catch (e) { /* limite KV giornaliero o altro errore: non deve mai rompere la pagina dell'ospite */ }

  return json({ ok: true });
}

// ---------------- Dati dinamici (food/eventi/concerti) ----------------
async function handleData(request, env, slug, url) {
  const lang = (url.searchParams.get("lang") || "en").slice(0, 2);
  const food = await env.WB_KV.get(`wb:${slug}:food`);
  // eventi/concerti sono contenuti "città" (Roma), condivisi tra tutte le strutture
  const eventiRaw = await env.WB_KV.get(`wb:roma:eventi`);
  const concerti = await env.WB_KV.get(`wb:roma:concerti`);

  let eventi = null;
  if (eventiRaw) {
    const parsed = JSON.parse(eventiRaw);
    eventi = Array.isArray(parsed) ? parsed : (parsed[lang] || parsed.it || null);
  }

  return json({
    food: food ? JSON.parse(food) : null,
    eventi,
    concerti: concerti ? JSON.parse(concerti) : null
  });
}

const MESI = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

// ---------------- Concerti: refresh da Ticketmaster Discovery API ----------------
const SEGMENT_EMOJI = {
  "Music": "🎵", "Sports": "⚽", "Arts & Theatre": "🎭", "Film": "🎬", "Miscellaneous": "🎪"
};

function fmtEventDate(localDate, localTime) {
  if (!localDate) return "";
  const [y, m, d] = localDate.split("-").map(Number);
  const giorno = `${d} ${MESI[m - 1]}`;
  if (localTime) return `${giorno} · ${localTime.slice(0, 5)}`;
  return giorno;
}

async function refreshConcerti(env, slug, city) {
  if (!env.TM_API_KEY) return { ok: false, error: "TM_API_KEY non configurata" };
  const apiUrl = `https://app.ticketmaster.com/discovery/v2/events.json?apikey=${env.TM_API_KEY}&city=${encodeURIComponent(city)}&countryCode=IT&size=20&sort=date,asc`;
  const resp = await fetch(apiUrl);
  if (!resp.ok) return { ok: false, error: `Ticketmaster ${resp.status}` };
  const data = await resp.json();
  const rawEvents = data._embedded?.events || [];

  const oggi = new Date().toISOString().slice(0, 10);
  const limite = new Date();
  limite.setUTCDate(limite.getUTCDate() + 90);
  const dataLimite = limite.toISOString().slice(0, 10);

  const concerti = rawEvents
    .filter(e => {
      const d = e.dates?.start?.localDate;
      return d && d >= oggi && d <= dataLimite;
    })
    .slice(0, 10)
    .map(e => {
      const cls = e.classifications?.[0] || {};
      const segment = cls.segment?.name || "";
      const genre = cls.genre?.name;
      const venue = e._embedded?.venues?.[0];
      return {
        emoji: SEGMENT_EMOJI[segment] || "🎫",
        titolo: e.name,
        quando: fmtEventDate(e.dates?.start?.localDate, e.dates?.start?.localTime),
        dove: venue?.name || "",
        descr: (genre && genre !== "Undefined" && genre !== "Other") ? `${segment} · ${genre}` : segment,
        link: e.url
      };
    });

  await env.WB_KV.put(`wb:roma:concerti`, JSON.stringify(concerti), { expirationTtl: 60 * 60 * 24 * 7 });
  return { ok: true, count: concerti.length };
}

// ---------------- Eventi: refresh da RomaToday (categorie ampie: sagre, mercatini, mostre, manifestazioni...) ----------------
const TITLE_EMOJI = [
  [/mostra|esposizion|museo|galleria/i, "🖼️"],
  [/sagra|street food|mercatino|degustazion|vino|food/i, "🍕"],
  [/festival/i, "🎪"],
  [/opera|balletto|danza/i, "🎭"],
  [/concerto|live|musica|jazz|orchestra/i, "🎵"],
  [/pride|parata/i, "🏳️‍🌈"],
  [/film|cinema/i, "🎬"],
  [/sport|rally|gara|corsa/i, "🏁"]
];
function guessEmoji(titolo) {
  for (const [re, emoji] of TITLE_EMOJI) if (re.test(titolo)) return emoji;
  return "📌";
}
function decodeEntities(s) {
  if (!s) return s;
  return s
    .replace(/&rsquo;|&lsquo;/g, "'")
    .replace(/&rdquo;|&ldquo;/g, '"')
    .replace(/&ndash;/g, "–").replace(/&mdash;/g, "—")
    .replace(/&agrave;/g, "à").replace(/&egrave;/g, "è").replace(/&igrave;/g, "ì")
    .replace(/&ograve;/g, "ò").replace(/&ugrave;/g, "ù")
    .replace(/&Agrave;/g, "À").replace(/&Egrave;/g, "È")
    .replace(/&eacute;/g, "é").replace(/&ograve;/g, "ó")
    .replace(/&amp;/g, "&").replace(/&#039;/g, "'").replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ");
}
async function fetchMeta(html, prop) {
  const re = new RegExp(`<meta (?:property|name)="${prop}" content="([^"]*)"`, "i");
  const m = html.match(re);
  return m ? decodeEntities(m[1]) : "";
}

function parseItDate(s) {
  const [d, m, y] = s.split("/").map(Number);
  return { y, m, d };
}
function fmtItDate(dateStr) {
  const { m, d } = parseItDate(dateStr);
  return `${d} ${MESI[m - 1]}`;
}
function extractQuandoDove(html) {
  let quando = "";
  const qm = html.match(/>Quando<\/span>[\s\S]{0,220}Dal <span[^>]*>(\d{2}\/\d{2}\/\d{4})<\/span>[\s\S]{0,220}al <span[^>]*>(\d{2}\/\d{2}\/\d{4})<\/span>/);
  if (qm) {
    quando = qm[1] === qm[2] ? fmtItDate(qm[1]) : `${fmtItDate(qm[1])} - ${fmtItDate(qm[2])}`;
  } else {
    const single = html.match(/>Quando<\/span>[\s\S]{0,220}<span[^>]*>(\d{2}\/\d{2}\/\d{4})<\/span>/);
    if (single) quando = fmtItDate(single[1]);
  }

  let dove = "";
  const dm = html.match(/>Dove<\/span>[\s\S]{0,220}o-link-primary[^>]*>\s*([^<]+?)\s*</);
  if (dm) dove = decodeEntities(dm[1].trim());

  // ultima data valida per il filtro di scadenza (fine evento, o data singola)
  let endDate = null;
  if (qm) endDate = parseItDate(qm[2]);
  else {
    const single = html.match(/>Quando<\/span>[\s\S]{0,220}<span[^>]*>(\d{2}\/\d{2}\/\d{4})<\/span>/);
    if (single) endDate = parseItDate(single[1]);
  }
  return { quando, dove, endDate };
}
function dateStillValid(endDate) {
  if (!endDate) return true; // nessuna data trovata: includi comunque
  const oggi = new Date(); oggi.setUTCHours(0, 0, 0, 0);
  const end = new Date(Date.UTC(endDate.y, endDate.m - 1, endDate.d));
  return end >= oggi;
}

const EVENTI_LANGS = ["it", "en", "es", "fr", "de", "pt", "zh"];

async function translateEventi(env, eventiSrc, sourceLang) {
  if (!env.ANTHROPIC_API_KEY || !eventiSrc.length) return null;
  const targets = EVENTI_LANGS.filter(l => l !== sourceLang);
  const input = eventiSrc.map((e, i) => ({ id: i, titolo: e.titolo, descr: e.descr }));
  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: "claude-haiku-5-5",
        max_tokens: 16000,
        output_config: { effort: "low" },
        system: `Sei un traduttore professionista per un'app di ospitalità turistica a Roma. Ricevi un array JSON di oggetti {id,titolo,descr} nella lingua sorgente "${sourceLang}". Restituisci SOLO un oggetto JSON valido (nessun testo extra, nessun blocco markdown) con questa struttura esatta: {${targets.map(l => `"${l}":[{"titolo":"","descr":""}]`).join(",")}}. Ogni array deve avere esattamente lo stesso numero di elementi, nello stesso ordine dell'input. Traduci in modo naturale e scorrevole, non letterale, mantenendo nomi propri di luoghi/eventi quando appropriato.`,
        messages: [{ role: "user", content: JSON.stringify(input) }]
      })
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const text = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("");
    const parsed = JSON.parse(text.replace(/```json|```/g, "").trim());
    for (const lang of targets) {
      if (!Array.isArray(parsed[lang]) || parsed[lang].length !== eventiSrc.length) return null;
    }
    return parsed;
  } catch (e) { return null; }
}

async function refreshEventi(env, slug) {
  const UA = "Mozilla/5.0 (compatible; wb-worker/1.0)";
  const resp = await fetch("https://www.romatoday.it/eventi/", { headers: { "User-Agent": UA } });
  if (!resp.ok) return { ok: false, error: `RomaToday ${resp.status}` };
  const html = await resp.text();

  const urls = [...new Set(
    [...html.matchAll(/href="(\/eventi\/[a-zA-Z0-9\-]+\.html)"/g)].map(m => `https://www.romatoday.it${m[1]}`)
  )].slice(0, 20);

  const eventiSrc = [];
  for (const link of urls) {
    if (eventiSrc.length >= 12) break;
    try {
      const dResp = await fetch(link, { headers: { "User-Agent": UA } });
      if (!dResp.ok) continue;
      const dHtml = await dResp.text();
      const titolo = await fetchMeta(dHtml, "og:title");
      if (!titolo) continue;
      const descr = await fetchMeta(dHtml, "description");
      const img = await fetchMeta(dHtml, "og:image");
      const { quando, dove, endDate } = extractQuandoDove(dHtml);
      if (!dateStillValid(endDate)) continue;
      eventiSrc.push({ emoji: guessEmoji(titolo), titolo, quando, dove, descr, img, link });
    } catch (e) { /* salta questo link, continua con gli altri */ }
  }

  const translations = await translateEventi(env, eventiSrc, "it");
  const multiLang = { it: eventiSrc };
  for (const lang of EVENTI_LANGS) {
    if (lang === "it") continue;
    multiLang[lang] = translations
      ? eventiSrc.map((e, i) => ({ ...e, titolo: translations[lang][i].titolo, descr: translations[lang][i].descr }))
      : eventiSrc;
  }

  await env.WB_KV.put(`wb:roma:eventi`, JSON.stringify(multiLang), { expirationTtl: 60 * 60 * 24 * 7 });
  return { ok: true, count: eventiSrc.length, translated: !!translations };
}

async function handleRefreshEventi(request, env, slug, url) {
  const key = url.searchParams.get("key");
  if (!chiaveAdminValida(env, key)) return json({ error: "non autorizzato" }, 401);
  const result = await refreshEventi(env, slug);
  return json(result, result.ok ? 200 : 502);
}

async function handleRefreshConcerti(request, env, slug, url) {
  const key = url.searchParams.get("key");
  if (!chiaveAdminValida(env, key)) return json({ error: "non autorizzato" }, 401);
  const city = url.searchParams.get("city") || "Roma";
  const result = await refreshConcerti(env, slug, city);
  return json(result, result.ok ? 200 : 502);
}


// ================= STATISTICHE v2 (D1) =================
let colonneOk = false;
async function assicuraColonne(env) {
  if (colonneOk) return;
  try { await env.DB.prepare('ALTER TABLE ev ADD COLUMN dev TEXT').run(); } catch (e) { /* esiste gia' */ }
  colonneOk = true;
}
// Traffico valido: sito ospiti reale (interno1.it), niente browser automatici, niente dispositivi esclusi.
// siti buoni: le pagine ospiti su interno1.it; FlyTour vive su fly98.github.io
const HOST_OK = "(host IN ('interno1.it', 'www.interno1.it') OR (slug = 'flytour' AND host = 'fly98.github.io'))";
const VALIDO = `bot = 0 AND ${HOST_OK} AND sid NOT IN (SELECT sid FROM excluded)`;

function periodo(url) {
  const oggi = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' }); // data di Roma, non UTC
  const re = /^\d{4}-\d{2}-\d{2}$/;
  let to = url.searchParams.get('to'); if (!re.test(to || '')) to = oggi;
  let from = url.searchParams.get('from');
  if (!re.test(from || '')) { const d = new Date(to + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 29); from = d.toISOString().slice(0, 10); }
  return { from, to };
}
// Due chiavi valide in parallelo: WB_ADMIN_KEY (storica, valore non piu' noto)
// e WB_ADMIN_KEY_2 (nuova). Serve a poter usare la nuova senza rompere eventuali
// chiamanti vecchi che usano ancora la prima (script sul Mac, Comandi Rapidi...).
function chiaveAdminValida(env, k) {
  if (!k) return false;
  return k === env.WB_ADMIN_KEY || k === env.WB_ADMIN_KEY_2;
}
function admin(env, url) { return chiaveAdminValida(env, url.searchParams.get('key')); }

// "Questo è un mio dispositivo": la pagina ospiti con ?notrack=1 manda il proprio codice anonimo.
// Chiunque può escludere solo se stesso: non serve chiave.
async function handleEscludimi(request, env, slug) {
  if (!env.DB) return json({ ok: false, error: 'db non disponibile' }, 503);
  let body = {}; try { body = await request.json(); } catch (e) {}
  const sid = String(body.sid || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  if (!sid) return json({ error: 'sid mancante' }, 400);
  const on = body.on !== false;
  if (on) await env.DB.prepare('INSERT OR REPLACE INTO excluded (sid, note, ts) VALUES (?,?,?)').bind(sid, String(body.note || 'mio dispositivo (' + slug + ')').slice(0, 80), Date.now()).run();
  else await env.DB.prepare('DELETE FROM excluded WHERE sid = ?').bind(sid).run();
  return json({ ok: true, sid, escluso: on });
}

// Esclusione/riammissione dalla pagina di analisi (serve la chiave admin)
async function handleEscludi(request, env, url) {
  if (!admin(env, url)) return json({ error: 'non autorizzato' }, 401);
  let body = {}; try { body = await request.json(); } catch (e) {}
  const sid = String(body.sid || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  if (!sid) return json({ error: 'sid mancante' }, 400);
  if (body.on === false) await env.DB.prepare('DELETE FROM excluded WHERE sid = ?').bind(sid).run();
  else await env.DB.prepare('INSERT OR REPLACE INTO excluded (sid, note, ts) VALUES (?,?,?)').bind(sid, String(body.note || 'escluso da analisi').slice(0, 80), Date.now()).run();
  return json({ ok: true });
}

async function handleStats2(request, env, slug, url) {
  if (!admin(env, url)) return json({ error: 'non autorizzato' }, 401);
  if (!env.DB) return json({ error: 'db non disponibile' }, 503);
  const { from, to } = periodo(url);
  const s = slug === 'all' ? 'all' : slug;
  const F = `day BETWEEN ?1 AND ?2 AND ((?3 = 'all' AND slug IN ('campaldino', 'lorenzo')) OR slug = ?3) AND ${VALIDO}`;
  const q = (sql) => env.DB.prepare(sql).bind(from, to, s);
  const [kpi, torna, soloApertura, perSlug, perGiorno, eventi, eventiTot, lingue, ore, scartati, primo, esclusi] = await env.DB.batch([
    q(`SELECT COUNT(*) AS eventi, COUNT(DISTINCT sid) AS dispositivi, COUNT(DISTINCT sid || day) AS visite FROM ev WHERE ${F}`),
    q(`SELECT COUNT(*) AS n FROM (SELECT sid FROM ev WHERE ${F} GROUP BY sid HAVING COUNT(DISTINCT day) > 1)`),
    q(`SELECT COUNT(*) AS n FROM (SELECT sid FROM ev WHERE ${F} GROUP BY sid HAVING SUM(event NOT IN ('view','lang')) = 0)`),
    q(`SELECT slug, COUNT(DISTINCT sid) AS dispositivi, COUNT(*) AS eventi FROM ev WHERE ${F} GROUP BY slug`),
    q(`SELECT day, slug, COUNT(DISTINCT sid) AS dispositivi, COUNT(*) AS eventi FROM ev WHERE ${F} GROUP BY day, slug ORDER BY day`),
    q(`SELECT event, section, COUNT(*) AS n, COUNT(DISTINCT sid) AS dispositivi FROM ev WHERE ${F} GROUP BY event, section`),
    q(`SELECT event, COUNT(*) AS n, COUNT(DISTINCT sid) AS dispositivi FROM ev WHERE ${F} GROUP BY event`),
    q(`SELECT lang, COUNT(DISTINCT sid) AS dispositivi FROM ev WHERE ${F} AND lang <> '' GROUP BY lang ORDER BY dispositivi DESC`),
    q(`SELECT hour, COUNT(DISTINCT sid || day) AS visite, COUNT(*) AS eventi FROM ev WHERE ${F} GROUP BY hour ORDER BY hour`),
    q(`SELECT CASE WHEN bot = 1 THEN 'browser automatici' WHEN NOT ${HOST_OK} THEN 'fuori da interno1.it' ELSE 'dispositivi esclusi' END AS motivo,
         COUNT(*) AS eventi, COUNT(DISTINCT sid) AS dispositivi
       FROM ev WHERE day BETWEEN ?1 AND ?2 AND ((?3 = 'all' AND slug IN ('campaldino', 'lorenzo')) OR slug = ?3) AND NOT (${VALIDO}) GROUP BY motivo`),
    env.DB.prepare('SELECT MIN(day) AS primo FROM ev'),
    env.DB.prepare('SELECT sid, note, ts FROM excluded ORDER BY ts DESC'),
  ]);
  const r = x => x.results || [];
  return json({
    from, to, slug: s, primoGiorno: (r(primo)[0] || {}).primo || null,
    kpi: Object.assign({}, r(kpi)[0] || {}, { tornati: (r(torna)[0] || {}).n || 0, soloApertura: (r(soloApertura)[0] || {}).n || 0 }),
    perSlug: r(perSlug), perGiorno: r(perGiorno), eventi: r(eventi), eventiTot: r(eventiTot), lingue: r(lingue), ore: r(ore),
    scartati: r(scartati), esclusi: r(esclusi),
  });
}

// Elenco dei dispositivi (anonimi) del periodo, con segnalazione di quelli anomali
async function handleDispositivi(request, env, slug, url) {
  if (!admin(env, url)) return json({ error: 'non autorizzato' }, 401);
  if (!env.DB) return json({ error: 'db non disponibile' }, 503);
  const { from, to } = periodo(url);
  const s = slug === 'all' ? 'all' : slug;
  await assicuraColonne(env);
  const ordine = url.searchParams.get('ord') === 'recenti' ? 'ultimo DESC' : 'eventi DESC';
  const res = await env.DB.prepare(`
    SELECT e.sid, COUNT(*) AS eventi, COUNT(DISTINCT e.day) AS giorni, MIN(e.ts) AS primo, MAX(e.ts) AS ultimo,
           GROUP_CONCAT(DISTINCT e.slug) AS strutture, GROUP_CONCAT(DISTINCT e.lang) AS lingue,
           MAX(e.bot) AS bot, SUM(CASE WHEN ${HOST_OK} THEN 0 ELSE 1 END) AS fuori,
           (SELECT MAX(c) FROM (SELECT COUNT(*) AS c FROM ev x WHERE x.sid = e.sid AND x.day BETWEEN ?1 AND ?2 GROUP BY x.day, x.hour)) AS maxOra,
           (SELECT note FROM excluded z WHERE z.sid = e.sid) AS escluso,
           MAX(e.dev) AS dev
    FROM ev e WHERE e.day BETWEEN ?1 AND ?2 AND ((?3 = 'all' AND e.slug IN ('campaldino', 'lorenzo')) OR e.slug = ?3)
    GROUP BY e.sid ORDER BY ${ordine} LIMIT 200`).bind(from, to, s).all();
  return json({ from, to, dispositivi: res.results || [] });
}


// Tutte le domande al concierge (con risposta, se salvata), dalla piu' recente
async function handleDomande(request, env, slug, url) {
  if (!admin(env, url)) return json({ error: 'non autorizzato' }, 401);
  const slugs = slug === 'all' ? ['campaldino', 'lorenzo'] : [slug];
  const out = [];
  for (const s of slugs) {
    let cursor;
    do {
      const l = await env.WB_KV.list({ prefix: `wb:${s}:q:`, cursor, limit: 1000 });
      for (const k of l.keys) {
        const v = await env.WB_KV.get(k.name);
        if (v) { try { const q = JSON.parse(v); q.ts = parseInt(k.name.split(':')[4], 10) || null; q.s = s; out.push(q); } catch (e) {} }
      }
      cursor = l.list_complete ? null : l.cursor;
    } while (cursor);
  }
  out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return json({ totale: out.length, domande: out });
}


// ================= GOOGLE ANALYTICS 4 (sito interno1.it) =================
// Account di servizio "analisi-sito" (solo lettura) - chiave nel secret GA_SA_KEY. Proprieta' GA4 del sito:
const GA_PROPERTY = '393832994';
let gaToken = null, gaTokenScade = 0;
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlStr = (s) => b64url(new TextEncoder().encode(s));
async function gaAccessToken(env) {
  if (gaToken && Date.now() < gaTokenScade) return gaToken;
  const sa = JSON.parse(env.GA_SA_KEY);
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const chiave = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const ora = Math.floor(Date.now() / 1000);
  const testa = b64urlStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const corpo = b64urlStr(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/analytics.readonly', aud: sa.token_uri, iat: ora, exp: ora + 3600 }));
  const firma = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', chiave, new TextEncoder().encode(`${testa}.${corpo}`));
  const r = await fetch(sa.token_uri, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${testa}.${corpo}.${b64url(firma)}` });
  const j = await r.json();
  if (!j.access_token) throw new Error('token Google: ' + JSON.stringify(j).slice(0, 200));
  gaToken = j.access_token; gaTokenScade = Date.now() + 50 * 60 * 1000;
  return gaToken;
}
async function gaBatch(env, richieste) {
  const token = await gaAccessToken(env);
  const r = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${GA_PROPERTY}:batchRunReports`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ requests: richieste }) });
  const j = await r.json();
  if (j.error) throw new Error('Google Analytics: ' + (j.error.message || j.error.status));
  // righe semplici: { dims: [...], mets: [...] }
  return (j.reports || []).map(rep => (rep.rows || []).map(row => ({ d: (row.dimensionValues || []).map(v => v.value), m: (row.metricValues || []).map(v => Number(v.value)) })));
}
async function handleGA(request, env, url) {
  if (!admin(env, url)) return json({ error: 'non autorizzato' }, 401);
  if (!env.GA_SA_KEY) return json({ error: 'chiave Google Analytics non configurata' }, 503);
  const { from, to } = periodo(url);
  const dr = [{ startDate: from, endDate: to }];
  const rep = (dims, mets, extra) => Object.assign({ dateRanges: dr, dimensions: dims.map(n => ({ name: n })), metrics: mets.map(n => ({ name: n })) }, extra || {});
  const prenota = { dimensionFilter: { filter: { fieldName: 'eventName', stringFilter: { value: 'click_prenota' } } } };
  const desc = m => ({ orderBys: [{ metric: { metricName: m }, desc: true }] });
  try {
    const [a, b] = await Promise.all([
      gaBatch(env, [
        rep([], ['activeUsers', 'newUsers', 'sessions', 'screenPageViews', 'engagementRate', 'averageSessionDuration']),
        rep(['date'], ['activeUsers', 'sessions'], { orderBys: [{ dimension: { dimensionName: 'date' } }] }),
        rep(['sessionDefaultChannelGroup'], ['sessions', 'activeUsers'], desc('sessions')),
        rep(['sessionSource'], ['sessions'], Object.assign(desc('sessions'), { limit: 12 })),
        rep(['pagePath'], ['screenPageViews', 'activeUsers'], Object.assign(desc('screenPageViews'), { limit: 15 })),
      ]),
      gaBatch(env, [
        rep(['country'], ['activeUsers'], Object.assign(desc('activeUsers'), { limit: 12 })),
        rep(['deviceCategory'], ['activeUsers'], desc('activeUsers')),
        rep([], ['eventCount', 'totalUsers'], prenota),
        rep(['sessionDefaultChannelGroup'], ['eventCount', 'totalUsers'], Object.assign({}, prenota, desc('eventCount'))),
        rep(['date'], ['eventCount'], Object.assign({}, prenota, { orderBys: [{ dimension: { dimensionName: 'date' } }] })),
      ]),
    ]);
    const t = (a[0][0] || { m: [0, 0, 0, 0, 0, 0] }).m, p = (b[2][0] || { m: [0, 0] }).m;
    return json({
      from, to,
      totali: { utenti: t[0], nuovi: t[1], sessioni: t[2], pagine: t[3], coinvolgimento: t[4], durataMedia: t[5], clickPrenota: p[0], utentiPrenota: p[1] },
      perGiorno: a[1].map(r => ({ day: `${r.d[0].slice(0, 4)}-${r.d[0].slice(4, 6)}-${r.d[0].slice(6, 8)}`, utenti: r.m[0], sessioni: r.m[1] })),
      canali: a[2].map(r => ({ canale: r.d[0], sessioni: r.m[0], utenti: r.m[1] })),
      fonti: a[3].map(r => ({ fonte: r.d[0], sessioni: r.m[0] })),
      pagine: a[4].map(r => ({ pagina: r.d[0], viste: r.m[0], utenti: r.m[1] })),
      paesi: b[0].map(r => ({ paese: r.d[0], utenti: r.m[0] })),
      dispositivi: b[1].map(r => ({ tipo: r.d[0], utenti: r.m[0] })),
      prenotaCanali: b[3].map(r => ({ canale: r.d[0], click: r.m[0], utenti: r.m[1] })),
      prenotaGiorno: b[4].map(r => ({ day: `${r.d[0].slice(0, 4)}-${r.d[0].slice(4, 6)}-${r.d[0].slice(6, 8)}`, click: r.m[0] })),
    });
  } catch (e) { return json({ error: String(e.message || e) }, 502); }
}

// ---------------- Stats (admin) ----------------
async function handleStats(request, env, slug, url) {
  const key = url.searchParams.get("key");
  if (!chiaveAdminValida(env, key)) return json({ error: "non autorizzato" }, 401);

  const days = Math.min(parseInt(url.searchParams.get("days") || "14", 10), 90);
  const out = { slug, days, byDay: {}, uniqueByDay: {}, sections: {}, sectionsByDay: {}, langs: {}, events: {} };
  const sidVisti = new Set();

  for (let i = 0; i < days; i++) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - i);
    const day = d.toISOString().slice(0, 10);
    const prefix = `wb:${slug}:day:${day}:`;
    const list = await env.WB_KV.list({ prefix });
    let total = 0;
    let visitatoriGiorno = 0;
    const secGiorno = {};
    for (const k of list.keys) {
      const rest = k.name.slice(prefix.length);
      if (rest.startsWith("visitor:")) {
        visitatoriGiorno++;
        sidVisti.add(rest.slice(8));
        continue;
      }
      const val = parseInt((await env.WB_KV.get(k.name)) || "0", 10);
      if (rest === "total") { total = val; continue; }
      if (rest.startsWith("sec:")) {
        const sec = rest.slice(4);
        out.sections[sec] = (out.sections[sec] || 0) + val;
        secGiorno[sec] = (secGiorno[sec] || 0) + val;
      }
      else if (rest.startsWith("lang:")) out.langs[rest.slice(5)] = (out.langs[rest.slice(5)] || 0) + val;
      else if (rest.startsWith("evt:")) out.events[rest.slice(4)] = (out.events[rest.slice(4)] || 0) + val;
    }
    out.byDay[day] = total;
    out.uniqueByDay[day] = visitatoriGiorno;
    out.sectionsByDay[day] = secGiorno;
  }
  // visitatori unici distinti nell'intero periodo (una persona che torna più giorni conta una volta sola)
  out.uniqueVisitorsTotal = sidVisti.size;

  // domande recenti al concierge (ultime 40)
  const qList = await env.WB_KV.list({ prefix: `wb:${slug}:q:`, limit: 1000 });
  const sorted = qList.keys.sort((a, b) => (a.name < b.name ? 1 : -1)).slice(0, 40);
  out.recentQuestions = [];
  for (const k of sorted) {
    const val = await env.WB_KV.get(k.name);
    if (val) { try { const q = JSON.parse(val); q.ts = parseInt(k.name.split(':')[4], 10) || null; out.recentQuestions.push(q); } catch (e) {} } // ts: data e ora della domanda
  }

  return json(out);
}


/* ===================== ALEXA -> CLAUDE ===================== */

/* --- dati personali via tg-worker (/voce) --- */

async function voce(env, qs) {
  if (!env.TG || !env.VOCE_KEY) return null;
  try {
    const r = await env.TG.fetch(new Request("https://tg-worker/voce?" + qs, {
      headers: { "X-Voce-Key": env.VOCE_KEY }
    }));
    const d = await r.json();
    return d && d.ok ? d : null;
  } catch (e) { return null; }
}

function eur(n) {
  const a = Math.abs(n);
  const v = a >= 10000 ? Math.round(a / 100) * 100 : Math.round(a);
  return v + " euro";
}

function pct(p) {
  const v = Math.round(Math.abs(p) * 100) / 100;
  return String(v).replace(".", " virgola ") + " per cento";
}

function gruppo(g, nomi) {
  let t = 0;
  for (const x of (g || [])) if (nomi.indexOf(x.nome) >= 0) t += x.totale;
  return t;
}

function dataParlata(iso) {
  const MESI = ["gennaio","febbraio","marzo","aprile","maggio","giugno","luglio","agosto","settembre","ottobre","novembre","dicembre"];
  const oggi = new Date(); oggi.setHours(0,0,0,0);
  const d = new Date(iso + "T00:00:00");
  const diff = Math.round((d - oggi) / 86400000);
  if (diff === 0) return "oggi";
  if (diff === 1) return "domani";
  if (diff === 2) return "dopodomani";
  return "il " + d.getDate() + " " + MESI[d.getMonth()];
}

function arriviParlati(testo, iso) {
  const righe = String(testo || "")
    .replace(/[*_`]/g, "")
    .replace(/[\u{1F1E6}-\u{1F1FF}\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
    .split("\n").map(function (s) { return s.trim(); }).filter(Boolean);
  righe.shift();
  if (!righe.length) return "Nessun arrivo previsto " + dataParlata(iso) + ".";
  const out = [];
  for (let i = 0; i < righe.length; i += 2) {
    const nome = righe[i].replace(/\s+(Air|B|Booking|Diretta)\s*$/i, "").trim();
    const det = (righe[i + 1] || "").replace(/\s*·\s*/g, ", ");
    out.push(nome + ": " + det);
  }
  return out.join(". ") + ".";
}


const ALEXA_SKILL_ID = "amzn1.ask.skill.e819a2c6-425e-4ff3-b5ef-62a8fe218464";
const ALEXA_FAST = "claude-haiku-5-5";
const ALEXA_SMART = "claude-sonnet-5";

const ALEXA_SYSTEM = `Sei l'assistente vocale di Filippo. Parli da un altoparlante Alexa in casa sua, a Roma.
Regole assolute:
- Rispondi SEMPRE in italiano.
- Massimo tre frasi, meglio una. Vieni ascoltato, non letto.
- Niente markdown, niente elenchi, niente link, niente simboli: solo parlato naturale.
- Se la domanda e' ambigua, scegli la lettura piu' probabile e rispondi, invece di chiedere chiarimenti.
- Se non sai una cosa dillo in mezza riga, senza scusarti a lungo.
- Tono confidenziale, un filo ironico. Niente preamboli tipo "certamente".`;

function alexaClean(s) {
  return String(s)
    .replace(/\[(.*?)\]\((.*?)\)/g, "$1")
    .replace(/[*_`#>|]/g, "")
    .replace(/&/g, " e ")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 3000);
}

function alexaSpeak(text, opts) {
  const o = opts || {};
  const end = o.end !== false;
  const r = {
    version: "1.0",
    response: {
      outputSpeech: { type: "PlainText", text: text },
      shouldEndSession: end
    }
  };
  if (!end) r.response.reprompt = { outputSpeech: { type: "PlainText", text: "Dimmi pure." } };
  if (o.attrs) r.sessionAttributes = o.attrs;
  return new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
}

function alexaPickModel(q) {
  const words = q.trim().split(/\s+/).length;
  const hard = /(perch|spiega|calcola|confronta|differenza|conviene|analizza|riassum|scrivi|traduci|come si fa|secondo te)/i.test(q);
  return (words > 12 || hard) ? ALEXA_SMART : ALEXA_FAST;
}

function alexaThinking(body) {
  try {
    const ep = body && body.context && body.context.System && body.context.System.apiEndpoint;
    const tok = body && body.context && body.context.System && body.context.System.apiAccessToken;
    if (!ep || !tok) return;
    fetch(ep + "/v1/directives", {
      method: "POST",
      headers: { authorization: "Bearer " + tok, "content-type": "application/json" },
      body: JSON.stringify({
        header: { requestId: body.request.requestId },
        directive: { type: "VoicePlayer.Speak", speech: "Un attimo." }
      })
    }).catch(function () {});
  } catch (e) {}
}

async function alexaAsk(env, messages, model) {
  const ctl = new AbortController();
  const t = setTimeout(function () { ctl.abort(); }, 6500);
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: ctl.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify(Object.assign({ model: model, max_tokens: 300, system: ALEXA_SYSTEM, messages: messages }, model === ALEXA_FAST ? { max_tokens: 1500, output_config: { effort: "low" } } : {}))
    });
    if (!r.ok) return "Errore dal modello, codice " + r.status + ".";
    const d = await r.json();
    const out = (d.content || []).filter(function (b) { return b.type === "text"; })
      .map(function (b) { return b.text; }).join(" ");
    return out || "Non ho una risposta a questa.";
  } catch (e) {
    return "Ci sto mettendo troppo. Riprova tra un attimo.";
  } finally {
    clearTimeout(t);
  }
}

async function handleAlexa(request, env) {
  if (request.method !== "POST") return new Response("alexa ok");
  let body;
  try { body = await request.json(); } catch (e) { return new Response("bad request", { status: 400 }); }

  const appId = (body.session && body.session.application && body.session.application.applicationId) ||
    (body.context && body.context.System && body.context.System.application && body.context.System.application.applicationId);
  if (appId !== ALEXA_SKILL_ID) return new Response("forbidden", { status: 403 });

  const type = body.request && body.request.type;

  if (type === "SessionEndedRequest") {
    return new Response(JSON.stringify({ version: "1.0", response: {} }), { headers: { "content-type": "application/json" } });
  }
  if (type === "LaunchRequest") {
    return alexaSpeak("Ciao Filippo, dimmi.", { end: false, attrs: { h: [] } });
  }
  if (type === "IntentRequest") {
    const name = body.request.intent && body.request.intent.name;
    if (name === "AMAZON.StopIntent" || name === "AMAZON.CancelIntent") return alexaSpeak("A dopo.", { end: true });
    if (name === "AMAZON.NavigateHomeIntent") return alexaSpeak("Dimmi pure.", { end: false });
    if (name === "AMAZON.HelpIntent") return alexaSpeak("Chiedimi quello che vuoi, ti rispondo io invece di Alexa.", { end: false });

    if (name === "SaldoIntent") {
      const d = await voce(env, "c=saldo");
      const p = d && d.portafoglio;
      if (!p) return alexaSpeak("Non riesco a leggere il portafoglio in questo momento.", { end: false });
      const L = [];
      if (p.delta != null) {
        L.push("Oggi " + (p.delta >= 0 ? "più " : "meno ") + eur(p.delta) +
               (p.pct != null ? ", " + pct(p.pct) : "") + ".");
      }
      L.push("Portafoglio " + eur(p.totale) + ".");
      if (p.latente != null) {
        L.push((p.latente >= 0 ? "Utile" : "Perdita") + " latente " + eur(p.latente) +
               (p.latentePct != null ? ", " + pct(p.latentePct) : "") + ".");
      }
      return alexaSpeak(L.join(" "), { end: false });
    }

    if (name === "ArriviIntent") {
      const sl = (body.request.intent && body.request.intent.slots) || {};
      let iso = (sl.quando && sl.quando.value) || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
        const t = new Date(); t.setDate(t.getDate() + 1);
        iso = t.toISOString().slice(0, 10);
      }
      const d = await voce(env, "c=arrivi&date=" + iso);
      if (!d) return alexaSpeak("Non riesco a leggere gli arrivi in questo momento.", { end: false });
      const quando = dataParlata(iso);
      if (!d.arrivi) return alexaSpeak("Nessun arrivo " + quando + ".", { end: false });
      const testa = d.arrivi === 1 ? ("Un arrivo " + quando + ". ") : (d.arrivi + " arrivi " + quando + ". ");
      return alexaSpeak(alexaClean(testa + arriviParlati(d.testo, iso)), { end: false });
    }

    const slots = body.request.intent && body.request.intent.slots;
    const q = slots && slots.query && slots.query.value;
    if (!q) return alexaSpeak("Non ho capito la domanda, ripeti.", { end: false });

    alexaThinking(body);

    const prev = (body.session && body.session.attributes && Array.isArray(body.session.attributes.h)) ? body.session.attributes.h : [];
    const messages = prev.concat([{ role: "user", content: q }]);
    const answer = await alexaAsk(env, messages, alexaPickModel(q));
    const spoken = alexaClean(answer);
    const hist = messages.concat([{ role: "assistant", content: spoken }]).slice(-6);
    return alexaSpeak(spoken, { end: false, attrs: { h: hist } });
  }
  return alexaSpeak("Non ho capito.", { end: true });
}

/* =================== FINE ALEXA -> CLAUDE =================== */


// ---------------- Analisi AI recensioni (progetto recensioni Booking) ----------------
// Non fa parte del welcome book: riusa solo la chiave ANTHROPIC_API_KEY gia'
// configurata su questo worker. Protetta da RECENSIONI_AI_KEY (secret
// dedicato, separato da WB_ADMIN_KEY apposta), chiamata da pubblica.js sul
// Mac dopo ogni scraping, non da nessuna pagina pubblica.
async function handleRecensioniAnalizza(request, env, url) {
  const key = url.searchParams.get("key");
  if (!env.RECENSIONI_AI_KEY || key !== env.RECENSIONI_AI_KEY) return json({ error: "non autorizzato" }, 401);
  if (!env.ANTHROPIC_API_KEY) return json({ error: "AI non configurata" }, 503);

  let body;
  try { body = await request.json(); } catch (e) { return json({ error: "JSON non valido" }, 400); }

  // Modalita' incrementale: il chiamante manda i temi gia' noti (elenco
  // compatto, non i testi vecchi) + solo le recensioni nuove dall'ultima
  // volta. L'AI aggiorna l'elenco invece di ripartire da zero ogni volta:
  // molto piu' leggero, e mantiene la data dell'ultima conferma di ogni
  // tema (chi chiama decide poi se un tema e' ancora attivo guardando
  // quella data, non serve rifare l'analisi solo per invecchiare un tema).
  const temiEsistenti = body.temiEsistenti && typeof body.temiEsistenti === "object" ? body.temiEsistenti : { positivi: [], negativi: [] };
  const nuoviPositivi = Array.isArray(body.nuovi && body.nuovi.positivi) ? body.nuovi.positivi.filter(r => r && r.testo).slice(-150) : [];
  const nuoviNegativi = Array.isArray(body.nuovi && body.nuovi.negativi) ? body.nuovi.negativi.filter(r => r && r.testo).slice(-150) : [];
  if (!nuoviPositivi.length && !nuoviNegativi.length) return json({ error: "nessuna recensione nuova da analizzare" }, 400);

  const fmtEsistenti = (lista) => (lista || []).map(t => "- " + t.tema + " (visto " + (t.conteggio || 0) + " volte, ultima conferma " + (t.ultimaData || "?") + "): \"" + (t.esempio || "") + "\"").join("\n") || "(nessuno)";
  const fmtNuove = (lista) => lista.map((r, i) => (i + 1) + ". [" + (r.data || "?") + "] " + String(r.testo).slice(0, 300)).join("\n") || "(nessuna)";

  const prompt = "Aggiorna l'elenco dei temi ricorrenti nei commenti di un affittacamere a Roma (Booking.com), con questi nuovi commenti arrivati dall'ultimo aggiornamento.\n\n" +
    "TEMI POSITIVI GIA' NOTI:\n" + fmtEsistenti(temiEsistenti.positivi) + "\n\n" +
    "TEMI NEGATIVI GIA' NOTI:\n" + fmtEsistenti(temiEsistenti.negativi) + "\n\n" +
    "NUOVI COMMENTI POSITIVI (" + nuoviPositivi.length + "):\n" + fmtNuove(nuoviPositivi) + "\n\n" +
    "NUOVI COMMENTI NEGATIVI (" + nuoviNegativi.length + "):\n" + fmtNuove(nuoviNegativi) + "\n\n" +
    "Per ogni nuovo commento: se conferma un tema gia' noto, aumenta il suo conteggio di 1 e aggiorna ultimaData alla data di quel commento (solo se piu' recente di quella attuale). " +
    "Se descrive un tema nuovo (concetto reale, es. 'rumore dalla strada', non una singola parola), aggiungilo con conteggio = quante nuove recensioni lo confermano, ultimaData = la piu' recente fra queste, esempio = una citazione breve reale. " +
    "I temi noti che NESSUN nuovo commento conferma vanno restituiti IDENTICI (stesso conteggio, stessa ultimaData, stesso esempio): non inventare, non eliminare.\n\n" +
    "Rispondi SOLO con un oggetto JSON, senza testo intorno, in questo formato esatto:\n" +
    '{"riassunto": "1-2 frasi in italiano sul quadro generale", "temiPositivi": [{"tema": "...", "conteggio": 0, "ultimaData": "YYYY-MM-DD", "esempio": "..."}], "temiNegativi": [{"tema": "...", "conteggio": 0, "ultimaData": "YYYY-MM-DD", "esempio": "..."}]}' +
    "\nElenco COMPLETO (esistenti aggiornati o invariati + eventuali nuovi), ordinato per conteggio decrescente.";

  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-5-5",
        max_tokens: 4000,
        output_config: { effort: "low" },
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      return json({ error: "Errore AI", detail: errText.slice(0, 300) }, 502);
    }
    const data = await resp.json();
    const testo = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("\n").trim();
    let analisi;
    try {
      const m = testo.match(/\{[\s\S]*\}/);
      analisi = JSON.parse(m ? m[0] : testo);
    } catch (e) {
      return json({ error: "Risposta AI non interpretabile", grezzo: testo.slice(0, 500) }, 502);
    }
    return json({ ok: true, analisi, generatoIl: new Date().toISOString() });
  } catch (e) {
    return json({ error: "Chiamata AI fallita", detail: String(e).slice(0, 200) }, 502);
  }
}

// ---------------- Bozze di risposta alle recensioni (progetto recensioni Booking) ----------------
// Non fa parte del welcome book: riusa solo ANTHROPIC_API_KEY gia' configurata
// su questo worker. Protetta da RECENSIONI_AI_KEY (stesso secret usato per
// l'analisi dei temi). Chiamata da genera-risposte.js sul Mac, mai da una
// pagina pubblica.
//
// POST /wb/recensioni/rispondi?key=RECENSIONI_AI_KEY
// body: { recensioni: [{ id, punteggio, positivo, negativo }, ...] }  (max 20 per chiamata)
// risposta: { ok:true, bozze: [{ id, lingua, riassuntoIT, rispostaProposta }] }

const GUIDA_TONO = `Sei l'assistente che prepara le BOZZE delle risposte di Filippo alle recensioni Booking di un affittacamere a Roma (InternoUno, zona Tiburtina). Le bozze le legge e modifica lui prima di pubblicarle: devono essere un buon punto di partenza nel SUO stile, non testo finale perfetto.

STILE DI FILIPPO (dalle sue risposte reali):
- Apertura breve: "Salve", "Gentile [se c'e' un nome]", mai formule lunghe.
- Riconosce il problema in una frase (spesso "mi spiace"), poi passa alla spiegazione. Niente scuse multiple o enfatiche.
- Spiega i fatti: perche' e' successo, cosa dice la descrizione dell'annuncio, cosa e' stato fatto per risolvere.
- Se la critica non regge (scelta del cliente, colpa di terzi, gia' scritto in descrizione) lo dice chiaramente ma senza aggressivita'.
- Chiusura minima: "Saluti" o "Saluti Filippo", spesso assente.
- Frasi brevi, dirette, mai linguaggio da assistenza clienti generico, mai promozionale ("vi aspettiamo!").
- Quando la risposta verra' davvero pubblicata su Booking, sara' nella STESSA LINGUA della recensione originale — ma questo accade in un passaggio SUCCESSIVO, non ora.

RECENSIONI POSITIVE (punteggio alto, nessuna critica): mai risposto finora, ora si vuole rispondere anche a queste con un breve ringraziamento VARIO (mai lo stesso testo). Combina liberamente, cambiando ogni volta:
Aperture: "La ringraziamo per il suo riscontro." / "Grazie mille per la sua recensione." / "Siamo felici di leggere il suo commento." / "Grazie per il tempo dedicato a questa recensione." / "Un grazie sincero per le sue parole."
Corpo (aggancia un dettaglio specifico se l'ospite ne ha citato uno: posizione, pulizia, staff, terrazzo...): "Siamo contenti che abbia apprezzato [dettaglio]." / "Ci fa piacere sapere che si e' trovato bene da noi." / "E' una soddisfazione leggere commenti come il suo."
Chiusure (anche nessuna): "Speriamo di ospitarla di nuovo." / "La aspettiamo per un prossimo soggiorno." / "A presto." / "Un caro saluto."
1-2 frasi, mai identica alla precedente della stessa serie.

Per ciascuna recensione fornita: 1) rileva la lingua originale (campo lingua), 2) scrivi un riassunto BREVE in italiano (1 frase) di cosa dice la recensione (serve a Filippo per leggerla al volo), 3) scrivi la bozza di risposta (campo rispostaProposta) SEMPRE E SOLO IN ITALIANO, qualunque sia la lingua originale della recensione — anche se la recensione e' in ucraino, spagnolo, giapponese o altro, la bozza va scritta in italiano. Filippo la legge, la modifica e la approva in italiano; solo DOPO l'approvazione, in un passaggio successivo che non fai qui, verra' tradotta nella lingua originale per la pubblicazione. NON scrivere mai rispostaProposta in una lingua diversa dall'italiano.`;

async function handleRecensioniRispondi(request, env, url) {
  const key = url.searchParams.get("key");
  if (!env.RECENSIONI_AI_KEY || key !== env.RECENSIONI_AI_KEY) return json({ error: "non autorizzato" }, 401);
  if (!env.ANTHROPIC_API_KEY) return json({ error: "AI non configurata" }, 503);

  let body;
  try { body = await request.json(); } catch (e) { return json({ error: "JSON non valido" }, 400); }
  const recensioni = Array.isArray(body.recensioni) ? body.recensioni.slice(0, 20) : [];
  if (!recensioni.length) return json({ error: "nessuna recensione da elaborare" }, 400);

  const elenco = recensioni.map((r, i) =>
    `### Recensione ${i + 1} (id: ${r.id})\nPunteggio: ${r.punteggio}/10\nPositivo: ${r.positivo || "(nessuno)"}\nNegativo: ${r.negativo || "(nessuno)"}`
  ).join("\n\n");

  const prompt = GUIDA_TONO + `\n\nEcco ${recensioni.length} recensioni da elaborare:\n\n${elenco}\n\n` +
    `Rispondi SOLO con un array JSON, senza testo intorno, un oggetto per recensione, in questo formato esatto:\n` +
    `[{"id": "...", "lingua": "it|en|fr|...", "riassuntoIT": "...", "rispostaProposta": "..."}]`;

  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-5-5",
        max_tokens: 8000,
        output_config: { effort: "low" },
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      return json({ error: "Errore AI", detail: errText.slice(0, 300) }, 502);
    }
    const data = await resp.json();
    const testo = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("\n").trim();
    let bozze;
    try {
      const m = testo.match(/\[[\s\S]*\]/);
      bozze = JSON.parse(m ? m[0] : testo);
    } catch (e) {
      return json({ error: "Risposta AI non interpretabile", grezzo: testo.slice(0, 500) }, 502);
    }
    return json({ ok: true, bozze, generatoIl: new Date().toISOString() });
  } catch (e) {
    return json({ error: "Chiamata AI fallita", detail: String(e).slice(0, 200) }, 502);
  }
}


// ---------------- Traduzione delle risposte approvate ----------------
//
// Filippo legge e approva SEMPRE in italiano; sul sito la risposta deve
// uscire nella lingua in cui l'ospite ha scritto. Questo e' il passaggio
// che mancava per chiudere il cerchio senza interventi a mano.
//
// POST /wb/recensioni/traduci?key=RECENSIONI_AI_KEY
// body: { risposte: [{ id, lingua, testo }, ...] }  (max 20 per chiamata)
async function handleRecensioniTraduci(request, env, url) {
  const key = url.searchParams.get("key");
  if (!env.RECENSIONI_AI_KEY || key !== env.RECENSIONI_AI_KEY) return json({ error: "non autorizzato" }, 401);
  if (!env.ANTHROPIC_API_KEY) return json({ error: "AI non configurata" }, 503);

  let body;
  try { body = await request.json(); } catch (e) { return json({ error: "JSON non valido" }, 400); }
  const risposte = Array.isArray(body.risposte) ? body.risposte.slice(0, 20) : [];
  if (!risposte.length) return json({ error: "nessuna risposta da tradurre" }, 400);

  const elenco = risposte.map((r, i) =>
    `### Risposta ${i + 1} (id: ${r.id})\nLingua di destinazione: ${r.lingua}\nTesto italiano: ${r.testo}`
  ).join("\n\n");

  const prompt =
    `Sei il traduttore delle risposte che Filippo, affittacamere a Roma, pubblica sotto le recensioni Booking dei suoi ospiti. ` +
    `Traduci ogni testo dall'italiano nella lingua di destinazione indicata (codice ISO: en=inglese, de=tedesco, ru=russo, uk=ucraino, es=spagnolo, pl=polacco, zh=cinese, sv=svedese, fr=francese, ecc.).\n\n` +
    `Regole: mantieni il registro cortese ma sobrio, con il "lei" dove la lingua lo prevede; non aggiungere ne' togliere contenuti; ` +
    `non tradurre il nome della struttura (InternoUno); niente formule pompose o esclamazioni che Filippo non userebbe; ` +
    `il risultato deve suonare naturale a un madrelingua, non come una traduzione letterale.\n\n` +
    `Ecco ${risposte.length} risposte da tradurre:\n\n${elenco}\n\n` +
    `Rispondi SOLO con un array JSON, senza testo intorno, in questo formato esatto:\n` +
    `[{"id": "...", "tradotta": "..."}]`;

  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        max_tokens: 4000,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      return json({ error: "Errore AI", detail: errText.slice(0, 300) }, 502);
    }
    const data = await resp.json();
    const testo = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("\n").trim();
    let tradotte;
    try {
      const m = testo.match(/\[[\s\S]*\]/);
      tradotte = JSON.parse(m ? m[0] : testo);
    } catch (e) {
      return json({ error: "Risposta AI non interpretabile", grezzo: testo.slice(0, 500) }, 502);
    }
    return json({ ok: true, tradotte, generatoIl: new Date().toISOString() });
  } catch (e) {
    return json({ error: "Chiamata AI fallita", detail: String(e).slice(0, 200) }, 502);
  }
}


export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      const url = new URL(request.url);
      if (url.pathname === "/alexa") return await handleAlexa(request, env);
      const parts = url.pathname.split("/").filter(Boolean); // ["wb", slug, action]
      if (parts[0] !== "wb" || !parts[1]) return json({ error: "Percorso non valido" }, 404);
      const slug = parts[1];
      const action = parts[2];

      if (slug === "recensioni" && action === "analizza" && request.method === "POST") return await handleRecensioniAnalizza(request, env, url);
      if (slug === "recensioni" && action === "rispondi" && request.method === "POST") return await handleRecensioniRispondi(request, env, url);
      if (slug === "recensioni" && action === "traduci" && request.method === "POST") return await handleRecensioniTraduci(request, env, url);
      if (action === "chat" && request.method === "POST") return await handleChat(request, env, slug);
      if (action === "track" && request.method === "POST") return await handleTrack(request, env, slug);
      if (action === "data" && request.method === "GET") return await handleData(request, env, slug, url);
      if (action === "stats" && request.method === "GET") return await handleStats(request, env, slug, url);
      if (action === "ga" && request.method === "GET") return await handleGA(request, env, url);
      if (action === "domande" && request.method === "GET") return await handleDomande(request, env, slug, url);
      if (action === "stats2" && request.method === "GET") return await handleStats2(request, env, slug, url);
      if (action === "dispositivi" && request.method === "GET") return await handleDispositivi(request, env, slug, url);
      if (action === "escludimi" && request.method === "POST") return await handleEscludimi(request, env, slug);
      if (action === "escludi" && request.method === "POST") return await handleEscludi(request, env, url);
      if (action === "refresh-eventi" && request.method === "GET") return await handleRefreshEventi(request, env, slug, url);
      if (action === "refresh-concerti" && request.method === "GET") return await handleRefreshConcerti(request, env, slug, url);

      return json({ error: "Rotta non trovata" }, 404);
    } catch (e) {
      return json({ error: "Errore interno", detail: String(e).slice(0, 200) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    // Aggiornamento giornaliero eventi + concerti Roma per tutte le strutture attive
    ctx.waitUntil(refreshEventi(env, "campaldino"));
    ctx.waitUntil(refreshConcerti(env, "campaldino", "Roma"));
  }
};
