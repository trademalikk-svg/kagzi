import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../ocr-studio/index.html', import.meta.url), 'utf8');

test('searchable PDF export requires explicit cloud-processing consent and backend readiness', () => {
  assert.match(html, /id="cloudConsent"/);
  assert.match(html, /backendReady&&sessionToken&&ocrReady&&\$\('cloudConsent'\)\.checked/);
  assert.match(html, /fetch\('\/api\/ocr'/);
  assert.match(html, /authClient\.auth\.getSession\(\)/);
  assert.match(html, /Authorization:'Bearer '\+sessionToken/);
});

test('searchable PDF export uses the original source file rather than edited OCR textarea text', () => {
  assert.match(html, /form\.append\('file',uploadFile\)/);
  assert.match(html, /form\.append\('consent','yes'\)/);
  assert.match(html, /Create searchable PDF/);
});

test('PNG export is independent from cloud OCR and limits batches to 20 pages', () => {
  assert.match(html, /if\(max>20\)throw new Error\('PNG export/);
  assert.match(html, /createObjectURL\(blob\)/);
});

test('changing the selected source clears stale OCR state before another export', () => {
  assert.match(html, /output\.value='';ocrReady=false/);
});
