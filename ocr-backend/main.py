import asyncio
import os
import secrets
import subprocess
import tempfile
from pathlib import Path
from typing import Annotated

from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import Response
from pypdf import PdfReader

app = FastAPI(title="KAGZI OCR Service", docs_url=None, redoc_url=None)
MAX_BYTES = 25 * 1024 * 1024
MAX_PAGES = 200
LANGUAGES = {"eng", "hin", "ara", "chi_sim", "spa", "eng+hin", "hin+eng", "eng+ara", "ara+eng", "eng+chi_sim", "chi_sim+eng", "eng+spa", "spa+eng"}
TOKEN = os.environ.get("OCR_BACKEND_TOKEN", "")
TIMEOUT_SECONDS = 300
PROCESS_LIMIT = asyncio.Semaphore(1)


def require_token(authorization: str | None) -> None:
    if not TOKEN or not authorization or not secrets.compare_digest(
        authorization, f"Bearer {TOKEN}"
    ):
        raise HTTPException(status_code=401, detail="OCR service authentication failed.")


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/health")
def health(authorization: Annotated[str | None, Header()] = None):
    require_token(authorization)
    return {"ok": True, "service": "kagzi-ocr", "mode": "ephemeral"}


@app.post("/v1/ocr/pdf")
async def searchable_pdf(
    file: Annotated[UploadFile, File()],
    language: Annotated[str, Form()] = "eng",
    authorization: Annotated[str | None, Header()] = None,
):
    require_token(authorization)
    if language not in LANGUAGES:
        raise HTTPException(status_code=400, detail="Unsupported OCR language.")
    if file.content_type not in ("application/pdf", "application/octet-stream"):
        raise HTTPException(status_code=415, detail="Please upload a PDF document.")

    with tempfile.TemporaryDirectory(prefix="kagzi-ocr-") as temp_dir:
        root = Path(temp_dir)
        source = root / "source.pdf"
        output = root / "searchable.pdf"
        total = 0
        with source.open("wb") as handle:
            while chunk := await file.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_BYTES:
                    raise HTTPException(status_code=413, detail="PDF must be 25 MB or smaller.")
                handle.write(chunk)
        await file.close()

        if total < 5 or source.read_bytes()[:5] != b"%PDF-":
            raise HTTPException(status_code=415, detail="The uploaded file is not a valid PDF.")

        try:
            reader = PdfReader(str(source), strict=True)
            if reader.is_encrypted:
                raise HTTPException(status_code=415, detail="Password-protected PDFs are not supported. Keep the original file unchanged.")
            page_count = len(reader.pages)
            if page_count < 1 or page_count > MAX_PAGES:
                raise HTTPException(status_code=413, detail="PDF must contain between 1 and 200 pages.")
            root = reader.trailer.get("/Root")
            acro_form = root.get("/AcroForm") if root else None
            fields = acro_form.get_object().get("/Fields", []) if acro_form else []
            def contains_signature(items):
                for item in items:
                    field = item.get_object()
                    if field.get("/FT") == "/Sig" or contains_signature(field.get("/Kids", [])):
                        return True
                return False
            if contains_signature(fields):
                raise HTTPException(status_code=415, detail="Digitally signed PDFs are not modified. Keep the original and export a separate copy without signatures.")
            if fields:
                raise HTTPException(status_code=415, detail="Interactive form PDFs are not modified. Save a flattened copy first to preserve the original form.")
            if any(page.get("/Annots") for page in reader.pages):
                raise HTTPException(status_code=415, detail="PDFs containing annotations are not modified. Save a flattened copy first to preserve annotations.")
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=415, detail="The PDF is damaged or cannot be read.") from exc

        command = [
            "ocrmypdf",
            "--language", language,
            "--skip-text",
            "--output-type", "pdf",
            "--optimize", "0",
            "--jobs", "1",
            str(source),
            str(output),
        ]
        if PROCESS_LIMIT.locked():
            raise HTTPException(status_code=429, detail="OCR service is busy. Please retry in a moment.")
        try:
            async with PROCESS_LIMIT:
                result = await asyncio.to_thread(
                    subprocess.run,
                    command,
                    capture_output=True,
                    text=True,
                    timeout=TIMEOUT_SECONDS,
                    check=False,
                    env={**os.environ, "OMP_THREAD_LIMIT": "1"},
                )
        except subprocess.TimeoutExpired as exc:
            raise HTTPException(status_code=504, detail="OCR processing timed out. Try fewer pages.") from exc
        if result.returncode != 0 or not output.exists():
            raise HTTPException(status_code=422, detail="OCR could not process this PDF. Check the scan and language, then retry.")

        try:
            final_reader = PdfReader(str(output), strict=True)
            if len(final_reader.pages) != page_count:
                raise ValueError("Page count changed during OCR.")
            searchable_chars = sum(len((page.extract_text() or "").strip()) for page in final_reader.pages)
            if searchable_chars == 0:
                raise ValueError("No searchable text layer was generated.")
            with output.open("rb") as handle:
                if handle.read(5) != b"%PDF-":
                    raise ValueError("Invalid PDF header.")
        except Exception as exc:
            raise HTTPException(status_code=422, detail="Output validation failed; no file was delivered.") from exc

        return Response(
            content=output.read_bytes(),
            media_type="application/pdf",
            headers={
                "Content-Disposition": 'attachment; filename="kagzi-searchable.pdf"',
                "Cache-Control": "no-store, private",
                "X-OCR-Page-Count": str(page_count),
                "X-OCR-Text-Characters": str(searchable_chars),
                "X-Content-Type-Options": "nosniff",
            },
        )
