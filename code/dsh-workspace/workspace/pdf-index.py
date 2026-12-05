#!/usr/bin/env python3
"""Extract page-indexed text blocks and normalized bounding boxes from a local PDF using PyMuPDF."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

HEADING_RE = re.compile(
    r"^(?:"
    r"(?:\d+(?:\.\d+)*\.?\s+[A-Za-z\u4e00-\u9fff])|"
    r"(?:(?:Abstract|Introduction|Related Work|Background|Method(?:ology|s)?|"
    r"Approach|Architecture|Experiment(?:s|al)?|Evaluation|Results?|Discussion|"
    r"Limitation(?:s)?|Conclusion(?:s)?|References|Appendix|Acknowledgment(?:s)?|"
    r"Table|Figure|Fig\.|Algorithm|Theorem|Lemma|Proposition)\b)"
    r")",
    re.IGNORECASE,
)


def _round4(value: float) -> float:
    return round(max(0.0, min(1.0, float(value))), 4)


def _norm_rect(bbox: tuple[float, float, float, float], w: float, h: float) -> list[float]:
    x0, y0, x1, y1 = bbox
    return [_round4(x0 / w), _round4(y0 / h), _round4(x1 / w), _round4(y1 / h)]


def _clean_text(text: str) -> str:
    text = text.replace("\u00ad", "").replace("\u200b", "")
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _extract_block_text_and_lines(block: dict, w: float, h: float) -> tuple[str, list[list[float]]]:
    parts: list[str] = []
    line_rects: list[list[float]] = []
    for line in block.get("lines", []):
        spans = line.get("spans", [])
        raw = "".join(str(span.get("text", "")) for span in spans)
        cleaned = re.sub(r"[ \t\r\f\v]+", " ", raw.replace("\u00ad", "")).strip()
        if not cleaned:
            continue
        lb = line.get("bbox")
        if lb and len(lb) == 4:
            line_rects.append(_norm_rect(lb, w, h))
        if parts and parts[-1].endswith("-") and not parts[-1].endswith(" -") and re.match(r"^[a-z]", cleaned):
            parts[-1] = parts[-1][:-1] + cleaned
        else:
            parts.append(cleaned)
    return _clean_text(" ".join(parts)), line_rects


def _is_diagram_micro(item: dict) -> bool:
    text = item["text"]
    if len(text) > 36 or HEADING_RE.match(text):
        return False
    x0, y0, x1, y1 = item["bbox"]
    bw = x1 - x0
    bh = y1 - y0
    return bw < 0.28 and bh < 0.035


def _boxes_close(a: list[float], b: list[float], dx: float = 0.14, dy: float = 0.065) -> bool:
    return not (a[2] + dx < b[0] or b[2] + dx < a[0] or a[3] + dy < b[1] or b[3] + dy < a[1])


def _union_bbox(items: list[dict]) -> list[float]:
    return [
        min(item["bbox"][0] for item in items),
        min(item["bbox"][1] for item in items),
        max(item["bbox"][2] for item in items),
        max(item["bbox"][3] for item in items),
    ]


def _cluster_micro_blocks(raw_blocks: list[dict]) -> list[dict]:
    micro_indices = [i for i, item in enumerate(raw_blocks) if _is_diagram_micro(item)]
    if len(micro_indices) < 6:
        return raw_blocks

    # Union-Find over nearby tiny diagram labels so dense figures stay one clean block
    parent = {i: i for i in micro_indices}

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    for idx_a in range(len(micro_indices)):
        ia = micro_indices[idx_a]
        ba = raw_blocks[ia]["bbox"]
        for idx_b in range(idx_a + 1, len(micro_indices)):
            ib = micro_indices[idx_b]
            if _boxes_close(ba, raw_blocks[ib]["bbox"]):
                union(ia, ib)

    groups: dict[int, list[int]] = {}
    for i in micro_indices:
        groups.setdefault(find(i), []).append(i)

    merged_first: dict[int, dict] = {}
    absorbed: set[int] = set()
    for members in groups.values():
        if len(members) < 4:
            continue
        members.sort(key=lambda i: (round(raw_blocks[i]["bbox"][1], 2), raw_blocks[i]["bbox"][0]))
        first = min(members)
        cluster_items = [raw_blocks[i] for i in members]
        seen_texts: list[str] = []
        for item in cluster_items:
            t = item["text"]
            if t and (not seen_texts or seen_texts[-1] != t):
                seen_texts.append(t)
        merged_first[first] = {
            "text": " · ".join(seen_texts)[:900],
            "bbox": _union_bbox(cluster_items),
            "lines": [],
            "kind": "diagram",
        }
        for i in members:
            if i != first:
                absorbed.add(i)

    result: list[dict] = []
    for i, item in enumerate(raw_blocks):
        if i in absorbed:
            continue
        result.append(merged_first.get(i, item))
    return result


def extract_pdf_index(pdf_path: Path) -> dict:
    try:
        import fitz  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(f"PyMuPDF (fitz) is not installed: {exc}") from exc

    flags = getattr(fitz, "TEXT_PRESERVE_WHITESPACE", 0) | getattr(fitz, "TEXT_DEHYPHENATE", 0)
    pages_out: list[dict] = []
    with fitz.open(str(pdf_path)) as doc:
        num_pages = len(doc)
        for page_idx in range(num_pages):
            page = doc[page_idx]
            w = float(page.rect.width) or 612.0
            h = float(page.rect.height) or 792.0
            page_dict = page.get_text("dict", flags=flags)
            raw_blocks: list[dict] = []
            for block in page_dict.get("blocks", []):
                if block.get("type") != 0:
                    continue
                bbox = block.get("bbox")
                if not bbox or len(bbox) != 4:
                    continue
                text, line_rects = _extract_block_text_and_lines(block, w, h)
                if not text:
                    continue
                raw_blocks.append({
                    "text": text,
                    "bbox": _norm_rect(bbox, w, h),
                    "lines": line_rects if 1 < len(line_rects) <= 24 else [],
                })
            grouped = _cluster_micro_blocks(raw_blocks)
            blocks_out = []
            for b_num, item in enumerate(grouped, start=1):
                entry: dict = {
                    "b": b_num,
                    "text": item["text"],
                    "bbox": item["bbox"],
                }
                if item.get("lines"):
                    entry["lines"] = item["lines"]
                if item.get("kind"):
                    entry["kind"] = item["kind"]
                blocks_out.append(entry)
            pages_out.append({
                "page": page_idx + 1,
                "width": round(w, 2),
                "height": round(h, 2),
                "blocks": blocks_out,
            })
    return {
        "engine": "pymupdf",
        "numPages": num_pages,
        "pages": pages_out,
    }


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Usage: pdf-index.py <pdf_path>"}), file=sys.stderr)
        return 2
    pdf_path = Path(sys.argv[1])
    if not pdf_path.is_file():
        print(json.dumps({"error": f"PDF file not found: {pdf_path}"}), file=sys.stderr)
        return 2
    try:
        payload = extract_pdf_index(pdf_path)
    except Exception as exc:
        print(json.dumps({"error": str(exc)}), file=sys.stderr)
        return 1
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
