"""Download, ingest, and process papers discovered in Research Landscape surveys."""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

ARXIV_ID_RE = re.compile(
    r"^(?:arxiv:)?((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?/\d{7})(?:v\d+)?)$",
    re.IGNORECASE,
)
CITATION_PDF_RE_1 = re.compile(
    r"""<meta[^>]+name=["']citation_pdf_url["'][^>]+content=["']([^"']+)["']""",
    re.IGNORECASE,
)
CITATION_PDF_RE_2 = re.compile(
    r"""<meta[^>]+content=["']([^"']+)["'][^>]+name=["']citation_pdf_url["']""",
    re.IGNORECASE,
)
MAX_PDF_BYTES = 150 * 1024 * 1024
USER_AGENT = "local-research-library/1.0 (+https://local.library)"


def _strip_version(arxiv_id: str) -> str:
    return re.sub(r"v\d+$", "", arxiv_id.strip(), flags=re.IGNORECASE)


def extract_arxiv_id(*values: str) -> str:
    for raw in values:
        text = str(raw or "").strip()
        if not text:
            continue
        direct = ARXIV_ID_RE.fullmatch(text)
        if direct:
            return direct.group(1)
        try:
            parsed = urllib.parse.urlsplit(text)
        except ValueError:
            continue
        host = (parsed.hostname or "").lower().removeprefix("www.")
        path = urllib.parse.unquote(parsed.path)
        if host in {"arxiv.org", "alphaxiv.org", "ar5iv.labs.arxiv.org", "export.arxiv.org"}:
            m = re.fullmatch(r"/(?:abs|pdf|html)/(.+?)(?:\.pdf)?/?", path, re.IGNORECASE)
            if m and ARXIV_ID_RE.fullmatch(m.group(1)):
                return m.group(1)
        if host == "huggingface.co":
            m = re.fullmatch(r"/papers/([^/]+)/?", path, re.IGNORECASE)
            if m and ARXIV_ID_RE.fullmatch(m.group(1)):
                return m.group(1)
    return ""


def resolve_pdf_url(url: str = "", pdf_url: str = "", arxiv_id: str = "") -> tuple[str, str, str]:
    """Return (canonical_url, resolved_pdf_url, raw_arxiv_id)."""
    raw_arxiv = extract_arxiv_id(arxiv_id, url, pdf_url)
    clean_url = str(url or "").strip()
    clean_pdf = str(pdf_url or "").strip()

    if raw_arxiv:
        base_id = _strip_version(raw_arxiv)
        canonical = clean_url or f"https://arxiv.org/abs/{raw_arxiv}"
        if not clean_pdf:
            clean_pdf = f"https://arxiv.org/pdf/{raw_arxiv}.pdf"
        return canonical, clean_pdf, raw_arxiv

    if clean_pdf:
        return clean_url or clean_pdf, clean_pdf, ""

    if not clean_url:
        return "", "", ""

    parsed = urllib.parse.urlsplit(clean_url)
    host = (parsed.hostname or "").lower().removeprefix("www.")
    if host == "openreview.net" and parsed.path.rstrip("/") == "/forum":
        query = urllib.parse.parse_qs(parsed.query)
        oid = query.get("id", [""])[0]
        if oid:
            return clean_url, f"https://openreview.net/pdf?id={urllib.parse.quote(oid)}", ""
    if host == "aclanthology.org":
        trimmed = parsed.path.rstrip("/")
        if trimmed and not trimmed.endswith(".pdf") and trimmed.count("/") == 1:
            return clean_url, f"https://aclanthology.org{trimmed}.pdf", ""
    return clean_url, clean_url, ""


def _validate_http_url(target: str) -> str:
    parsed = urllib.parse.urlsplit(target)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError(f"无效的下载链接：{target}")
    return target


def fetch_arxiv_metadata(arxiv_id: str, timeout: float = 8.0) -> dict:
    base_id = _strip_version(arxiv_id)
    api_url = f"https://export.arxiv.org/api/query?id_list={urllib.parse.quote(base_id)}"
    req = urllib.request.Request(api_url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            xml_bytes = resp.read(512 * 1024)
        root = ET.fromstring(xml_bytes)
        ns = {"atom": "http://www.w3.org/2005/Atom"}
        entry = root.find("atom:entry", ns)
        if entry is None:
            return {}
        title_el = entry.find("atom:title", ns)
        summary_el = entry.find("atom:summary", ns)
        published_el = entry.find("atom:published", ns)
        authors = [
            " ".join((a.text or "").split())
            for a in entry.findall("atom:author/atom:name", ns)
            if (a.text or "").strip()
        ]
        title = " ".join((title_el.text or "").split()) if title_el is not None else ""
        abstract = " ".join((summary_el.text or "").split()) if summary_el is not None else ""
        published = (published_el.text or "").strip()[:10] if published_el is not None else ""
        return {
            "title": title,
            "abstract": abstract,
            "authors": authors,
            "published_at": published,
        }
    except Exception:
        return {}


def _is_generic_title(title: str, arxiv_id: str = "") -> bool:
    t = (title or "").strip().lower()
    if not t:
        return True
    if t in {"arxiv", "pdf", "paper", "原文", "论文", "链接", "link", "html"}:
        return True
    if t.startswith(("http://", "https://", "arxiv:")):
        return True
    if arxiv_id and t.replace(" ", "") == arxiv_id.lower():
        return True
    return False


def _download_pdf_bytes(target_url: str, inbox_dir: Path, timeout: float = 45.0, depth: int = 0) -> dict:
    _validate_http_url(target_url)
    inbox_dir.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(
        target_url,
        headers={
            "Accept": "application/pdf,application/octet-stream;q=0.9,text/html;q=0.5,*/*;q=0.1",
            "User-Agent": USER_AGENT,
        },
    )
    try:
        response = urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        raise ValueError(f"下载失败（HTTP {exc.code}）：{target_url}") from exc
    except urllib.error.URLError as exc:
        raise ValueError(f"网络请求失败：{exc.reason}") from exc

    with response:
        final_url = response.geturl() or target_url
        content_type = (response.headers.get("Content-Type") or "").lower()
        first = response.read(65536)
        if not first:
            raise ValueError("下载内容为空")

        head = first[:1024].lstrip()
        if not head.startswith(b"%PDF-"):
            # If the server returned HTML, attempt one automatic follow of citation_pdf_url.
            if depth == 0 and (
                "html" in content_type
                or head.lower().startswith((b"<!doctype html", b"<html", b"<head"))
            ):
                rest = response.read(196608)
                html_text = (first + rest).decode("utf-8", errors="ignore")
                match = CITATION_PDF_RE_1.search(html_text) or CITATION_PDF_RE_2.search(html_text)
                if match:
                    discovered = urllib.parse.urljoin(final_url, match.group(1).strip())
                    if discovered != target_url:
                        return _download_pdf_bytes(discovered, inbox_dir, timeout=timeout, depth=1)
            raise ValueError(
                "目标链接返回的是网页而非可直接下载的 PDF（可能需要登录、人机验证或手动下载），可先点「加入待读」保留原链接。"
            )

        hasher = hashlib.sha256()
        total = 0
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb",
                prefix=".survey-dl-",
                suffix=".part",
                dir=inbox_dir,
                delete=False,
            ) as out:
                tmp_path = Path(out.name)
                chunk = first
                while chunk:
                    total += len(chunk)
                    if total > MAX_PDF_BYTES:
                        raise ValueError("PDF 文件超过 150MB 大小上限，已取消下载")
                    hasher.update(chunk)
                    out.write(chunk)
                    chunk = response.read(65536)
                out.flush()
            digest = hasher.hexdigest()
            dest = inbox_dir / f"{digest}.pdf"
            reused = dest.is_file()
            if reused:
                tmp_path.unlink(missing_ok=True)
            else:
                os.replace(tmp_path, dest)
            tmp_path = None
            return {
                "pdfPath": str(dest),
                "sha256": digest,
                "sizeBytes": total,
                "reused": reused,
                "resolvedPdfUrl": final_url,
            }
        finally:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)


def _resolve_backend_pythonpath(root: Path) -> str:
    candidates = [root / "services/library-api", root / "code"]
    code_root_env = os.environ.get("SILING_CODE_ROOT", "").strip()
    if code_root_env:
        base = Path(code_root_env).expanduser().resolve()
        candidates.extend([base / "services/library-api", base / "code"])
    for parent in Path(__file__).resolve().parents:
        candidates.extend([parent / "services/library-api", parent / "code"])
    for cand in candidates:
        if (cand / "backend").is_dir():
            return str(cand)
    return str(root / "code")


def _run_backend_cli(root: Path, db_path: Path, cli_args: list[str], timeout: float = 90.0) -> tuple[bool, dict | str]:
    cmd = [
        sys.executable,
        "-m",
        "backend.cli",
        "--db",
        str(db_path),
        *cli_args,
    ]
    env = {**os.environ, "PYTHONPATH": _resolve_backend_pythonpath(root), "SILING_HOME": str(root)}
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(root),
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return False, "后端解析超时（PDF 已保留在本地）"
    if proc.returncode != 0:
        msg = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        return False, msg[:400]
    try:
        return True, json.loads(proc.stdout)
    except ValueError:
        return True, {"raw": proc.stdout.strip()[:400]}


def download_paper(root: Path, payload: dict) -> dict:
    url = str(payload.get("url") or "").strip()
    pdf_url_in = str(payload.get("pdfUrl") or "").strip()
    arxiv_in = str(payload.get("arxivId") or "").strip()
    doi = str(payload.get("doi") or "").strip()
    title = str(payload.get("title") or "").strip()
    venue = str(payload.get("venue") or "").strip()
    year = str(payload.get("year") or "").strip()
    raw_authors = payload.get("authors")
    if isinstance(raw_authors, list):
        authors = [str(a).strip() for a in raw_authors if str(a).strip()]
    elif isinstance(raw_authors, str) and raw_authors.strip():
        authors = [a.strip() for a in raw_authors.split(",") if a.strip()]
    else:
        authors = []

    canonical_url, target_pdf_url, raw_arxiv = resolve_pdf_url(url, pdf_url_in, arxiv_in)
    if not target_pdf_url:
        raise ValueError("该论文缺少可下载的 PDF 或原文链接")

    meta = {}
    if raw_arxiv and (_is_generic_title(title, raw_arxiv) or not authors):
        if os.environ.get("SILING_SURVEY_SKIP_ARXIV_META") != "1":
            meta = fetch_arxiv_metadata(raw_arxiv)
    if _is_generic_title(title, raw_arxiv) and meta.get("title"):
        title = meta["title"]
    if not authors and meta.get("authors"):
        authors = meta["authors"]
    abstract = str(payload.get("abstract") or meta.get("abstract") or "").strip()
    published_at = str(payload.get("publishedAt") or meta.get("published_at") or "").strip()
    if not published_at and re.fullmatch(r"\d{4}", year):
        published_at = f"{year}-01-01"

    inbox_dir = root / "papers" / "inbox"
    downloaded = _download_pdf_bytes(target_pdf_url, inbox_dir)
    pdf_path = Path(downloaded["pdfPath"])
    sha256 = downloaded["sha256"]

    if raw_arxiv:
        paper_id = f"arxiv:{_strip_version(raw_arxiv).lower()}"
        source = "arxiv"
        external_id = raw_arxiv
    else:
        paper_id = f"local:{sha256[:20]}"
        source = "survey"
        external_id = canonical_url or target_pdf_url

    if not title:
        title = raw_arxiv or pdf_path.stem

    db_path = Path(payload["db"]) if payload.get("db") else root / "data" / "runtime" / "siling.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)

    ingest_args = [
        "ingest",
        "--id",
        paper_id,
        "--title",
        title,
        "--path",
        str(pdf_path),
        "--source",
        source,
    ]
    if abstract:
        ingest_args += ["--abstract", abstract[:4000]]
    if authors:
        ingest_args += ["--authors", ", ".join(authors[:20])]
    if venue:
        ingest_args += ["--venue", venue[:120]]
    if published_at:
        ingest_args += ["--published-at", published_at]
    if external_id:
        ingest_args += ["--external-id", external_id]
    if doi:
        ingest_args += ["--doi", doi]

    ingested, ingest_out = _run_backend_cli(root, db_path, ingest_args, timeout=30.0)
    ingest_error = "" if ingested else str(ingest_out)

    processed = False
    markdown_path = ""
    page_count = None
    process_error = ""
    if ingested and payload.get("process", True):
        ok, proc_out = _run_backend_cli(root, db_path, ["process", "--paper-id", paper_id], timeout=120.0)
        if ok and isinstance(proc_out, dict):
            processed = True
            markdown_path = str(proc_out.get("markdown_path") or "")
            page_count = proc_out.get("page_count")
        else:
            process_error = str(proc_out)

    return {
        "paperId": paper_id,
        "title": title,
        "url": canonical_url or downloaded["resolvedPdfUrl"],
        "pdfUrl": downloaded["resolvedPdfUrl"],
        "pdfPath": str(pdf_path),
        "relPdfPath": os.path.relpath(pdf_path, root),
        "sha256": sha256,
        "sizeBytes": downloaded["sizeBytes"],
        "reused": downloaded["reused"],
        "ingested": ingested,
        "ingestError": ingest_error,
        "processed": processed,
        "markdownPath": markdown_path,
        "pageCount": page_count,
        "processError": process_error,
    }


def main() -> None:
    root = Path(sys.argv[1]).resolve()
    payload = json.load(sys.stdin)
    op = payload.get("op")
    if op == "download":
        result = download_paper(root, payload)
    else:
        raise ValueError(f"未知调研论文操作：{op}")
    print(json.dumps({"data": result}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
        sys.exit(1)
