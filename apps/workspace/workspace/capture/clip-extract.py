#!/usr/bin/env python3
"""Lightweight local document extractor for Quick Clip file drops.

Extracts readable Markdown/text previews and basic metadata (pages/slides/sheets)
from PDF, DOCX, PPTX, XLSX, DOC, RTF, and ODT files without modifying originals.
Outputs a single JSON object on stdout.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile


def _clean_whitespace(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _truncate(text: str, max_chars: int) -> tuple[str, bool]:
    if len(text) <= max_chars:
        return text, False
    return text[:max_chars].rstrip(), True


def extract_pdf(path: Path, max_chars: int) -> dict:
    # 1. Preferred: PyMuPDF (fitz)
    try:
        import fitz  # type: ignore[import-not-found]

        doc = fitz.open(str(path))
        try:
            total_pages = len(doc)
            title = str((doc.metadata or {}).get("title") or "").strip()
            parts: list[str] = []
            acc = 0
            truncated = False
            for idx in range(total_pages):
                page_text = _clean_whitespace(doc[idx].get_text("text") or "")
                if not page_text:
                    continue
                block = f"#### 第 {idx + 1} 页\n\n{page_text}"
                if acc + len(block) > max_chars:
                    remain = max(0, max_chars - acc)
                    if remain > 120:
                        parts.append(block[:remain].rstrip())
                    truncated = True
                    break
                parts.append(block)
                acc += len(block) + 2
            md = "\n\n".join(parts)
            return {
                "ok": True,
                "kind": "pdf",
                "method": "pymupdf",
                "pages": total_pages,
                "title": title,
                "markdown": md,
                "truncated": truncated,
            }
        finally:
            doc.close()
    except Exception:
        pass

    # 2. Fallback: pypdf
    try:
        import pypdf  # type: ignore[import-not-found]

        reader = pypdf.PdfReader(str(path))
        total_pages = len(reader.pages)
        title = str(getattr(reader.metadata, "title", "") or "").strip()
        parts = []
        acc = 0
        truncated = False
        for idx, page in enumerate(reader.pages):
            page_text = _clean_whitespace(page.extract_text() or "")
            if not page_text:
                continue
            block = f"#### 第 {idx + 1} 页\n\n{page_text}"
            if acc + len(block) > max_chars:
                remain = max(0, max_chars - acc)
                if remain > 120:
                    parts.append(block[:remain].rstrip())
                truncated = True
                break
            parts.append(block)
            acc += len(block) + 2
        return {
            "ok": True,
            "kind": "pdf",
            "method": "pypdf",
            "pages": total_pages,
            "title": title,
            "markdown": "\n\n".join(parts),
            "truncated": truncated,
        }
    except Exception:
        pass

    # 3. Fallback: pdftotext CLI
    try:
        res = subprocess.run(
            ["pdftotext", "-layout", str(path), "-"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if res.returncode == 0 and res.stdout.strip():
            cleaned = _clean_whitespace(res.stdout)
            md, truncated = _truncate(cleaned, max_chars)
            return {
                "ok": True,
                "kind": "pdf",
                "method": "pdftotext",
                "pages": None,
                "title": "",
                "markdown": md,
                "truncated": truncated,
            }
    except Exception:
        pass

    return {
        "ok": False,
        "kind": "pdf",
        "error": "PDF 文本提取不可用或为纯扫描件",
    }


def _docx_paragraph_text(elem: ET.Element, ns: dict[str, str]) -> str:
    chunks: list[str] = []
    for node in elem.iter():
        tag = node.tag.rsplit("}", 1)[-1]
        if tag == "t" and node.text:
            chunks.append(node.text)
        elif tag == "tab":
            chunks.append("\t")
        elif tag in ("br", "cr"):
            chunks.append("\n")
    return "".join(chunks).strip()


def _docx_heading_level(p_elem: ET.Element, ns: dict[str, str]) -> int:
    p_style = p_elem.find("./w:pPr/w:pStyle", ns)
    if p_style is None:
        return 0
    val = (p_style.attrib.get(f"{{{ns['w']}}}val") or "").strip().lower()
    m = re.match(r"^(?:heading|标题)\s*([1-6])$", val)
    if m:
        return int(m.group(1))
    if val == "title":
        return 1
    return 0


def _format_md_table(rows: list[list[str]]) -> str:
    non_empty = [r for r in rows if any(c.strip() for c in r)]
    if not non_empty:
        return ""
    col_count = max(len(r) for r in non_empty)
    norm = []
    for r in non_empty:
        padded = r + [""] * (col_count - len(r))
        norm.append([c.replace("|", "\\|").replace("\n", "<br>").strip() for c in padded])
    header = "| " + " | ".join(norm[0]) + " |"
    sep = "| " + " | ".join(["---"] * col_count) + " |"
    body = ["| " + " | ".join(r) + " |" for r in norm[1:]]
    return "\n".join([header, sep] + body)


def extract_docx(path: Path, max_chars: int) -> dict:
    try:
        ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
        with zipfile.ZipFile(path, "r") as zf:
            xml_bytes = zf.read("word/document.xml")
        root = ET.fromstring(xml_bytes)
        body = root.find("w:body", ns)
        blocks: list[str] = []
        if body is not None:
            for child in body:
                tag = child.tag.rsplit("}", 1)[-1]
                if tag == "p":
                    text = _docx_paragraph_text(child, ns)
                    if not text:
                        continue
                    level = _docx_heading_level(child, ns)
                    blocks.append(f"{'#' * level} {text}" if level > 0 else text)
                elif tag == "tbl":
                    rows: list[list[str]] = []
                    for tr in child.findall("./w:tr", ns):
                        cells: list[str] = []
                        for tc in tr.findall("./w:tc", ns):
                            cell_ps = [_docx_paragraph_text(p, ns) for p in tc.findall(".//w:p", ns)]
                            cells.append("\n".join([x for x in cell_ps if x]))
                        if cells:
                            rows.append(cells)
                    tbl_md = _format_md_table(rows)
                    if tbl_md:
                        blocks.append(tbl_md)
        md, truncated = _truncate(_clean_whitespace("\n\n".join(blocks)), max_chars)
        return {
            "ok": True,
            "kind": "docx",
            "method": "ooxml",
            "markdown": md,
            "truncated": truncated,
        }
    except Exception:
        return extract_textutil(path, "docx", max_chars)


def extract_pptx(path: Path, max_chars: int) -> dict:
    try:
        with zipfile.ZipFile(path, "r") as zf:
            slide_names = [
                name
                for name in zf.namelist()
                if re.match(r"^ppt/slides/slide(\d+)\.xml$", name)
            ]
            slide_names.sort(key=lambda s: int(re.search(r"slide(\d+)\.xml$", s).group(1)))
            blocks: list[str] = []
            for idx, sname in enumerate(slide_names, start=1):
                root = ET.fromstring(zf.read(sname))
                texts: list[str] = []
                for elem in root.iter():
                    if elem.tag.rsplit("}", 1)[-1] == "t" and elem.text:
                        t = elem.text.strip()
                        if t:
                            texts.append(t)
                if texts:
                    blocks.append(f"### Slide {idx}\n\n" + "\n".join(texts))
        md, truncated = _truncate(_clean_whitespace("\n\n".join(blocks)), max_chars)
        return {
            "ok": True,
            "kind": "pptx",
            "method": "ooxml",
            "pages": len(slide_names),
            "markdown": md,
            "truncated": truncated,
        }
    except Exception as err:
        return {"ok": False, "kind": "pptx", "error": str(err)}


def _col_letters_to_index(cell_ref: str) -> int:
    m = re.match(r"^([A-Za-z]+)", cell_ref or "")
    if not m:
        return -1
    idx = 0
    for ch in m.group(1).upper():
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx - 1


def extract_xlsx(path: Path, max_chars: int) -> dict:
    try:
        with zipfile.ZipFile(path, "r") as zf:
            shared: list[str] = []
            if "xl/sharedStrings.xml" in zf.namelist():
                ss_root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
                for si in ss_root:
                    if si.tag.rsplit("}", 1)[-1] == "si":
                        pieces = [
                            n.text or ""
                            for n in si.iter()
                            if n.tag.rsplit("}", 1)[-1] == "t"
                        ]
                        shared.append("".join(pieces))

            sheet_names: list[str] = []
            if "xl/workbook.xml" in zf.namelist():
                wb_root = ET.fromstring(zf.read("xl/workbook.xml"))
                for elem in wb_root.iter():
                    if elem.tag.rsplit("}", 1)[-1] == "sheet":
                        sheet_names.append(elem.attrib.get("name") or f"Sheet {len(sheet_names) + 1}")

            sheet_files = [
                n
                for n in zf.namelist()
                if re.match(r"^xl/worksheets/sheet(\d+)\.xml$", n)
            ]
            sheet_files.sort(key=lambda s: int(re.search(r"sheet(\d+)\.xml$", s).group(1)))

            blocks: list[str] = []
            max_rows_per_sheet = 80
            for idx, sf in enumerate(sheet_files):
                sname = sheet_names[idx] if idx < len(sheet_names) else f"Sheet {idx + 1}"
                sroot = ET.fromstring(zf.read(sf))
                rows: list[list[str]] = []
                total_rows = 0
                for row_el in sroot.iter():
                    if row_el.tag.rsplit("}", 1)[-1] != "row":
                        continue
                    total_rows += 1
                    if len(rows) >= max_rows_per_sheet:
                        continue
                    row_vals: list[str] = []
                    for c_el in row_el:
                        if c_el.tag.rsplit("}", 1)[-1] != "c":
                            continue
                        col_idx = _col_letters_to_index(c_el.attrib.get("r", ""))
                        if col_idx >= 0:
                            while len(row_vals) < col_idx:
                                row_vals.append("")
                        ctype = c_el.attrib.get("t", "")
                        val = ""
                        if ctype == "s":
                            v_el = next((x for x in c_el if x.tag.rsplit("}", 1)[-1] == "v"), None)
                            if v_el is not None and v_el.text and v_el.text.isdigit():
                                si_idx = int(v_el.text)
                                val = shared[si_idx] if 0 <= si_idx < len(shared) else v_el.text
                        elif ctype == "inlineStr":
                            val = "".join(
                                n.text or ""
                                for n in c_el.iter()
                                if n.tag.rsplit("}", 1)[-1] == "t"
                            )
                        else:
                            v_el = next((x for x in c_el if x.tag.rsplit("}", 1)[-1] == "v"), None)
                            val = v_el.text if v_el is not None and v_el.text else ""
                        row_vals.append(val.strip())
                    if any(v for v in row_vals):
                        rows.append(row_vals[:24])
                if rows:
                    tbl = _format_md_table(rows)
                    note = f"\n\n*（共 {total_rows} 行，预览前 {len(rows)} 行）*" if total_rows > len(rows) else ""
                    blocks.append(f"### 工作表：{sname}\n\n{tbl}{note}")

        md, truncated = _truncate(_clean_whitespace("\n\n".join(blocks)), max_chars)
        return {
            "ok": True,
            "kind": "xlsx",
            "method": "ooxml",
            "pages": len(sheet_files),
            "markdown": md,
            "truncated": truncated,
        }
    except Exception as err:
        return {"ok": False, "kind": "xlsx", "error": str(err)}


def extract_textutil(path: Path, kind: str, max_chars: int) -> dict:
    if not os.path.exists("/usr/bin/textutil"):
        return {"ok": False, "kind": kind, "error": "textutil unavailable"}
    try:
        res = subprocess.run(
            ["/usr/bin/textutil", "-convert", "txt", "-stdout", str(path)],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if res.returncode == 0:
            cleaned = _clean_whitespace(res.stdout)
            md, truncated = _truncate(cleaned, max_chars)
            return {
                "ok": True,
                "kind": kind,
                "method": "textutil",
                "markdown": md,
                "truncated": truncated,
            }
        return {"ok": False, "kind": kind, "error": res.stderr.strip() or "textutil failed"}
    except Exception as err:
        return {"ok": False, "kind": kind, "error": str(err)}


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "missing file path"}, ensure_ascii=False))
        return 1
    path = Path(sys.argv[1])
    max_chars = int(sys.argv[2]) if len(sys.argv) >= 3 and sys.argv[2].isdigit() else 60000
    if not path.is_file():
        print(json.dumps({"ok": False, "error": f"file not found: {path}"}, ensure_ascii=False))
        return 0

    ext = path.suffix.lower()
    if ext == ".pdf":
        result = extract_pdf(path, max_chars)
    elif ext == ".docx":
        result = extract_docx(path, max_chars)
    elif ext == ".pptx":
        result = extract_pptx(path, max_chars)
    elif ext == ".xlsx":
        result = extract_xlsx(path, max_chars)
    elif ext in {".doc", ".rtf", ".odt", ".webarchive"}:
        result = extract_textutil(path, ext.lstrip("."), max_chars)
    else:
        result = {"ok": False, "kind": ext.lstrip(".") or "binary", "error": f"unsupported extension: {ext}"}

    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
