// Every warning and error the geometry core can report has a text in both languages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const core = path.join(root, '../src/core');
const src = readdirSync(core).filter((f) => f.endsWith('.js')).map((f) => readFileSync(path.join(core, f), 'utf8')).join('\n');
const worker = readFileSync(path.join(root, '../src/worker.js'), 'utf8');
const i18n = readFileSync(path.join(root, '../src/i18n.js'), 'utf8');

const codes = (re, text) => [...new Set([...text.matchAll(re)].map((m) => m[1]))].sort();
// Both dictionaries are plain object literals: a key that exists in both appears twice.
const count = (key) => [...i18n.matchAll(new RegExp(`(^|[\\s,{])${key}:`, 'g'))].length;

test('every warning has a German and an English text', () => {
  const warnings = codes(/warnings\.push\(\{ code: (?:[^'{}]*\? )?'([a-z0-9_]+)'/g, src);
  assert.ok(warnings.length >= 10, `found ${warnings.length} warning codes`);
  for (const c of warnings) assert.equal(count('w_' + c), 2, `w_${c}`);
});

test('every error has a German and an English text', () => {
  const errors = [...codes(/new MoldError\('([a-z0-9_]+)'/g, src), ...codes(/code: '([a-z0-9_]+)'/g, worker)];
  assert.ok(errors.length >= 8, `found ${errors.length} error codes`);
  for (const c of errors) assert.equal(count('e_' + c), 2, `e_${c}`);
});

test('the guide covers every mold type in both languages', async () => {
  const { guide, GUIDE_FLOWS } = await import('../src/guide.js');
  assert.deepEqual(GUIDE_FLOWS.sort(), ['block2_cast', 'block2_direct', 'open1_cast', 'open1_direct', 'shell']);
  for (const lang of ['de', 'en']) {
    for (const type of ['block2', 'shell', 'open1']) {
      for (const cast of [true, false]) {
        const g = guide(lang, { type, cast, mat: 'X', wick: true, copies: 4 });
        assert.ok(g.steps.length >= 4 && g.steps.every((s) => s.length > 10 && !s.includes('{')), `${lang} ${type}`);
        assert.equal(g.notes.length, 2);
        assert.ok(g.materials.length >= 5 && g.trouble.length >= 5 && g.printTips.length >= 3);
      }
    }
  }
  const de = guide('de', { type: 'shell', cast: true }), en = guide('en', { type: 'shell', cast: true });
  assert.equal(de.steps.length, en.steps.length);
  assert.equal(de.trouble.length, en.trouble.length);
  assert.equal(de.materials.length, en.materials.length);
});
