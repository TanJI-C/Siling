"""Optional-dependency PDF extraction and deterministic document shaping."""

from __future__ import annotations

import hashlib
import re
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from backend.contracts import DocumentChunk, DocumentSection


@dataclass(frozen=True)
class PageText:
    page_number: int
    text: str


@dataclass(frozen=True)
class ParsedContent:
    """Parser output before the service assigns output file paths."""

    markdown: str
    text: str
    sections: tuple[DocumentSection, ...]
    chunks: tuple[DocumentChunk, ...]
    page_count: int | None
    parser: str
    content_sha256: str
    metadata: dict[str, Any]


class PDFParser(Protocol):
    def parse(
        self,
        pdf_path: Path,
        *,
        paper_id: str,
        title: str,
    ) -> ParsedContent:
        ...


class ParseError(RuntimeError):
    pass


@dataclass(frozen=True)
class ParserConfig:
    chunk_size: int = 1800
    chunk_overlap: int = 180
    command_timeout: float = 120.0
    pdftotext_command: str = "pdftotext"

    def __post_init__(self) -> None:
        if self.chunk_size <= 0:
            raise ValueError("chunk_size must be positive")
        if self.chunk_overlap < 0 or self.chunk_overlap >= self.chunk_size:
            raise ValueError("chunk_overlap must be non-negative and smaller than chunk_size")
        if self.command_timeout <= 0:
            raise ValueError("command_timeout must be positive")


@dataclass
class _Line:
    text: str
    page: int


@dataclass
class _SectionDraft:
    title: str
    level: int
    lines: list[_Line]


class DefaultPDFParser:
    """Try Python PDF libraries lazily, then fall back to Poppler's pdftotext."""

    def __init__(self, config: ParserConfig | None = None) -> None:
        self.config = config or ParserConfig()

    def parse(
        self,
        pdf_path: Path,
        *,
        paper_id: str,
        title: str,
    ) -> ParsedContent:
        pages, parser_name, attempts = self._extract_pages(pdf_path)
        if not pages or not any(page.text.strip() for page in pages):
            detail = "; ".join(attempts) or "no text extractor available"
            raise ParseError(f"no extractable text in {pdf_path}: {detail}")

        sections, drafts = _make_sections(pages, paper_id=paper_id, title=title)
        chunks = _make_chunks(
            drafts,
            paper_id=paper_id,
            chunk_size=self.config.chunk_size,
            chunk_overlap=self.config.chunk_overlap,
        )
        text = "\n\n".join(page.text for page in pages if page.text).strip()
        markdown = _make_markdown(title, sections)
        content_sha256 = hashlib.sha256(text.encode("utf-8")).hexdigest()
        return ParsedContent(
            markdown=markdown,
            text=text + ("\n" if text else ""),
            sections=tuple(sections),
            chunks=tuple(chunks),
            page_count=len(pages),
            parser=parser_name,
            content_sha256=content_sha256,
            metadata={
                "extractor_attempts": attempts,
                "render_resources": extract_render_resources(markdown, sections),
            },
        )

    def _extract_pages(self, pdf_path: Path) -> tuple[tuple[PageText, ...], str, list[str]]:
        attempts: list[str] = []
        extractors = (
            ("pypdf", self._extract_pypdf),
            ("pymupdf", self._extract_pymupdf),
            ("pdfplumber", self._extract_pdfplumber),
            ("pdftotext", self._extract_pdftotext),
        )
        for name, extractor in extractors:
            try:
                pages = extractor(pdf_path)
            except Exception as exc:  # noqa: BLE001 - optional backends must be isolated
                attempts.append(f"{name}: {exc}")
                continue
            if pages and any(page.text.strip() for page in pages):
                return pages, name, attempts
            attempts.append(f"{name}: empty output")
        return (), "", attempts

    @staticmethod
    def _extract_pypdf(pdf_path: Path) -> tuple[PageText, ...]:
        from pypdf import PdfReader  # type: ignore[import-not-found]

        reader = PdfReader(str(pdf_path))
        return tuple(
            PageText(index, _normalise_text(page.extract_text() or ""))
            for index, page in enumerate(reader.pages, start=1)
        )

    @staticmethod
    def _extract_pymupdf(pdf_path: Path) -> tuple[PageText, ...]:
        import fitz  # type: ignore[import-not-found]

        document = fitz.open(str(pdf_path))
        try:
            return tuple(
                PageText(index, _normalise_text(page.get_text("text") or ""))
                for index, page in enumerate(document, start=1)
            )
        finally:
            document.close()

    @staticmethod
    def _extract_pdfplumber(pdf_path: Path) -> tuple[PageText, ...]:
        import pdfplumber  # type: ignore[import-not-found]

        with pdfplumber.open(str(pdf_path)) as document:
            return tuple(
                PageText(index, _normalise_text(page.extract_text() or ""))
                for index, page in enumerate(document.pages, start=1)
            )

    def _extract_pdftotext(self, pdf_path: Path) -> tuple[PageText, ...]:
        command = shutil.which(self.config.pdftotext_command)
        if command is None:
            raise FileNotFoundError(self.config.pdftotext_command)
        completed = subprocess.run(
            [command, "-layout", str(pdf_path), "-"],
            check=True,
            capture_output=True,
            text=True,
            timeout=self.config.command_timeout,
        )
        raw_pages = completed.stdout.replace("\r\n", "\n").replace("\r", "\n").split("\f")
        if raw_pages and not raw_pages[-1].strip():
            raw_pages.pop()
        return tuple(
            PageText(index, _normalise_text(page))
            for index, page in enumerate(raw_pages, start=1)
        )


def _normalise_text(value: str) -> str:
    value = value.replace("\u00a0", " ").replace("\r\n", "\n").replace("\r", "\n")
    lines = [re.sub(r"[ \t]+", " ", line).rstrip() for line in value.split("\n")]
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    return "\n".join(lines)


def _make_sections(
    pages: tuple[PageText, ...],
    *,
    paper_id: str,
    title: str,
) -> tuple[list[DocumentSection], list[_SectionDraft]]:
    drafts: list[_SectionDraft] = []
    current = _SectionDraft(title=title.strip() or paper_id, level=1, lines=[])
    for page in pages:
        for raw_line in page.text.splitlines():
            line = raw_line.strip()
            if not line:
                if current.lines and current.lines[-1].text:
                    current.lines.append(_Line("", page.page_number))
                continue
            heading = _heading_info(line)
            if heading is not None:
                if any(item.text for item in current.lines):
                    drafts.append(current)
                current = _SectionDraft(title=heading[0], level=heading[1], lines=[])
            else:
                current.lines.append(_Line(line, page.page_number))
    if any(item.text for item in current.lines) or not drafts:
        drafts.append(current)

    sections: list[DocumentSection] = []
    retained_drafts: list[_SectionDraft] = []
    for ordinal, draft in enumerate(drafts):
        content = _lines_to_text(draft.lines)
        if not content:
            continue
        pages_in_section = [item.page for item in draft.lines if item.text]
        section_id = f"{paper_id}:section:{len(sections)}"
        sections.append(
            DocumentSection(
                section_id=section_id,
                paper_id=paper_id,
                title=draft.title,
                level=draft.level,
                content=content,
                page_start=min(pages_in_section) if pages_in_section else None,
                page_end=max(pages_in_section) if pages_in_section else None,
                ordinal=len(sections),
            )
        )
        retained_drafts.append(draft)
    return sections, retained_drafts


def _heading_info(line: str) -> tuple[str, int] | None:
    if line.startswith("#"):
        stripped = line.lstrip("#").strip()
        return (stripped, max(1, len(line) - len(line.lstrip("#")))) if stripped else None
    if len(line) > 120 or line.endswith(('.', ',', ';', ':', '?', '!')):
        return None
    numbered = re.match(r"^(\d+(?:\.\d+)*|[IVX]+)[.)]?\s+(.+)$", line, re.IGNORECASE)
    if numbered:
        number = numbered.group(1)
        level = number.count(".") + 1 if number[0].isdigit() else 1
        return numbered.group(2).strip(), level
    normalized = re.sub(r"[^a-z0-9 ]", "", line.lower()).strip()
    common = {
        "abstract",
        "introduction",
        "background",
        "related work",
        "method",
        "methods",
        "approach",
        "experiments",
        "experimental setup",
        "results",
        "discussion",
        "conclusion",
        "conclusions",
        "references",
        "acknowledgments",
        "acknowledgements",
    }
    if normalized in common:
        return line, 1
    if line.isupper() and any(char.isalpha() for char in line):
        return line.title(), 1
    return None


def _lines_to_text(lines: list[_Line]) -> str:
    output: list[str] = []
    previous_blank = False
    for line in lines:
        if not line.text:
            if output and not previous_blank:
                output.append("")
            previous_blank = True
            continue
        output.append(line.text)
        previous_blank = False
    while output and not output[-1]:
        output.pop()
    return "\n".join(output)


def _make_chunks(
    drafts: list[_SectionDraft],
    *,
    paper_id: str,
    chunk_size: int,
    chunk_overlap: int,
) -> list[DocumentChunk]:
    chunks: list[DocumentChunk] = []
    for section_ordinal, draft in enumerate(drafts):
        section_id = f"{paper_id}:section:{section_ordinal}"
        units = _line_units(draft.lines)
        if not units:
            continue
        current: list[tuple[str, int, int]] = []
        for unit in units:
            for piece in _split_oversized_unit(unit, chunk_size):
                candidate = _unit_text(current + [piece])
                if current and len(candidate) > chunk_size:
                    chunks.append(_chunk_from_units(
                        chunks,
                        paper_id=paper_id,
                        section_id=section_id,
                        units=current,
                        section_ordinal=section_ordinal,
                    ))
                    overlap = _overlap_unit(current, chunk_overlap)
                    current = [overlap] if overlap else []
                current.append(piece)
        if current:
            chunks.append(_chunk_from_units(
                chunks,
                paper_id=paper_id,
                section_id=section_id,
                units=current,
                section_ordinal=section_ordinal,
            ))
    return chunks


def _line_units(lines: list[_Line]) -> list[tuple[str, int, int]]:
    units: list[tuple[str, int, int]] = []
    buffer: list[str] = []
    pages: list[int] = []
    for line in lines + [_Line("", lines[-1].page if lines else 1)]:
        if line.text:
            buffer.append(line.text)
            pages.append(line.page)
            continue
        if buffer:
            units.append(("\n".join(buffer), min(pages), max(pages)))
            buffer = []
            pages = []
    return units


def _split_oversized_unit(
    unit: tuple[str, int, int],
    chunk_size: int,
) -> list[tuple[str, int, int]]:
    text, page_start, page_end = unit
    if len(text) <= chunk_size:
        return [unit]
    words = text.split()
    pieces: list[tuple[str, int, int]] = []
    current: list[str] = []
    for word in words:
        candidate = " ".join(current + [word])
        if current and len(candidate) > chunk_size:
            pieces.append((" ".join(current), page_start, page_end))
            current = []
        current.append(word)
    if current:
        pieces.append((" ".join(current), page_start, page_end))
    return pieces or [unit]


def _unit_text(units: list[tuple[str, int, int]]) -> str:
    return "\n\n".join(unit[0] for unit in units)


def _overlap_unit(
    units: list[tuple[str, int, int]],
    overlap: int,
) -> tuple[str, int, int] | None:
    if overlap <= 0:
        return None
    text = _unit_text(units)[-overlap:].strip()
    if not text:
        return None
    return text, units[0][1], units[-1][2]


def _chunk_from_units(
    all_chunks: list[DocumentChunk],
    *,
    paper_id: str,
    section_id: str,
    units: list[tuple[str, int, int]],
    section_ordinal: int,
) -> DocumentChunk:
    content = _unit_text(units).strip()
    ordinal = len(all_chunks)
    return DocumentChunk(
        chunk_id=f"{paper_id}:chunk:{ordinal}",
        paper_id=paper_id,
        section_id=section_id,
        content=content,
        page_start=min(unit[1] for unit in units),
        page_end=max(unit[2] for unit in units),
        ordinal=ordinal,
        metadata={
            "source": "pdf",
            "section_ordinal": section_ordinal,
            "char_count": len(content),
        },
    )


def _make_markdown(title: str, sections: list[DocumentSection]) -> str:
    output = [f"# {(title.strip() or 'Untitled').replace(chr(10), ' ')}", ""]
    for section in sections:
        heading_level = min(6, max(2, section.level + 1))
        output.append(f"{'#' * heading_level} {section.title}")
        if section.page_start is not None:
            page_label = str(section.page_start)
            if section.page_end is not None and section.page_end != section.page_start:
                page_label = f"{page_label}-{section.page_end}"
            output.append(f"<!-- pages: {page_label} -->")
        output.extend(["", section.content, ""])
    return "\n".join(output).rstrip() + "\n"


def extract_render_resources(
    markdown: str,
    sections: list[DocumentSection] | tuple[DocumentSection, ...] = (),
) -> dict[str, Any]:
    """Describe only image/table references actually present in parsed Markdown.

    The text extractors used by this project do not manufacture figure or table
    assets. A missing resource list is therefore explicit and remains useful to
    a renderer without pretending that a PDF figure was successfully extracted.
    """
    images: list[dict[str, Any]] = []
    image_pattern = re.compile(
        r"!\[([^\]]*)\]\(\s*([^\s)]+)(?:\s+[^)]*)?\s*\)", re.IGNORECASE
    )
    for ordinal, match in enumerate(image_pattern.finditer(markdown)):
        reference = match.group(2).strip()
        images.append(
            {
                "resource_type": "image",
                "reference": reference,
                "alt_text": match.group(1).strip(),
                "ordinal": ordinal,
                "status": "external" if _is_external_reference(reference) else "missing",
                "metadata": {"source": "markdown_reference"},
                **_section_location(markdown, match.start(), sections),
            }
        )

    html_image_pattern = re.compile(
        r"<img\b[^>]*?\bsrc\s*=\s*(?:(['\"])(.*?)\1|([^\s>]+))[^>]*>",
        re.IGNORECASE,
    )
    for ordinal, match in enumerate(html_image_pattern.finditer(markdown), start=len(images)):
        reference = (match.group(2) or match.group(3) or "").strip()
        if not reference:
            continue
        alt_match = re.search(
            r"\balt\s*=\s*(?:(['\"])(.*?)\1|([^\s>]+))",
            match.group(0),
            re.IGNORECASE,
        )
        alt_text = (alt_match.group(2) or alt_match.group(3) or "") if alt_match else ""
        images.append(
            {
                "resource_type": "image",
                "reference": reference,
                "alt_text": alt_text.strip(),
                "ordinal": ordinal,
                "status": "external" if _is_external_reference(reference) else "missing",
                "metadata": {"source": "html_image_reference"},
                **_section_location(markdown, match.start(), sections),
            }
        )

    tables: list[dict[str, Any]] = []
    lines = markdown.splitlines(keepends=True)
    offset = 0
    line_offsets: list[int] = []
    for line in lines:
        line_offsets.append(offset)
        offset += len(line)
    index = 0
    line_number = 0
    while line_number + 1 < len(lines):
        header = lines[line_number].strip()
        separator = lines[line_number + 1].strip()
        if "|" not in header or not _is_table_separator(separator):
            line_number += 1
            continue
        start = line_number
        end = line_number + 2
        while end < len(lines) and "|" in lines[end].strip() and lines[end].strip():
            end += 1
        content = "".join(lines[start:end]).strip()
        tables.append(
            {
                "resource_type": "table",
                "reference": f"markdown-table:{index}",
                "alt_text": "",
                "ordinal": index,
                "status": "available",
                "metadata": {"source": "markdown_table", "content": content},
                **_section_location(markdown, line_offsets[start], sections),
            }
        )
        index += 1
        line_number = end

    html_tables = re.compile(r"<table\b[^>]*>.*?</table>", re.IGNORECASE | re.DOTALL)
    for table_index, match in enumerate(html_tables.finditer(markdown), start=index):
        content = match.group(0).strip()
        tables.append(
            {
                "resource_type": "table",
                "reference": f"markdown-table:{table_index}",
                "alt_text": "",
                "ordinal": table_index,
                "status": "available",
                "metadata": {"source": "html_table", "content": content},
                **_section_location(markdown, match.start(), sections),
            }
        )
        index = table_index + 1

    resources = [*images, *tables]
    return {
        "status": "available" if resources else "missing",
        "available": bool(resources),
        "reason": None if resources else "parser_did_not_extract_image_or_table_references",
        "images": images,
        "tables": tables,
    }


def _is_external_reference(reference: str) -> bool:
    lowered = reference.lower()
    return lowered.startswith(("http://", "https://", "data:", "//"))


def _is_table_separator(line: str) -> bool:
    cells = [cell.strip() for cell in line.strip("|").split("|")]
    return bool(cells) and all(re.fullmatch(r":?-{3,}:?", cell) for cell in cells)


def _section_location(
    markdown: str,
    offset: int,
    sections: list[DocumentSection] | tuple[DocumentSection, ...],
) -> dict[str, Any]:
    if not sections:
        return {}
    candidates: list[tuple[int, DocumentSection]] = []
    for section in sections:
        heading = f"{'#' * min(6, max(2, section.level + 1))} {section.title}"
        position = markdown.find(heading)
        if position >= 0 and position <= offset:
            candidates.append((position, section))
    if not candidates:
        return {}
    section = max(candidates, key=lambda item: item[0])[1]
    return {
        "section_id": section.section_id,
        "page_start": section.page_start,
        "page_end": section.page_end,
    }


__all__ = [
    "DefaultPDFParser",
    "PDFParser",
    "PageText",
    "ParseError",
    "ParsedContent",
    "ParserConfig",
    "extract_render_resources",
]
