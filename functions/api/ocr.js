const MAX_FILE_BYTES = 25 * 1024 * 1024;
const ALLOWED_LANGUAGES = new Set(["eng", "hin", "ara", "chi_sim", "spa", "eng+hin", "hin+eng", "eng+ara", "ara+eng", "eng+chi_sim", "chi_sim+eng", "eng+spa", "spa+eng"]);

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

function getBackendUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url;
  } catch { return null; }
}

function safeFilename(value) {
  const base = String(value || "document.pdf").split(/[\\/]/).pop().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100);
  return base.toLowerCase().endsWith(".pdf") ? base : "document.pdf";
}

export async function onRequest({ request, env }) {
  const backendUrl = getBackendUrl(env.OCR_BACKEND_URL);
  if (request.method === "GET") {
    if (!backendUrl || !env.OCR_BACKEND_TOKEN || !env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return json({ available: false, code: "OCR_BACKEND_NOT_CONFIGURED" }, 503);
    try {
      const healthUrl = new URL("/health", backendUrl);
      const response = await fetch(healthUrl, {
        headers: env.OCR_BACKEND_TOKEN ? { Authorization: "Bearer " + env.OCR_BACKEND_TOKEN } : {},
        signal: AbortSignal.timeout(8000)
      });
      return json({ available: response.ok }, response.ok ? 200 : 503);
    } catch {
      return json({ available: false, code: "OCR_BACKEND_UNAVAILABLE" }, 503);
    }
  }

  if (request.method !== "POST") return json({ error: "केवल POST request स्वीकार है।" }, 405);
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return json({ error: "Cross-origin request स्वीकार नहीं है।" }, 403);
  if (!request.headers.get("content-type")?.toLowerCase().includes("multipart/form-data")) {
    return json({ error: "कृपया PDF को multipart form में भेजें।" }, 415);
  }
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_FILE_BYTES + 256 * 1024) return json({ error: "PDF 25 MB से छोटी होनी चाहिए।" }, 413);
  if (!backendUrl || !env.OCR_BACKEND_TOKEN || !env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
    return json({ error: "Searchable PDF backend अभी deploy/configure नहीं है। Local OCR और PNG export अलग से उपलब्ध हैं।", code: "OCR_BACKEND_NOT_CONFIGURED" }, 503);
  }

  let form;
  try { form = await request.formData(); }
  catch { return json({ error: "Upload request पढ़ी नहीं जा सकी।" }, 400); }

  if (form.get("consent") !== "yes") return json({ error: "Cloud OCR से पहले आपकी सहमति आवश्यक है।" }, 400);
  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.toLowerCase().startsWith("bearer ") || !authorization.slice(7).trim()) return json({ error: "Searchable PDF बनाने के लिए KAGZI में login करें।", code: "AUTH_REQUIRED" }, 401);
  let supabaseUrl;
  try {
    supabaseUrl = new URL(env.SUPABASE_URL);
    if (supabaseUrl.protocol !== "https:" || supabaseUrl.username || supabaseUrl.password) throw new Error("invalid URL");
  } catch {
    return json({ error: "Account verification service configure नहीं है।", code: "AUTH_NOT_CONFIGURED" }, 503);
  }
  let identity;
  try {
    const userResponse = await fetch(new URL("/auth/v1/user", supabaseUrl), {
      headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: authorization },
      signal: AbortSignal.timeout(8000)
    });
    if (!userResponse.ok) return json({ error: "Login session valid नहीं है। दोबारा login करें।", code: "AUTH_INVALID" }, 401);
    identity = await userResponse.json();
  } catch {
    return json({ error: "KAGZI account service से verification नहीं हो पाया।", code: "AUTH_UNAVAILABLE" }, 503);
  }
  if (!identity || typeof identity.id !== "string") return json({ error: "Login session valid नहीं है।", code: "AUTH_INVALID" }, 401);
  const language = String(form.get("language") || "eng");
  if (!ALLOWED_LANGUAGES.has(language)) return json({ error: "चुनी गई OCR भाषा उपलब्ध नहीं है।" }, 400);
  const file = form.get("file");
  if (!file || typeof file.arrayBuffer !== "function" || typeof file.name !== "string") return json({ error: "कृपया PDF चुनें।" }, 400);
  if (file.size < 5 || file.size > MAX_FILE_BYTES) return json({ error: "PDF 1 byte से 25 MB के बीच होनी चाहिए।" }, 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (new TextDecoder().decode(bytes.slice(0, 5)) !== "%PDF-") return json({ error: "फ़ाइल वास्तविक PDF नहीं है।" }, 415);

  const upstreamForm = new FormData();
  upstreamForm.append("file", new Blob([bytes], { type: "application/pdf" }), safeFilename(file.name));
  upstreamForm.append("language", language);
  let upstream;
  try {
    upstream = await fetch(new URL("/v1/ocr/pdf", backendUrl), {
      method: "POST",
      headers: { Authorization: "Bearer " + env.OCR_BACKEND_TOKEN },
      body: upstreamForm,
      signal: AbortSignal.timeout(300000)
    });
  } catch {
    return json({ error: "OCR processing service से संपर्क नहीं हो पाया।", code: "OCR_BACKEND_UNAVAILABLE" }, 502);
  }

  if (!upstream.ok) {
    let detail = "Searchable PDF तैयार नहीं हो सकी।";
    try { const body = await upstream.json(); if (typeof body.detail === "string") detail = body.detail; } catch {}
    return json({ error: detail, code: "OCR_PROCESSING_FAILED" }, upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502);
  }
  const output = await upstream.arrayBuffer();
  if (output.byteLength < 5 || new TextDecoder().decode(new Uint8Array(output).slice(0, 5)) !== "%PDF-") {
    return json({ error: "OCR service ने मान्य PDF नहीं लौटाई।", code: "OCR_INVALID_OUTPUT" }, 502);
  }
  return new Response(output, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="kagzi-searchable.pdf"',
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff"
    }
  });
}
