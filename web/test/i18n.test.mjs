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
