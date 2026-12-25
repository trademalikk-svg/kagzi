# KAGZI OCR backend

This service creates a searchable PDF while retaining the source page appearance. It uses OCRmyPDF/Tesseract and keeps uploaded files in an ephemeral temporary directory. The temporary directory is removed when the request finishes.

## Supported language packs

Initial allowlist: English (`eng`), Hindi (`hin`), Arabic (`ara`), Simplified Chinese (`chi_sim`), Spanish (`spa`), plus English-Hindi, English-Arabic, English-Chinese and English-Spanish language pairs. Mixed-language accuracy must still be validated against representative documents.

## Run locally

```bash
docker build -t kagzi-ocr ./ocr-backend
docker run --rm -p 8080:8080 -e OCR_BACKEND_TOKEN='replace-with-a-long-random-secret' kagzi-ocr
```

Container liveness check (used by the host) is public and returns no account or document data:

```bash
curl http://localhost:8080/healthz
```

Authenticated service readiness check:

```bash
curl -H "Authorization: Bearer $OCR_BACKEND_TOKEN" http://localhost:8080/health
```

The KAGZI Pages Function at `/api/ocr` validates the visitor's Supabase session, requires explicit cloud-processing consent, and proxies same-origin requests to this service. Configure the host's container health-check path as `/healthz`. Local browser OCR and PNG export remain available without sign-in; cloud searchable-PDF export requires a valid KAGZI login. Configure these Cloudflare Pages environment variables (as encrypted secrets where applicable):

- `OCR_BACKEND_URL`: deployed service base URL, HTTPS only.
- `OCR_BACKEND_TOKEN`: same long random bearer token configured in the service.
- `SUPABASE_URL`: KAGZI Supabase project URL.
- `SUPABASE_ANON_KEY`: KAGZI Supabase publishable/anon key. This is a public client key, not a service-role secret. The Pages Function uses it with the visitor's bearer session to validate login through Supabase Auth.

Do not put the token in frontend JavaScript or commit it to Git.

## Current safety limits

- PDF only; maximum 25 MB and 200 pages.
- One OCR process per container instance (`--jobs 1`).
- 300-second processing timeout.
- Existing text pages are skipped (`--skip-text`).
- No image optimization or deskew is enabled; the aim is to avoid unnecessary visual changes.
- Strict PDF parsing, page-count preservation and non-empty text-layer checks before delivery.
- Password-protected, digitally signed, interactive-form and annotated PDFs are rejected rather than silently altered.
- No application-level document archive, database, or object storage is used by this service.

## Important limitations

This is a deployable first backend, not a claim of perfect OCR. Handwriting, low-resolution scans, unusual fonts, tables, mixed-language pages and complex RTL layouts need real-document validation. The searchable PDF preserves the rendered page appearance as closely as OCRmyPDF permits, but PDF rewriting can still change internal structure and some unusual files may be rejected.

The service currently processes one selected language per document. Do not advertise multi-language-per-page recognition or 100% accuracy until those workflows pass a representative test corpus.

## Production launch gate

Before enabling this for all users, deploy behind HTTPS, set secrets, add request rate limits and per-user quotas at the application edge, verify deletion behavior on the hosting platform, monitor timeouts and memory, and test a consented corpus of real PDFs for visual-difference, text extraction, page count, Hindi/Arabic/Chinese shaping and RTL reading order. The frontend must show cloud-processing consent before uploading a document.
