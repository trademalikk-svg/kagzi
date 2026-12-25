import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../functions/api/ocr.js';

const pdfBytes = new Uint8Array([37,80,68,70,45,49,46,55]);
const env = { OCR_BACKEND_URL: 'https://ocr.example', OCR_BACKEND_TOKEN: 'secret-token', SUPABASE_URL: 'https://project.supabase.co', SUPABASE_ANON_KEY: 'public-anon-key' };
const authResponse = () => Response.json({ id: 'user-123' });

function makeRequest({ origin = 'https://kagzi.example', consent = 'yes', language = 'eng', content = pdfBytes, authenticated = true } = {}) {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'application/pdf' }), 'sample.pdf');
  form.append('language', language);
  form.append('consent', consent);
  return new Request('https://kagzi.example/api/ocr', { method: 'POST', headers: { Origin: origin, ...(authenticated ? { Authorization: 'Bearer user-jwt' } : {}) }, body: form });
}

test('OCR endpoint rejects methods other than GET and POST', async () => {
  const response = await onRequest({ request: new Request('https://kagzi.example/api/ocr', { method: 'DELETE' }), env: {} });
  assert.equal(response.status, 405);
});

test('OCR health reports backend configuration is missing without exposing secrets', async () => {
  const response = await onRequest({ request: new Request('https://kagzi.example/api/ocr'), env: {} });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { available: false, code: 'OCR_BACKEND_NOT_CONFIGURED' });
});

test('OCR rejects cross-origin uploads', async () => {
  const response = await onRequest({ request: makeRequest({ origin: 'https://attacker.example' }), env: env });
  assert.equal(response.status, 403);
});

test('OCR requires explicit cloud-processing consent', async () => {
  const response = await onRequest({ request: makeRequest({ consent: 'no' }), env });
  assert.equal(response.status, 400);
});


test('OCR requires a valid KAGZI login before cloud processing', async () => {
  const response = await onRequest({ request: makeRequest({ authenticated: false }), env });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, 'AUTH_REQUIRED');
});

test('OCR rejects unsupported language codes', async () => {
  const originalFetch = globalThis.fetch; globalThis.fetch = async () => authResponse();
  try {
    const response = await onRequest({ request: makeRequest({ language: 'xx' }), env });
    assert.equal(response.status, 400);
  } finally { globalThis.fetch = originalFetch; }
});

test('OCR validates PDF signature before calling backend', async () => {
  const originalFetch = globalThis.fetch; globalThis.fetch = async () => authResponse();
  try {
    const response = await onRequest({ request: makeRequest({ content: new Uint8Array([1,2,3,4,5]) }), env });
    assert.equal(response.status, 415);
  } finally { globalThis.fetch = originalFetch; }
});

test('OCR proxies a valid PDF and returns only a validated PDF response', async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = '';
  let authHeader = '';
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target === 'https://project.supabase.co/auth/v1/user') {
      assert.equal(new Headers(init.headers).get('apikey'), 'public-anon-key');
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer user-jwt');
      return authResponse();
    }
    requestedUrl = target;
    authHeader = new Headers(init.headers).get('Authorization');
    return new Response(pdfBytes, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
  };
  try {
    const response = await onRequest({ request: makeRequest(), env: env });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'application/pdf');
    assert.equal(response.headers.get('Cache-Control'), 'no-store, private');
    assert.equal(requestedUrl, 'https://ocr.example/v1/ocr/pdf');
    assert.equal(authHeader, 'Bearer secret-token');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), pdfBytes);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OCR rejects a backend response that is not a PDF', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => String(url) === 'https://project.supabase.co/auth/v1/user' ? authResponse() : new Response('not a PDF', { status: 200 });
  try {
    const response = await onRequest({ request: makeRequest(), env });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).code, 'OCR_INVALID_OUTPUT');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OCR refuses an insecure HTTP backend URL', async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; return new Response('unexpected'); };
  try {
    const response = await onRequest({ request: makeRequest(), env: { ...env, OCR_BACKEND_URL: 'http://ocr.example' } });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'OCR_BACKEND_NOT_CONFIGURED');
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
