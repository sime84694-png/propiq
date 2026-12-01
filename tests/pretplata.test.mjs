// Testovi pristupa plaćenom planu (opcija A: aktivna Stripe pretplata po emailu) i streama analize.
// Pokretanje: node --test --experimental-test-module-mocks 'tests/**/*.test.mjs'
// Stripe, Anthropic i Netlify Blobs su lažirani — test ne troši ništa i ne treba ključeve.
// Za provjeru na pravom Stripe test modu vidi tests/stripe-testmod.mjs.

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zajednickiIzracuni from '../public/assets/js/izracuni.js';
import { odrediReferencu, napomenaKvarta } from '../netlify/lib/trziste.mjs';

// ── lažni Netlify Blobs (u memoriji) ──
// Podržava i uvjetne upise (onlyIfNew / onlyIfMatch s ETagom) kao pravi Blobs.
const blobs = new Map();
const etagovi = new Map();
let etagBrojac = 0;
let blobsUpisPada = false; // simulira ispad Netlify Blobs pri upisu (true za sve upise ili funkcija (store, ključ, vrijednost) → bool)
let blobsSukobi = 0;       // koliko sljedećih uvjetnih upisa se simulira kao sukob (modified: false)
mock.module('@netlify/blobs', {
  namedExports: {
    getStore(opcije) {
      const name = typeof opcije === 'string' ? opcije : opcije.name;
      return {
        async get(k) { return blobs.get(`${name}/${k}`) ?? null; },
        async getWithMetadata(k) {
          const kk = `${name}/${k}`;
          return blobs.has(kk) ? { data: blobs.get(kk), etag: etagovi.get(kk), metadata: {} } : null;
        },
        async set(k, v, uvjeti = {}) {
          if (typeof blobsUpisPada === 'function' ? blobsUpisPada(name, k, v) : blobsUpisPada) throw new Error('Blobs nedostupan');
          const kk = `${name}/${k}`;
          if (uvjeti.onlyIfNew || uvjeti.onlyIfMatch) {
            const sukob = blobsSukobi > 0 && blobsSukobi--;
            if (sukob || (uvjeti.onlyIfNew && blobs.has(kk)) || (uvjeti.onlyIfMatch && etagovi.get(kk) !== uvjeti.onlyIfMatch)) {
              return { modified: false };
            }
          }
          blobs.set(kk, v);
          etagovi.set(kk, `etag-${++etagBrojac}`);
          return { modified: true, etag: etagovi.get(kk) };
        },
        async list({ prefix = '' } = {}) {
          const p = `${name}/${prefix}`;
          return { blobs: [...blobs.keys()].filter((k) => k.startsWith(p)).map((k) => ({ key: k.slice(name.length + 1) })) };
        },
        async delete(k) { blobs.delete(`${name}/${k}`); etagovi.delete(`${name}/${k}`); },
      };
    },
  },
});

process.env.ANTHROPIC_API_KEY = 'test-anthropic';
process.env.STRIPE_SECRET_KEY = 'sk_test_lazni';
const PRICE_STANDARD = 'price_1UBFCYLx6rQfmJyZJR0AiqCR';
const PRICE_PRO = 'price_1UBFDaLx6rQfmJyZEJFQLicR';

const { default: handler } = await import('../netlify/functions/analiza.mjs');

// Ispravan strukturirani izvještaj (oblik iz netlify/lib/izvjestaj.mjs).
const IZVJESTAJ = {
  naslov: 'Trosobni stan, Split – Znanovac, 72 m²',
  lokacija: { grad: 'Split', kvart: 'Znanovac' },
  povrsina_m2: 72,
  cijena_eur: 240000,
  preporuka: 'pregovaraj',
  ocjena: 5,
  sazetak: 'Cijena je na gornjoj granici za kvart. Ima prostora za pregovore.',
  fer_vrijednost: { min_eur: 205000, max_eur: 230000, pouzdanost: 'srednja', obrazlozenje: 'Usporedive prodaje u kvartu.' },
  najam: { dugorocni_mj_eur: 900, turisticki_godisnje_eur: null },
  prednosti: ['Blizina škole'],
  rizici: [{ naslov: 'Stanje instalacija', opis: 'Oglas ne navodi godinu obnove.', razina: 'srednji' }],
  pregovaranje: { ciljana_ponuda_eur: 218000, aduti: ['Cijena iznad kvartovskog prosjeka'], pitanja_prodavatelju: ['Kada su zadnji put mijenjane instalacije?'] },
  nedostajuci_podaci: ['Energetski razred'],
};
// Poziv 1 (slijepa procjena) i poziv 2 (analiza): analiza više ne nosi fer_vrijednost ni najam.
const PROCJENA = {
  fer_vrijednost: { min_eur: 205000, max_eur: 230000, pouzdanost: 'srednja', obrazlozenje: 'Usporedive prodaje u kvartu.' },
  najam: { dugorocni_mj_eur: 900, turisticki_godisnje_eur: null },
};
// Poziv 1 kad grad IMA medijan: model vraća samo činjenice iz oglasa + površinu + najam; korekcije daje tablica u kodu,
// pouzdanost proizlazi iz razine reference, a raspon računa kod. Zadano: oglas ne navodi ništa pa korekcija nema.
const NEPOZNATO = { vrijednost: 'nepoznato', citat: '' };
const BEZ_CINJENICA = {
  lift: NEPOZNATO, kat: { vrijednost: null, citat: '' }, godina_gradnje: { vrijednost: null, citat: '' }, parking: NEPOZNATO,
  stanje: NEPOZNATO, energetski_razred: NEPOZNATO, pogled_na_more: NEPOZNATO,
};
const cinjenice = (promjene = {}) => ({ ...BEZ_CINJENICA, ...promjene });
const PROCJENA_KOR = {
  cinjenice: BEZ_CINJENICA,
  povrsina_m2: 72,
  najam: PROCJENA.najam,
};
const medijanGrada = (grad) => odrediReferencu({ grad }, '').realizirana.uskladeno_eur_m2;
// Očekivana fer_vrijednost za PROCJENA_KOR (Split, 72 m²) — računa se istim zajedničkim kodom.
// Grad bez podataka za kvart: pouzdanost je najviše "niska" (±10 %) i obrazloženje nosi napomenu da lokacija nije uračunata.
const ocekivanaFer = (grad = 'Split', promjene = {}) => {
  const m = { ...PROCJENA_KOR, ...promjene };
  const napomena = napomenaKvarta(odrediReferencu({ grad }, ''));
  const r = zajednickiIzracuni.izracunajFer({ medijan_eur_m2: medijanGrada(grad), korekcije: m.ocekivaneKorekcije || [], pouzdanost: 'niska', povrsina_m2: m.povrsina_m2, naziv: grad, napomena });
  return { min_eur: r.min_eur, max_eur: r.max_eur, pouzdanost: 'niska', obrazlozenje: zajednickiIzracuni.obrazlozenjeFer(r.izracun), izracun: r.izracun };
};
const { fer_vrijednost: _fer, najam: _najam, ...IZVJESTAJ_BEZ_PROCJENE } = IZVJESTAJ;
const izvjestajJson = (promjene = {}) => JSON.stringify({ ...IZVJESTAJ_BEZ_PROCJENE, ...promjene });
const procjenaJson = (promjene = {}) => JSON.stringify({ ...PROCJENA, ...promjene });
const korekcijeJson = (promjene = {}) => JSON.stringify({ ...PROCJENA_KOR, ...promjene });
// Zadani odgovor poziva 1 prati alat koji je poslužitelj zatražio: s medijanom korekcije, bez njega raniji oblik.
const zadanaProcjena = (t) => claudeStream(t && t.tools[0].input_schema.required.includes('cinjenice') ? korekcijeJson() : procjenaJson());

// Lažni Anthropic SSE stream: JSON tool poziva u komadima (input_json_delta), pa message_delta (stop_reason) i message_stop.
// prekini: stream pukne nakon prvog komada (bez message_stop).
function claudeStream(tekst, { stopReason = 'end_turn', prekini = false } = {}) {
  const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const komadi = tekst.match(/[\s\S]{1,8}/g) || [];
  const dijelovi = [
    ev({ type: 'message_start', message: { id: 'msg_test', content: [] } }),
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_test', name: 'izvjestaj', input: {} } }),
    ...komadi.map((t) => ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: t } })),
  ];
  if (prekini) {
    const enc = new TextEncoder();
    return new Response(new ReadableStream({
      async start(c) {
        c.enqueue(enc.encode(dijelovi.slice(0, 3).join('')));
        await new Promise((r) => setTimeout(r, 5));
        c.error(new TypeError('terminated'));
      },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }
  dijelovi.push(
    ev({ type: 'content_block_stop', index: 0 }),
    ev({ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 10 } }),
    ev({ type: 'message_stop' }),
  );
  return new Response(dijelovi.join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
let claudeOdgovor = () => claudeStream(izvjestajJson());     // poziv 2 (analiza)
let procjenaOdgovor = zadanaProcjena;    // poziv 1 (slijepa procjena)

// ── lažni Stripe + Anthropic ──
// kupci: { 'email': [{ id, subs: [{ status, price }] }] }
function mockFetch(kupci, { stripeDown = false, sesije = {} } = {}) {
  const pozivi = [];
  global.fetch = async (url, opts) => {
    const u = new URL(url);
    pozivi.push(u.pathname + u.search);
    if (u.hostname === 'api.anthropic.com') {
      const tijelo = JSON.parse(opts.body);
      return tijelo.tool_choice.name === 'procjena' ? procjenaOdgovor(tijelo) : claudeOdgovor(tijelo);
    }
    if (stripeDown) return { ok: false, status: 500, json: async () => ({}) };
    if (u.pathname.startsWith('/v1/checkout/sessions/')) {
      const sesija = sesije[decodeURIComponent(u.pathname.split('/').pop())];
      return sesija ? { ok: true, json: async () => sesija } : { ok: false, status: 404, json: async () => ({}) };
    }
    const svi = Object.entries(kupci).flatMap(([email, list]) => list.map((c) => ({ ...c, email })));
    let data = [];
    if (u.pathname === '/v1/customers') {
      data = svi.filter((c) => c.email === u.searchParams.get('email')); // Stripe: točno, razlikuje velika/mala slova
    } else if (u.pathname === '/v1/customers/search') {
      const m = u.searchParams.get('query').match(/email:'(.*)'/);
      data = svi.filter((c) => c.email.toLowerCase() === m[1].toLowerCase());
    } else if (u.pathname === '/v1/subscriptions') {
      const c = svi.find((x) => x.id === u.searchParams.get('customer'));
      data = (c ? c.subs : []).map((s, i) => ({ id: `sub_${i}`, status: s.status, items: { data: [{ price: { id: s.price } }] } }));
    }
    return { ok: true, json: async () => ({ data: data.map((c) => ({ id: c.id, ...c })) }) };
  };
  return pozivi;
}

// Svaki poziv ima zadanu jedinstvenu IP adresu (da satni limit po IP-u ne smeta testovima koji ga ne ispituju);
// testovi limita i CORS-a šalju vlastiti `ip` / `origin`.
let ipBrojac = 0;
const novaIp = () => `10.${Math.floor(++ipBrojac / 65536) % 256}.${Math.floor(ipBrojac / 256) % 256}.${ipBrojac % 256}`;

// Poziva jedan korak funkcije (običan JSON) kao preglednik.
async function korak(body, { ip = novaIp(), origin, bezContexta = false } = {}) {
  const res = await handler(new Request('http://localhost/.netlify/functions/analiza', {
    method: 'POST', body: JSON.stringify(body), headers: origin ? { Origin: origin } : {},
  }), bezContexta ? undefined : { ip });
  return { status: res.status, body: await res.json(), headers: res.headers };
}
// Cijeli tok kao rezultat.html: procjena (A) izdaje ID, pa rizici (B2) i preporuka (B1) istodobno s tim ID-jem, bez ponovnih pokušaja.
// Uspjeh (200) je tek kad B1 vrati izvještaj; dio s rizicima se spaja u rezultat ako je stigao
// (inače rezultat.analiza ostaje s praznim popisima, a body.rizici_status nosi grešku). Greška se zrcali i kao body.greska.
async function pozovi(body) {
  const ip = novaIp();
  const a = await korak({ ...body, korak: 'procjena' }, { ip });
  if (a.status !== 200) return { ...a, body: { ...a.body, greska: a.body.error } };
  const rizici = korak({ ...body, korak: 'rizici', procjena_id: a.body.procjena_id }, { ip });
  const b = await korak({ ...body, korak: 'cijena', procjena_id: a.body.procjena_id }, { ip });
  const r = await rizici;
  if (b.status === 200 && r.status === 200) {
    const an = b.body.rezultat.analiza;
    Object.assign(an, { prednosti: r.body.rizici.prednosti, rizici: r.body.rizici.rizici, nedostajuci_podaci: r.body.rizici.nedostajuci_podaci });
    an.pregovaranje = { ...an.pregovaranje, pitanja_prodavatelju: r.body.rizici.pitanja_prodavatelju };
  }
  return { status: b.status, body: { ...b.body, greska: b.body.error, rizici_status: r.status, rizici_greska: r.body.error }, a: a.body };
}

let n = 0;
async function analiza(email, extra = {}) {
  n += 1;
  return pozovi({ email, oglas_tekst: `Stan ${n}`, ime: 'Test', ...extra });
}

// Standard ima 10 analiza/mj — 11. odbijena; free ima 3 — 4. odbijena.
async function koliko(email, max = 12, extra) {
  let ok = 0;
  for (let i = 0; i < max; i++) {
    const r = await analiza(email, extra);
    if (r.status !== 200) return { ok, zadnji: r };
    ok++;
  }
  return { ok, zadnji: null };
}

test.beforeEach(() => {
  blobs.clear();
  etagovi.clear();
  blobsUpisPada = false;
  blobsSukobi = 0;
  claudeOdgovor = () => claudeStream(izvjestajJson());
  procjenaOdgovor = zadanaProcjena;
});

test('bez pretplate: besplatni plan, 3 analize', async () => {
  mockFetch({});
  const r = await koliko('nova@primjer.hr');
  assert.equal(r.ok, 3);
  assert.equal(r.zadnji.status, 403);
});

test('?plan=pro i session_id u zahtjevu NE daju pristup', async () => {
  mockFetch({});
  const r = await koliko('lukav@primjer.hr', 12, { plan: 'pro', session_id: 'cs_test_bilokoji' });
  assert.equal(r.ok, 3);
});

test('aktivna Standard pretplata: 10 analiza mjesečno', async () => {
  mockFetch({ 'ana@primjer.hr': [{ id: 'cus_A', subs: [{ status: 'active', price: PRICE_STANDARD }] }] });
  const r = await koliko('ana@primjer.hr');
  assert.equal(r.ok, 10);
  assert.equal(r.zadnji.status, 403);
  assert.match(r.zadnji.body.error, /10 analiza/);
});

test('aktivna Pro pretplata: neograničeno', async () => {
  mockFetch({ 'pro@primjer.hr': [{ id: 'cus_P', subs: [{ status: 'active', price: PRICE_PRO }] }] });
  const r = await koliko('pro@primjer.hr', 15);
  assert.equal(r.ok, 15);
});

test('trialing daje pristup', async () => {
  mockFetch({ 'trial@primjer.hr': [{ id: 'cus_T', subs: [{ status: 'trialing', price: PRICE_PRO }] }] });
  assert.equal((await koliko('trial@primjer.hr', 5)).ok, 5);
});

for (const status of ['canceled', 'incomplete_expired', 'past_due', 'unpaid', 'paused', 'incomplete']) {
  test(`pretplata u statusu ${status}: nema plaćenog pristupa`, async () => {
    mockFetch({ 'bivsi@primjer.hr': [{ id: 'cus_X', subs: [{ status, price: PRICE_PRO }] }] });
    assert.equal((await koliko('bivsi@primjer.hr')).ok, 3);
  });
}

test('stara otkazana Pro + nova aktivna Standard → Standard', async () => {
  mockFetch({ 'mix@primjer.hr': [
    { id: 'cus_1', subs: [{ status: 'canceled', price: PRICE_PRO }] },
    { id: 'cus_2', subs: [{ status: 'active', price: PRICE_STANDARD }] },
  ] });
  assert.equal((await koliko('mix@primjer.hr')).ok, 10);
});

test('email upisan drugačijim velikim/malim slovima i s razmacima', async () => {
  mockFetch({ 'Ana.Kovac@Primjer.hr': [{ id: 'cus_K', subs: [{ status: 'active', price: PRICE_PRO }] }] });
  assert.equal((await koliko('  ana.kovac@primjer.HR ', 12)).ok, 12);
});

test('nepoznata cijena (drugi proizvod) ne daje pristup', async () => {
  mockFetch({ 'drugo@primjer.hr': [{ id: 'cus_D', subs: [{ status: 'active', price: 'price_nesto_drugo' }] }] });
  assert.equal((await koliko('drugo@primjer.hr')).ok, 3);
});

test('Stripe nedostupan: besplatne analize rade, nakon njih jasna poruka (503)', async () => {
  mockFetch({}, { stripeDown: true });
  const r = await koliko('netko@primjer.hr');
  assert.equal(r.ok, 3);
  assert.equal(r.zadnji.status, 503);
});

// ── Ponavljanje koraka: isti ID analize ne troši limit dvaput, a klijentski request_id ga ne zaobilazi ──
async function zahtjev(email, requestId, tekst = 'Stan Trešnjevka 58 m2') {
  return (await pozovi({ email, oglas_tekst: tekst, ime: 'Test', request_id: requestId })).status;
}
const iskoristeno = (email) => parseInt(blobs.get(`propiq-free-quota/${email}`) || '0', 10);

test('F5 nakon gotove analize (isti ID analize): ponovljeni korak cijena ne troši limit dvaput', async () => {
  mockFetch({});
  const ip = novaIp();
  const t = { email: 'f5@primjer.hr', oglas_tekst: 'Stan F5', request_id: 'req-aaaa-1111' };
  const a = await korak({ ...t, korak: 'procjena' }, { ip });
  const b1 = await korak({ ...t, korak: 'cijena', procjena_id: a.body.procjena_id }, { ip });
  const b2 = await korak({ ...t, korak: 'cijena', procjena_id: a.body.procjena_id }, { ip });
  assert.deepEqual([b1.status, b2.status], [200, 200]);
  assert.equal(iskoristeno('f5@primjer.hr'), 1);
  assert.equal(statistika().length, 1);
  assert.equal((await koliko('f5@primjer.hr')).ok, 2);
});

test('F5 dok analiza traje (dva istodobna poziva istog koraka) broji se jednom', async () => {
  mockFetch({});
  const brziFetch = global.fetch;
  let anthropicPoziva = 0;
  global.fetch = async (url, opts) => {
    if (new URL(url).hostname === 'api.anthropic.com' && ++anthropicPoziva === 3) await new Promise((r) => setTimeout(r, 20));
    return brziFetch(url, opts);
  };
  const ip = novaIp();
  const t = { email: 'par@primjer.hr', oglas_tekst: 'Stan par' };
  const a = await korak({ ...t, korak: 'procjena' }, { ip });
  const s = await Promise.all([1, 2].map(() => korak({ ...t, korak: 'cijena', procjena_id: a.body.procjena_id }, { ip })));
  assert.deepEqual(s.map((x) => x.status), [200, 200]);
  assert.equal(iskoristeno('par@primjer.hr'), 1);
  const stats = statistika();
  assert.equal(stats.length, 1);
  assert.equal(stats[0][1], '1');
});

test('klijentski request_id ne zaobilazi limit: ista vrijednost u svakoj analizi, 4. je odbijena', async () => {
  mockFetch({});
  for (let i = 0; i < 3; i++) assert.equal(await zahtjev('lukav2@primjer.hr', 'req-dddd-5555'), 200);
  assert.equal(iskoristeno('lukav2@primjer.hr'), 3);
  assert.equal(await zahtjev('lukav2@primjer.hr', 'req-dddd-5555'), 403);
  assert.equal(iskoristeno('lukav2@primjer.hr'), 3);
});

test('zapis analize ne sprema email ni tekst oglasa, nego hashove', async () => {
  mockFetch({});
  await zahtjev('Tajni.Email@primjer.hr', 'req-ffff-7777', 'Tajni oglas');
  const z = procjeneBlobs();
  assert.equal(z.length, 1);
  assert.doesNotMatch(JSON.stringify(z), /tajni|primjer\.hr/i);
  assert.match(z[0][0], /^propiq-procjene\/[0-9a-f]{32}:\d+$/);
  assert.match(JSON.parse(z[0][1]).e, /^[0-9a-f]{64}$/);
});

test('sol iz ZAHTJEVI_SALT mijenja hash emaila u zapisu analize', async () => {
  mockFetch({});
  await zahtjev('sol@primjer.hr', 'req-hhhh-9999');
  process.env.ZAHTJEVI_SALT = 'posebna-sol';
  try {
    await zahtjev('sol@primjer.hr', 'req-iiii-0000');
  } finally {
    delete process.env.ZAHTJEVI_SALT;
  }
  const hashevi = new Set(procjeneBlobs().map(([, v]) => JSON.parse(v).e));
  assert.equal(hashevi.size, 2);
});

// ── stream analize ──
const procjeneBlobs = () => [...blobs.entries()].filter(([k]) => k.startsWith('propiq-procjene/'));
const statistika = () => [...blobs.entries()].filter(([k]) => k.startsWith('propiq-stats/'));

test('dva koraka: A vraća ID i procjenu, B rezultat; limit i statistika tek nakon B', async () => {
  mockFetch({});
  claudeOdgovor = () => claudeStream(izvjestajJson());
  const r = await pozovi({ email: 'stream@primjer.hr', oglas_tekst: 'X', request_id: 'req-strm-0001' });
  assert.equal(r.status, 200);
  assert.match(r.a.procjena_id, /^[0-9a-f]{32}$/);
  assert.deepEqual(Object.keys(r.a.procjena).sort(), ['fer_vrijednost', 'najam']);
  assert.deepEqual(Object.keys(r.body.rezultat).sort(), ['analiza', 'bez_poreza_na_promet', 'izracuni', 'referenca', 'uneseno']);
  assert.equal(r.body.rezultat.analiza.naslov, IZVJESTAJ.naslov);
  assert.equal(r.body.rezultat.izracuni.cijena_po_m2, 3333);
  assert.equal(iskoristeno('stream@primjer.hr'), 1);
  assert.equal(statistika().length, 1);
});

test('korak A: rezervira jedinicu i sprema procjenu pod nasumičnim ID-jem, bez statistike; statistika tek nakon B', async () => {
  mockFetch({});
  const a = await korak({ email: 'samoa@primjer.hr', oglas_tekst: 'Stan A', request_id: 'req-samoa-01', korak: 'procjena' });
  assert.equal(a.status, 200);
  assert.equal(iskoristeno('samoa@primjer.hr'), 1, 'jedinica se rezervira već u koraku procjena');
  assert.equal(statistika().length, 0, 'statistika tek nakon cijene');
  assert.equal(procjeneBlobs().length, 1);
  assert.match(procjeneBlobs()[0][0], new RegExp(`^propiq-procjene/${a.body.procjena_id}:\\d+$`));
  assert.doesNotMatch(JSON.stringify(procjeneBlobs()), /samoa@primjer\.hr/, 'zapis ne sadrži email, nego hash');
  const b = await korak({ email: 'samoa@primjer.hr', oglas_tekst: 'Stan A', request_id: 'req-samoa-01', korak: 'cijena', procjena_id: a.body.procjena_id });
  assert.equal(b.status, 200);
  assert.equal(iskoristeno('samoa@primjer.hr'), 1);
});

test('korak B: fer vrijednost i najam dolaze iz spremljene procjene, ne od klijenta', async () => {
  mockFetch({});
  const a = await korak({ email: 'b1@primjer.hr', oglas_tekst: 'Stan B', korak: 'procjena' });
  const b = await korak({ email: 'b1@primjer.hr', oglas_tekst: 'Stan B', korak: 'cijena', procjena_id: a.body.procjena_id,
    procjena: { fer_vrijednost: { min_eur: 1, max_eur: 2, pouzdanost: 'visoka', obrazlozenje: 'x' } }, fer_vrijednost: { min_eur: 1, max_eur: 2 } });
  assert.deepEqual(b.body.rezultat.analiza.fer_vrijednost, a.body.procjena.fer_vrijednost);
});

test('korak B pada pa uspije iz drugog pokušaja s istim ID-jem: poziv 1 se ne ponavlja, limit se broji jednom', async () => {
  mockFetch({});
  const tijelo = { email: 'ponovo@primjer.hr', oglas_tekst: 'Stan P', request_id: 'req-ponovo-1' };
  let procjenaPoziva = 0;
  let analizaPoziva = 0;
  const staraProcjena = procjenaOdgovor;
  procjenaOdgovor = (t) => { procjenaPoziva++; return staraProcjena(t); };
  claudeOdgovor = () => (++analizaPoziva === 1 ? claudeStream(izvjestajJson(), { prekini: true }) : claudeStream(izvjestajJson()));
  const a = await korak({ ...tijelo, korak: 'procjena' });
  const b1 = await korak({ ...tijelo, korak: 'cijena', procjena_id: a.body.procjena_id });
  assert.equal(b1.status, 502);
  assert.match(b1.body.error, /ne broji u limit/);
  assert.equal(iskoristeno('ponovo@primjer.hr'), 0);
  assert.equal(statistika().length, 0);
  const b2 = await korak({ ...tijelo, korak: 'cijena', procjena_id: a.body.procjena_id });
  assert.equal(b2.status, 200);
  assert.equal(b2.body.rezultat.analiza.naslov, IZVJESTAJ.naslov);
  assert.equal(procjenaPoziva, 1, 'ponovni pokušaj B ne zove poziv 1');
  assert.equal(iskoristeno('ponovo@primjer.hr'), 1);
  assert.equal(statistika().length, 1);
});

test('B uspije, a odgovor se izgubi: ponovni B s istim ID-jem vraća rezultat i ne broji dvaput', async () => {
  mockFetch({});
  const tijelo = { email: 'izgubljen@primjer.hr', oglas_tekst: 'Stan I' }; // bez request_id: dedup ide po ID-ju procjene
  const a = await korak({ ...tijelo, korak: 'procjena' });
  const b1 = await korak({ ...tijelo, korak: 'cijena', procjena_id: a.body.procjena_id });
  const b2 = await korak({ ...tijelo, korak: 'cijena', procjena_id: a.body.procjena_id });
  assert.equal(b1.status, 200);
  assert.equal(b2.status, 200);
  assert.equal(iskoristeno('izgubljen@primjer.hr'), 1);
  assert.equal(statistika().length, 1);
});

test('nepoznat, nevaljan i tuđi ID procjene se odbija, bez poziva prema Anthropicu', async () => {
  mockFetch({});
  const a = await korak({ email: 'vlasnik@primjer.hr', oglas_tekst: 'Stan V', korak: 'procjena' });
  const pozivi = bilježiPozive();
  const nepoznat = await korak({ email: 'vlasnik@primjer.hr', oglas_tekst: 'Stan V', korak: 'cijena', procjena_id: 'a'.repeat(32) });
  const nevaljan = await korak({ email: 'vlasnik@primjer.hr', oglas_tekst: 'Stan V', korak: 'cijena', procjena_id: '../../x' });
  const bez = await korak({ email: 'vlasnik@primjer.hr', oglas_tekst: 'Stan V', korak: 'cijena' });
  const tudji = await korak({ email: 'tudji@primjer.hr', oglas_tekst: 'Stan V', korak: 'cijena', procjena_id: a.body.procjena_id });
  assert.deepEqual([nepoznat.status, nevaljan.status, bez.status, tudji.status], [404, 404, 404, 404]);
  assert.deepEqual(tudji.body, nepoznat.body, 'tuđi ID se ne razlikuje od nepoznatog');
  assert.equal(pozivi.length, 0);
  assert.equal(iskoristeno('tudji@primjer.hr'), 0);
  assert.equal(iskoristeno('vlasnik@primjer.hr'), 1, 'samo jedinica rezervirana u koraku procjena');
});

test('ID procjene ne vrijedi za drugi oglas (tekst ili podaci)', async () => {
  mockFetch({});
  const a = await korak({ email: 'drugi@primjer.hr', oglas_tekst: 'Stan D', korak: 'procjena' });
  const r = await korak({ email: 'drugi@primjer.hr', oglas_tekst: 'Sasvim drugi stan', korak: 'cijena', procjena_id: a.body.procjena_id });
  assert.equal(r.status, 400);
  assert.equal(iskoristeno('drugi@primjer.hr'), 1, 'samo jedinica rezervirana u koraku procjena');
});

test('istekao zapis procjene (stariji od 1 h) je kao nepostojeći: 404, zapis se briše, bez poziva prema Anthropicu', async () => {
  mockFetch({});
  const a = await korak({ email: 'istek@primjer.hr', oglas_tekst: 'Stan E', korak: 'procjena' });
  const [kljuc, vrijednost] = procjeneBlobs()[0];
  blobs.delete(kljuc);
  const istekliKljuc = `propiq-procjene/${a.body.procjena_id}:${Date.now() - 61 * 60 * 1000}`;
  blobs.set(istekliKljuc, vrijednost);
  const pozivi = bilježiPozive();
  const r = await korak({ email: 'istek@primjer.hr', oglas_tekst: 'Stan E', korak: 'cijena', procjena_id: a.body.procjena_id });
  assert.equal(r.status, 404);
  assert.match(r.body.error, /nije pronađena/);
  assert.equal(pozivi.length, 0);
  assert.equal(blobs.has(istekliKljuc), false, 'istekao zapis je obrisan pri čitanju');
  assert.equal(iskoristeno('istek@primjer.hr'), 1, 'napuštena analiza zadržava jedinicu (poziv 1 je već potrošen)');
});

test('zakazana funkcija: briše samo istekle zapise zahtjeva, svježe ostavlja; raspored je @hourly', async () => {
  const { default: ocisti, config } = await import('../netlify/functions/ocisti-zapise.mjs');
  assert.equal(config.schedule, '@hourly');
  const sada = Date.now();
  const stari = `propiq-procjene/${'a'.repeat(32)}:${sada - 2 * 60 * 60 * 1000}`;
  const rub = `propiq-procjene/${'b'.repeat(32)}:${sada - 61 * 60 * 1000}`;
  const svjez = `propiq-procjene/${'c'.repeat(32)}:${sada - 5 * 60 * 1000}`;
  const drugi = `propiq-ratelimit/xyz:start:${Math.floor(sada / (60 * 60 * 1000))}`; // aktivan satni prozor
  for (const k of [stari, rub, svjez, drugi]) blobs.set(k, '{}');
  await ocisti();
  assert.deepEqual([stari, rub].map((k) => blobs.has(k)), [false, false]);
  assert.deepEqual([svjez, drugi].map((k) => blobs.has(k)), [true, true]);
});

test('upis nove procjene briše procjene starije od 1 h', async () => {
  mockFetch({});
  blobs.set(`propiq-procjene/${'c'.repeat(32)}:${Date.now() - 2 * 3600 * 1000}`, '{}');
  blobs.set(`propiq-procjene/${'d'.repeat(32)}:${Date.now() - 30 * 60 * 1000}`, '{}');
  await korak({ email: 'cisti2@primjer.hr', oglas_tekst: 'Stan C', korak: 'procjena' });
  const kljucevi = procjeneBlobs().map(([k]) => k);
  assert.ok(!kljucevi.some((k) => k.includes('c'.repeat(32))));
  assert.ok(kljucevi.some((k) => k.includes('d'.repeat(32))));
  assert.equal(kljucevi.length, 2);
});

test('limit se provjerava već u koraku A (bez poziva prema Anthropicu); nepoznat korak je 400', async () => {
  mockFetch({});
  await koliko('puno@primjer.hr', 3);
  const pozivi = bilježiPozive();
  const a = await korak({ email: 'puno@primjer.hr', oglas_tekst: 'Novi', korak: 'procjena' });
  assert.equal(a.status, 403);
  assert.equal(pozivi.length, 0);
  assert.equal((await korak({ email: 'puno@primjer.hr', oglas_tekst: 'Novi' })).status, 400);
  assert.equal((await korak({ email: 'puno@primjer.hr', oglas_tekst: 'Novi', korak: 'nesto' })).status, 400);
});

test('zahtjev prema Anthropicu forsira tool "izvjestaj" i ostavlja prostora za JSON', async () => {
  mockFetch({});
  const lazniFetch = global.fetch;
  let tijelo;
  global.fetch = async (url, opts) => {
    if (new URL(url).hostname === 'api.anthropic.com') {
      const t = JSON.parse(opts.body);
      if (t.tool_choice.name === 'izvjestaj_cijena') tijelo = t; else if (t.tool_choice.name === 'izvjestaj_rizici') rizici = t;
    }
    return lazniFetch(url, opts);
  };
  let rizici;
  await pozovi({ email: 'tool@primjer.hr', oglas_tekst: 'X' });
  assert.deepEqual(tijelo.tool_choice, { type: 'tool', name: 'izvjestaj_cijena' });
  assert.equal(tijelo.tools[0].name, 'izvjestaj_cijena');
  assert.ok(!('fer_vrijednost' in tijelo.tools[0].input_schema.properties) && !('najam' in tijelo.tools[0].input_schema.properties), 'analiza ne smije mijenjati procjenu');
  assert.deepEqual(Object.keys(tijelo.tools[0].input_schema.properties).sort(), ['aduti', 'cijena_eur', 'lokacija', 'naslov', 'ocjena', 'povrsina_m2', 'preporuka', 'sazetak']);
  assert.ok(tijelo.max_tokens >= 800 && tijelo.max_tokens <= 1200, 'kratak izlaz dijela s cijenom');
  assert.equal(tijelo.stream, true);
  assert.deepEqual(Object.keys(rizici.tools[0].input_schema.properties).sort(), ['nedostajuci_podaci', 'pitanja_prodavatelju', 'prednosti', 'rizici']);
  assert.ok(!/Fiksna procjena tržišta|Gotovi brojevi za sažetak/.test(JSON.stringify(rizici.messages)), 'rizici ne ovise o procjeni ni brojkama sažetka');
});

test('nevaljan JSON: jedan ponovni pokušaj, pa uspjeh se broji jednom', async () => {
  mockFetch({});
  let poziva = 0;
  claudeOdgovor = (t) => (t.tool_choice.name === 'izvjestaj_rizici' ? claudeStream(izvjestajJson()) : ++poziva === 1 ? claudeStream('{"naslov": "odrezan...') : claudeStream(izvjestajJson()));
  const r = await pozovi({ email: 'retry@primjer.hr', oglas_tekst: 'R' });
  assert.equal(poziva, 2);
  assert.equal(r.status, 200);
  assert.equal(iskoristeno('retry@primjer.hr'), 1);
  assert.equal(statistika().length, 1);
});

test('odgovor koji ne prolazi validaciju ni iz drugog pokušaja: greška, limit se ne troši', async () => {
  mockFetch({});
  let poziva = 0;
  claudeOdgovor = (t) => { if (t.tool_choice.name === 'izvjestaj_rizici') return claudeStream(izvjestajJson()); poziva++; return claudeStream(izvjestajJson({ sazetak: '' })); };
  const r = await pozovi({ email: 'nevaljan@primjer.hr', oglas_tekst: 'N', request_id: 'req-nevl-0001' });
  assert.equal(poziva, 2, 'točno jedan retry');
  assert.equal(r.status, 502);
  assert.match(r.body.greska, /ne broji u limit/);
  assert.equal(iskoristeno('nevaljan@primjer.hr'), 0);
  assert.equal(statistika().length, 0);
});

test('stop_reason max_tokens (odrezan JSON) je neuspjeh i retry, ne uspjeh', async () => {
  mockFetch({});
  let poziva = 0;
  claudeOdgovor = (t) => { if (t.tool_choice.name === 'izvjestaj_rizici') return claudeStream(izvjestajJson()); poziva++; return claudeStream(izvjestajJson(), { stopReason: 'max_tokens' }); };
  const r = await pozovi({ email: 'odrezan@primjer.hr', oglas_tekst: 'Z' });
  assert.equal(poziva, 2);
  assert.equal(r.status, 502);
  assert.equal(iskoristeno('odrezan@primjer.hr'), 0);
});

test('stream pukne usred: poruka o grešci, a limit i statistika se ne troše (jedinica se vraća)', async () => {
  mockFetch({});
  claudeOdgovor = () => claudeStream(izvjestajJson(), { prekini: true });
  const r = await pozovi({ email: 'puklo@primjer.hr', oglas_tekst: 'W', request_id: 'req-pukl-0001' });
  assert.equal(r.status, 502);
  assert.match(r.body.greska, /ne broji u limit/);
  assert.equal(iskoristeno('puklo@primjer.hr'), 0);
  assert.equal(statistika().length, 0);
  // ponovni pokušaj s istim request_id se broji normalno, jednom
  claudeOdgovor = () => claudeStream(izvjestajJson());
  assert.equal(await zahtjev('puklo@primjer.hr', 'req-pukl-0001', 'W'), 200);
  assert.equal(iskoristeno('puklo@primjer.hr'), 1);
});

test('Anthropic error događaj usred streama: greška, limit se ne troši', async () => {
  mockFetch({});
  claudeOdgovor = () => new Response(
    `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"nas' } })}\n\n` +
    `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`,
    { status: 200 });
  const r = await pozovi({ email: 'preopterecen@primjer.hr', oglas_tekst: 'V' });
  assert.match(r.body.greska, /prekinuta/);
  assert.equal(iskoristeno('preopterecen@primjer.hr'), 0);
});

test('Anthropic odbije zahtjev prije streama: JSON 502, limit se ne troši', async () => {
  mockFetch({});
  procjenaOdgovor = () => new Response('{"type":"error"}', { status: 529 });
  const r = await pozovi({ email: 'odbijen@primjer.hr', oglas_tekst: 'T' });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /nije dostupna/);
  assert.equal(iskoristeno('odbijen@primjer.hr'), 0);
});

// ── V2: ograničenja duljine ulaza ──
test('predugačak tekst oglasa: 400, Anthropic se ne zove i limit se ne troši', async () => {
  const pozivi = mockFetch({});
  const r = await pozovi({ email: 'dugo@primjer.hr', oglas_tekst: 'x'.repeat(15001) });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /predugačak/);
  assert.equal(pozivi.length, 0);
  assert.equal(iskoristeno('dugo@primjer.hr'), 0);
});

test('tekst oglasa točno na granici (15000 znakova) prolazi', async () => {
  mockFetch({});
  const r = await pozovi({ email: 'granica@primjer.hr', oglas_tekst: 'x'.repeat(15000) });
  assert.equal(r.status, 200);
});

test('predugačko ime ili agencija: 400', async () => {
  mockFetch({});
  const a = await pozovi({ email: 'ime@primjer.hr', oglas_tekst: 'T', ime: 'a'.repeat(101) });
  const b = await pozovi({ email: 'ime@primjer.hr', oglas_tekst: 'T', agencija: 'a'.repeat(101) });
  assert.equal(a.status, 400);
  assert.equal(b.status, 400);
});

test('predugačak ili neispravan email: 400, bez poziva prema Stripeu i Anthropicu', async () => {
  const pozivi = mockFetch({});
  for (const email of [`${'a'.repeat(250)}@x.hr`, 'bez-znaka-at', 'dva@@x.hr', 'razmak u@x.hr', 'a@bez-tocke']) {
    const r = await pozovi({ email, oglas_tekst: 'T' });
    assert.equal(r.status, 400, email);
    assert.match(r.body.error, /email/i, email);
  }
  assert.equal(pozivi.length, 0);
});

// ── V3: greška pri bilježenju ne smije poništiti već prikazanu analizu ──
test('Blobs pada pri bilježenju isporuke nakon uspješne analize: korak B ipak vraća rezultat', async () => {
  mockFetch({});
  const tijelo = { email: 'blobs@primjer.hr', oglas_tekst: 'T', request_id: 'req-blobs-1' };
  const a = await korak({ ...tijelo, korak: 'procjena' });
  // Ispad Blobsa pri označavanju isporučene analize i upisu statistike (rate limit i kvota su već prošli).
  blobsUpisPada = (store, _k, v) => store === 'propiq-stats' || /"z":true/.test(v);
  const r = await korak({ ...tijelo, korak: 'cijena', procjena_id: a.body.procjena_id });
  assert.equal(r.status, 200);
  assert.equal(r.body.error, undefined);
  assert.equal(r.body.rezultat.analiza.naslov, IZVJESTAJ.naslov);
});

// ── Ključni podaci iz forme ──
function uhvatiPoziv() {
  const lazniFetch = global.fetch;
  const uhvaceno = {};
  global.fetch = async (url, opts) => {
    if (new URL(url).hostname === 'api.anthropic.com') uhvaceno.tijelo = JSON.parse(opts.body);
    return lazniFetch(url, opts);
  };
  return uhvaceno;
}

test('podaci iz forme: idu u poruku modela, u prompt je pravilo o prednosti, rezultat vraća "uneseno"', async () => {
  mockFetch({});
  const u = uhvatiPoziv();
  const podaci = { cijena_eur: 250000, povrsina_m2: 70, grad: 'Split', kvart: 'Meje', kat: 3, lift: 'da', parking: 'javni', godina_gradnje: 1985 };
  const r = await pozovi({ email: 'podaci@primjer.hr', oglas_tekst: 'Stan', podaci });
  assert.equal(r.status, 200);
  const poruka = u.tijelo.messages[0].content;
  for (const dio of ['Tražena cijena: 250000 €', 'Stambena površina: 70 m²', 'Grad: Split', 'Kvart: Meje', 'Kat: 3', 'Lift: da', 'Parking: javni', 'Godina gradnje: 1985']) {
    assert.ok(poruka.includes(dio), dio);
  }
  assert.match(u.tijelo.system, /POTVRĐENI i imaju prednost pred tekstom oglasa/);
  assert.match(u.tijelo.system, /razliku kao rizik ili kao pitanje za prodavatelja/);
  assert.deepEqual(r.body.rezultat.uneseno, podaci);
});

test('korisnički podaci imaju prednost pred onim što je izvukao AI (analiza i izračuni)', async () => {
  mockFetch({});
  claudeOdgovor = () => claudeStream(izvjestajJson()); // model: 240000 €, 72 m², Split/Znanovac
  const r = await pozovi({ email: 'prednost@primjer.hr', oglas_tekst: 'Stan', podaci: { cijena_eur: 200000, povrsina_m2: 80, grad: 'Zagreb' } });
  const { analiza, izracuni } = r.body.rezultat;
  assert.equal(analiza.cijena_eur, 200000);
  assert.equal(analiza.povrsina_m2, 80);
  assert.equal(analiza.lokacija.grad, 'Zagreb');
  assert.equal(analiza.lokacija.kvart, 'Znanovac', 'neupisano ostaje od AI-ja');
  assert.equal(izracuni.cijena_po_m2, 2500);          // 200000 / 80, ne 240000 / 72
  assert.equal(izracuni.porez_na_promet, 6000);
});

test('korisnička cijena vrijedi i kad je model nije našao (nema "Nedovoljno podataka")', async () => {
  mockFetch({});
  claudeOdgovor = () => claudeStream(izvjestajJson({ cijena_eur: null }));
  const r = await pozovi({ email: 'cijenaform@primjer.hr', oglas_tekst: 'Stan', podaci: { cijena_eur: 240000 } });
  assert.equal(r.status, 200);
  assert.equal(r.body.rezultat.analiza.cijena_eur, 240000);
  assert.equal(r.body.rezultat.analiza.preporuka, 'oprez', '240000 € je iznad fer raspona 205–230k (preporuku određuje kod)');
  assert.equal(r.body.rezultat.analiza.ocjena, 3, 'ocjena modela (5) stegnuta na raspon za oprez');
});

test('analiza bez teksta oglasa: dopuštena uz cijenu + površinu + grad', async () => {
  mockFetch({});
  const u = uhvatiPoziv();
  claudeOdgovor = () => claudeStream(izvjestajJson());
  const r = await pozovi({ email: 'bezteksta@primjer.hr', oglas_tekst: '', podaci: { cijena_eur: '185.000', povrsina_m2: '60', grad: 'Zagreb' } });
  assert.equal(r.status, 200);
  assert.match(u.tijelo.messages[0].content, /nije zalijepio tekst oglasa/);
  assert.equal(r.body.rezultat.analiza.cijena_eur, 185000, 'zapis 185.000 parsiran istim parserom');
  assert.equal(iskoristeno('bezteksta@primjer.hr'), 1);
});

test('bez teksta i bez cijene + površine + grada: 400, bez poziva i bez trošenja limita', async () => {
  const pozivi = mockFetch({});
  for (const podaci of [undefined, {}, { cijena_eur: 100000, povrsina_m2: 50 }, { povrsina_m2: 50, grad: 'Zagreb' }, { grad: 'Zagreb', kvart: 'Jarun' }]) {
    const r = await pozovi({ email: 'nista@primjer.hr', oglas_tekst: '   ', podaci });
    assert.equal(r.status, 400, JSON.stringify(podaci));
  }
  assert.equal(pozivi.length, 0);
  assert.equal(iskoristeno('nista@primjer.hr'), 0);
});

test('nevaljana polja forme: 400, bez poziva i bez trošenja limita', async () => {
  const pozivi = mockFetch({});
  const lose = [
    { cijena_eur: -5 }, { cijena_eur: 0 }, { cijena_eur: 5e9 }, { cijena_eur: 'abc' }, { povrsina_m2: 0 }, { povrsina_m2: 99999 },
    { povrsina_m2: 'x' }, { grad: 'g'.repeat(81) }, { kvart: 'k'.repeat(81) }, { grad: '<script>' }, { kat: 1.5 }, { kat: 500 },
    { godina_gradnje: 1200 }, { godina_gradnje: 3000 }, { lift: 'možda' }, { parking: 'garaža' }, 'tekst', [1],
  ];
  for (const podaci of lose) {
    const r = await pozovi({ email: 'losa@primjer.hr', oglas_tekst: 'Stan', podaci });
    assert.equal(r.status, 400, JSON.stringify(podaci));
  }
  assert.equal(pozivi.length, 0);
  assert.equal(iskoristeno('losa@primjer.hr'), 0);
});

// ── anti-anchoring: slijepa procjena (poziv 1) + analiza (poziv 2) ──
// Bilježi sva tijela zahtjeva prema Anthropicu, po nazivu alata.
function bilježiPozive() {
  const lazniFetch = global.fetch;
  const pozivi = [];
  pozivi.rizici = [];
  global.fetch = async (url, opts) => {
    if (new URL(url).hostname === 'api.anthropic.com') {
      const tijelo = JSON.parse(opts.body);
      // Dio "rizici" (B2) ide istodobno s procjenom: bilježi se zasebno (pozivi.rizici), da redoslijed ostalih poziva ostane provjerljiv.
      (tijelo.tool_choice.name === 'izvjestaj_rizici' ? pozivi.rizici : pozivi).push({ alat: tijelo.tool_choice.name === 'izvjestaj_cijena' ? 'izvjestaj' : tijelo.tool_choice.name === 'izvjestaj_rizici' ? 'rizici' : tijelo.tool_choice.name, tijelo, poruke: JSON.stringify(tijelo.messages), sustav: tijelo.system });
    }
    return lazniFetch(url, opts);
  };
  return pozivi;
}

const OGLAS_S_CIJENOM = 'Prodaje se stan u Splitu, Znanovac, 72 m², 3. kat. Cijena: 694.896 €. To je 9.651 €/m². ' +
  'Tražimo 694 896,00 EUR, odnosno €695k (695 tis.), po dogovoru. Kupac plaća porez. Stan je obnovljen 2019.';

test('poziv 1 (slijepa procjena) nikad ne dobije traženu cijenu: ni iz teksta ni iz forme', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  const r = await pozovi({
    email: 'slijepo@primjer.hr', oglas_tekst: `${OGLAS_S_CIJENOM} Tražena cijena 694896.`,
    podaci: { cijena_eur: '694.896', povrsina_m2: 72, grad: 'Split' },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(pozivi.map((p) => p.alat), ['procjena', 'izvjestaj'], 'dva sekvencijalna poziva, procjena prva');
  // Referentni blok (tržišni prosjek, npr. "5811 €/m²") nije cijena oglasa — izuzima se iz provjere.
  const slijepi = pozivi[0].poruke.replace(/Referentni tržišni podaci[\s\S]*?\\n\\n/, '');
  assert.ok(pozivi[0].poruke.includes('Grad Split: medijan stvarno plaćenih cijena stanova/apartmana u 2025. iznosi 4067 €/m²'), 'referenca grada ide u poziv 1');
  for (const zabranjeno of ['694', '695', '9.651', '9651', '€', 'EUR', '/m²', 'Tražena cijena', 'Cijena:']) {
    assert.ok(!slijepi.includes(zabranjeno), `poziv 1 sadrži "${zabranjeno}": ${slijepi}`);
  }
  assert.ok(slijepi.includes('[cijena uklonjena]'));
  assert.ok(slijepi.includes('Stambena površina: 72 m²') && slijepi.includes('Grad: Split'), 'ostala polja forme idu u poziv 1');
  assert.ok(slijepi.includes('Stan je obnovljen 2019'), 'ostatak oglasa ostaje');
  const tijelo1 = pozivi[0].tijelo;
  assert.equal(tijelo1.temperature, 0);
  assert.ok(tijelo1.max_tokens <= 1000);
  assert.deepEqual(tijelo1.tool_choice, { type: 'tool', name: 'procjena' });
  assert.match(pozivi[0].sustav, /izvuci činjenice o nekretnini[\s\S]*Ne procjenjuješ vrijednost/);
  assert.match(pozivi[0].sustav, /ne pogađaj: stavi "nepoznato"/);
  // poziv 2 dobiva punu cijenu i fiksnu procjenu
  assert.ok(pozivi[1].poruke.includes('694.896') && pozivi[1].poruke.includes('Tražena cijena: 694896 €'));
  const ocek = ocekivanaFer('Split');
  assert.ok(pozivi[1].poruke.includes(`${ocek.min_eur}–${ocek.max_eur} €`) && pozivi[1].poruke.includes('Fiksna procjena tržišta'));
});

test('poziv 1 bez cijene u formi: cijena iz oglasa se također uklanja', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  await pozovi({ email: 'slijepo2@primjer.hr', oglas_tekst: 'Stan 60 m2, Zagreb. Cijena 185.000 eur.' });
  assert.ok(!/185/.test(pozivi[0].poruke), pozivi[0].poruke);
  assert.ok(/185\.000/.test(pozivi[1].poruke), 'poziv 2 vidi cijenu');
});

test('model ne može prepisati fer raspon ni najam: u izvještaju je procjena iz poziva 1', async () => {
  mockFetch({});
  // model u pozivu 2 (mimo sheme) vrati vlastiti raspon uz traženu cijenu 240000
  claudeOdgovor = () => claudeStream(JSON.stringify({
    ...IZVJESTAJ_BEZ_PROCJENE,
    fer_vrijednost: { min_eur: 230000, max_eur: 250000, pouzdanost: 'visoka', obrazlozenje: 'Prilagođeno traženoj cijeni.' },
    najam: { dugorocni_mj_eur: 1500, turisticki_godisnje_eur: 20000 },
  }));
  const r = await pozovi({ email: 'fiksno@primjer.hr', oglas_tekst: 'Stan u Splitu' });
  const { analiza } = r.body.rezultat;
  const ocek = ocekivanaFer('Split');
  assert.deepEqual(analiza.fer_vrijednost, ocek);
  assert.deepEqual(analiza.najam, { ...PROCJENA.najam, pouzdanost: 'niska' }, 'najam iz poziva 1; pouzdanost postavlja kod (nikad viša od fer vrijednosti)');
  assert.equal(analiza.cijena_eur, 240000);
  assert.equal(analiza.preporuka, 240000 > ocek.max_eur ? 'oprez' : 240000 < ocek.min_eur ? 'povoljno' : 'pregovaraj', 'preporuka iz odnosa cijene i izračunatog raspona');
  assert.notEqual(analiza.fer_vrijednost.max_eur, 250000, 'raspon modela iz poziva 2 se ignorira');
});

test('preporuku određuje kod: ispod / unutar / iznad fer raspona (granice uključene)', async () => {
  const slucajevi = [
    [150000, 'povoljno', 7, 10], [204999, 'povoljno', 7, 10], [205000, 'pregovaraj', 4, 6], [220000, 'pregovaraj', 4, 6],
    [230000, 'pregovaraj', 4, 6], [230001, 'oprez', 1, 3], [695000, 'oprez', 1, 3],
  ];
  let i = 0;
  for (const [cijena, preporuka, oMin, oMax] of slucajevi) {
    mockFetch({});
    // model tvrdi suprotno: uvijek "povoljno" 9
    claudeOdgovor = () => claudeStream(izvjestajJson({ cijena_eur: cijena, preporuka: 'povoljno', ocjena: 9 }));
    const r = await pozovi({ email: `kod${i++}@primjer.hr`, oglas_tekst: 'Stan' });
    const a = r.body.rezultat.analiza;
    assert.equal(a.preporuka, preporuka, `cijena ${cijena}`);
    assert.ok(a.ocjena >= oMin && a.ocjena <= oMax, `cijena ${cijena}: ocjena ${a.ocjena}`);
  }
});

test('ocjena modela unutar raspona preporuke ostaje; izvan raspona se stegne na granicu', async () => {
  mockFetch({});
  claudeOdgovor = () => claudeStream(izvjestajJson({ cijena_eur: 220000, preporuka: 'pregovaraj', ocjena: 5 }));
  assert.equal((await pozovi({ email: 'oc1@primjer.hr', oglas_tekst: 'S' })).body.rezultat.analiza.ocjena, 5);
  claudeOdgovor = () => claudeStream(izvjestajJson({ cijena_eur: 220000, preporuka: 'pregovaraj', ocjena: 9 }));
  assert.equal((await pozovi({ email: 'oc2@primjer.hr', oglas_tekst: 'S' })).body.rezultat.analiza.ocjena, 6);
  claudeOdgovor = () => claudeStream(izvjestajJson({ cijena_eur: 300000, preporuka: 'povoljno', ocjena: 9 }));
  assert.equal((await pozovi({ email: 'oc3@primjer.hr', oglas_tekst: 'S' })).body.rezultat.analiza.ocjena, 3);
  claudeOdgovor = () => claudeStream(izvjestajJson({ cijena_eur: 100000, preporuka: 'oprez', ocjena: 1 }));
  assert.equal((await pozovi({ email: 'oc4@primjer.hr', oglas_tekst: 'S' })).body.rezultat.analiza.ocjena, 7);
});

test('bez cijene i dalje "nedovoljno podataka" (preporuka i ocjena null), procjena ipak ide u izvještaj', async () => {
  mockFetch({});
  claudeOdgovor = () => claudeStream(izvjestajJson({ cijena_eur: null, preporuka: 'oprez', ocjena: 2 }));
  const r = await pozovi({ email: 'bezcijene@primjer.hr', oglas_tekst: 'Stan u Splitu bez cijene' });
  const { analiza } = r.body.rezultat;
  assert.equal(analiza.preporuka, null);
  assert.equal(analiza.ocjena, null);
  assert.deepEqual(analiza.fer_vrijednost, ocekivanaFer('Split'));
});

// ── Izvještaj u dva dijela: "rizici" kreće odmah s procjenom, "cijena" nakon nje; kvota se broji jednom, kad uspije "cijena" ──
const brojiPozive = () => { const c = { cijena: 0, rizici: 0 }; const f = global.fetch; global.fetch = async (u, o) => { if (new URL(u).hostname === 'api.anthropic.com') c[JSON.parse(o.body).tool_choice.name === 'izvjestaj_rizici' ? 'rizici' : 'cijena']++; return f(u, o); }; return c; };

test('dva dijela uspješna: kvota se broji jednom, a izvještaj ima i cijenu i rizike', async () => {
  mockFetch({});
  const r = await pozovi({ email: 'dva1@primjer.hr', oglas_tekst: 'Stan D1', request_id: 'req-dva1-0001' });
  assert.equal(r.status, 200);
  assert.equal(r.body.rizici_status, 200);
  assert.ok(r.body.rezultat.analiza.rizici.length > 0 && r.body.rezultat.analiza.prednosti.length > 0);
  assert.equal(iskoristeno('dva1@primjer.hr'), 1);
  assert.equal(statistika().length, 1);
});

test('dio "rizici" pada, "cijena" uspije: djelomičan izvještaj, kvota se ipak broji jednom (srž izvještaja je isporučena)', async () => {
  mockFetch({});
  const c = brojiPozive();
  claudeOdgovor = (t) => (t.tool_choice.name === 'izvjestaj_rizici' ? claudeStream(izvjestajJson(), { prekini: true }) : claudeStream(izvjestajJson()));
  const r = await pozovi({ email: 'dva2@primjer.hr', oglas_tekst: 'Stan D2', request_id: 'req-dva2-0001' });
  assert.equal(r.status, 200);
  assert.equal(r.body.rizici_status, 502);
  assert.match(r.body.rizici_greska, /ne broji u limit/);
  assert.deepEqual(r.body.rezultat.analiza.rizici, [], 'rizika nema, a to klijent prikazuje kao "dio nije stigao"');
  assert.equal(iskoristeno('dva2@primjer.hr'), 1);
  assert.ok(c.rizici >= 1);
});

test('dio "cijena" pada: nema izvještaja i nema brojanja, makar su rizici stigli', async () => {
  mockFetch({});
  claudeOdgovor = (t) => (t.tool_choice.name === 'izvjestaj_rizici' ? claudeStream(izvjestajJson()) : claudeStream(izvjestajJson({ sazetak: '' })));
  const r = await pozovi({ email: 'dva3@primjer.hr', oglas_tekst: 'Stan D3', request_id: 'req-dva3-0001' });
  assert.equal(r.status, 502);
  assert.equal(r.body.rizici_status, 200);
  assert.equal(iskoristeno('dva3@primjer.hr'), 0);
});

test('ponavljanje dijela "rizici" i "cijena" s istim ID-jem (jedan ponovni pokušaj) ne troši kvotu', async () => {
  mockFetch({});
  const ip = novaIp();
  const tijelo = { email: 'dva4@primjer.hr', oglas_tekst: 'Stan D4', request_id: 'req-dva4-0001' };
  const a = await korak({ ...tijelo, korak: 'procjena' }, { ip });
  const sa = { ...tijelo, procjena_id: a.body.procjena_id };
  assert.equal((await korak({ ...sa, korak: 'rizici' }, { ip })).status, 200);
  assert.equal((await korak({ ...sa, korak: 'rizici' }, { ip })).status, 200);
  assert.equal((await korak({ ...sa, korak: 'cijena' }, { ip })).status, 200);
  assert.equal((await korak({ ...sa, korak: 'cijena' }, { ip })).status, 200);
  assert.equal(iskoristeno('dva4@primjer.hr'), 1);
});

// ── Zaštita od zloupotrebe: ID analize izdaje poslužitelj, svaki korak najviše dvaput, jedinica se rezervira i vraća ──
test('rizici i cijena bez važećeg ID-ja analize su odbijeni, bez poziva prema Anthropicu i bez trošenja kvote', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  const t = { email: 'bezid@primjer.hr', oglas_tekst: 'Stan bez ID-ja' };
  for (const k of ['rizici', 'cijena']) {
    assert.equal((await korak({ ...t, korak: k })).status, 404, `${k} bez ID-ja`);
    assert.equal((await korak({ ...t, korak: k, procjena_id: 'a'.repeat(32) })).status, 404, `${k} s izmišljenim ID-jem`);
    assert.equal((await korak({ ...t, korak: k, procjena_id: '../../x' })).status, 404, `${k} s nevaljanim ID-jem`);
    assert.equal((await korak({ ...t, korak: k, procjena_id: 'a'.repeat(32), request_id: 'req-izmisljen-1' })).status, 404, `${k}: request_id nije ID analize`);
  }
  assert.equal(pozivi.length, 0);
  assert.equal(iskoristeno('bezid@primjer.hr'), 0);
});

test('isti ID: svaki korak najviše dvaput (poziv + jedan ponovni pokušaj), treći je odbijen bez poziva prema Anthropicu', async () => {
  mockFetch({});
  const ip = novaIp();
  const t = { email: 'dvaput@primjer.hr', oglas_tekst: 'Stan dvaput' };
  const a = await korak({ ...t, korak: 'procjena' }, { ip });
  const sa = { ...t, procjena_id: a.body.procjena_id };
  for (const k of ['rizici', 'cijena']) {
    assert.equal((await korak({ ...sa, korak: k }, { ip })).status, 200);
    assert.equal((await korak({ ...sa, korak: k }, { ip })).status, 200);
    const pozivi = bilježiPozive();
    const treci = await korak({ ...sa, korak: k }, { ip });
    assert.equal(treci.status, 409, `${k}: treći poziv`);
    assert.match(treci.body.error, /već iskorišten/);
    assert.equal(pozivi.rizici.length + pozivi.length, 0);
  }
  assert.equal(iskoristeno('dvaput@primjer.hr'), 1);
});

test('rezervacija: jedinica se troši već u koraku procjena, a limit se ne može zaobići paralelnim zahtjevima', async () => {
  mockFetch({});
  // 8 istodobnih pokretanja za isti email (svako s drugom IP adresom i drugim request_id): prolaze samo 3 besplatna
  const odgovori = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    korak({ email: 'utrka@primjer.hr', oglas_tekst: `Stan utrka ${i}`, request_id: `req-utrka-${i}0000`, korak: 'procjena' })));
  assert.equal(odgovori.filter((r) => r.status === 200).length, 3);
  assert.equal(odgovori.filter((r) => r.status === 403).length, 5);
  assert.equal(iskoristeno('utrka@primjer.hr'), 3);
});

test('rezervacija: sukob pri istodobnom upisu (ETag) se ponavlja, brojač ostaje točan', async () => {
  mockFetch({});
  blobsSukobi = 2; // prva dva uvjetna upisa simuliraju istodobnu izmjenu
  const a = await korak({ email: 'sukob@primjer.hr', oglas_tekst: 'Stan sukob', korak: 'procjena' });
  assert.equal(a.status, 200);
  assert.equal(iskoristeno('sukob@primjer.hr'), 1);
});

test('neuspjela analiza vraća jedinicu: procjena pada → vraćeno; cijena pada → vraćeno; ponovni pokušaj ponovno rezervira', async () => {
  mockFetch({});
  // 1) procjena pada (dvaput: poziv i interni ponovni pokušaj) → jedinica vraćena, ID nije ostao
  procjenaOdgovor = () => claudeStream('{"nevaljano', { prekini: true });
  const p = await korak({ email: 'vrati@primjer.hr', oglas_tekst: 'Stan vrati', korak: 'procjena' });
  assert.equal(p.status, 502);
  assert.equal(iskoristeno('vrati@primjer.hr'), 0);
  assert.equal(procjeneBlobs().length, 0, 'zapis analize obrisan');
  procjenaOdgovor = zadanaProcjena;
  // 2) cijena pada pa uspije iz ponovnog pokušaja
  const ip = novaIp();
  const t = { email: 'vrati@primjer.hr', oglas_tekst: 'Stan vrati' };
  const a = await korak({ ...t, korak: 'procjena' }, { ip });
  assert.equal(iskoristeno('vrati@primjer.hr'), 1);
  let poziva = 0;
  claudeOdgovor = () => (++poziva === 1 ? claudeStream(izvjestajJson(), { prekini: true }) : claudeStream(izvjestajJson()));
  const b1 = await korak({ ...t, korak: 'cijena', procjena_id: a.body.procjena_id }, { ip });
  assert.equal(b1.status, 502);
  assert.equal(iskoristeno('vrati@primjer.hr'), 0, 'jedinica vraćena nakon pada cijene');
  assert.equal(statistika().length, 0);
  const b2 = await korak({ ...t, korak: 'cijena', procjena_id: a.body.procjena_id }, { ip });
  assert.equal(b2.status, 200);
  assert.equal(iskoristeno('vrati@primjer.hr'), 1, 'ponovni pokušaj ponovno rezervira');
  assert.equal(statistika().length, 1);
});

test('neuspjela analiza vraća jedinicu i kad su limiti Standard mjeseca i paketa u igri', async () => {
  mockFetch({ 'std2@primjer.hr': [{ id: 'cus_S2', subs: [{ status: 'active', price: PRICE_STANDARD }] }] });
  const mjesec = new Date().toISOString().slice(0, 7);
  claudeOdgovor = () => claudeStream(izvjestajJson(), { prekini: true });
  const r = await analiza('std2@primjer.hr');
  assert.equal(r.status, 502);
  assert.equal(parseInt(blobs.get(`propiq-standard-quota/std2@primjer.hr:${mjesec}`) || '0', 10), 0);
});

// ── Rate limit po IP-u ──
test('rate limit: 11. pokretanje analize s iste IP adrese u satu je 429 s porukom na hrvatskom, bez poziva prema Anthropicu', async () => {
  // Pro korisnik: dnevni limit besplatnih analiza po IP-u ne smije utjecati na ovaj test satnog limita.
  mockFetch({ 'ratepro@primjer.hr': [{ id: 'cus_RL', subs: [{ status: 'active', price: PRICE_PRO }] }] });
  const ip = '203.0.113.7';
  for (let i = 0; i < 10; i++) {
    const r = await korak({ email: 'ratepro@primjer.hr', oglas_tekst: `Stan rl ${i}`, korak: 'procjena' }, { ip });
    assert.equal(r.status, 200, `pokretanje ${i + 1}`);
  }
  const pozivi = bilježiPozive();
  const r = await korak({ email: 'ratepro@primjer.hr', oglas_tekst: 'Stan rl 10', korak: 'procjena' }, { ip });
  assert.equal(r.status, 429);
  assert.match(r.body.error, /Previše zahtjeva.*Pokušaj ponovo za \d+ min/);
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  assert.equal(pozivi.length, 0);
  assert.equal(iskoristeno('ratepro@primjer.hr'), 0, 'odbijeno pokretanje ne rezervira jedinicu');
  // druga IP adresa nije pogođena
  assert.equal((await korak({ email: 'rl11@primjer.hr', oglas_tekst: 'Stan rl 11', korak: 'procjena' }, { ip: '203.0.113.8' })).status, 200);
});

test('rate limit: vrijedi za sve korake (rizici, cijena) i za nevaljane zahtjeve', async () => {
  mockFetch({});
  const ip = '203.0.113.9';
  const t = { email: 'rlk@primjer.hr', oglas_tekst: 'Stan rlk' };
  const a = await korak({ ...t, korak: 'procjena' }, { ip });
  // 60 zahtjeva po satu: jedan je potrošen procjenom, ostatak nevaljanim koracima
  for (let i = 0; i < 59; i++) assert.equal((await korak({ korak: 'nesto' }, { ip })).status, 400);
  for (const k of ['rizici', 'cijena']) {
    const r = await korak({ ...t, korak: k, procjena_id: a.body.procjena_id }, { ip });
    assert.equal(r.status, 429, `${k} nakon 60 zahtjeva`);
  }
  assert.equal((await korak({ korak: 'paket', session_id: 'cs_test_x' }, { ip })).status, 429);
});

test('rate limit: aktivacija paketa ima vlastiti limit po IP-u (10 na sat)', async () => {
  mockFetch({});
  const ip = '203.0.113.10';
  for (let i = 0; i < 10; i++) {
    assert.equal((await korak({ korak: 'paket', session_id: 'nevaljan' }, { ip })).status, 400);
  }
  const r = await korak({ korak: 'paket', session_id: 'nevaljan' }, { ip });
  assert.equal(r.status, 429);
  assert.match(r.body.error, /Previše zahtjeva/);
  // analiza s iste adrese nije blokirana limitom paketa
  assert.equal((await korak({ email: 'paketip@primjer.hr', oglas_tekst: 'Stan', korak: 'procjena' }, { ip })).status, 200);
});

test('rate limit: novi sat počinje s novim brojačem, a stari zapisi se brišu', async () => {
  mockFetch({ 'ratepro@primjer.hr': [{ id: 'cus_RL', subs: [{ status: 'active', price: PRICE_PRO }] }] });
  const ip = '203.0.113.11';
  const pravi = Date.now;
  const t0 = pravi();
  try {
    Date.now = () => t0;
    for (let i = 0; i < 10; i++) await korak({ email: 'ratepro@primjer.hr', oglas_tekst: `Stan sat ${i}`, korak: 'procjena' }, { ip });
    assert.equal((await korak({ email: 'ratepro@primjer.hr', oglas_tekst: 'Stan sat', korak: 'procjena' }, { ip })).status, 429);
    Date.now = () => t0 + 61 * 60 * 1000;
    assert.equal((await korak({ email: 'ratepro@primjer.hr', oglas_tekst: 'Stan sat', korak: 'procjena' }, { ip })).status, 200);
  } finally { Date.now = pravi; }
  const kljucevi = [...blobs.keys()].filter((k) => k.startsWith('propiq-ratelimit/'));
  assert.equal(kljucevi.filter((k) => k.includes(':start:')).length, 1, 'samo brojač trenutnog sata');
});

test('rate limit: brojač sadrži hash IP adrese, ne samu adresu', async () => {
  mockFetch({});
  await korak({ email: 'haship@primjer.hr', oglas_tekst: 'Stan', korak: 'procjena' }, { ip: '198.51.100.23' });
  const kljucevi = [...blobs.keys()].filter((k) => k.startsWith('propiq-ratelimit/'));
  assert.ok(kljucevi.length >= 2);
  assert.doesNotMatch(kljucevi.join(), /198\.51\.100\.23/);
  assert.match(kljucevi[0], /^propiq-ratelimit\/[0-9a-f]{64}:(start|koraci):\d+$/);
});

test('rate limit: ako se brojač ne može provjeriti, zahtjev se odbija (503), a Anthropic se ne zove', async () => {
  mockFetch({});
  blobsUpisPada = (store) => store === 'propiq-ratelimit';
  const pozivi = bilježiPozive();
  const r = await korak({ email: 'rl503@primjer.hr', oglas_tekst: 'Stan', korak: 'procjena' });
  assert.equal(r.status, 503);
  assert.equal(pozivi.length, 0);
});

test('rate limit: IP se čita iz zaglavlja Netlifya kad nema context.ip; X-Forwarded-For se ne koristi', async () => {
  mockFetch({});
  const poziv = (zaglavlja) => handler(new Request('http://localhost/.netlify/functions/analiza', {
    method: 'POST', headers: zaglavlja, body: JSON.stringify({ email: 'hdr@primjer.hr', oglas_tekst: 'Stan', korak: 'nesto' }),
  }));
  for (let i = 0; i < 60; i++) await poziv({ 'x-nf-client-connection-ip': '192.0.2.50', 'x-forwarded-for': `9.9.9.${i}` });
  assert.equal((await poziv({ 'x-nf-client-connection-ip': '192.0.2.50', 'x-forwarded-for': '1.2.3.4' })).status, 429);
  assert.equal((await poziv({ 'x-nf-client-connection-ip': '192.0.2.51' })).status, 400);
});

// ── CORS ──
const OPCIJE_ORIGIN = ['https://propiq-hr.netlify.app', 'https://deploy-preview-42--propiq-hr.netlify.app', 'http://localhost:8888'];

test('CORS: dopušteni origini dobivaju svoj Origin u Access-Control-Allow-Origin (ne *), i na preflightu', async () => {
  mockFetch({});
  for (const origin of OPCIJE_ORIGIN) {
    const r = await korak({ email: 'cors@primjer.hr', oglas_tekst: 'Stan cors', korak: 'procjena' }, { origin });
    assert.equal(r.status, 200, origin);
    assert.equal(r.headers.get('access-control-allow-origin'), origin);
    assert.equal(r.headers.get('vary'), 'Origin');
    const pre = await handler(new Request('http://localhost/.netlify/functions/analiza', { method: 'OPTIONS', headers: { Origin: origin } }), { ip: novaIp() });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), origin);
    assert.match(pre.headers.get('access-control-allow-methods'), /POST/);
  }
});

test('CORS: nepoznati origin je odbijen (403) bez Access-Control-Allow-Origin, bez poziva i bez trošenja kvote', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  const nepoznati = [
    'https://evil.example', 'http://propiq-hr.netlify.app', 'https://propiq-hr.netlify.app.evil.example',
    'https://deploy-preview-1--propiq-hr.netlify.app.evil.example', 'https://deploy-preview-x--propiq-hr.netlify.app',
    'https://evil-propiq-hr.netlify.app', 'http://localhost:3000', 'null',
  ];
  for (const origin of nepoznati) {
    const r = await korak({ email: 'cors2@primjer.hr', oglas_tekst: 'Stan cors', korak: 'procjena' }, { origin });
    assert.equal(r.status, 403, origin);
    assert.equal(r.headers.get('access-control-allow-origin'), null, origin);
    const pre = await handler(new Request('http://localhost/.netlify/functions/analiza', { method: 'OPTIONS', headers: { Origin: origin } }), { ip: novaIp() });
    assert.equal(pre.status, 403, `preflight ${origin}`);
    assert.equal(pre.headers.get('access-control-allow-origin'), null);
  }
  assert.equal(pozivi.length, 0);
  assert.equal(iskoristeno('cors2@primjer.hr'), 0);
});

test('CORS: zahtjev bez Origin zaglavlja (skripta) nema Access-Control-Allow-Origin, ali ga ograničava rate limit', async () => {
  mockFetch({});
  const r = await korak({ email: 'cors3@primjer.hr', oglas_tekst: 'Stan cors', korak: 'procjena' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), null);
});

test('korak bez context objekta (lokalni razvoj): IP je "nepoznat", ali zahtjevi rade', async () => {
  mockFetch({});
  const r = await korak({ email: 'bezctx@primjer.hr', oglas_tekst: 'Stan', korak: 'procjena' }, { bezContexta: true });
  assert.equal(r.status, 200);
});

// ── Oglas "Buzin": nema cijene stana, ima druge iznose u €, trostruko IZO staklo, novogradnja s PDV-om ──
const OGLAS_BUZIN = fs.readFileSync(new URL('./fixtures/oglas-buzin.txt', import.meta.url), 'utf8');

test('oglas Buzin (bez cijene stana): model citira 20.000 € garaže i "trostruko IZO staklo" — analiza prolazi iz prvog poziva, bez PDV-poreza', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  claudeOdgovor = () => claudeStream(izvjestajJson({
    cijena_eur: null, preporuka: 'oprez', ocjena: 2,
    sazetak: 'Uz stan se može dokupiti garažno mjesto za 20.000 € ili vanjsko za 10.000 €; cijena stana nije navedena.',
    prednosti: ['Trostruko IZO staklo i podno grijanje dizalicom topline.', 'Garažno mjesto 20.000 € dostupno uz stan.'],
  }));
  const r = await pozovi({ email: 'buzin@primjer.hr', oglas_tekst: OGLAS_BUZIN });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(pozivi.filter((p) => p.alat === 'izvjestaj').length, 1, 'bez ponovnog poziva modela');
  const { analiza } = r.body.rezultat;
  assert.equal(analiza.preporuka, null);
  assert.equal(analiza.ocjena, null);
  assert.ok(analiza.sazetak.includes('20.000 €'), 'iznos iz oglasa smije se citirati');
  assert.ok(analiza.prednosti.some((t) => /Trostruko IZO staklo/.test(t)));
  assert.equal(r.body.rezultat.bez_poreza_na_promet, true, 'PDV je uključen: porez na promet se ne plaća');
});

test('izmišljen iznos i tvrdnja o omjeru u tekstu ne ruše analizu: sažetak se slaže kodom, tvrdnja se izbacuje (bez 502)', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  claudeOdgovor = () => claudeStream(izvjestajJson({
    cijena_eur: null, preporuka: 'oprez', ocjena: 2,
    sazetak: 'Stan vrijedi 999.999 € i vrijedi trostruko više od susjednog.',
    prednosti: ['Cijena je trostruko veća od raspona.', 'Dizalo u zgradi.'],
  }));
  const r = await pozovi({ email: 'buzin2@primjer.hr', oglas_tekst: OGLAS_BUZIN });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(pozivi.filter((p) => p.alat === 'izvjestaj').length, 1);
  const { analiza } = r.body.rezultat;
  assert.ok(!analiza.sazetak.includes('999.999'));
  assert.deepEqual(analiza.prednosti, ['Dizalo u zgradi.']);
});

test('oglas bez izjave o PDV-u: bez_poreza_na_promet je false (kartica ostaje na 3 %)', async () => {
  mockFetch({});
  const r = await pozovi({ email: 'obican@primjer.hr', oglas_tekst: 'Stan u Splitu, 240.000 €.' });
  assert.equal(r.body.rezultat.bez_poreza_na_promet, false);
});

test('bez fer raspona (null) preporuka ostaje od modela, uz običnu validaciju', async () => {
  mockFetch({});
  procjenaOdgovor = () => claudeStream(procjenaJson({ fer_vrijednost: { min_eur: null, max_eur: null, pouzdanost: 'niska', obrazlozenje: 'Nepoznato mjesto.' } }));
  claudeOdgovor = () => claudeStream(izvjestajJson({ preporuka: 'pregovaraj', ocjena: 5 }));
  const r = await pozovi({ email: 'bezraspona@primjer.hr', oglas_tekst: 'Stan' });
  assert.equal(r.status, 200);
  assert.equal(r.body.rezultat.analiza.preporuka, 'pregovaraj');
  assert.equal(r.body.rezultat.analiza.fer_vrijednost.min_eur, null);
});

test('nevaljana procjena (poziv 1): jedan ponovni pokušaj; ako ne uspije, greška i limit se ne troši', async () => {
  mockFetch({});
  let poziva = 0;
  procjenaOdgovor = () => { poziva++; return claudeStream('{"fer_vrijednost": {"min_eur": 5'); };
  const pozivi = bilježiPozive();
  const r = await pozovi({ email: 'losaprocjena@primjer.hr', oglas_tekst: 'Stan' });
  assert.equal(poziva, 2);
  assert.ok(!pozivi.some((p) => p.alat === 'izvjestaj'), 'analiza se ne zove bez procjene');
  assert.match(r.body.greska, /ne broji u limit/);
  assert.equal(iskoristeno('losaprocjena@primjer.hr'), 0);
  poziva = 0;
  procjenaOdgovor = () => (++poziva === 1 ? claudeStream('smeće') : claudeStream(procjenaJson()));
  assert.equal((await pozovi({ email: 'losaprocjena@primjer.hr', oglas_tekst: 'Stan' })).status, 200);
});

test('vrijeme: ako prvi pokušaj poziva 2 potroši gotovo cijeli limit koraka B, ponovnog pokušaja nema — 504, bez brojanja', async () => {
  mockFetch({});
  const pravoSada = Date.now;
  let pomak = 0;
  Date.now = () => pravoSada() + pomak;
  try {
    claudeOdgovor = () => { pomak += 40000; return claudeStream(izvjestajJson({ sazetak: '' })); }; // 40 s od 55 s, i nevaljan
    const pozivi = bilježiPozive();
    const r = await pozovi({ email: 'sporo@primjer.hr', oglas_tekst: 'Stan', request_id: 'req-sporo-0001' });
    assert.deepEqual(pozivi.map((p) => p.alat), ['procjena', 'izvjestaj']);
    assert.equal(r.status, 504);
    assert.match(r.body.greska, /predugo.*ne broji u limit/);
    assert.equal(iskoristeno('sporo@primjer.hr'), 0);
    assert.equal(statistika().length, 0);
  } finally {
    Date.now = pravoSada;
  }
});

test('log bilježi trajanje oba poziva (svaki u svom koraku)', async () => {
  mockFetch({});
  const logovi = [];
  const staro = console.log;
  console.log = (...a) => logovi.push(a.join(' '));
  try { await pozovi({ email: 'log@primjer.hr', oglas_tekst: 'Stan' }); } finally { console.log = staro; }
  assert.ok(logovi.some((l) => /Trajanje poziva: procjena \d+ ms; izlazni tokeni: \d+\./.test(l)), logovi.join('|'));
  assert.ok(logovi.some((l) => /Trajanje poziva: cijena \d+ ms; izlazni tokeni: \d+\./.test(l)), logovi.join('|'));
  assert.ok(logovi.some((l) => /Trajanje poziva: rizici \d+ ms; izlazni tokeni: \d+\./.test(l)), logovi.join('|'));
});

// ── referentni tržišni podaci u pozivu 1: usklađeni medijan realiziranih cijena ──
const referencaPoruka = (poruke) => (poruke.match(/Referentni tržišni podaci[\s\S]*?\\n\\n/) || [''])[0];

test('poziv 1 dobiva usklađeni medijan realiziranih cijena s izvorima; cijena i dalje ne, poziv 2 ne dobiva blok', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  const r = await pozovi({
    email: 'ref1@primjer.hr', oglas_tekst: 'Stan, Središće. Cijena 250.000 €.',
    podaci: { cijena_eur: 250000, grad: 'Zagreb' },
  });
  assert.equal(r.status, 200);
  const ref = referencaPoruka(pozivi[0].poruke);
  assert.ok(ref.includes('REALIZIRANE cijene (transakcijske, ne tražene)'), ref);
  assert.ok(ref.includes('Grad Zagreb: medijan stvarno plaćenih cijena stanova/apartmana u 2025. iznosi 2917 €/m² (7616 prodaja'), ref);
  assert.ok(ref.includes('regija Zagreb, faktor 1,1353) na II. tromjesečje 2026. (privremeni podaci): 3312 €/m²'), ref);
  assert.ok(ref.includes('Ministarstvo prostornoga uređenja') && ref.includes('Državni zavod za statistiku'), ref);
  assert.ok(!/nekretnine\.hr/i.test(pozivi[0].poruke), 'nema podataka nekretnine.hr');
  assert.ok(!pozivi[0].poruke.includes('250000') && !pozivi[0].poruke.includes('250.000'), 'cijena oglasa nije u pozivu 1');
  assert.ok(!referencaPoruka(pozivi[1].poruke), 'poziv 2 ne dobiva referentni blok');
  assert.deepEqual(r.body.rezultat.referenca, {
    razina: 'grad', naziv: 'Zagreb', trazena: null,
    napomena_kvart: 'Procjena se temelji na medijanu cijelog grada. Podatke o cijenama po kvartovima nemamo, pa lokacija unutar grada nije uračunata.',
    realizirana: { godina: 2025, medijan_eur_m2: 2917, broj_prodaja: 7616, uskladeno_eur_m2: 3312, indeks_razdoblje: 'II. tromjesečje 2026.', privremeno: true },
  });
  const sustav = pozivi[0].sustav;
  assert.match(sustav, /REALIZIRANE cijene: medijan STVARNO PLAĆENIH cijena stanova\/apartmana/);
  assert.match(sustav, /svi stanovi svih starosti i stanja/);
  assert.match(sustav, /samo IZVLAČIŠ ČINJENICE[\s\S]*fiksnoj tablici računa korekcije i raspon/);
  assert.match(sustav, /NE procjenjuješ vrijednost ni postotke korekcija/);
  assert.match(sustav, /NE računaj zbroj|Ne računaj zbroj, €\/m², raspon ni ukupne iznose/);
  assert.doesNotMatch(sustav, /predloži KOREKCIJE|najviše 6 stavki|iskrena \(niska\/srednja\/visoka\)/);
  // Alat: model vraća činjenice, ne korekcije, pouzdanost ni min_eur/max_eur.
  const svojstva = pozivi[0].tijelo.tools[0].input_schema.properties;
  assert.ok('cinjenice' in svojstva && !('korekcije' in svojstva) && !('pouzdanost' in svojstva) && !('fer_vrijednost' in svojstva) && !('min_eur' in svojstva));
  // Raspon i obrazloženje računa kod iz medijana 3312 €/m² i korekcija.
  const fer = r.body.rezultat.analiza.fer_vrijednost;
  assert.equal(fer.izracun.polaziste_m2, 3312);
  assert.ok(fer.obrazlozenje.startsWith('Polazište: usklađeni medijan Zagreb 3.312 €/m².'), fer.obrazlozenje);
  assert.match(sustav, /za najam nemaš referentnih podataka/);
});

test('grad se prepoznaje iz teksta oglasa kad nije u formi; medijan se usklađuje regijom grada', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  const r = await pozovi({ email: 'ref2@primjer.hr', oglas_tekst: 'Prodaje se stan u Osijeku, 55 m². Cijena 90.000 €.' });
  const ref = referencaPoruka(pozivi[0].poruke);
  assert.ok(ref.includes('Grad Osijek: medijan stvarno plaćenih cijena stanova/apartmana u 2025. iznosi 1666 €/m² (670 prodaja'), ref);
  assert.ok(ref.includes('regija Ostalo, faktor 1,1334') && ref.includes('1888 €/m²'), ref);
  assert.equal(r.body.rezultat.referenca.realizirana.uskladeno_eur_m2, 1888);
});

test('bez reference (nepoznat grad, Pazin bez regije): poruka to kaže, referenca je null, pouzdanost i najam niski', async () => {
  for (const [email, tekst] of [['ref3@primjer.hr', 'Stan u Makarskoj, 50 m².'], ['ref4@primjer.hr', 'Stan u Pazinu, 50 m².']]) {
    mockFetch({});
    procjenaOdgovor = () => claudeStream(procjenaJson({ fer_vrijednost: { ...PROCJENA.fer_vrijednost, pouzdanost: 'visoka' } }));
    const pozivi = bilježiPozive();
    const r = await pozovi({ email, oglas_tekst: tekst });
    assert.ok(pozivi[0].poruke.includes('NEMA podataka za ovu lokaciju'), tekst);
    assert.equal(r.body.rezultat.referenca, null, tekst);
    assert.equal(r.body.rezultat.analiza.fer_vrijednost.pouzdanost, 'niska', tekst);
    assert.equal(r.body.rezultat.analiza.najam.pouzdanost, 'niska', tekst);
    assert.equal(r.body.rezultat.analiza.fer_vrijednost.bez_reference, true, 'bez medijana: jasno označeno');
    assert.ok(!('korekcije' in pozivi[0].tijelo.tools[0].input_schema.properties), 'bez medijana: raniji oblik alata');
  }
});

test('pouzdanost: grad bez podataka za kvart i bez podatka niska, samo mapirani k.o. srednja — model ne može zaobići; najam nikad viša', async () => {
  const slucaj = async (email, tijelo, pouzdanost) => {
    mockFetch({});
    procjenaOdgovor = (t) => claudeStream(t.tools[0].input_schema.required.includes('cinjenice')
      ? korekcijeJson({ pouzdanost })
      : procjenaJson({ fer_vrijednost: { ...PROCJENA.fer_vrijednost, pouzdanost } }));
    const a = (await pozovi({ email, ...tijelo })).body.rezultat.analiza;
    return [a.fer_vrijednost.pouzdanost, a.najam.pouzdanost];
  };
  assert.deepEqual(await slucaj('p1@primjer.hr', { oglas_tekst: 'Stan', podaci: { grad: 'Zagreb', kvart: 'Trnje' } }, 'visoka'), ['srednja', 'srednja']);
  assert.deepEqual(await slucaj('p2@primjer.hr', { oglas_tekst: 'Stan', podaci: { grad: 'Zagreb' } }, 'srednja'), ['niska', 'niska']);
  assert.deepEqual(await slucaj('p5@primjer.hr', { oglas_tekst: 'Stan', podaci: { grad: 'Zagreb', kvart: 'Utrine' } }, 'visoka'), ['niska', 'niska']);
  assert.deepEqual(await slucaj('p3@primjer.hr', { oglas_tekst: 'Stan', podaci: { grad: 'Zagreb' } }, 'niska'), ['niska', 'niska']);
  assert.deepEqual(await slucaj('p4@primjer.hr', { oglas_tekst: 'Stan', podaci: { grad: 'Makarska' } }, 'srednja'), ['niska', 'niska']);
});

test('prompt: poziv 1 i 2 dobivaju današnji datum i gotovu starost zgrade i renovacije iz koda', async () => {
  mockFetch({});
  const poruke = {};
  const prije = { p: procjenaOdgovor, a: claudeOdgovor };
  procjenaOdgovor = (t) => { poruke.procjena = t.messages[0].content; return zadanaProcjena(t); };
  claudeOdgovor = (t) => { poruke.analiza = t.messages[0].content; return claudeStream(izvjestajJson()); };
  try {
    const r = await pozovi({
      email: 'datum@primjer.hr', oglas_tekst: 'Stan u Splitu, renovirano 2015. godine.', request_id: 'req-datum-001',
      podaci: { cijena_eur: 240000, povrsina_m2: 72, grad: 'Split', godina_gradnje: 1980 },
    });
    assert.equal(r.status, 200);
    const godina = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zagreb', year: 'numeric' }).format(new Date()));
    for (const naziv of ['procjena', 'analiza']) {
      assert.match(poruke[naziv], new RegExp(`Današnji datum: ${godina}-\\d\\d-\\d\\d`), `${naziv}: datum`);
      assert.ok(poruke[naziv].includes(`Starost zgrade: ${godina - 1980} godina`), `${naziv}: starost`);
      assert.ok(poruke[naziv].includes(`Renovacija prema oglasu: 2015. (prije ${godina - 2015} godina)`), `${naziv}: renovacija`);
    }
  } finally {
    procjenaOdgovor = prije.p; claudeOdgovor = prije.a;
  }
});

const NAPOMENA_UTRINE = 'Procjena se temelji na medijanu cijelog grada. Za kvart Utrine nemamo podatke o cijenama, pa lokacija unutar grada nije uračunata.';
// ── kvart iz podataka: medijan k.o. umjesto gradskog; korekcija lokacije se odbacuje ──
const GODINA = new Date().getFullYear(); // starost obnove ovisi o tekućoj godini
test('Središće s tipfelerom: polazište je medijan k.o. Zaprudski Otok; model ne može dodati korekciju lokacije ni vlastite postotke', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  const citatObnove = `renoviran ${GODINA - 2}`;
  procjenaOdgovor = () => claudeStream(korekcijeJson({
    cinjenice: cinjenice({ stanje: { vrijednost: 'renovirano', citat: citatObnove } }),
    // model mimo sheme šalje postotke, lokaciju i pouzdanost: sve se ignorira
    korekcije: [{ razlog: 'Središće', postotak: 5, izvor: 'Središće' }, { razlog: 'dobra mikrolokacija', postotak: 4, izvor: 'Središće' }],
    pouzdanost: 'visoka', povrsina_m2: 130.45,
  }));
  const r = await pozovi({
    email: 'ko1@primjer.hr', oglas_tekst: `Stan, Središće, ${citatObnove}., bez parkinga.`, podaci: { grad: 'Zagreb', kvart: 'sredušće', povrsina_m2: 130.45 },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ref = referencaPoruka(pozivi[0].poruke);
  assert.ok(ref.includes('katastarska općina Zaprudski Otok (Grad Zagreb)') && ref.includes('3345 €/m²'), ref);
  assert.match(pozivi[0].sustav, /lokacija je već u polazišnom medijanu/);
  assert.doesNotMatch(pozivi[0].sustav, /kvart i mikrolokaciju \(medijan cijelog grada/);
  const fer = r.body.rezultat.analiza.fer_vrijednost;
  assert.equal(fer.izracun.polaziste_m2, 3345);
  assert.deepEqual(fer.izracun.korekcije, [{ razlog: `obnova ${GODINA - 2}.`, postotak: 5 }, { razlog: 'površina 130,45 m²', postotak: -4 }]);
  assert.ok(fer.obrazlozenje.startsWith('Polazište: medijan k.o. Zaprudski Otok (usklađen DZS indeksom) 3.345 €/m².'), fer.obrazlozenje);
  assert.match(fer.obrazlozenje, /Korekcije \(pravila PropIQ-a\): /);
  assert.equal(fer.pouzdanost, 'srednja');
  assert.equal(r.body.rezultat.referenca.ko, 'Zaprudski Otok');
});

test('nepoznat kvart (Zagreb): gradski medijan, bez korekcije kvarta, pouzdanost niska, obrazloženje nosi napomenu', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  procjenaOdgovor = () => claudeStream(korekcijeJson({
    cinjenice: cinjenice({ stanje: { vrijednost: 'renovirano', citat: 'potpuno renovirano' } }),
    korekcije: [{ razlog: 'kvart', postotak: 3, izvor: 'Utrine' }, { razlog: 'Utrine', postotak: 3, izvor: 'Utrine' }],
    pouzdanost: 'visoka', povrsina_m2: 72,
  }));
  const r = await pozovi({ email: 'ko2@primjer.hr', oglas_tekst: 'Stan, Utrine, potpuno renovirano.', podaci: { grad: 'Zagreb', kvart: 'Utrine', povrsina_m2: 72 } });
  assert.equal(r.status, 200);
  assert.doesNotMatch(pozivi[0].sustav, /kvart i mikrolokaciju \(medijan cijelog grada/);
  const fer = r.body.rezultat.analiza.fer_vrijednost;
  assert.equal(fer.izracun.polaziste_m2, 3312);
  assert.deepEqual(fer.izracun.korekcije, [{ razlog: 'obnova (godina nije navedena)', postotak: 2 }], 'obnova bez godine: konzervativnih +2 %, nikad korekcija kvarta');
  assert.equal(fer.pouzdanost, 'niska');
  assert.equal(fer.izracun.sirina_posto, 10);
  assert.ok(fer.obrazlozenje.includes(NAPOMENA_UTRINE), fer.obrazlozenje);
  assert.equal(r.body.rezultat.referenca.napomena_kvart, NAPOMENA_UTRINE);
});

// ── Zadar / Relja: grad bez podataka po kvartovima ──
const NAPOMENA_RELJA = 'Procjena se temelji na medijanu cijelog grada. Za kvart Relja nemamo podatke o cijenama, pa lokacija unutar grada nije uračunata.';
test('Zadar, Relja: nula korekcija lokacije, pouzdanost niska (±10 %), napomena u izvještaju; lift i kat iz oglasa čita kod, ne model', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  // model tvrdi suprotno od oglasa ("lift da"), ali jednoznačan podatak u tekstu ima prednost pred modelom
  procjenaOdgovor = () => claudeStream(korekcijeJson({
    cinjenice: cinjenice({ lift: { vrijednost: 'da', citat: 'bez lifta' }, kat: { vrijednost: 1, citat: '4. kat' } }),
    pouzdanost: 'visoka', povrsina_m2: 64,
  }));
  const r = await pozovi({ email: 'zadar@primjer.hr', oglas_tekst: 'Stan, Relja, Zadar, 64 m², izgrađena 1963., 4. kat, bez lifta.', podaci: { grad: 'Zadar', kvart: 'Relja', povrsina_m2: 64 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(pozivi[0].sustav, /lokacija je već u polazišnom medijanu/);
  const fer = r.body.rezultat.analiza.fer_vrijednost;
  assert.equal(fer.izracun.polaziste_m2, 3117);
  assert.deepEqual(fer.izracun.korekcije, [{ razlog: 'bez lifta, 4. kat', postotak: -6 }], 'starost 1963. se ne kažnjava; lokacije nema u tablici');
  assert.equal(fer.pouzdanost, 'niska');
  assert.equal(fer.izracun.sirina_posto, 10);
  assert.ok(fer.obrazlozenje.includes(NAPOMENA_RELJA), fer.obrazlozenje);
  assert.equal(r.body.rezultat.referenca.napomena_kvart, NAPOMENA_RELJA);
  assert.equal(r.body.rezultat.analiza.najam.pouzdanost, 'niska');
});

// ── Zadar / Relja: izmišljena svojstva stana (lift, renovacija, vlasništvo parkinga) ──
const OGLAS_RELJA = 'Stan u Zadru, Relja, 64 m², izgrađen 1963., 2. kat. Potpuno namješten i odmah useljiv. Javni parking u blizini.';
test('Zadar, Relja: činjenice bez citata u oglasu odbacuju se; "namješten i useljiv" nije renovirano, javni parking nije vlastiti', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  procjenaOdgovor = () => claudeStream(korekcijeJson({
    cinjenice: cinjenice({
      lift: { vrijednost: 'ne', citat: 'stara zgrada bez lifta' },
      stanje: { vrijednost: 'renovirano', citat: 'potpuno namješten i odmah useljiv' },
      parking: { vrijednost: 'vlastito', citat: 'Javni parking u blizini' },
    }),
    povrsina_m2: 64,
  }));
  const r = await pozovi({ email: 'relja2@primjer.hr', oglas_tekst: OGLAS_RELJA, podaci: { grad: 'Zadar', kvart: 'Relja', povrsina_m2: 64 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const fer = r.body.rezultat.analiza.fer_vrijednost;
  assert.deepEqual(fer.izracun.korekcije, [], 'lift: citata nema u oglasu; stanje je useljivo (0 %); parking je javni (0 %); 1963. i 64 m² su 0 %');
  assert.ok(!/lift|renovir|vlasništv/i.test(fer.obrazlozenje), fer.obrazlozenje);
  // alat traži citat uz svaku činjenicu, a prompt zabranjuje činjenicu za nenavedeno svojstvo
  const cinj = pozivi[0].tijelo.tools[0].input_schema.properties.cinjenice;
  assert.ok(cinj.required.includes('lift') && cinj.properties.lift.required.includes('citat'));
  assert.match(pozivi[0].sustav, /Činjenicu navedi SAMO ako je IZRIČITO navedena u tekstu oglasa ili u poljima forme/);
  assert.match(pozivi[0].sustav, /lift, parking, renovacija\/obnova, energetski razred, pogled\.\.\.\), je "nepoznato"/);
  assert.match(pozivi[0].sustav, /Stanje: namješten, opremljen, useljiv ili "odmah useljiv" je "useljivo", NIKAD "renovirano"/);
});

// ── isti oglas 3× = isti raspon (cijeli put kroz poslužitelj) ──
const OGLAS_RELJA_58 = 'Stan u Zadru, Relja, 58 m², izgrađen 1985., bez lifta, javno parkiralište u blizini, PVC stolarija 2019.';
test('isti oglas 3× daje isti raspon i iste korekcije, što god model izvukao ili pogriješio', async () => {
  const odgovori = [
    cinjenice({ lift: { vrijednost: 'ne', citat: 'bez lifta' }, parking: { vrijednost: 'javno', citat: 'javno parkiralište u blizini' }, stanje: { vrijednost: 'djelomicno', citat: 'PVC stolarija 2019' } }),
    cinjenice({ stanje: { vrijednost: 'djelomicno', citat: 'pvc stolarija 2019.' } }),
    cinjenice({ lift: { vrijednost: 'da', citat: 'bez lifta' }, parking: { vrijednost: 'vlastito', citat: 'javno parkiralište u blizini' }, stanje: { vrijednost: 'renovirano', citat: 'PVC stolarija 2019' }, pogled_na_more: { vrijednost: 'da', citat: '' } }),
  ];
  const rezultati = [];
  for (const [i, c] of odgovori.entries()) {
    mockFetch({});
    procjenaOdgovor = () => claudeStream(korekcijeJson({ cinjenice: c, povrsina_m2: 58, pouzdanost: ['visoka', 'srednja', 'niska'][i] }));
    const r = await pozovi({ email: `isti${i}@primjer.hr`, oglas_tekst: OGLAS_RELJA_58, podaci: { grad: 'Zadar', kvart: 'Relja' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    rezultati.push(r.body.rezultat.analiza.fer_vrijednost);
  }
  assert.deepEqual(rezultati.map((f) => [f.min_eur, f.max_eur]), [[165000, 200000], [165000, 200000], [165000, 200000]]);
  assert.deepEqual(rezultati[1].izracun.korekcije, rezultati[0].izracun.korekcije);
  assert.deepEqual(rezultati[2].izracun.korekcije, rezultati[0].izracun.korekcije);
  assert.deepEqual(rezultati[0].izracun.korekcije, [{ razlog: 'bez lifta', postotak: -2 }, { razlog: 'djelomična obnova', postotak: 2 }]);
  assert.deepEqual(rezultati.map((f) => f.obrazlozenje), [rezultati[0].obrazlozenje, rezultati[0].obrazlozenje, rezultati[0].obrazlozenje]);
  assert.ok(rezultati.every((f) => f.pouzdanost === 'niska' && f.izracun.sirina_posto === 10), 'grad bez kvarta: pouzdanost niska, što god model vratio');
});

test('poziv 2: nepoznat podatak samo kao nepoznanica i pitanje prodavatelju, nikad kao činjenica', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  const r = await pozovi({ email: 'relja3@primjer.hr', oglas_tekst: OGLAS_RELJA, podaci: { grad: 'Zadar', kvart: 'Relja', povrsina_m2: 64 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sustav = pozivi.find((p) => p.alat === 'izvjestaj').sustav;
  assert.match(sustav, /Nepoznat podatak \(lift, parking i vlasništvo parkinga, renovacija[^)]*\)[^.]*SAMO kao nepoznanicu \("oglas ne navodi lift"\), NIKAD kao činjenicu \("nema lift"/);
  assert.match(sustav, /pitanje prodavatelju/);
  assert.match(sustav, /Javni parking u blizini ne znači da stan nema svoje mjesto/);
  assert.match(sustav, /ako oglas ne navodi da nešto NE postoji, to se ne smije tvrditi/);
  assert.match(sustav, /Dopušteno: "Oglas ne spominje vlastito parkirno mjesto"/);
});

test('poziv 2: bez podataka za kvart zabranjuje tvrdnje o kvartu (samo činjenice iz oglasa); s mapiranim k.o. toga nema', async () => {
  const sustavPoziva2 = async (email, podaci) => {
    mockFetch({});
    const pozivi = bilježiPozive();
    const r = await pozovi({ email, oglas_tekst: 'Stan, 3 min do plaže.', podaci });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return pozivi[1].sustav;
  };
  const bez = await sustavPoziva2('zadar2@primjer.hr', { grad: 'Zadar', kvart: 'Relja' });
  assert.match(bez, /za kvart "Relja" NEMAMO podataka o cijenama/);
  assert.match(bez, /NE smiješ tvrditi ništa o kvaliteti, ugledu ni potražnji u tom kvartu, ni o razini ili kretanju cijena/);
  assert.match(bez, /SAMO činjenice koje stoje u oglasu \(npr\. "3 min do plaže"/);
  const s = await sustavPoziva2('zagreb2@primjer.hr', { grad: 'Zagreb', kvart: 'Središće' });
  assert.doesNotMatch(s, /NEMAMO podataka o cijenama/);
});

// ── sažetak: gotovi brojevi od koda, validacija krivih brojki ──
test('poziv 2 dobiva gotove brojeve sažetka (cijena iz forme); sažetak s izmišljenim postotkom se popravlja kodom, bez drugog poziva', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  let n2 = 0;
  claudeOdgovor = (t) => {
    if (t.tool_choice.name === 'izvjestaj_rizici') return claudeStream(izvjestajJson());
    n2++;
    return claudeStream(izvjestajJson({ cijena_eur: 400000, preporuka: 'oprez', ocjena: 2,
      sazetak: n2 === 1 ? 'Cijena je 3 % iznad raspona.' : 'Cijena je iznad raspona; vidi izračun.' }));
  };
  const r = await pozovi({ email: 'saz1@primjer.hr', oglas_tekst: 'Stan, Zagreb.', podaci: { cijena_eur: 400000, grad: 'Zagreb', povrsina_m2: 72 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const analize = pozivi.filter((p) => p.alat === 'izvjestaj');
  assert.equal(analize.length, 1, 'sažetak koji ne prolazi provjeru brojki složi kod; drugi poziv bi mogao premašiti 30 s');
  const fer = r.body.rezultat.analiza.fer_vrijednost;
  const iznad = 400000 - fer.max_eur;
  const ocekivano = `${String(iznad).replace(/\B(?=(\d{3})+(?!\d))/g, '.')} € (${(Math.round(iznad / fer.max_eur * 1000) / 10).toString().replace('.', ',')} % iznad gornje granice raspona)`;
  for (const p of analize) assert.ok(p.poruke.includes(ocekivano), `${ocekivano} u: ${p.poruke}`);
  assert.match(analize[0].sustav, /Gotovi brojevi za sažetak/);
  assert.match(analize[0].sustav, /"HOA" → "pričuva"/, 'pojmovnik u promptu poziva 2');
  assert.match(analize[0].sustav, /zabranjeno je pisati "dvostruko", "triput"/);
  assert.match(analize[0].sustav, /NIKAD vrijednost: ne nazivaj je "realnom"/);
  assert.match(analize[0].poruke, /Omjer tražene cijene i sredine fer raspona: \d,\d puta više od sredine raspona/);
  const procjene = pozivi.filter((p) => p.alat === 'procjena');
  assert.ok(procjene.length > 0 && procjene.every((p) => /"HOA" → "pričuva"/.test(p.sustav)), 'pojmovnik u promptu poziva 1');
  // prvu rečenicu slaže kod (cijena, raspon, razlika, %, omjer), model dodaje jednu rečenicu obrazloženja
  assert.equal(r.body.rezultat.analiza.sazetak, `Tražena cijena od 400.000 € nalazi se ${ocekivano.split(' (')[0]} (${ocekivano.match(/\(([\d,]+ %)/)[1]}) iznad gornje granice fer raspona od ${String(fer.min_eur).replace(/\B(?=(\d{3})+(?!\d))/g, '.')} do ${String(fer.max_eur).replace(/\B(?=(\d{3})+(?!\d))/g, '.')} €, što je ${(Math.round(400000 / ((fer.min_eur + fer.max_eur) / 2) * 10) / 10).toFixed(1).replace('.', ',')} puta više od sredine raspona.`);
});

test('cijena samo u tekstu oglasa: poziv 2 ne dobiva brojke razlike i traži opisni sažetak', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  const r = await pozovi({ email: 'saz2@primjer.hr', oglas_tekst: 'Stan, Split, 72 m², 240.000 €.' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const poruka = pozivi.find((p) => p.alat === 'izvjestaj').poruke;
  assert.match(poruka, /Razlika cijene i raspona nije izračunata/);
});

// ── Paket: 12 € jednokratno, 5 analiza, 90 dana od kupnje ──
const PRICE_PAKET = 'price_1UONNHLx6rQfmJyZv7s1iuSn';
const DAN_MS = 24 * 60 * 60 * 1000;
const sesijaPaketa = (id, { email = 'kupac@primjer.hr', placeno = true, dana = 0, price = PRICE_PAKET, mode = 'payment', kolicina = 1 } = {}) => ({
  [id]: {
    id, mode, payment_status: placeno ? 'paid' : 'unpaid', created: Math.floor((Date.now() - dana * DAN_MS) / 1000),
    customer_details: { email }, line_items: { data: [{ price: { id: price }, quantity: kolicina }] },
  },
});
const SID1 = 'cs_live_paketPrvi1234567890';
const SID2 = 'cs_live_paketDrugi123456789';
const aktiviraj = (session_id) => korak({ korak: 'paket', session_id });
const krediti = () => [...blobs.entries()].filter(([k]) => k.startsWith('propiq-paketi/')).map(([k, v]) => ({ k, ...JSON.parse(v) }));
const trosiPaket = async (email, n) => { for (let i = 0; i < n; i++) assert.equal((await analiza(email)).status, 200); };
const iskoristiFree = (email) => blobs.set(`propiq-free-quota/${email}`, '3');

test('paket: plaćena sesija daje 5 analiza koje vrijede 90 dana od kupnje', async () => {
  mockFetch({}, { sesije: sesijaPaketa(SID1) });
  const r = await aktiviraj(SID1);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.preostalo, 5);
  assert.equal(r.body.email, 'kupac@primjer.hr');
  const [kredit] = krediti();
  assert.equal(kredit.preostalo, 5);
  assert.equal(kredit.istek - kredit.kupljeno, 90 * DAN_MS);
  assert.ok(!kredit.k.includes('kupac@primjer.hr'), 'ključ nosi hash, ne email');
  iskoristiFree('kupac@primjer.hr'); // free više nije dostupan, pa se vidi da analize idu iz paketa
  await trosiPaket('kupac@primjer.hr', 5);
  assert.equal(krediti()[0].preostalo, 0);
  const sesta = await analiza('kupac@primjer.hr');
  assert.equal(sesta.status, 403);
  assert.match(sesta.body.error, /paket je istekao ili su sve analize iz njega iskorištene/i);
  assert.match(sesta.body.error, /#cijene/, 'poruka nudi planove');
});

test('paket: troši se prije Free-a, a Free ostaje netaknut', async () => {
  mockFetch({}, { sesije: sesijaPaketa(SID1) });
  await aktiviraj(SID1);
  await trosiPaket('kupac@primjer.hr', 5);
  assert.equal(blobs.get('propiq-free-quota/kupac@primjer.hr') ?? null, null);
  assert.equal((await koliko('kupac@primjer.hr')).ok, 3, 'nakon paketa slijedi Free (3 ukupno)');
});

test('paket: isti session_id može se iskoristiti samo jednom (ni nakon potrošnje)', async () => {
  mockFetch({}, { sesije: sesijaPaketa(SID1) });
  assert.equal((await aktiviraj(SID1)).status, 200);
  assert.equal((await aktiviraj(SID1)).status, 409);
  assert.equal(krediti().length, 1);
  assert.equal(krediti()[0].preostalo, 5);
  await trosiPaket('kupac@primjer.hr', 2);
  const opet = await aktiviraj(SID1);
  assert.equal(opet.status, 409);
  assert.match(opet.body.error, /već aktiviran/);
  assert.equal(krediti()[0].preostalo, 3, 'ponovna aktivacija ne vraća potrošene analize');
});

test('paket: neplaćena sesija se odbija, kredit se ne zapisuje', async () => {
  mockFetch({}, { sesije: sesijaPaketa(SID1, { placeno: false }) });
  const r = await aktiviraj(SID1);
  assert.equal(r.status, 402);
  assert.equal(krediti().length, 0);
});

test('paket: sesija za drugi proizvod, pretplata ili nepoznata sesija se odbija', async () => {
  mockFetch({}, { sesije: { ...sesijaPaketa(SID1, { price: PRICE_STANDARD }), ...sesijaPaketa(SID2, { mode: 'subscription' }) } });
  assert.equal((await aktiviraj(SID1)).status, 400, 'cijena nije Paket');
  assert.equal((await aktiviraj(SID2)).status, 400, 'mode nije payment');
  assert.equal((await aktiviraj('cs_live_nepoznata1234567')).status, 404);
  assert.equal((await aktiviraj('nije-sesija')).status, 400);
  assert.equal(krediti().length, 0);
});

test('paket: sesija starija od 90 dana se ne aktivira', async () => {
  mockFetch({}, { sesije: sesijaPaketa(SID1, { dana: 91 }) });
  const r = await aktiviraj(SID1);
  assert.equal(r.status, 410);
  assert.equal(krediti().length, 0);
});

test('paket: istek 90 dana od kupnje — nakon isteka kredit se ne troši, poruka nudi planove', async () => {
  mockFetch({}, { sesije: sesijaPaketa(SID1, { dana: 30 }) });
  await aktiviraj(SID1);
  iskoristiFree('kupac@primjer.hr');
  const pravi = Date.now;
  try {
    Date.now = () => pravi() + 59 * DAN_MS; // 89. dan od kupnje: još vrijedi
    assert.equal((await analiza('kupac@primjer.hr')).status, 200);
    Date.now = () => pravi() + 61 * DAN_MS; // 91. dan od kupnje: istekao
    const r = await analiza('kupac@primjer.hr');
    assert.equal(r.status, 403);
    assert.match(r.body.error, /paket je istekao/i);
  } finally {
    Date.now = pravi;
  }
  assert.equal(krediti()[0].preostalo, 4, 'istekle analize se ne troše');
});

test('paket: dva paketa, svaki ima svoj istek; troši se onaj koji prvi istječe', async () => {
  mockFetch({}, { sesije: { ...sesijaPaketa(SID2), ...sesijaPaketa(SID1, { dana: 60 }) } });
  await aktiviraj(SID2); // noviji paket aktiviran prvi — redoslijed aktivacije ne smije biti bitan
  await aktiviraj(SID1); // stariji paket (istječe za 30 dana)
  iskoristiFree('kupac@primjer.hr');
  const stanje = () => Object.fromEntries(krediti().map((k) => [k.k.split(':')[1], k.preostalo]));
  await trosiPaket('kupac@primjer.hr', 5);
  assert.deepEqual(stanje(), { [SID1]: 0, [SID2]: 5 }, 'prvo se troši paket koji prvi istječe');
  await trosiPaket('kupac@primjer.hr', 5);
  assert.deepEqual(stanje(), { [SID1]: 0, [SID2]: 0 });
  assert.equal((await analiza('kupac@primjer.hr')).status, 403);
  // kad stariji istekne, a noviji ima kredita
  blobs.clear();
  await aktiviraj(SID2); await aktiviraj(SID1); iskoristiFree('kupac@primjer.hr');
  const pravi = Date.now;
  try {
    Date.now = () => pravi() + 35 * DAN_MS; // stariji (60 dana star) je istekao, noviji vrijedi još 55 dana
    await trosiPaket('kupac@primjer.hr', 5);
  } finally { Date.now = pravi; }
  assert.deepEqual(stanje(), { [SID1]: 5, [SID2]: 0 });
});

test('paket: redoslijed — Pro prije svega, Standard (10/mj) pa paket, pa Free', async () => {
  const kupci = {
    'pro@primjer.hr': [{ id: 'cus_P', subs: [{ status: 'active', price: PRICE_PRO }] }],
    'std@primjer.hr': [{ id: 'cus_S', subs: [{ status: 'active', price: PRICE_STANDARD }] }],
  };
  mockFetch(kupci, { sesije: { ...sesijaPaketa(SID1, { email: 'pro@primjer.hr' }), ...sesijaPaketa(SID2, { email: 'std@primjer.hr' }) } });
  await aktiviraj(SID1); await aktiviraj(SID2);
  assert.equal((await koliko('pro@primjer.hr', 8)).ok, 8);
  assert.equal(krediti().find((k) => k.k.endsWith(SID1)).preostalo, 5, 'Pro ne troši paket');
  const std = await koliko('std@primjer.hr', 20);
  assert.equal(std.ok, 15, '10 iz Standarda + 5 iz paketa');
  assert.equal(blobs.get('propiq-standard-quota/std@primjer.hr:' + new Date().toISOString().slice(0, 7)), '10');
  assert.equal(krediti().find((k) => k.k.endsWith(SID2)).preostalo, 0);
  assert.equal(std.zadnji.status, 403);
  assert.match(std.zadnji.body.error, /10 analiza/, 'Standard pretplatnik ne pada na Free');
  assert.equal(blobs.get('propiq-free-quota/std@primjer.hr') ?? null, null);
});

test('paket: ponovljeni korak cijena (isti ID analize) ne troši analizu dvaput; request_id nije ID analize', async () => {
  mockFetch({}, { sesije: sesijaPaketa(SID1) });
  await aktiviraj(SID1);
  iskoristiFree('kupac@primjer.hr');
  const ip = novaIp();
  const t = { email: 'kupac@primjer.hr', oglas_tekst: 'Stan paket', request_id: 'req-paket-1111' };
  const a = await korak({ ...t, korak: 'procjena' }, { ip });
  assert.equal(krediti()[0].preostalo, 4, 'kredit se rezervira u koraku procjena');
  assert.equal((await korak({ ...t, korak: 'cijena', procjena_id: a.body.procjena_id }, { ip })).status, 200);
  assert.equal((await korak({ ...t, korak: 'cijena', procjena_id: a.body.procjena_id }, { ip })).status, 200);
  assert.equal(krediti()[0].preostalo, 4);
  assert.equal(await zahtjev('kupac@primjer.hr', 'req-paket-1111'), 200, 'isti request_id u novoj analizi troši novi kredit');
  assert.equal(krediti()[0].preostalo, 3);
});

test('paket: neuspjeli korak B ne troši analizu iz paketa', async () => {
  mockFetch({}, { sesije: sesijaPaketa(SID1) });
  await aktiviraj(SID1);
  iskoristiFree('kupac@primjer.hr');
  claudeOdgovor = () => claudeStream(izvjestajJson(), { prekini: true });
  const r = await analiza('kupac@primjer.hr');
  assert.equal(r.status, 502);
  assert.equal(krediti()[0].preostalo, 5);
});

test('paket: kredit vrijedi za email s plaćanja (bez obzira na velika/mala slova), ne za tuđi', async () => {
  mockFetch({}, { sesije: sesijaPaketa(SID1, { email: 'Kupac@Primjer.HR' }) });
  await aktiviraj(SID1);
  iskoristiFree('kupac@primjer.hr'); iskoristiFree('drugi@primjer.hr');
  assert.equal((await analiza('  KUPAC@primjer.hr ')).status, 200);
  assert.equal((await analiza('drugi@primjer.hr')).status, 403);
});

test('paket: ?plan=paket i session_id u zahtjevu za analizu sami ne daju kredit', async () => {
  mockFetch({}, { sesije: sesijaPaketa(SID1) });
  const r = await koliko('lukav@primjer.hr', 12, { plan: 'paket', session_id: SID1 });
  assert.equal(r.ok, 3);
  assert.equal(krediti().length, 0);
});

test('cjenik: novi i stari Price ID-jevi pretplata vrijede', async () => {
  const kupci = {
    'novi@primjer.hr': [{ id: 'cus_N', subs: [{ status: 'active', price: 'price_1UONK9Lx6rQfmJyZGArrzyS3' }] }],
    'novipro@primjer.hr': [{ id: 'cus_NP', subs: [{ status: 'active', price: 'price_1UONKuLx6rQfmJyZuNHrB4Fa' }] }],
    'paketkaopretplata@primjer.hr': [{ id: 'cus_X', subs: [{ status: 'active', price: PRICE_PAKET }] }],
  };
  mockFetch(kupci);
  assert.equal((await koliko('novi@primjer.hr')).ok, 10, 'novi Standard');
  assert.equal((await koliko('novipro@primjer.hr', 13)).ok, 13, 'novi Pro');
  assert.equal((await koliko('paketkaopretplata@primjer.hr')).ok, 3, 'Paket nije pretplata');
});


// ── Free limit: normalizacija e-maila, jednokratne adrese, dnevni limit po IP-u ──
test('free limit: Gmail varijante iste adrese dijele jedan brojač (točke, +alias, googlemail)', async () => {
  mockFetch({});
  const r1 = await koliko('Jedan.Dva+a@gmail.com', 2);
  assert.equal(r1.ok, 2);
  assert.equal((await analiza('jedandva+b@googlemail.com')).status, 200);
  const r = await analiza('j.e.d.a.n.d.v.a@gmail.com');
  assert.equal(r.status, 403, '4. analiza preko varijante iste adrese');
  assert.equal(blobs.get('propiq-free-quota/jedandva@gmail.com'), '3');
});

test('free limit: ostale domene — +alias se svodi, točke ne', async () => {
  mockFetch({});
  await koliko('ana.k+1@primjer.hr', 3);
  assert.equal((await analiza('ana.k+2@primjer.hr')).status, 403);
  assert.equal((await analiza('anak@primjer.hr')).status, 200, 'točka u lokalnom dijelu je druga adresa izvan Gmaila');
});

test('free limit: jednokratne domene su odbijene porukom na hrvatskom, bez poziva prema Anthropicu', async () => {
  mockFetch({});
  const pozivi = bilježiPozive();
  const r = await analiza('netko@mailinator.com');
  assert.equal(r.status, 400);
  assert.match(r.body.greska, /Jednokratne e-mail adrese/);
  assert.equal(pozivi.filter((u) => String(u).includes('anthropic')).length, 0);
});

test('free limit: CONTEXT=dev preskače svođenje aliasa, produkcija i deploy preview nemaju iznimku', async () => {
  const staro = process.env.CONTEXT;
  try {
    mockFetch({});
    process.env.CONTEXT = 'dev';
    assert.equal((await koliko('dev+propiq1@gmail.com', 3)).ok, 3);
    assert.equal((await analiza('dev+propiq2@gmail.com')).status, 200, 'u devu je +propiq2 nova adresa');
    for (const ctx of ['production', 'deploy-preview']) {
      process.env.CONTEXT = ctx;
      blobs.clear();
      await koliko(`prod.${ctx}+a@gmail.com`, 3);
      assert.equal((await analiza(`prod${ctx}+b@gmail.com`)).status, 403, ctx);
    }
  } finally {
    if (staro === undefined) delete process.env.CONTEXT; else process.env.CONTEXT = staro;
  }
});

test('free limit: dnevni limit po IP-u (5 besplatnih), jedinica se vraća, plaćeni korisnik nije pogođen', async () => {
  mockFetch({ 'platio@primjer.hr': [{ id: 'cus_D', subs: [{ status: 'active', price: PRICE_PRO }] }] });
  const ip = '203.0.113.50';
  const pokreni = (email, i) => korak({ email, oglas_tekst: `Stan dan ${i}`, korak: 'procjena' }, { ip });
  for (let i = 0; i < 5; i++) assert.equal((await pokreni(`dan${i}@primjer.hr`, i)).status, 200, `besplatna ${i + 1}`);
  const r = await pokreni('dan5@primjer.hr', 5);
  assert.equal(r.status, 429);
  assert.match(r.body.error, /dnevni limit besplatnih analiza/);
  assert.ok(!blobs.get('propiq-free-quota/dan5@primjer.hr') || blobs.get('propiq-free-quota/dan5@primjer.hr') === '0', 'kvota vraćena');
  assert.equal((await pokreni('platio@primjer.hr', 6)).status, 200, 'Pro nije ograničen dnevnim free limitom');
  // novi dan: brojač se resetira
  const pravi = Date.now;
  try {
    Date.now = () => pravi() + 25 * 60 * 60 * 1000;
    assert.equal((await pokreni('dan6@primjer.hr', 7)).status, 200);
  } finally { Date.now = pravi; }
});

test('zakazana funkcija: briše istekle satne i dnevne brojače po IP-u, aktivne ostavlja', async () => {
  const { default: ocisti } = await import('../netlify/functions/ocisti-zapise.mjs');
  const SAT = 60 * 60 * 1000;
  const DAN = 24 * SAT;
  const sada = Date.now();
  const h = 'a'.repeat(64);
  const satni = (prozor) => `propiq-ratelimit/${h}:start:${prozor}`;
  const dnevni = (prozor) => `propiq-ratelimit/${h}:free-dan:${prozor}`;
  const tekuciSat = Math.floor(sada / SAT);
  const tekuciDan = Math.floor(sada / DAN);
  const obrisati = [satni(tekuciSat - 1), satni(tekuciSat - 100), dnevni(tekuciDan - 1), dnevni(tekuciDan - 5)];
  const ostaju = [satni(tekuciSat), dnevni(tekuciDan), `propiq-ratelimit/${h}:koraci:${tekuciSat}`];
  for (const k of [...obrisati, ...ostaju]) blobs.set(k, '1');
  await ocisti();
  assert.deepEqual(obrisati.map((k) => blobs.has(k)), [false, false, false, false]);
  assert.deepEqual(ostaju.map((k) => blobs.has(k)), [true, true, true]);
});

// ── Vrsta nekretnine: vrijednost se procjenjuje samo za stanove i apartmane ──
test('kuća: bez fer raspona, preporuke i ocjene; poruka u izvještaju; model se ne pita za procjenu; troši jednu analizu', async () => {
  const pozivi = [];
  mockFetch({});
  const staraProcjena = procjenaOdgovor;
  procjenaOdgovor = (t) => { pozivi.push('procjena'); return staraProcjena(t); };
  claudeOdgovor = () => claudeStream(izvjestajJson({ naslov: 'Kuća, Split, 120 m²', preporuka: 'pregovaraj', ocjena: 5 }));
  const r = await pozovi({ email: 'kuca@primjer.hr', oglas_tekst: 'Prodaje se samostojeća kuća s okućnicom, Split, 120 m2', podaci: { cijena_eur: 300000, grad: 'Split' }, potvrda_vrste: true });
  assert.equal(r.status, 200);
  assert.deepEqual(pozivi, [], 'poziv 1 (procjena) se ne šalje modelu');
  assert.equal(r.a.procjena.fer_vrijednost.min_eur, null);
  assert.equal(r.a.procjena.fer_vrijednost.max_eur, null);
  const { analiza, izracuni, vrsta, referenca } = r.body.rezultat;
  assert.equal(analiza.preporuka, null);
  assert.equal(analiza.ocjena, null);
  assert.equal(analiza.cijena_eur, 300000);
  assert.equal(analiza.fer_vrijednost.min_eur, null);
  assert.equal(izracuni.ciljana_ponuda_eur, null);
  assert.equal(referenca, null, 'medijan stanova se ne prikazuje uz kuću');
  assert.equal(vrsta.vrijednost, 'kuca');
  assert.equal(vrsta.poruka, 'PropIQ trenutno procjenjuje vrijednost samo stanova i apartmana. Za kuću prikazujemo rizike i pitanja, bez fer raspona. Ova analiza se broji kao jedna analiza iz tvog plana.');
  assert.equal(analiza.pregovaranje.pitanja_prodavatelju.length > 0, true, 'rizici i pitanja se i dalje daju');
  assert.equal(iskoristeno('kuca@primjer.hr'), 1, 'analiza bez raspona troši jednu analizu');
});

test('vrsta iz forme ima prednost pred oglasom; nepoznata vrijednost forme se odbija', async () => {
  mockFetch({});
  const r = await pozovi({ email: 'forma@primjer.hr', oglas_tekst: 'Prodaje se stan 70 m2, Split', podaci: { vrsta_nekretnine: 'zemljiste' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.rezultat.vrsta.vrijednost, 'zemljiste');
  assert.match(r.body.rezultat.vrsta.poruka, /Za zemljište prikazujemo/);
  const kriva = await korak({ korak: 'procjena', email: 'forma2@primjer.hr', oglas_tekst: 'Stan', podaci: { vrsta_nekretnine: 'dvorac' } });
  assert.equal(kriva.status, 400);
  assert.match(kriva.body.error, /Vrsta nekretnine/);
  assert.equal(iskoristeno('forma2@primjer.hr'), 0, 'neispravan unos ne troši analizu');
});

test('stan radi kao prije: raspon i preporuka postoje, u rezultatu nema vrste', async () => {
  mockFetch({});
  const r = await pozovi({ email: 'stanvrsta@primjer.hr', oglas_tekst: 'Prodaje se dvosoban stan 70 m2, Split', podaci: { cijena_eur: 240000, povrsina_m2: 70, grad: 'Split' } });
  assert.equal(r.status, 200);
  assert.ok(r.a.procjena.fer_vrijednost.min_eur > 0);
  assert.deepEqual(r.a.procjena.vrsta, { vrijednost: 'stan', izvor: 'kod' });
  assert.ok(['povoljno', 'pregovaraj', 'oprez'].includes(r.body.rezultat.analiza.preporuka), 'preporuka iz raspona kao prije');
  assert.ok(Number.isInteger(r.body.rezultat.analiza.ocjena));
  assert.ok(r.body.rezultat.referenca);
  assert.equal('vrsta' in r.body.rezultat, false);
  assert.ok(!r.body.rezultat.analiza.nedostajuci_podaci.some((t) => /vrstu nekretnine/i.test(t)));
});

test('kuća prepoznata iz oglasa bez vrste u formi: 409 s potvrdom, kvota se ne troši i model se ne zove', async () => {
  const pozivi = mockFetch({});
  const r = await korak({ korak: 'procjena', email: 'potvrda@primjer.hr', oglas_tekst: 'Prodaje se samostojeća kuća s okućnicom, Split, 120 m2' });
  assert.equal(r.status, 409);
  assert.deepEqual(r.body.potvrda_vrste, { vrijednost: 'kuca', naziv: 'kuća' });
  assert.equal(iskoristeno('potvrda@primjer.hr'), 0, 'bez potvrde se analiza ne troši');
  assert.equal(pozivi.filter((p) => p.startsWith('/v1/messages')).length, 0, 'model se ne zove');
  assert.equal([...blobs.keys()].some((k) => k.startsWith('propiq-procjene/')), false, 'zapis analize ne nastaje');
  // potvrda_vrste mora biti točno true (ne "true" ni 1)
  for (const kriva of ['true', 1, 'da']) {
    const k = await korak({ korak: 'procjena', email: 'potvrda@primjer.hr', oglas_tekst: 'Prodaje se samostojeća kuća s okućnicom, Split, 120 m2', potvrda_vrste: kriva });
    assert.equal(k.status, 409, String(kriva));
  }
});

test('kuća iz oglasa uz potvrdu: analiza bez procjene troši jednu analizu', async () => {
  mockFetch({});
  const r = await pozovi({ email: 'potvrdjeno@primjer.hr', oglas_tekst: 'Prodaje se samostojeća kuća s okućnicom, Split, 120 m2', podaci: { cijena_eur: 300000 }, potvrda_vrste: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.rezultat.vrsta.vrijednost, 'kuca');
  assert.match(r.body.rezultat.vrsta.poruka, /broji kao jedna analiza/);
  assert.equal(iskoristeno('potvrdjeno@primjer.hr'), 1);
});

test('kuća odabrana u formi: nema potvrde (korisnik je upozoren ispod izbornika), troši jednu analizu', async () => {
  mockFetch({});
  const r = await pozovi({ email: 'formakuca@primjer.hr', oglas_tekst: 'Prodaje se samostojeća kuća, Split', podaci: { vrsta_nekretnine: 'kuca' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.rezultat.vrsta.izvor, 'forma');
  assert.equal(iskoristeno('formakuca@primjer.hr'), 1);
});

test('vrstu bez procjene prepoznao je tek model: analiza se ne naplaćuje i poruka to kaže', async () => {
  mockFetch({});
  procjenaOdgovor = () => claudeStream(korekcijeJson({ cinjenice: { ...BEZ_CINJENICA, vrsta_nekretnine: { vrijednost: 'kuca', citat: 'obiteljska kuća' } } }));
  claudeOdgovor = () => claudeStream(izvjestajJson({ preporuka: 'pregovaraj', ocjena: 5 }));
  const oglas = 'U blizini centra: obiteljska kuća 120 m2, Split';
  const r = await pozovi({ email: 'model@primjer.hr', oglas_tekst: oglas, podaci: { cijena_eur: 300000 } });
  assert.equal(r.status, 200, r.body.greska);
  assert.deepEqual(r.a.procjena.vrsta, { vrijednost: 'kuca', izvor: 'model' });
  assert.equal(r.a.procjena.fer_vrijednost.min_eur, null);
  assert.match(r.a.procjena.fer_vrijednost.obrazlozenje, /Ova analiza se ne broji u tvoj plan\.$/);
  assert.equal(r.body.rezultat.analiza.preporuka, null);
  assert.equal(r.body.rezultat.vrsta.poruka, 'PropIQ trenutno procjenjuje vrijednost samo stanova i apartmana. Za kuću prikazujemo rizike i pitanja, bez fer raspona. Ova analiza se ne broji u tvoj plan.');
  assert.equal(iskoristeno('model@primjer.hr'), 0, 'analiza bez upozorenja prije slanja se ne naplaćuje');
});

test('analiza bez naplate: ponovljena cijena nakon pada ne rezervira jedinicu ponovno', async () => {
  mockFetch({});
  procjenaOdgovor = () => claudeStream(korekcijeJson({ cinjenice: { ...BEZ_CINJENICA, vrsta_nekretnine: { vrijednost: 'kuca', citat: 'obiteljska kuća' } } }));
  const tijelo = { email: 'modelpad@primjer.hr', oglas_tekst: 'U blizini centra: obiteljska kuća 120 m2, Split' };
  const ip = novaIp();
  const a = await korak({ ...tijelo, korak: 'procjena' }, { ip });
  assert.equal(a.status, 200);
  assert.equal(iskoristeno('modelpad@primjer.hr'), 0);
  claudeOdgovor = () => new Response('{"type":"error"}', { status: 529 });
  const b1 = await korak({ ...tijelo, korak: 'cijena', procjena_id: a.body.procjena_id }, { ip });
  assert.equal(b1.status, 502);
  claudeOdgovor = () => claudeStream(izvjestajJson({ preporuka: null, ocjena: null }));
  const b2 = await korak({ ...tijelo, korak: 'cijena', procjena_id: a.body.procjena_id }, { ip });
  assert.equal(b2.status, 200, b2.body.error);
  assert.equal(iskoristeno('modelpad@primjer.hr'), 0);
});

test('nepoznata vrsta: procjena kao za stan, uz stavku među podacima koje treba provjeriti', async () => {
  mockFetch({});
  const r = await pozovi({ email: 'nepoznata@primjer.hr', oglas_tekst: 'Prodaje se nekretnina 70 m2, Split', podaci: { cijena_eur: 240000, grad: 'Split' } });
  assert.equal(r.status, 200);
  assert.ok(r.a.procjena.fer_vrijednost.min_eur > 0);
  assert.ok(['povoljno', 'pregovaraj', 'oprez'].includes(r.body.rezultat.analiza.preporuka));
  assert.equal(r.body.rezultat.analiza.nedostajuci_podaci[0], 'Provjeri vrstu nekretnine — procjena pretpostavlja stan');
});
