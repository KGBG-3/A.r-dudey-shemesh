#!/usr/bin/env node
// scripts/build-price-table.mjs — rewrites the price list of mehshvon-mehirim.html (between <!-- PRICE-TABLE:START … -->
// and <!-- PRICE-TABLE:END -->) and the pipe price in the FAQ answer of both pages, from PRICES and the quote model
// in index.html. The date "מעודכן ל־" changes only when a price in the list changed.
//   node scripts/build-price-table.mjs              (run from anywhere; writes the files that changed)
//   node scripts/build-price-table.mjs --date 2.12.2026   (write this date)
// Then run scripts/check-price-table.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { buildPages, ROOT } from './price-model.mjs';

const args = process.argv.slice(2);
const di = args.indexOf('--date');
const date = di >= 0 ? args[di + 1] : undefined;
if (di >= 0 && !/^\d{1,2}\.\d{1,2}\.\d{4}$/.test(date || '')) { console.error('--date wants d.m.yyyy'); process.exit(2); }
try {
  const r = buildPages({ date });
  let n = 0;
  for (const [f, text] of Object.entries(r.files)) {
    const p = path.join(ROOT, f);
    if (fs.readFileSync(p, 'utf8') !== text) { fs.writeFileSync(p, text); console.log('updated ' + f); n++; }
  }
  console.log(`${r.groups.reduce((a, g) => a + g.rows.length, 0)} rows, pipe ${r.pipe}/m, date ${r.date}${r.priceChanged ? ' (prices changed)' : ''}; ${n ? n + ' file(s) written' : 'nothing to change'}`);
} catch (e) {
  console.error('build-price-table: ' + e.message);
  process.exit(1);
}
