#!/usr/bin/env node
// scripts/check-price-table.mjs — fails (exit 1) if the price list of mehshvon-mehirim.html, or the pipe price in the
// FAQ answer of mehshvon-mehirim.html or index.html, differs from what the calculator in index.html computes,
// or if a word of the list has no Russian in the page's I18N. Changes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { buildPages, ROOT } from './price-model.mjs';

const fail = [];
try {
  const r = buildPages();
  const page = fs.readFileSync(path.join(ROOT, 'mehshvon-mehirim.html'), 'utf8');
  // row by row: slug and price on the page against the model
  const onPage = new Map([...page.matchAll(/<td class="pt-price"><bdi>([^<]+)<\/bdi><\/td><td><a class="pt-link" href="https:\/\/ardudim\.co\.il\/\?p=([^"]+)"/g)].map(x => [x[2], x[1]]));
  const want = new Map(r.groups.flatMap(g => g.rows.map(x => [x.slug, x.priceText])));
  for (const [slug, price] of want) if (onPage.get(slug) !== price) fail.push(`?p=${slug}: page ${onPage.get(slug) || 'missing'}, calculator ${price}`);
  for (const slug of onPage.keys()) if (!want.has(slug)) fail.push(`?p=${slug}: on the page, not in the calculator`);
  if (r.priceChanged) fail.push('the list was written from other prices (its v= hash differs): run scripts/build-price-table.mjs');
  for (const [f, text] of Object.entries(r.files)) {
    if (fs.readFileSync(path.join(ROOT, f), 'utf8') !== text) fail.push(`${f}: differs from what build-price-table.mjs writes (pipe ${r.pipe}/m or the list's markup)`);
  }
  // every data-i18n key of the list has he + ru in I18N, and its Hebrew is the text on the page
  const i18n = page.slice(page.indexOf('var I18N'));
  const region = page.slice(page.indexOf('<!-- PRICE-TABLE:START'), page.indexOf('<!-- PRICE-TABLE:END'));
  for (const [, key, he] of new Set([...region.matchAll(/data-i18n="([^"]+)">([^<]*)</g)].map(x => x.slice(0, 3)))) {
    const m = new RegExp('\\b' + key + ":\\{he:'([^']*)',ru:'([^']*)'\\}").exec(i18n);
    if (!m) fail.push(`I18N has no ${key} (he + ru)`);
    else if (m[1] !== he) fail.push(`I18N ${key}.he is "${m[1]}", the list says "${he}"`);
    else if (!m[2]) fail.push(`I18N ${key}.ru is empty`);
  }
  if (!fail.length) console.log(`price list OK: ${want.size} rows match the calculator, pipe ${r.pipe}/m, date ${r.date}`);
} catch (e) {
  fail.push(e.message);
}
if (fail.length) { console.error('check-price-table FAILED:\n  ' + fail.join('\n  ')); process.exit(1); }
