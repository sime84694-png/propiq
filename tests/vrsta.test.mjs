// Testovi vrste nekretnine: PropIQ vrijednost procjenjuje samo za stanove/apartmane (netlify/lib/korekcije.mjs, izvjestaj.mjs).
// Pokretanje: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import I from '../public/assets/js/izracuni.js';
import { izvuciVrstu, odrediVrstu, skupiCinjenice, porukaBezProcjene, CINJENICE_SHEMA } from '../netlify/lib/korekcije.mjs';
import { parsirajIValidirajProcjenu, parsirajIValidiraj, validirajPodatke } from '../netlify/lib/izvjestaj.mjs';

const vrsta = (t) => { const v = izvuciVrstu(t); return typeof v === 'string' ? v : v === undefined ? 'nista' : 'konflikt'; };

// ── klasifikacija u kodu ──
test('stan u kući, na katu kuće i apartman u kući su stan', () => {
  for (const t of ['Prodaje se stan u kući, 60 m2', 'Stan na katu kuće u centru', 'Apartman u kući uz more', 'Dvosoban stan u prizemlju obiteljske kuće u Zagrebu',
    'Stan u kući. Kuća je obnovljena 2015.']) {
    assert.equal(vrsta(t), 'stan', t);
  }
});

test('kuća: obiteljska, samostojeća, vila, kuća s okućnicom', () => {
  for (const t of ['Prodaje se obiteljska kuća s dvorištem', 'Samostojeća kuća 150 m2', 'Vila s bazenom i pogledom na more', 'Kuća s okućnicom', 'Kuća na parceli od 500 m2', 'Villa u Istri']) {
    assert.equal(vrsta(t), 'kuca', t);
  }
});

test('zemljište: građevinsko, poljoprivredno, parcela bez objekta', () => {
  for (const t of ['Građevinsko zemljište 800 m2', 'Poljoprivredno zemljište, Slavonija', 'Parcela u Zadru, 600 m2', 'Građevinsko zemljište za izgradnju obiteljske kuće']) {
    assert.equal(vrsta(t), 'zemljiste', t);
  }
});

test('poslovni prostor, ured, lokal, skladište', () => {
  for (const t of ['Poslovni prostor u centru', 'Ured 40 m2', 'Lokal u prizemlju', 'Skladište 200 m2']) assert.equal(vrsta(t), 'poslovni', t);
});

test('dvosmisleno ili protivrječno: nema vrste (kod ne bira)', () => {
  for (const t of [
    'Stan i poslovni prostor u istoj zgradi',
    'Zemljište s ruševinom kuće',
    'Stan, ili garaža i ured u prizemlju',
    'Obiteljska kuća, pogodna i kao poslovni prostor',
    'Građevinsko zemljište, mogućnost gradnje; uz stan od 40 m2',
    'Lokal ili stan, po dogovoru',
  ]) assert.equal(vrsta(t), 'konflikt', t);
  for (const t of ['Prodaje se 3-soban 80 m2, Zagreb', 'Stambeno-poslovni objekt u centru', 'Nekretnina uz more, 120 m2', '', 'Stanje: renovirano, parkirno mjesto']) {
    assert.equal(vrsta(t), 'nista', t);
  }
});

test('opis okoline ("u blizini …") ne određuje vrstu nekretnine', () => {
  assert.equal(vrsta('Stan 60 m2, u blizini su škola, lokali i obiteljske kuće'), 'stan');
  assert.equal(vrsta('Dvosoban 60 m2. U blizini su ured, lokal i skladište.'), 'nista');
});

test('kuća s apartmanima, vikendica, kuća u nizu, dvojna, katnica su kuća', () => {
  for (const t of ['kuća s tri apartmana', 'apartmanska kuća', 'vila s 4 apartmana', 'vikendica', 'kuća u nizu', 'dvojna kuća', 'katnica']) assert.equal(vrsta(t), 'kuca', t);
});

test('apartman u kući i na katu kuće, stanovi u izgradnji i novogradnja su stan', () => {
  for (const t of ['apartman u kući', 'apartman na prvom katu kuće', 'stanovi u izgradnji', 'novogradnja, stan 65 m2']) assert.equal(vrsta(t), 'stan', t);
});

test('samostalna garaža, parkirno mjesto, spremište i vez su ostalo; uz stan ostaje stan', () => {
  for (const t of ['prodaje se garaža 15 m2', 'parkirno mjesto u garaži zgrade', 'Spremište 8 m2, Split', 'Vez za brod 10 m, marina']) assert.equal(vrsta(t), 'ostalo', t);
  for (const t of ['stan s garažom', 'stan + parkirno mjesto', 'Stan 60 m2 sa spremištem i garažnim mjestom']) assert.equal(vrsta(t), 'stan', t);
  assert.equal(vrsta('kuća s garažom i spremištem'), 'kuca');
  // garaža spomenuta kasnije, ili uz sobe/kuhinju/kat bez riječi "stan", nije samostalna nekretnina: nema vrste (ide putem za stan uz napomenu)
  assert.equal(vrsta('Dvosoban 60 m2, 3. kat, parking mjesto u garaži'), 'nista');
  assert.equal(vrsta('Garaža, 2 sobe, kuhinja, 3. kat'), 'konflikt');
});

test('forma "ostalo" i poruka za ostalo', () => {
  assert.equal(I.validirajPodatke({ vrsta_nekretnine: 'ostalo' }).ok, true);
  assert.equal(porukaBezProcjene('ostalo'), 'PropIQ trenutno procjenjuje vrijednost samo stanova i apartmana. Za ovu vrstu nekretnine prikazujemo rizike i pitanja, bez fer raspona. Ova analiza se broji kao jedna analiza iz tvog plana.');
  assert.equal(procjena('Prodaje se garaža 15 m2').procjena.fer_vrijednost.min_eur, null);
  assert.equal(procjena('Nekretnina', { vrsta_nekretnine: 'ostalo' }).procjena.vrsta.vrijednost, 'ostalo');
});

// ── prednost izvora: forma > kod > model uz citat ──
test('forma ima prednost pred oglasom, oglas pred modelom', () => {
  assert.deepEqual(odrediVrstu({ podaci: { vrsta_nekretnine: 'kuca' }, oglas: 'Prodaje se stan 60 m2' }), { vrijednost: 'kuca', izvor: 'forma' });
  assert.deepEqual(odrediVrstu({ podaci: {}, oglas: 'Samostojeća kuća' }), { vrijednost: 'kuca', izvor: 'kod' });
  assert.deepEqual(odrediVrstu({ podaci: {}, oglas: 'Samostojeća kuća', model: { vrijednost: 'stan', citat: 'samostojeca kuca' } }), { vrijednost: 'kuca', izvor: 'kod' });
  assert.deepEqual(odrediVrstu({ podaci: {}, oglas: 'Nekretnina 80 m2' }), { vrijednost: 'nepoznato', izvor: null });
});

test('model ne smije birati kad je oglas dvosmislen, ni bez citata u oglasu, ni uz citat koji ne odgovara vrsti', () => {
  const dvosmisleno = 'Stan i poslovni prostor u istoj zgradi';
  assert.equal(odrediVrstu({ oglas: dvosmisleno, model: { vrijednost: 'stan', citat: 'stan' } }).vrijednost, 'nepoznato');
  assert.equal(odrediVrstu({ oglas: 'Nekretnina 80 m2', model: { vrijednost: 'kuca', citat: 'obiteljska kuca' } }).vrijednost, 'nepoznato');
  assert.equal(odrediVrstu({ oglas: 'Nekretnina 80 m2, vrt', model: { vrijednost: 'kuca', citat: 'vrt' } }).vrijednost, 'nepoznato');
});

test('skupiCinjenice nosi vrstu s izvorom; model nudi vrstu uz citat koji kod potvrdi', () => {
  const s = skupiCinjenice({ model: {}, oglas: 'Samostojeća kuća 120 m2', podaci: {}, godina: 2026 });
  assert.deepEqual(s.cinjenice.vrsta_nekretnine, { vrijednost: 'kuca', izvor: 'kod' });
  assert.ok(CINJENICE_SHEMA.required.includes('vrsta_nekretnine'));
});

// ── validacija forme na poslužitelju ──
test('validirajPodatke: vrsta_nekretnine je neobavezna i dopušta samo poznate vrijednosti', () => {
  for (const v of ['stan', 'kuca', 'zemljiste', 'poslovni']) assert.deepEqual(I.validirajPodatke({ vrsta_nekretnine: v }), { ok: true, podaci: { vrsta_nekretnine: v } });
  assert.deepEqual(I.validirajPodatke({ vrsta_nekretnine: '' }), { ok: true, podaci: {} });
  assert.equal(I.validirajPodatke({ vrsta_nekretnine: 'dvorac' }).ok, false);
  assert.equal(I.validirajPodatke({ vrsta_nekretnine: ['kuca'] }).ok, false);
  assert.equal(validirajPodatke({ vrsta_nekretnine: 'kuca' }).ok, true);
});

// ── procjena i izvještaj ──
const BEZ = { vrijednost: 'nepoznato', citat: '' };
const CINJ = { lift: BEZ, kat: { vrijednost: null, citat: '' }, godina_gradnje: { vrijednost: null, citat: '' }, parking: BEZ, stanje: BEZ, energetski_razred: BEZ, pogled_na_more: BEZ, vrsta_nekretnine: BEZ };
const najam = { dugorocni_mj_eur: 900, turisticki_godisnje_eur: null };
const procjena = (oglas, podaci = {}) => parsirajIValidirajProcjenu(JSON.stringify({ cinjenice: CINJ, povrsina_m2: 70, najam }), {
  medijan_eur_m2: 3000, povrsina_m2: 70, najvisaPouzdanost: 'niska', naziv: 'Zagreb', izvori: { oglas, podaci },
});

test('stan radi kao prije: raspon iz medijana stanova, najam ostaje', () => {
  const v = procjena('Prodaje se stan 70 m2', { vrsta_nekretnine: 'stan' });
  assert.equal(v.ok, true);
  assert.ok(v.procjena.fer_vrijednost.min_eur > 0 && v.procjena.fer_vrijednost.max_eur >= v.procjena.fer_vrijednost.min_eur);
  assert.equal(v.procjena.najam.dugorocni_mj_eur, 900);
  assert.deepEqual(v.procjena.vrsta, { vrijednost: 'stan', izvor: 'forma' });
});

test('nepoznata vrsta ide putem za stan: raspon postoji, a vrsta se ne sprema (izostanak = nepoznato)', () => {
  const v = procjena('Nekretnina 70 m2 u centru');
  assert.equal(v.ok, true);
  assert.ok(v.procjena.fer_vrijednost.min_eur > 0);
  assert.equal('vrsta' in v.procjena, false);
});

test('kuća (iz oglasa ili forme): fer raspon i najam su null, uz poruku', () => {
  for (const [oglas, podaci] of [['Samostojeća kuća 120 m2', {}], ['Nekretnina 120 m2', { vrsta_nekretnine: 'kuca' }]]) {
    const v = procjena(oglas, podaci);
    assert.equal(v.ok, true);
    const f = v.procjena.fer_vrijednost;
    assert.equal(f.min_eur, null);
    assert.equal(f.max_eur, null);
    assert.equal(f.izracun, undefined);
    assert.equal(v.procjena.najam.dugorocni_mj_eur, null);
    assert.equal(v.procjena.najam.turisticki_godisnje_eur, null);
    assert.match(f.obrazlozenje, /^PropIQ trenutno procjenjuje vrijednost samo stanova i apartmana\. Za kuću prikazujemo rizike i pitanja, bez fer raspona\./);
    assert.match(f.obrazlozenje, /broji kao jedna analiza/);
    assert.equal(v.procjena.vrsta.vrijednost, 'kuca');
  }
});

test('poruka bez naplate: zadnja rečenica kaže da se analiza ne broji', () => {
  assert.equal(porukaBezProcjene('kuca', { naplaceno: false }), 'PropIQ trenutno procjenjuje vrijednost samo stanova i apartmana. Za kuću prikazujemo rizike i pitanja, bez fer raspona. Ova analiza se ne broji u tvoj plan.');
  assert.equal(porukaBezProcjene('kuca'), porukaBezProcjene('kuca', { naplaceno: true }));
});

test('zemljište i poslovni prostor: ista poruka s ispravnim nazivom vrste', () => {
  assert.match(porukaBezProcjene('zemljiste'), /Za zemljište prikazujemo rizike i pitanja, bez fer raspona\./);
  assert.match(porukaBezProcjene('poslovni'), /Za poslovni prostor prikazujemo rizike i pitanja, bez fer raspona\./);
  assert.equal(procjena('Građevinsko zemljište 800 m2').procjena.fer_vrijednost.min_eur, null);
  assert.equal(procjena('Poslovni prostor 50 m2').procjena.fer_vrijednost.min_eur, null);
});

test('bez medijana grada: kuća također nema raspona (model se ne pita za vrijednost)', () => {
  const ref = { fer_vrijednost: { min_eur: 100000, max_eur: 120000, pouzdanost: 'niska', obrazlozenje: 'Procjena modela.' }, najam };
  const v = parsirajIValidirajProcjenu(JSON.stringify(ref), { medijan_eur_m2: null, izvori: { oglas: 'Obiteljska kuća', podaci: {} } });
  assert.equal(v.procjena.fer_vrijednost.min_eur, null);
  assert.equal(v.procjena.najam.dugorocni_mj_eur, null);
});

const IZV = {
  naslov: 'Kuća, Split, 120 m²', lokacija: { grad: 'Split', kvart: null }, povrsina_m2: 120, cijena_eur: 300000, preporuka: 'oprez', ocjena: 2,
  sazetak: 'Kuća s okućnicom.', prednosti: [], rizici: [], pregovaranje: { aduti: [], pitanja_prodavatelju: ['Postoji li uporabna dozvola?'] }, nedostajuci_podaci: [],
};
test('izvještaj za kuću: preporuka i ocjena su null i uz cijenu, čak i ako ih model vrati', () => {
  const p = procjena('Samostojeća kuća').procjena;
  const v = parsirajIValidiraj(JSON.stringify(IZV), { cijena_eur: 300000 }, p, { oglas: 'Samostojeća kuća', popravi: true });
  assert.equal(v.ok, true, v.razlog);
  assert.equal(v.analiza.preporuka, null);
  assert.equal(v.analiza.ocjena, null);
  assert.equal(v.analiza.cijena_eur, 300000);
  assert.equal(v.analiza.fer_vrijednost.min_eur, null);
  assert.deepEqual(v.analiza.pregovaranje.pitanja_prodavatelju, ['Postoji li uporabna dozvola?']);
  const iz = I.izracunaj(v.analiza);
  assert.equal(iz.ciljana_ponuda_eur, null);
  assert.equal(iz.traka, null);
});

test('izvještaj za stan i dalje traži preporuku uz cijenu', () => {
  const p = procjena('Prodaje se stan 70 m2').procjena;
  const bez = parsirajIValidiraj(JSON.stringify({ ...IZV, preporuka: null, ocjena: null }), { cijena_eur: 300000 }, p, { oglas: '', popravi: true });
  assert.equal(bez.ok, false);
});
