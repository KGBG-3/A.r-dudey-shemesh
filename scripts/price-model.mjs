// scripts/price-model.mjs — the calculator's own price model, read out of index.html and run in Node (no npm, Node 18+).
// Used by build-price-table.mjs and check-price-table.mjs. PRICES and the quote model live only in index.html:
// this file copies nothing, it lifts the named top-level declarations out of index.html's scripts and runs them.
// A declaration that is missing (renamed, moved into a closure) is an error, so a change to the model fails loudly
// here instead of leaving an old table on the site.
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Every top-level declaration the price rows need, exactly as index.html has them.
const NEEDED = [
  'SUPER_PRICE', 'PRICES', 'INCLUDES', 'SUPER_INCLUDES', 'superIncludes', 'EXTRAS', 'STAND_BY_ROOF', 'extrasFor',
  'BRAND_INFO', 'PRODUCT_LABELS', 'VOLUMES', 'VOL_HINTS', 'ROOF_SURCHARGE', 'TILE_STAND_ADD', 'tileSurcharge',
  'getProductPrices', 'getRoofSurcharge', 'Q_SIZE_LABEL', 'Q_LANDING', 'qn', 'qOwn', 'qVol', 'qWithSel', 'qModel',
  'qLandingSlug', 'qValidBase', 'qParseP',
];

// From `start` (at a `{`), the index just after its matching `}`: skips strings, template literals, comments.
function matchBrace(src, start) {
  let depth = 0;
  const tpl = []; // brace depth at which each open template literal's ${ began
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 1; continue; }
    if (c === "'" || c === '"') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
      continue;
    }
    if (c === '`' || (c === '}' && tpl.length && tpl[tpl.length - 1] === depth)) {
      if (c === '}') tpl.pop();
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') { i++; continue; }
        if (src[i] === '`') break;
        if (src[i] === '$' && src[i + 1] === '{') { tpl.push(depth); i++; break; }
      }
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i + 1; }
  }
  throw new Error('unbalanced braces from offset ' + start);
}

// The source of one top-level `const NAME = …;` or `function NAME(…) {…}` (at the start of a line).
function declaration(html, name) {
  const re = new RegExp('^(?:const|let|var)\\s+' + name + '\\s*=|^function\\s+' + name + '\\s*\\(', 'gm');
  const hits = [...html.matchAll(re)];
  if (hits.length !== 1) throw new Error(`index.html: expected one top-level declaration of ${name}, found ${hits.length}`);
  const at = hits[0].index;
  if (hits[0][0].startsWith('function')) return html.slice(at, matchBrace(html, html.indexOf('{', at)));
  // const: up to the `;` that ends the statement (after any braces of an object literal)
  let i = hits[0].index + hits[0][0].length;
  while (/\s/.test(html[i])) i++;
  const end = html[i] === '{' ? matchBrace(html, i) : html.indexOf(';', i);
  return html.slice(at, end).replace(/;?\s*$/, ';');
}

export function loadModel(file = path.join(ROOT, 'index.html')) {
  const html = fs.readFileSync(file, 'utf8');
  const code = NEEDED.map(n => declaration(html, n).replace(/^const |^let /, 'var ')).join('\n\n');
  // Only what the quote's texts need: the rows use prices, volumes and slugs, never these strings.
  const ctx = {
    sel: { product: null, sysType: null, kolatType: null, volume: null, roofType: null, tilePos: null, access: new Set(), brand: null },
    t: s => s, qt: s => s, warrantyLabel: () => '', qBrandColor: () => '', getRoofLabel: () => '',
  };
  vm.createContext(ctx);
  vm.runInContext(code + '\n;globalThis.__m = { ' + NEEDED.join(', ') + ' };', ctx, { filename: 'index.html (declarations)' });
  return ctx.__m;
}

// The groups of the price list: every product the calculator sells, in the order of its first step.
// Sizes come from the calculator's own lists (VOLUMES, plus the slim heat exchangers that qValidBase accepts).
export function priceRows(M) {
  const groups = [];
  const one = (spec) => {
    if (!spec) throw new Error('qValidBase refused a size from VOLUMES');
    const m = M.qModel(spec);
    if (!m || !m.brands.length) throw new Error('qModel has no prices for ' + JSON.stringify(spec));
    const slug = M.qLandingSlug(spec);
    const back = M.qParseP(slug);
    if (!back || back.product !== spec.product || String(back.volume) !== String(spec.volume) || back.sysType !== spec.sysType || back.kolatType !== spec.kolatType)
      throw new Error('?p=' + slug + ' does not open the same product');
    const min = Math.min(...m.brands.map(b => b.price));
    return { slug, product: spec.product, volume: String(spec.volume), std: spec.sysType === 'standard', kolatType: spec.kolatType,
             price: min, priceText: '₪' + M.qn(min) };
  };
  const simple = (product) => {
    let vols = (M.VOLUMES[product] || []).map(String);
    if (product === 'boiler') vols = vols.flatMap(v => [v].concat(['120', '150'].includes(v) ? [v + 'slim'] : []));
    if (!vols.length) throw new Error('VOLUMES has no sizes for ' + product);
    groups.push({ id: product, rows: vols.map(v => one(M.qValidBase(product, v, null, null))) });
  };
  ['electric', 'solar', 'boiler', 'kolat_copper', 'kolat_iron'].forEach(simple);
  ['copper', 'iron'].forEach(k => {
    const rows = [];
    (M.VOLUMES.system[k] || []).forEach(v => {
      rows.push(one(M.qValidBase('system', v, 'regular', k)), one(M.qValidBase('system', v, 'standard', k)));
    });
    groups.push({ id: 'system_' + k, rows });
  });
  simple('super');
  // Every product of the calculator is in a group (a new product in PRODUCT_LABELS needs a group here and its words in I18N)
  const covered = new Set(groups.flatMap(g => g.rows.map(r => r.product)));
  const missing = Object.keys(M.PRODUCT_LABELS).filter(p => !covered.has(p));
  if (missing.length) throw new Error('products with no table: ' + missing.join(', '));
  return groups;
}

// The pipe extra (₪ per metre) from the calculator's EXTRAS: every pipe line must say the same price.
export function pipePrice(M) {
  const found = new Set();
  Object.values(M.EXTRAS).flat().forEach(s => { const m = /צנרת.*?₪([\d,]+) למטר/.exec(s); if (m) found.add(m[1]); });
  if (found.size !== 1) throw new Error('EXTRAS: expected one pipe price per metre, found ' + [...found].join(' / '));
  return '₪' + [...found][0];
}

export function rowsHash(groups) {
  const flat = groups.flatMap(g => g.rows.map(r => `${g.id}|${r.slug}|${r.price}`)).join('\n');
  return crypto.createHash('sha256').update(flat).digest('hex').slice(0, 12);
}

// ---------------------------------------------------------------- the price list in mehshvon-mehirim.html
// Hebrew in the HTML; every word has a data-i18n key whose Russian is in the page's I18N (pt_*), so the build writes
// no Russian and never touches I18N. Numbers and slugs come from the model.
const CAPTION = {
  electric: 'דוד חשמל', solar: 'דוד שמש', boiler: 'מחליף חום', kolat_copper: 'קולט נחושת', kolat_iron: 'קולט ברזל',
  system_copper: 'מערכת מלאה – קולט נחושת', system_iron: 'מערכת מלאה – קולט ברזל', super: 'מערכת Super',
};
const span = (key, he) => `<span data-i18n="${key}">${he}</span>`;
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

function rowLabel(M, r) {
  // main: the size (number and unit never split over two lines); sub: what the calculator adds to it (slim, the boiler it fits, standard, EXTRA collectors)
  let main, sub = [];
  if (r.product === 'kolat_copper' || r.product === 'kolat_iron') {
    const n = (String(M.VOL_HINTS[r.volume] || '').match(/\d+/) || [])[0];
    if (!M.Q_SIZE_LABEL[r.volume] || !n) throw new Error('no size label for ' + r.slug);
    main = [span('pt_size_' + r.volume, esc(M.Q_SIZE_LABEL[r.volume]))];
    sub = [span('pt_for', 'לדוד') + ` <bdi>${n}</bdi>&nbsp;` + span('pt_l', 'ליטר')];
  } else {
    const n = r.volume.replace('slim', '');
    main = [`<bdi>${n}</bdi>&nbsp;` + span('pt_l', 'ליטר')];
    if (r.volume.endsWith('slim')) sub.push(span('pt_slim', 'צר וארוך'));
    if (r.std) sub.push(span('pt_std', 'תקן מלא'));
    if (r.product === 'system' && r.kolatType === 'iron' && n === '200') sub.push(span('pt_extra', 'קולט EXTRA (2 קולטים)'));
  }
  return { main: main.join(''), sub: sub.join(', ') };
}

export function renderTable(M, groups, date) {
  const out = [];
  out.push(`<!-- PRICE-TABLE:START v=${rowsHash(groups)} — written by scripts/build-price-table.mjs from index.html; do not edit by hand -->`);
  out.push('<div class="pt-grid">');
  for (const g of groups) {
    if (!CAPTION[g.id]) throw new Error('no caption for group ' + g.id);
    const cap = span('pt_cap_' + g.id, CAPTION[g.id]);
    out.push(`<table class="pt-table">`);
    out.push(`<caption>${cap}</caption>`);
    out.push(`<thead><tr><th scope="col">${span('pt_th_size', 'גודל')}</th><th scope="col">${span('pt_th_from', 'החל מ־')}</th><th scope="col">${span('pt_th_more', 'פרטים')}</th></tr></thead>`);
    out.push('<tbody>');
    for (const r of g.rows) {
      const l = rowLabel(M, r);
      const name = cap + ' ' + l.main + (l.sub ? ', ' + l.sub : '');
      // the space keeps the size and its note apart in the page's plain text (for search engines); <small> is a block, so nothing moves
      out.push(`<tr><th scope="row">${l.main}${l.sub ? ` <small>${l.sub}</small>` : ''}</th>` +
        `<td class="pt-price"><bdi>${r.priceText}</bdi></td>` +
        `<td><a class="pt-link" href="https://ardudim.co.il/?p=${r.slug}">${span('pt_more', 'לפרטי המחיר')}<span class="pt-vh"> – ${name}</span></a></td></tr>`);
    }
    out.push('</tbody>');
    out.push('</table>');
  }
  out.push('</div>');
  out.push(`<p class="pt-note">${span('pt_note', 'המחירים לגג שטוח, ובדוד חשמל ומחליף חום גם להתקנה בתוך הבית. כולל מע״מ. מעודכן ל־')}<bdi data-price="updated">${date}</bdi></p>`);
  out.push('<!-- PRICE-TABLE:END -->');
  return out.join('\n');
}

const START = /<!-- PRICE-TABLE:START v=([0-9a-f]+)[^>]*-->/;
const END = '<!-- PRICE-TABLE:END -->';

export function israelDate(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', day: 'numeric', month: 'numeric', year: 'numeric' })
    .formatToParts(d).map(x => [x.type, x.value]));
  return `${Number(p.day)}.${Number(p.month)}.${p.year}`;
}

// The pipe price (₪ per metre) in an FAQ answer: <bdi data-price="pipe">₪70</bdi> in the HTML and "(₪70 למטר)" in JSON-LD.
function setPipe(html, pipe) {
  return html
    .replace(/(<bdi data-price="pipe">)[^<]*(<\/bdi>)/g, `$1${pipe}$2`)
    .replace(/(<script type="application\/ld\+json">[\s\S]*?<\/script>)/g, b => b.replace(/\(₪[\d,]+ למטר\)/g, `(${pipe} למטר)`));
}

// The new contents of the two pages: { 'mehshvon-mehirim.html': …, 'index.html': … }, and what changed.
// opts.date: the date to write (default: the one on the page while the prices are the same, else today in Israel).
export function buildPages(opts = {}) {
  const M = loadModel();
  const groups = priceRows(M), hash = rowsHash(groups), pipe = pipePrice(M);
  const files = { 'mehshvon-mehirim.html': null, 'index.html': null };
  for (const f of Object.keys(files)) files[f] = fs.readFileSync(path.join(ROOT, f), 'utf8');
  const page = files['mehshvon-mehirim.html'];
  const m = START.exec(page), e = page.indexOf(END);
  if (!m || e < m.index) throw new Error('mehshvon-mehirim.html: PRICE-TABLE:START / END markers not found');
  const oldDate = (/<bdi data-price="updated">([^<]+)<\/bdi>/.exec(page.slice(m.index, e)) || [])[1];
  const priceChanged = m[1] !== hash;
  const date = opts.date || (priceChanged || !oldDate ? israelDate() : oldDate);
  files['mehshvon-mehirim.html'] = page.slice(0, m.index) + renderTable(M, groups, date) + page.slice(e + END.length);
  for (const f of Object.keys(files)) {
    if (!files[f].includes('data-price="pipe"')) throw new Error(f + ': no <bdi data-price="pipe"> in the FAQ answer');
    files[f] = setPipe(files[f], pipe);
  }
  return { files, groups, hash, pipe, date, priceChanged, M };
}
