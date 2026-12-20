#!/usr/bin/env node
// scripts/check-quote-engine.mjs — the admin's "הצעת מחיר" (admin/quote.js) reads PRICES, the calculator's quote model and the
// site's A4 quote sheet out of index.html when it opens (it lifts the declarations named in its NEEDED list). A declaration
// that is renamed, removed or moved into a closure in index.html would stop Moshe's and Iliya's quotes with no sign on the
// site, so this runs that same reading in Node and checks what it gives:
//   • every declaration is there and runs;
//   • every product, size, system type and roof the calculator sells gets a quote whose prices are PRICES (plus the tile
//     roof: ROOF_SURCHARGE and TILE_STAND_ADD), with the brands the site sells it in, in the site's order;
//   • additions, discounts, a brand's own price and the brands chosen add up as the admin shows them;
//   • the sheet is built, in Hebrew and in Russian, with the prices, the customer's name (escaped) and the breakdown only
//     when it was asked for.
//   • the flange (its own prices in admin/quote.js) is drawn by the site's sheet with its own title and words, and the
//     site's quotes keep theirs.
// Node 18+, nothing installed. Run from anywhere: node scripts/check-quote-engine.mjs
// .github/workflows/quote-check.yml runs it on every push and pull request that touches index.html or the quote files.
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fails = [];
const fail = msg => { fails.push(msg); };

let E, Q;
try {
  const ctx = { console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'admin/quote.js'), 'utf8'), ctx, { filename: 'admin/quote.js' });
  Q = ctx.ArdudimQuote;
  E = Q.fromHtml(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'));
} catch (e) {
  console.error('check-quote-engine: the admin cannot read the quote out of index.html: ' + e.message);
  process.exit(1);
}
const L = E.L;
const BRANDS = ['chromagen', 'amisragaz', 'yardan'];
const REASON_KEYS = new Set(Q.REASONS.map(r => r.k));

// ---- every product the calculator sells, at every size and roof: the prices are PRICES' (+ the tile roof)
const tileAdd = (p, std) => L.ROOF_SURCHARGE.tile_inside + (L.TILE_STAND_ADD[p === 'system' && std ? 'system_std' : p] || 0);
let quotes = 0;
for (const p of Object.keys(L.PRODUCT_LABELS)) {
  const variants = p === 'system' ? [['regular', 'copper'], ['standard', 'copper'], ['regular', 'iron'], ['standard', 'iron']] : [[null, null]];
  for (const [st, kt] of variants) {
    const sizes = E.sizes(p, kt);
    if (!sizes.length) fail(`${p}${kt ? ' ' + kt : ''}: no sizes`);
    for (const v of sizes) {
      const table = p === 'system' ? (kt === 'iron' ? Object.assign({}, L.PRICES.system.iron, L.PRICES.system.iron_extra) : L.PRICES.system.copper) : L.PRICES[p];
      const row = table[v];
      for (const roof of [null].concat(E.roofs(p))) {
        const q = { product: p, volume: v, sysType: st, kolatType: kt, roof, brands: BRANDS, adds: [] };
        const c = E.compute(q, 'he');
        const where = `${p} ${v}${st ? ' ' + st : ''}${kt ? ' ' + kt : ''} roof=${roof}`;
        if (!c) { fail(where + ': no quote'); continue; }
        quotes++;
        const keys = Object.keys(row).filter(k => (st === 'standard') === /_std$/.test(k));
        if (c.brands.map(b => b.key).sort().join() !== keys.sort().join()) fail(`${where}: brands ${c.brands.map(b => b.key)} but PRICES has ${keys}`);
        for (const b of c.brands) {
          const want = row[b.key].price + (roof && roof.indexOf('tile') === 0 ? tileAdd(p, st === 'standard') : 0);
          if (b.site !== want || b.price !== want) fail(`${where} ${b.key}: ${b.price}, PRICES says ${want}`);
          if (!b.warranty) fail(`${where} ${b.key}: no warranty text`);
        }
      }
    }
  }
}
if (quotes < 100) fail(`only ${quotes} quotes checked`);

// ---- the brand in the middle (the site's featured card): Chromagen, but Amisragaz in a copper collector, except the
// one for a 150 L tank ('large', CR11), which has Chromagen (Moshe 13.12.2026)
for (const p of Object.keys(L.PRODUCT_LABELS)) {
  for (const v of E.sizes(p, 'copper')) {
    const m = L.qModel({ product: p, volume: v, sysType: 'regular', kolatType: 'copper' });
    if (!m || m.brands.length !== 3) continue;
    const want = p === 'kolat_copper' && v !== 'large' ? 'yardan,amisragaz,chromagen' : 'yardan,chromagen,amisragaz';
    const got = m.brands.map(b => b.base).join();
    if (got !== want || m.brands[1].featured !== true || m.brands.filter(b => b.featured).length !== 1) fail(`${p} ${v}: brands ${got} (featured ${m.brands.filter(b => b.featured).map(b => b.base)}), want ${want} with the middle one featured`);
    const c = E.compute({ product: p, volume: v, sysType: 'regular', kolatType: 'copper', roof: null, brands: BRANDS, adds: [] }, 'he');
    if (c.brands.map(b => b.base).join() !== want) fail(`${p} ${v}: the admin's quote has ${c.brands.map(b => b.base)}, want ${want}`);
  }
}

// ---- the price changes of a quote
{
  const q = { product: 'solar', volume: '150', roof: 'tile-in', brands: ['chromagen', 'yardan'], base: { yardan: 2500 },
    adds: [{ k: 'move', a: 500 }, { k: 'discount', a: -100 }, { k: 'other', r: 'עבודה עם מנוף', a: 800 }, { k: 'other', r: '', a: 300 }, { k: 'stand', a: 0 }, { k: 'nonsense', a: 50 }] };
  const c = E.compute(q, 'he');
  const site = k => L.PRICES.solar[150][k].price + tileAdd('solar', false);
  const got = Object.fromEntries(c.brands.map(b => [b.base, b.price]));
  if (Object.keys(got).sort().join() !== 'chromagen,yardan') fail('brands chosen: ' + Object.keys(got));
  if (got.chromagen !== site('chromagen') + 1500) fail(`additions: chromagen ${got.chromagen}, want ${site('chromagen') + 1500}`);
  if (got.yardan !== 2500 + 1500) fail(`own price + additions: yardan ${got.yardan}, want 4000`);
  if (c.adds.length !== 4) fail(`additions kept: ${c.adds.length} (an empty amount and an unknown reason go, an amount without a reason stays)`);
  if (Q.addLabel({ k: 'other', r: '' }, 'he') !== 'תוספת לעבודה' || Q.addLabel({ k: 'stand', tile: true }, 'ru') !== 'Подставка для черепичной крыши') fail('addition labels');
  // the stand's prices (Moshe 20.12.2026: ₪349, ₪449 on a tile roof, with VAT; ₪379 / ₪479 from 12.12.2026), as the site's EXTRAS say them
  if (c.stand !== 449) fail(`the tile-roof stand: ${c.stand}, want 449`);
  const sys = E.compute({ product: 'system', volume: '150', sysType: 'regular', kolatType: 'copper', roof: 'flat', adds: [] }, 'he');
  if (sys.stand !== 349 || sys.pipe !== 70) fail(`system extras: stand ${sys.stand}, pipe ${sys.pipe}`);
  const sup = E.compute({ product: 'super', volume: '150', roof: 'tile-out', brands: BRANDS, adds: [] }, 'he');
  if (sup.brands.length !== 1 || sup.brands[0].base !== 'chromagen' || sup.brands[0].price !== L.SUPER_PRICE + tileAdd('super')) fail('Super: Chromagen only, with its tile roof');
  if (E.compute({ product: 'solar', volume: '999' }, 'he') !== null) fail('a size the site does not sell must give no quote');
}

// ---- the A4 sheet
{
  const q = { product: 'boiler', volume: '150slim', roof: 'indoor', brands: BRANDS, adds: [{ k: 'move', a: 500 }], show: false, name: 'משפחת <b>לוי</b>' };
  const he = E.sheetHTML(E.compute(q, 'he'), q);
  for (const [k, v] of [['chromagen', 3990], ['amisragaz', 3790], ['yardan', 3490]]) {
    const price = L.PRICES.boiler['150slim'][k].price + 500;
    if (he.indexOf(L.qn(price)) < 0) fail(`sheet: no ${k} price ${price}`);
    void v;
  }
  if (!/class="qs"/.test(he) || he.indexOf('דוד מחליף חום 150 ליטר') < 0) fail('sheet: no A4 sheet or title');
  if (he.indexOf('&lt;b&gt;לוי&lt;/b&gt;') < 0 || he.indexOf('<b>לוי</b>') >= 0) fail('sheet: the customer name is not escaped');
  if (he.indexOf('פירוט התוספות') >= 0) fail('sheet: the breakdown shows although it was not asked for');
  const shown = E.sheetHTML(E.compute(q, 'he'), Object.assign({}, q, { show: true }));
  if (shown.indexOf('פירוט התוספות') < 0 || shown.indexOf('העברת הדוד למקום אחר') < 0) fail('sheet: no breakdown when asked for');
  const ru = E.sheetHTML(E.compute(Object.assign({}, q, { brands: ['chromagen'] }), 'ru'), Object.assign({}, q, { show: true, brands: ['chromagen'] }));
  if (ru.indexOf('lang="ru"') < 0 || ru.indexOf('Перенос бойлера') < 0) fail('sheet: the Russian sheet');
  if (/[א-ת]/.test(ru.replace(/<[^>]+>/g, '').replace(/משפחת|לוי|א\.ר|דודי|שמש/g, ''))) fail('sheet: Hebrew left in the Russian sheet');
  // no tile roof line under "תוספות לפי הצורך", whatever the roof (Moshe 12.12.2026), and the system's stand and pipe lines stay
  L.__lang('ru'); const roofRu = L.qt('התקנה על גג רעפים'), pipeRu = L.t(L.EXTRAS.system[0]).split(' – ')[0]; L.__lang('he');
  const pipeHe = L.EXTRAS.system[0].split(' – ')[0];
  for (const [p, v, roof] of [['kolat_copper', 'small', null], ['solar', '150', null], ['system', '150', null], ['system', '150', 'flat'], ['electric', '120', null]]) {
    for (const lang of ['he', 'ru']) {
      const qx = { product: p, volume: v, sysType: 'regular', kolatType: 'copper', roof, brands: BRANDS, adds: [], show: false, name: '' };
      const html = E.sheetHTML(E.compute(qx, lang), qx);
      if (html.includes('התקנה על גג רעפים') || (roofRu && roofRu !== 'התקנה על גג רעפים' && html.includes(roofRu))) fail(`sheet: tile roof line among the extras (${p} ${v}, roof ${roof}, ${lang})`);
      if (p === 'system' && !html.includes(lang === 'ru' ? pipeRu : pipeHe)) fail(`sheet: the pipe line is missing among the extras (${p}, ${lang})`);
    }
  }
  // the stand and the pipe (by the metre) are on the sheet whenever they are added; the other additions only with the breakdown
  if (!(E.standPrice(false) > 0 && E.standPrice(true) > E.standPrice(false) && E.pipePrice > 0)) fail(`stand / pipe prices from EXTRAS: ${E.standPrice(false)} / ${E.standPrice(true)} / ${E.pipePrice}`);
  for (const lang of ['he', 'ru']) {
    const qs = { product: 'system', volume: '150', sysType: 'regular', kolatType: 'copper', roof: 'tile-in', brands: ['chromagen'], name: '', show: false,
      adds: [{ k: 'stand', a: E.standPrice(true), tile: true }, { k: 'pipe', m: 6, a: 0 }, { k: 'move', a: 500 }] };
    const cs = E.compute(qs, lang);
    if (cs.addSum !== E.standPrice(true) + 6 * E.pipePrice + 500) fail(`pipe by the metre: additions ${cs.addSum}`);
    if (cs.brands[0].price !== cs.brands[0].site + cs.addSum) fail('pipe by the metre: the price');
    const text = E.sheetHTML(cs, qs).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const pipeLine = lang === 'ru' ? `· 6 м × ₪${E.pipePrice}` : `· 6 מטר × ₪${E.pipePrice}`;
    if (!text.includes(pipeLine) || !text.includes(`₪${L.qn(6 * E.pipePrice)}`)) fail(`sheet: the pipe line by the metre (${lang})`);
    if (!text.includes(`₪${L.qn(E.standPrice(true))}`)) fail(`sheet: the stand line (${lang})`);
    if (text.includes(lang === 'ru' ? 'Перенос бойлера' : 'העברת הדוד')) fail(`sheet: an addition shown without the breakdown (${lang})`);
    if (!E.sheetHTML(cs, Object.assign({}, qs, { show: true })).includes(lang === 'ru' ? 'Перенос бойлера' : 'העברת הדוד')) fail(`sheet: the breakdown without the move (${lang})`);
    if (lang === 'ru' && /[א-ת]/.test(text.replace(/א\.ר|דודי|שמש/g, ''))) fail('sheet: Hebrew left with the stand and pipe lines');
  }
  // the roof line too, on every roof (the site's model keeps the roof in Hebrew)
  for (const roof of E.roofs('solar')) {
    const qr = { product: 'solar', volume: '150', roof, brands: BRANDS, adds: [], show: false, name: '' };
    if (/[א-ת]/.test(E.sheetHTML(E.compute(qr, 'ru'), qr).replace(/<[^>]+>/g, '').replace(/א\.ר|דודי|שמש/g, ''))) fail(`sheet: Hebrew left in the Russian sheet (roof ${roof})`);
  }
  if (E.fileName(E.compute(q, 'he'), { name: 'a/b:c' }).match(/[\\/:*?"<>|]/)) fail('file name: characters a phone cannot save');
}
for (const r of Q.REASONS) if (!r.he || (r.k !== 'other' && !r.ru)) fail(`reason ${r.k}: no Hebrew or Russian`);

// ---- the flange (Moshe 13.12.2026): its own prices in quote.js (regular ₪650, Chromagen's ₪750, an old Amcor's ₪750,
// offered alone; ₪100 more on a tile roof), drawn by the site's sheet with its own title, sub-title, chips and warranty
let flanges = 0;
{
  const F = Q.FLANGE, kinds = Object.keys(F.kinds);
  if (kinds.join() !== 'regular,chromagen,amcor' || F.kinds.regular.price !== 650 || F.kinds.chromagen.price !== 750 || F.kinds.amcor.price !== 750 || F.tile !== 100) fail('flange: the prices are not 650 / 750 / Amcor 750, +100 on a tile roof');
  if (!F.kinds.amcor.alone || F.kinds.regular.alone || F.kinds.chromagen.alone) fail('flange: only the old Amcor\'s is offered alone');
  for (const lang of ['he', 'ru']) {
    const c = E.compute({ product: 'flange', volume: '', roof: 'flat', brands: ['regular', 'chromagen', 'amcor'], adds: [] }, lang);
    if (!c || c.brands.map(b => b.base).join() !== 'amcor') fail(`flange (${lang}): Amcor's is not offered alone`);
  }
  for (const w of ['תרמוסטט איטלקי חדש', 'מאיץ חום']) if (!F.includes.some(x => x.he === w)) fail(`flange: "${w}" is not in what it includes`);
  if (E.sizes('flange').length || !E.spec({ product: 'flange' }) || E.roofs('flange').join() !== 'indoor,flat,tile-in,tile-out') fail('flange: no size, every roof and indoors');
  // the words of the site's sheet that the flange replaces: they must still be there, or the replacement does nothing
  const site = { he: ['כולל התקנה', 'כולל פינוי', 'אחריות יצרן'], ru: ['Установка включена', 'Вывоз старого включён', 'Гарантия производителя'] };
  const own = { he: ['כולל עבודה', 'כולל חלקים', 'כולל מע״מ'], ru: ['Работа включена', 'Детали включены', 'НДС включён'] };
  const text = h => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  for (const lang of ['he', 'ru']) {
    for (const roof of [null].concat(E.roofs('flange'))) {
      for (const brands of [['regular', 'chromagen'], ['regular'], ['chromagen'], ['amcor']]) {
        const q = { product: 'flange', volume: '', roof, brands, adds: [{ k: 'hard', a: 200 }], show: false, name: '' };
        const c = E.compute(q, lang), where = `flange ${brands} roof=${roof} ${lang}`;
        if (!c || c.brands.map(b => b.base).join() !== brands.join()) { fail(`${where}: the kinds chosen`); continue; }
        flanges++;
        for (const b of c.brands) {
          const want = F.kinds[b.base].price + (roof && roof.indexOf('tile') === 0 ? F.tile : 0);
          if (b.site !== want || b.price !== want + 200) fail(`${where} ${b.base}: ${b.site} / ${b.price}, want ${want} / ${want + 200}`);
        }
        const t = text(E.sheetHTML(c, q));
        for (const w of [F.title[lang], F.sub[lang], F.warranty[lang]].concat(own[lang], F.includes.map(x => x[lang]))) if (!t.includes(w)) fail(`${where}: the sheet has no "${w}"`);
        for (const w of site[lang]) if (t.includes(w)) fail(`${where}: the sheet still says "${w}"`);
        for (const b of c.brands) if (!t.includes(L.qn(b.price))) fail(`${where}: no price ${b.price} on the sheet`);
        if (t.includes(F.plus.title[lang]) !== brands.includes('chromagen')) fail(`${where}: Chromagen's advantages ${brands.includes('chromagen') ? 'missing' : 'shown without it'}`);
        if (lang === 'ru' && /[א-ת]/.test(t.replace(/א\.ר|דודי|שמש/g, ''))) fail(`${where}: Hebrew left in the Russian sheet`);
        if (/[׳\\/:*?"<>|]/.test(E.fileName(c, q))) fail(`${where}: the file name has a geresh or a character a phone cannot save`);
      }
    }
  }
  // a quote of the site's products after a flange: the site's own words again (the flange's are only while it is drawn)
  const qs = { product: 'solar', volume: '150', roof: 'flat', brands: BRANDS, adds: [], show: false, name: '' };
  for (const lang of ['he', 'ru']) {
    const t = text(E.sheetHTML(E.compute(qs, lang), qs));
    for (const w of site[lang]) if (!t.includes(w)) fail(`sheet after a flange (${lang}): no "${w}"`);
    if (t.includes(F.title[lang])) fail(`sheet after a flange (${lang}): the flange's title`);
  }
  for (const r of F.reasons) if (!REASON_KEYS.has(r)) fail(`flange: unknown addition ${r}`);
}

// ---- no box-shadow on the sheet (13.12.2026): Safari makes the PDF by drawing the sheet into a canvas, where a
// box-shadow came out as a square block beside the box. Rings are qRing, the featured card's block qFeatured.
{
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const m = /<script id="ardudim-quote-js">([\s\S]*?)<\/script>/.exec(html);
  const code = m ? m[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '') : '';
  if (!m) fail('index.html: no #ardudim-quote-js');
  else if (/box-shadow|drop-shadow|text-shadow/.test(code)) fail('index.html #ardudim-quote-js: a shadow on the quote sheet (use qRing / qFeatured)');
  const admin = fs.readFileSync(path.join(ROOT, 'admin/quote.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\/ .*$/gm, '');
  if (/box-shadow|drop-shadow|text-shadow/.test(admin)) fail('admin/quote.js: a shadow on the quote sheet (use L.qRing / L.qFeatured)');
  for (const [p, v, brands, lang] of [['solar', '150', BRANDS, 'he'], ['boiler', '150', ['chromagen'], 'ru'], ['flange', '', ['regular', 'chromagen'], 'he']]) {
    const q = { product: p, volume: v, roof: 'tile-in', brands, adds: [{ k: 'move', a: 500 }], show: true, name: '' };
    const sheet = E.sheetHTML(E.compute(q, lang), q);
    if (/box-shadow/.test(sheet)) fail(`sheet ${p} ${lang}: a box-shadow`);
    if (brands.length === 1 && !/z-index:-1/.test(sheet)) fail(`sheet ${p} ${lang}: the one card has no amber block (qFeatured)`);
  }
}

if (fails.length) {
  console.error('check-quote-engine: ' + fails.length + ' problem(s)\n' + fails.slice(0, 40).map(x => '  • ' + x).join('\n'));
  process.exit(1);
}
console.log(`check-quote-engine: ok (${quotes} quotes of every product, size and roof match PRICES; ${flanges} flange quotes; price changes, sheet in Hebrew and Russian)`);
