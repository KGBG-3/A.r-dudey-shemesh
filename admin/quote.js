/* א.ר דודי שמש · מערכת העבודות: מנוע הצעות המחיר (admin/quote.js)
   "הצעת מחיר" in the admin (app.js, SHEETS.quote) starts from the site's own prices and ends in the site's own A4
   quote, so a quote made in the admin always matches the calculator, the landing pages and the quotes in Drive.
   Nothing is copied: on first use this file reads ../index.html and lifts out of it the top-level declarations named in
   NEEDED (PRICES and the calculator's quote model, and the sheet and PDF of the "חם/קר" quote in #ardudim-quote-js),
   the same way scripts/price-model.mjs does for the price list, and runs them here in a sandbox of their own.
   A declaration that is renamed or moved in index.html fails loudly: scripts/check-quote-engine.mjs runs this same lift
   on every push (.github/workflows/quote-check.yml), and the admin says the prices could not be read.
   What the admin adds on top of the site's quote: the brands to show (one, two or all three), the roof, the price
   changes (an addition or a discount with its reason, or another base price for a brand), the customer's name, and a
   breakdown of the additions that shows on the sheet only when asked for.
   One quote is not the calculator's: the flange (FLANGE below, 13.12.2026), whose prices and words live here and whose
   sheet the site's pieces draw with its own title and words.
   Plain JS, no build step. Also runs in Node (no DOM) for the check script: everything but the PDF works there. */
(function (root) {
'use strict';

const SITE_PAGE = '../index.html';
const LOGO = '../images/logo-2026.webp';
const FRESH_MS = 10 * 60 * 1000; // a new quote reads index.html again after this long (a 304 when nothing changed)

// Every top-level declaration of index.html the quote needs, in an order in which each initializer finds what it uses
// (PRICES uses SUPER_PRICE). A statement that declares several names is lifted by its first one (ALSO: the others).
const NEEDED = [
  // the calculator: language, prices, what is included, the roof
  'currentLang', 'TRANSLATIONS', 't', 'sel',
  'SUPER_PRICE', 'PRICES', 'INCLUDES', 'SUPER_INCLUDES', 'superIncludes', 'superConfigLabel', 'yearsLabel', 'warrantyLabel',
  'EXTRAS', 'STAND_BY_ROOF', 'extrasFor', 'BRAND_INFO', 'PRODUCT_LABELS', 'VOLUMES', 'VOL_HINTS',
  'ROOF_SURCHARGE', 'TILE_STAND_ADD', 'tileSurcharge', 'getProductPrices', 'getRoofSurcharge', 'getRoofLabel',
  // the quote: its model and texts
  'Q_LOGO', 'Q_TEL', 'Q_TEL_SHOW', 'Q_BRAND_COLOR', 'Q_NAVY', 'Q_ORANGE',
  'Q_DISPLAY', 'Q_SIZE_LABEL', 'Q_RU', 'qLang', 'qTr', 'qt', 'qn', 'qOwn', 'Q_ICONS', 'qIcon',
  'qVol', 'qBrandColor', 'qWithSel', 'qModel', 'qValidBase', 'qTitle', 'qSub', 'qSystemFact', 'qIncludesFor', 'qIncludesShared',
  'qExtras', 'qToday',
  // the A4 sheet and its PDF
  'qHotCold', 'qSheetText', 'qTitlePx', 'qMark', 'qRing', 'qFeatured', 'qSheetMast', 'qSheetPrice', 'qSheetWarranty', 'qSheetRibbon', 'qSheetCard',
  'qSheetIncludes', 'qSheetBottom', 'qSheetFooter', 'qSheetWrap', 'qSheetList', 'qFitSheet',
  'Q_FONT_CSS', 'Q_FONT_CSS_RU', 'Q_PDF_SCALE', 'qFontsPromise', 'qSleep', 'qB64', 'qDataUrl', 'qFontBlocks', 'qEmbedFonts',
  'qEmbedLogo', 'qSheetLooksRight', 'qRenderPdf', 'qJpegPdf',
];
const ALSO = { Q_NAVY: ['Q_INK', 'Q_MUTED', 'Q_HAIR'], Q_ORANGE: ['Q_AMBER', 'Q_SKY', 'Q_BLUE'], qFontsPromise: ['qFontsRuPromise', 'qLogoPromise'] };

// ---------------------------------------------------------------- lifting declarations out of index.html
// The same reading as scripts/price-model.mjs, which lifts only data and simple functions; the sheet's PDF code has
// regular expressions with quotes and braces in them (/url\((['"]?)…/, /@font-face\s*\{[^}]*\}/), so this one also
// steps over a regex literal.
const REGEX_BEFORE = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const REGEX_WORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await']);
// at a `/` that is not a comment: the index of the regex literal's last character, or -1 when it is a division
function skipRegex(src, i, prev) {
  if (!REGEX_BEFORE.has(prev)) {
    if (!/[A-Za-z_$]/.test(prev)) return -1;
    let k = i - 1;
    while (k >= 0 && /\s/.test(src[k])) k--;
    let e = k;
    while (k >= 0 && /[A-Za-z_$0-9]/.test(src[k])) k--;
    if (!REGEX_WORDS.has(src.slice(k + 1, e + 1))) return -1;
  }
  let j = i + 1, cls = false;
  for (; j < src.length; j++) {
    const ch = src[j];
    if (ch === '\\') { j++; continue; }
    if (ch === '\n') return -1;
    if (ch === '[') cls = true;
    else if (ch === ']') cls = false;
    else if (ch === '/' && !cls) break;
  }
  while (/[a-z]/.test(src[j + 1] || '')) j++;
  return j;
}
// From `start` (at a `{`), the index just after its matching `}`: skips strings, template literals, comments, regexes.
function matchBrace(src, start) {
  let depth = 0, prev = '';
  const tpl = []; // brace depth at which each open template literal's ${ began
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 1; continue; }
    if (c === "'" || c === '"') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
      prev = c;
      continue;
    }
    if (c === '`' || (c === '}' && tpl.length && tpl[tpl.length - 1] === depth)) {
      if (c === '}') tpl.pop();
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') { i++; continue; }
        if (src[i] === '`') break;
        if (src[i] === '$' && src[i + 1] === '{') { tpl.push(depth); i++; break; }
      }
      prev = src[i] === '`' ? '`' : '{';
      continue;
    }
    if (c === '/') {
      const end = skipRegex(src, i, prev);
      if (end > 0) { i = end; prev = '/'; continue; }
    }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i + 1; }
    if (!/\s/.test(c)) prev = c;
  }
  throw new Error('unbalanced braces from offset ' + start);
}
// The source of one top-level `const NAME = …;` or `(async) function NAME(…) {…}` (at the start of a line).
function declaration(html, name) {
  const re = new RegExp('^(?:const|let|var)\\s+' + name + '\\s*=|^(?:async\\s+)?function\\s+' + name + '\\s*\\(', 'gm');
  const hits = [...html.matchAll(re)];
  if (hits.length !== 1) throw new Error(`index.html: expected one top-level declaration of ${name}, found ${hits.length}`);
  const at = hits[0].index;
  if (/function/.test(hits[0][0])) return html.slice(at, matchBrace(html, html.indexOf('{', at)));
  let i = at + hits[0][0].length;
  while (/\s/.test(html[i])) i++;
  const end = html[i] === '{' ? matchBrace(html, i) : statementEnd(html, i);
  return html.slice(at, end).replace(/;?\s*$/, ';');
}
// the `;` that ends a statement, outside strings and brackets (Q_DISPLAY is a string with `;` in it)
function statementEnd(src, i) {
  let depth = 0;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === "'" || c === '"' || c === '`') { for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ';' && depth === 0) return i;
  }
  throw new Error('no end of statement from offset ' + i);
}
// The lifted declarations, run in a function of their own: what they share (sel, currentLang, the font cache) is theirs.
function lift(html) {
  const code = NEEDED.map(n => declaration(html, n).replace(/^(?:const|let) /, 'var ')).join('\n\n');
  // the logo, from admin/; the language of the sheet is set from outside before each use
  // A quote of the admin's own (the flange, below) is drawn by the same pieces of the sheet, with its own title and
  // sub-title in the mast and the few words of the sheet that differ (the chips, the warranty's label): __withOwn sets
  // them while the piece is drawn. Without it every piece is the site's own.
  const make = new Function(`${code}
;Q_LOGO = ${JSON.stringify(LOGO)};
function __lang(l) { currentLang = l === 'ru' ? 'ru' : 'he'; }
var __own = null;
(function () {
  var title = qTitle, sub = qSub, tr = qTr, tt = t;
  var word = function (he) { return __own && __own.words && Object.prototype.hasOwnProperty.call(__own.words, he); };
  qTitle = function (m, lang) { return __own ? __own.title : title(m, lang); };
  qSub = function (m, lang) { return __own ? __own.sub : sub(m, lang); };
  qTr = function (he, lang) { return word(he) ? __own.words[he] : tr(he, lang); };
  t = function (he) { return word(he) ? __own.words[he] : tt(he); };
})();
function __withOwn(own, draw) { var was = __own; __own = own; try { return draw(); } finally { __own = was; } }
return { ${NEEDED.concat(...Object.values(ALSO)).join(', ')}, __lang, __withOwn };`);
  return make();
}

// ---------------------------------------------------------------- what the admin adds to the site's quote
// The reasons with a button in the step "המחיר". `he` is what the quote says in Hebrew (and what the admin shows, through
// ru.js for Iliya); `ru` is what a Russian quote says. A reason typed by hand ("other") is shown as written.
// The additions of a quote. `shown`: priced lines that the customer's sheet always lists when they are chosen (Moshe
// 12.12.2026: the stand at the site's price, the pipe by the metre); the others are in the price, and are listed only
// when "להראות ללקוח את פירוט התוספות" is on.
const REASONS = [
  { k: 'stand', he: 'מעמד מגולוון חדש', ru: 'Новая оцинкованная подставка', shown: true },
  { k: 'pipe', he: 'צנרת מים וחשמל', ru: 'Трубы для воды и электричества', shown: true },
  { k: 'move', he: 'העברת הדוד למקום אחר', ru: 'Перенос бойлера на другое место' },
  { k: 'drill', he: 'קדיחה חדשה', ru: 'Новое сверление' },
  { k: 'hard', he: 'התקנה מורכבת', ru: 'Сложный монтаж' },
  { k: 'out2', he: 'פירוק דוד נוסף', ru: 'Демонтаж ещё одного бойлера' },
  { k: 'in2', he: 'התקנת דוד נוסף', ru: 'Установка ещё одного бойлера' },
  { k: 'filter', he: 'סנן אבנית', ru: 'Фильтр от накипи' },
  { k: 'mixer', he: 'מערבל מים', ru: 'Смеситель воды' },
  { k: 'reducer', he: 'מקטין לחץ', ru: 'Редуктор давления' },
  { k: 'discount', he: 'הנחה', ru: 'Скидка', minus: true },
  { k: 'other', he: 'אחר', ru: '' },
];
const REASON = Object.fromEntries(REASONS.map(r => [r.k, r]));

// ---------------------------------------------------------------- the flange (החלפת פלאנץ׳, Moshe 13.12.2026)
// Not one of the calculator's products, so its prices and words live here; the site's sheet draws it (its mast with this
// title, sub-title and chips, its cards with "אחריות על העבודה" in place of the manufacturer's warranty, what is
// included, the payment and the footer). Three kinds, each a card like a brand's: the regular flange, Chromagen's, and
// an old Amcor boiler's (Moshe 15.12.2026: its flange fits only Amcor, so it is offered alone, `alone`).
// The prices include VAT; guf-himum.html shows the same prices (its cards, FAQ and footnote): change them together.
const FLANGE = {
  kinds: {
    regular: { price: 650, label: 'רגיל', color: '#0A1F3D',
      name: { he: 'פלאנץ׳ רגיל', ru: 'Обычный фланец' }, short: { he: 'רגיל', ru: 'обычный' },
      pos: { he: 'פתרון טוב למי שמחפש מחיר נגיש', ru: 'Хорошее решение по доступной цене' } },
    chromagen: { price: 750, label: 'כרומגן', color: '#DC2626',
      name: { he: 'פלאנץ׳ כרומגן', ru: 'Фланец Chromagen' }, short: { he: 'כרומגן', ru: 'Chromagen' },
      pos: { he: 'למי שרוצה ראש שקט לשנים', ru: 'Для тех, кто хочет спокойствия на годы' } },
    amcor: { price: 750, label: 'אמקור', color: '#0F766E', alone: true,
      name: { he: 'פלאנץ׳ אמקור', ru: 'Фланец Amcor' }, short: { he: 'אמקור', ru: 'Amcor' },
      pos: { he: 'לדוד אמקור מהדגמים הישנים', ru: 'Для старого бойлера Amcor' } },
  },
  tile: 100, // a boiler on a tile roof: Iliya chooses the roof, and the price of each kind goes up by this
  title: { he: 'החלפת פלאנץ׳', ru: 'Замена фланца' },
  sub: { he: 'גוף חימום ותרמוסטט חדשים, וניקוי אבנית מהדוד', ru: 'Новые ТЭН и термостат, чистка от накипи' },
  // what every kind includes (Moshe's list, with the Italian thermostat and the heat accelerator since 15.12.2026;
  // "תרמוסטט" as guf-himum.html writes it)
  includes: [
    { he: 'פלאנץ׳ חדש', ru: 'Новый фланец' },
    { he: 'גוף חימום חדש', ru: 'Новый ТЭН' },
    { he: 'תרמוסטט איטלקי חדש', ru: 'Новый итальянский термостат' },
    { he: 'מאיץ חום', ru: 'Ускоритель нагрева' },
    { he: 'ניקוי כל האבנית מהדוד', ru: 'Чистка бойлера от всей накипи' },
    { he: 'בדיקת נזילות וחשמל', ru: 'Проверка на протечки и электрики' },
  ],
  // what Chromagen's flange has (Moshe 15.12.2026: less limescale builds up on it, a magnesium anode that protects the
  // boiler from rust inside, a good heating element, a material that does not rust); on the sheet when it is offered
  plus: {
    title: { he: 'היתרונות של פלאנץ׳ כרומגן', ru: 'Преимущества фланца Chromagen' },
    items: [
      { he: 'מבנה שמצמצם הצטברות אבנית', ru: 'Конструкция, уменьшающая отложение накипи' },
      { he: 'אנודת מגנזיום שמגינה על הדוד מחלודה', ru: 'Магниевый анод защищает бойлер от ржавчины' },
      { he: 'גוף חימום איכותי', ru: 'Качественный ТЭН' },
      { he: 'עשוי מחומר עמיד לחלודה', ru: 'Материал, устойчивый к ржавчине' },
    ],
  },
  // the words of the site's sheet that differ for this job: the mast's chips (as in the repair quotes) and the warranty
  words: {
    he: { 'כולל התקנה': 'כולל עבודה', 'כולל פינוי': 'כולל מע״מ', 'אחריות יצרן': 'אחריות' },
    ru: { 'כולל התקנה': 'Работа включена', 'כולל פינוי': 'НДС включён', 'אחריות יצרן': 'Гарантия' },
  },
  warranty: { he: 'על העבודה', ru: 'на работу' },
  where: { he: 'מיקום הדוד', ru: 'Расположение бойлера' },
  // the additions that fit this job (no stand, pipe, moving or second boiler)
  reasons: ['hard', 'filter', 'mixer', 'reducer', 'discount', 'other'],
};
const isFlange = q => !!q && q.product === 'flange';
// the strings of the parts the admin adds to the sheet
const WORDS = {
  to: { he: 'לכבוד', ru: 'Для' },
  addsTitle: { he: 'פירוט התוספות לעבודה', ru: 'Доплаты по этой работе' },
  addsNote: { he: 'המחירים בהצעה כבר כוללים את התוספות', ru: 'Цены в предложении уже включают эти доплаты' },
  tileStand: { he: 'מעמד לגג רעפים', ru: 'Подставка для черепичной крыши' },
  other: { he: 'תוספת לעבודה', ru: 'Доплата за работу' },
  meter: { he: 'מטר', ru: 'м' },
};
const word = (k, lang) => WORDS[k][lang === 'ru' ? 'ru' : 'he'];
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const BRANDS = ['chromagen', 'amisragaz', 'yardan'];
const ROOFS = ['flat', 'tile-in', 'tile-out', 'indoor'];
const whole = n => Number.isFinite(Number(n)) && String(n).trim() !== '' ? Math.round(Number(n)) : null;

// one addition as the sheet says it: its reason (in the quote's language) and its amount (a discount is negative).
// A line typed by hand says what was typed, or "an addition for the work" when only its amount was.
function addLabel(a, lang) {
  const r = REASON[a.k];
  if (!r || a.k === 'other') return String(a.r || '').trim() || word('other', lang);
  if (a.k === 'stand' && a.tile) return word('tileStand', lang);
  const name = lang === 'ru' ? r.ru : r.he;
  // the pipe by the metre: how many metres, at what price a metre
  if (a.k === 'pipe' && a.m && a.pp) return `${name} · ${a.m} ${word('meter', lang)} × ₪${a.pp}`;
  return name;
}

// ---------------------------------------------------------------- the engine
function engine(L, loadedAt) {
  const E = { L, loadedAt, REASONS, BRANDS };

  // the product as the site's model knows it; null when the site does not sell it (a size that is gone, say)
  E.spec = q => {
    if (!q || !q.product) return null;
    const p = q.product;
    if (p === 'flange') return { product: p, roof: ROOFS.includes(q.roof) ? q.roof : null }; // no size; any roof, or inside
    const base = L.qValidBase(p, q.volume, q.sysType === 'standard' ? 'standard' : 'regular', q.kolatType === 'iron' ? 'iron' : 'copper');
    if (!base) return null;
    const roofs = ['electric', 'boiler'].includes(p) ? ROOFS : ROOFS.filter(r => r !== 'indoor');
    base.roof = roofs.includes(q.roof) ? q.roof : null;
    return base;
  };
  // the sizes of a product, as the calculator offers them (boiler: also the slim 120 and 150)
  E.sizes = (product, kolatType) => {
    const V = L.VOLUMES;
    let vols = product === 'system' ? ((V.system || {})[kolatType === 'iron' ? 'iron' : 'copper'] || []) : (V[product] || []);
    vols = vols.map(String);
    if (product === 'boiler') vols = vols.flatMap(v => [v].concat(['120', '150'].includes(v) ? [v + 'slim'] : []));
    return vols.filter(v => E.spec({ product, volume: v, sysType: 'regular', kolatType }));
  };
  E.sizeLabel = v => L.Q_SIZE_LABEL[v] || String(v).replace('slim', '');
  E.hint = v => L.VOL_HINTS[v] || '';
  E.roofs = product => ['electric', 'boiler', 'flange'].includes(product) ? ['indoor', 'flat', 'tile-in', 'tile-out'] : ['flat', 'tile-in', 'tile-out'];
  E.FLANGE = FLANGE;

  // the site's prices for the additions the customer sees: the stand (₪349, ₪449 on a tile roof) and the pipe a metre
  const priceIn = x => { const f = /₪([\d,]+)/.exec(x || ''); return f ? whole(f[1].replace(/,/g, '')) : null; };
  E.standPrice = tile => priceIn(tile ? (L.STAND_BY_ROOF.system || {}).tile : (L.EXTRAS.system || []).find(x => x.indexOf('מעמד') === 0));
  E.pipePrice = priceIn((L.EXTRAS.system || []).find(x => x.indexOf('צנרת') !== -1 && x.indexOf('למטר') !== -1));

  // The quote: the site's model for the product and roof, the brands that were chosen, each with its price:
  // the site's price (with the roof), or the price typed for it, plus every addition and discount.
  // The pipe by the metre costs its metres times the site's price a metre (an older line kept only its amount).
  const additions = q => (q.adds || []).filter(a => REASON[a.k]).map(a => {
    const metres = a.k === 'pipe' ? whole(a.m) : null;
    return metres && E.pipePrice ? Object.assign({}, a, { m: metres, pp: E.pipePrice, amount: metres * E.pipePrice }) : Object.assign({}, a, { amount: whole(a.a) });
  }).filter(a => a.amount);
  E.compute = (q, lang) => {
    if (isFlange(q)) return flange(q, lang);
    L.__lang(lang);
    const spec = E.spec(q);
    const m = spec && L.qModel(spec);
    L.__lang('he');
    if (!m) return null;
    const adds = additions(q);
    const addSum = adds.reduce((s, a) => s + a.amount, 0);
    const want = Array.isArray(q.brands) && q.brands.length ? q.brands : BRANDS;
    const all = m.brands.map(b => {
      const own = q.base ? whole(q.base[b.base]) : null;
      return Object.assign({}, b, { featured: false, site: b.price, own, price: (own != null ? own : b.price) + addSum });
    });
    const brands = all.filter(b => want.includes(b.base));
    // the stand on this roof, as the site prices it (₪349, or ₪449 on a tile roof); none where it is in the price
    const money = (re, list) => { const f = (list || []).map(x => re.exec(x)).find(Boolean); return f ? whole(f[1].replace(/,/g, '')) : null; };
    const stand = money(/^מעמד.*?₪([\d,]+)/, m.extras);
    const pipe = money(/צנרת.*?₪([\d,]+) למטר/, m.extras);
    return { spec, m: Object.assign({}, m, { brands }), all, brands, adds, addSum, stand, pipe, lang: lang === 'ru' ? 'ru' : 'he' };
  };
  // The flange: each kind is a card like a brand's (its name and line in the sheet's language, and `label`, its name in
  // the admin); its price is the kind's, ₪100 more on a tile roof, or the price typed for it, plus the additions.
  function flange(q, lang) {
    const l = lang === 'ru' ? 'ru' : 'he', spec = E.spec(q);
    const adds = additions(q), addSum = adds.reduce((s, a) => s + a.amount, 0);
    const tile = /^tile/.test(spec.roof || '') ? FLANGE.tile : 0;
    const all = Object.keys(FLANGE.kinds).map(k => {
      const f = FLANGE.kinds[k], own = q.base ? whole(q.base[k]) : null;
      return { base: k, label: f.label, name: f.name[l], short: f.short[l], pos: f.pos[l], color: f.color, warranty: FLANGE.warranty[l],
        featured: false, site: f.price + tile, own, price: (own != null ? own : f.price + tile) + addSum };
    });
    let want = (Array.isArray(q.brands) ? q.brands : []).filter(k => FLANGE.kinds[k]);
    // a kind that fits only its own boiler (an old Amcor) is offered alone
    const alone = want.find(k => FLANGE.kinds[k].alone);
    if (alone) want = [alone];
    const brands = all.filter(b => want.includes(b.base));
    const m = { product: 'flange', flange: true, spec, roofLabel: '', extras: [], tileAdd: FLANGE.tile, brands };
    return { spec, m, all, brands, adds, addSum, stand: null, pipe: null, lang: l };
  }

  E.title = (c, lang) => {
    if (c.m.flange) return FLANGE.title[lang === 'ru' ? 'ru' : 'he'];
    L.__lang(lang); try { return L.qTitle(c.m, lang === 'ru' ? 'ru' : 'he'); } finally { L.__lang('he'); }
  };
  // the roof in words: the site's model keeps getRoofLabel()'s Hebrew, which the site translates on the page itself
  const ROOF_HE = { flat: 'גג שטוח', 'tile-in': 'גג רעפים — בתוך הרעפים', 'tile-out': 'גג רעפים — מחוץ לרעפים', indoor: 'בתוך הבית' };
  E.roofLabel = (roof, lang) => {
    L.__lang(lang); try { return L.qt(ROOF_HE[roof] || ''); } finally { L.__lang('he'); }
  };
  E.fileName = (c, q) => {
    L.__lang(c.lang);
    try {
      const fl = c.m.flange, b = c.brands.length === 1 ? c.brands[0] : null;
      const one = b ? ' - ' + (fl ? b.short : L.t(b.name)) : '';
      const to = String(q.name || '').trim() ? ' - ' + String(q.name).trim() : '';
      // the flange's name is written without its geresh (פלאנץ), like any punctuation a phone may change in a file's name
      const title = fl ? FLANGE.title[c.lang].replace(/׳/g, '') : L.qTitle(c.m);
      return `${L.qt('הצעת מחיר')} - ${title}${one}${to} - ${L.t('א.ר דודי שמש')}`.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
    } finally { L.__lang('he'); }
  };

  // ---- the A4 sheet: the site's own pieces (#ardudim-quote-js), put together for this quote
  E.sheetHTML = (c, q) => {
    const lang = c.lang, rtl = lang !== 'ru', m = c.m, n = c.brands.length, fl = !!m.flange;
    // the flange is drawn by the site's pieces with its own title, sub-title and words (see lift)
    const own = fl ? { title: FLANGE.title[lang], sub: FLANGE.sub[lang], words: FLANGE.words[lang] } : null;
    const draw = f => own ? L.__withOwn(own, f) : f();
    L.__lang(lang);
    try {
      const D = L.Q_DISPLAY, NAVY = L.Q_NAVY, MUTED = L.Q_MUTED, HAIR = L.Q_HAIR, INK = L.Q_INK;
      const to = String(q.name || '').trim();
      const meta = (to ? `${word('to', lang)}: <b style="color:${INK}">${esc(to)}</b> · ` : '') + `${L.qt('תאריך')}: <span dir="ltr">${L.qToday()}</span>`;
      const heading = `<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:4px 16px">
<div style="${D}font-size:27px;color:${NAVY}">${L.qMark(L.qt(n === 1 ? 'ההצעה <mark>שלך</mark>' : 'בחרו את האפשרות <mark>שמתאימה לכם</mark>'))}</div>
<div style="font-size:14px;font-weight:700;color:${MUTED}">${meta}</div>
</div>`;
      let cards;
      if (n === 1) {
        // one brand: the wide card of the site's single quote (qSheetSingle), its ring and amber block as elements
        // (qFeatured: a box-shadow came out wrong in the PDF that Safari makes)
        const b = c.brands[0];
        cards = `<div data-card style="position:relative;display:flex;margin-top:26px;background:#fff;border-radius:20px">${L.qFeatured(rtl)}
<div style="width:250px;flex-shrink:0;box-sizing:border-box;background:${b.color};border-radius:${rtl ? '0 20px 20px 0' : '20px 0 0 20px'};padding:24px 24px;display:flex;flex-direction:column;justify-content:center;gap:8px;color:#fff">
<div style="${D}font-size:${fl ? 34 : 40}px;line-height:1.05">${L.t(b.name)}</div>
<div style="font-size:15px;font-weight:600;line-height:1.4">${L.t(b.pos)}</div>
</div>
<div style="flex-grow:1;display:flex;align-items:center;justify-content:space-evenly;gap:12px;padding:20px 16px">
<div style="display:flex;flex-direction:column;align-items:center">${L.qSheetPrice(b, true)}</div>
<div style="align-self:stretch;border-${rtl ? 'right' : 'left'}:2px dashed #E9E1D4"></div>
<div style="display:flex;align-items:center;gap:10px">${draw(() => L.qSheetWarranty(b, 18))}</div>
</div>
</div>`;
      } else {
        cards = `<div data-cards style="position:relative;z-index:0;display:grid;grid-template-columns:repeat(${n},minmax(0,1fr));gap:16px;margin-top:26px">${c.brands.map(b => draw(() => L.qSheetCard(b, rtl))).join('')}</div>`;
      }
      // what the price is for: the system's type and the roof (an unknown roof stays a line in "תוספות לפי הצורך")
      const facts = [];
      if (m.product === 'system') facts.push([L.qt('סוג מערכת'), L.qSystemFact(m)]);
      if (m.product === 'super') facts.push([L.qt('סוג מערכת'), 'Super · ' + L.qt(L.superConfigLabel(m.spec.roof ? (m.spec.roof.indexOf('tile') === 0 ? 'tile' : m.spec.roof) : null))]);
      if (m.spec.roof) facts.push([fl ? FLANGE.where[lang] : L.qt('גג'), L.qt(ROOF_HE[m.spec.roof] || m.roofLabel)]);
      const factsHTML = facts.length ? `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:${n === 1 ? 20 : 18}px">${facts.map(([k, v]) => `<div style="position:relative;display:flex;align-items:baseline;gap:6px;padding:7px 14px;border-radius:12px;background:#fff;font-size:15px">${L.qRing(1.5, HAIR, 12)}<span style="font-weight:700;color:${MUTED}">${k}:</span><span style="font-weight:800;color:${INK}">${v}</span></div>`).join('')}</div>` : '';
      // the additions on the sheet: the stand and the pipe whenever they are in the quote, the others only when the
      // breakdown was asked for (the price on the cards includes them all)
      const shown = q.show ? c.adds : c.adds.filter(a => REASON[a.k] && REASON[a.k].shown);
      const addsHTML = shown.length ? `<div data-adds style="position:relative;padding:14px 22px 15px;background:#fff;border-radius:20px;display:flex;flex-direction:column;gap:7px">${L.qRing(1.5, HAIR, 20)}
<div style="display:flex;align-items:center;gap:10px">
<span style="display:flex;width:30px;height:30px;align-items:center;justify-content:center;border-radius:9px;background:${NAVY}">${L.qIcon('plus', { size: 17, color: L.Q_AMBER })}</span>
<div style="${D}font-size:20px;color:${NAVY}">${word('addsTitle', lang)}</div>
</div>
${shown.map(a => `<div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px;font-size:15.5px"><span style="font-weight:700;color:${INK}">${esc(addLabel(a, lang))}</span><b style="font-weight:800;color:${a.amount < 0 ? '#15803D' : '#9A3412'};white-space:nowrap" dir="ltr">${a.amount < 0 ? '−' : '+'}₪${L.qn(Math.abs(a.amount))}</b></div>`).join('')}
<div style="font-size:13px;font-weight:600;color:${MUTED}">${word('addsNote', lang)}</div>
</div>` : '';
      // the site's "תוספות לפי הצורך": without a line that the quote already prices as an addition, and never the tile
      // roof line (Moshe 12.12.2026: he prices the roof in the quote himself, and the line read as a second charge)
      const has = k => c.adds.some(a => a.k === k);
      const extras = (m.extras || []).filter(x => !((x.indexOf('מעמד') === 0 && has('stand')) || (x.indexOf('צנרת') !== -1 && has('pipe'))));
      const items = fl ? FLANGE.includes.map(x => x[lang]) : L.qSheetList(m, n === 1 ? L.qIncludesFor(m, c.brands[0]) : L.qIncludesShared(m));
      // the flange: what Chromagen's adds, when it is offered (in its colour, like its card)
      const red = (FLANGE.kinds.chromagen || {}).color;
      const plusHTML = fl && c.brands.some(b => b.base === 'chromagen') ? `<div data-plus style="position:relative;padding:14px 22px 16px;background:#fff;border-radius:20px;display:flex;flex-direction:column;gap:10px">${L.qRing(1.5, HAIR, 20)}
<div style="display:flex;align-items:center;gap:10px">
<span style="display:flex;width:30px;height:30px;align-items:center;justify-content:center;border-radius:9px;background:${red}">${L.qIcon('star', { size: 16, color: '#fff', fill: true })}</span>
<div style="${D}font-size:20px;color:${NAVY}">${FLANGE.plus.title[lang]}</div>
</div>
<ul style="list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:24px;row-gap:8px">${FLANGE.plus.items.map(x => `<li style="display:flex;align-items:center;gap:10px;margin:0;padding:0"><span style="display:flex;flex-shrink:0;width:22px;height:22px;align-items:center;justify-content:center;border-radius:50%;background:#FEE2E2">${L.qIcon('check', { size: 13, color: red, width: 3 })}</span><span style="font-size:16px;font-weight:600;color:${INK}">${x[lang]}</span></li>`).join('')}</ul>
</div>` : '';
      return L.qSheetWrap(`${draw(() => L.qSheetMast(m, rtl))}
${L.qHotCold(10)}
<div data-main style="flex-grow:1;min-height:0;display:flex;flex-direction:column;justify-content:space-between;gap:18px;padding:20px 48px 20px">
<div style="position:relative;z-index:0">${heading}${cards}${factsHTML}</div>
${addsHTML}
${L.qSheetIncludes(L.qt(n === 1 ? 'מה כלול במחיר' : 'מה כלול בכל אחת מההצעות'), items)}
${plusHTML}
${L.qSheetBottom(Object.assign({}, m, { extras }), false)}
</div>
${L.qSheetFooter()}`);
    } finally { L.__lang('he'); }
  };

  // ---- in the browser: the sheet laid out on one A4 page, and its PDF
  let holder = null;
  E.build = (c, q) => {
    if (!holder) {
      // inside a box of no size that clips it: on a right-to-left page a sheet put far to the left would widen the page
      // (the screen then jumps sideways), and qFitSheet moves the holder to left:-10000px while it measures
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;overflow:hidden;pointer-events:none';
      box.setAttribute('aria-hidden', 'true');
      holder = document.createElement('div');
      holder.id = 'q-print-root';
      holder.setAttribute('translate', 'no'); // the admin's Russian must not touch the customer's sheet
      holder.style.cssText = 'position:absolute;left:0;top:0;width:793px';
      box.appendChild(holder);
      document.body.appendChild(box);
    }
    holder.innerHTML = E.sheetHTML(c, q);
    L.__lang(c.lang);
    let zoom = 1;
    try { zoom = L.qFitSheet(holder); } finally { L.__lang('he'); }
    return { sheet: holder.querySelector('.qs'), zoom, name: E.fileName(c, q) };
  };
  // the fonts the sheet uses, before it is measured (a fallback font is wider: the fit would zoom for nothing)
  E.fonts = lang => {
    if (typeof document === 'undefined' || !document.fonts) return Promise.resolve();
    if (lang === 'ru' && !document.getElementById('q-font-ru')) {
      const l = document.createElement('link');
      l.id = 'q-font-ru';
      l.rel = 'stylesheet';
      l.href = L.Q_FONT_CSS_RU;
      document.head.appendChild(l);
    }
    const want = ["400 20px 'Secular One'", "700 16px 'Assistant'", "800 16px 'Assistant'"].concat(lang === 'ru' ? ["700 20px 'Rubik'"] : []);
    return Promise.race([Promise.all(want.map(f => document.fonts.load(f, lang === 'ru' ? 'Бойлер' : 'דוד').catch(() => null))), new Promise(r => setTimeout(r, 4000))]);
  };
  E.pdf = async (c, q) => {
    await E.fonts(c.lang);
    const b = E.build(c, q);
    const sheet = b.sheet.cloneNode(true); // the holder can be reused while this renders
    const blob = await L.qRenderPdf(sheet, b.name, b.zoom);
    return { blob, name: b.name + '.pdf' };
  };
  return E;
}

// ---------------------------------------------------------------- loading
let loading = null, loadedAt = 0;
function load() {
  if (loading && Date.now() - loadedAt < FRESH_MS) return loading;
  const prev = loading;
  loading = fetch(SITE_PAGE, { cache: 'no-cache' })
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
    .then(html => { loadedAt = Date.now(); return engine(lift(html), loadedAt); })
    .catch(e => { loading = null; if (prev) return prev; throw e; }); // offline: the prices read before still serve
  return loading;
}

root.ArdudimQuote = { load, fromHtml: html => engine(lift(html), Date.now()), REASONS, REASON, FLANGE, addLabel, declaration };
})(typeof window !== 'undefined' ? window : globalThis);
