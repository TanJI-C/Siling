"""Shared pure paper-context retrieval used by analysis and web layers."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from backend.contracts import DocumentChunk


PAPER_CONTEXT_SCHEMA = "research-library.paper-context.v1"

_MODE_ALIASES = {
    "text": "full",
    "全文": "full",
    "section": "section",
    "章节": "section",
    "keyword": "keyword",
    "keywords": "keyword",
    "关键词": "keyword",
}

_DEFAULT_STOPWORDS = frozenset(
    {
        "a", "an", "and", "are", "be", "by", "can", "could", "do", "does",
        "for", "from", "how", "i", "in", "is", "it", "of", "on", "or",
        "please", "should", "that", "the", "this", "to", "what", "when",
        "which", "who", "why", "with",
        "可以", "关于", "哪些", "如何", "是否", "什么", "请", "请问", "这篇", "论文", "文章",
    }
)


def extract_query_terms(text: str, stopwords: frozenset[str] = _DEFAULT_STOPWORDS) -> tuple[str, ...]:
    """Extract normalized lexical and CJK n-gram search terms."""
    base_terms = tuple(
        dict.fromkeys(term for term in re.findall(r"[\w\u4e00-\u9fff]+", text.lower()) if term)
    )
    terms = [term for term in base_terms if len(term) > 1 and term not in stopwords]
    for token in re.findall(r"[\u4e00-\u9fff]{2,}", text.lower()):
        for width in (2, 3, 4):
            terms.extend(
                token[index : index + width]
                for index in range(max(0, len(token) - width + 1))
            )
    return tuple(
        dict.fromkeys(term for term in terms if len(term) > 1 and term not in stopwords)
    )


def score_paragraph(query: str, terms: Sequence[str], text: str) -> int:
    """Score a paragraph for query relevance using exact phrase + term coverage."""
    lowered = text.lower()
    normalized_query = " ".join(query.lower().split())
    score = 100 if normalized_query and normalized_query in lowered else 0
    matched = 0
    for term in terms:
        count = lowered.count(term)
        if count:
            matched += 1
            score += 3 + min(count, 3)
    if terms:
        score += int(20 * matched / len(terms))
    return score


def _coerce_chunk(chunk: DocumentChunk | Mapping[str, Any], paper_id: str) -> dict[str, Any]:
    if isinstance(chunk, DocumentChunk):
        return {
            "paper_id": chunk.paper_id,
            "chunk_id": chunk.chunk_id,
            "section_id": chunk.section_id,
            "content": chunk.content,
            "page_start": chunk.page_start,
            "page_end": chunk.page_end,
            "ordinal": chunk.ordinal,
            "metadata": dict(chunk.metadata),
        }
    return {
        "paper_id": str(chunk.get("paper_id") or paper_id),
        "chunk_id": chunk.get("chunk_id"),
        "section_id": chunk.get("section_id"),
        "content": str(chunk.get("content", "")),
        "page_start": chunk.get("page_start"),
        "page_end": chunk.get("page_end"),
        "ordinal": chunk.get("ordinal", 0),
        "metadata": dict(chunk.get("metadata", {}) or {})
        if isinstance(chunk.get("metadata"), Mapping)
        else {},
    }


def _context_item(
    chunk: Mapping[str, Any],
    section_by_id: Mapping[str, Mapping[str, Any]],
) -> dict[str, Any]:
    section = section_by_id.get(str(chunk.get("section_id") or ""))
    return {
        "paper_id": chunk["paper_id"],
        "chunk_id": chunk["chunk_id"],
        "section_id": chunk["section_id"],
        "section_title": section.get("title", "") if section else "",
        "content": chunk["content"],
        "page_start": chunk["page_start"],
        "page_end": chunk["page_end"],
        "ordinal": chunk["ordinal"],
        "metadata": dict(chunk["metadata"]),
        "source_location": {
            "paper_id": chunk["paper_id"],
            "chunk_id": chunk["chunk_id"],
            "section_id": chunk["section_id"],
            "page_start": chunk["page_start"],
            "page_end": chunk["page_end"],
        },
    }


def build_paper_context(
    paper_id: str,
    sections: Sequence[Mapping[str, Any]],
    chunks: Sequence[DocumentChunk | Mapping[str, Any]],
    *,
    mode: str = "keyword",
    query: str = "",
    section_id: str | None = None,
    page: int | None = None,
    limit: int = 20,
    error_cls: type[Exception] = ValueError,
    terms_fn: Callable[[str], Sequence[str]] = extract_query_terms,
    score_fn: Callable[[str, Sequence[str], str], int] = score_paragraph,
) -> dict[str, Any]:
    """Assemble bounded full, section, or keyword-matched context for one paper."""
    normalized_mode = str(mode or "keyword").strip().lower()
    normalized_mode = _MODE_ALIASES.get(normalized_mode, normalized_mode)
    if normalized_mode not in {"full", "section", "keyword"}:
        raise error_cls("mode must be full, section, or keyword")
    try:
        normalized_limit = max(1, min(100, int(limit)))
    except (TypeError, ValueError) as exc:
        raise error_cls("limit must be an integer") from exc
    normalized_query = " ".join(str(query or "").split())

    section_list = [dict(item) for item in sections]
    section_by_id = {str(item.get("section_id")): item for item in section_list}
    normalized_chunks = [_coerce_chunk(chunk, paper_id) for chunk in chunks]
    if page is not None:
        target_page = int(page)
        normalized_chunks = [
            chunk
            for chunk in normalized_chunks
            if chunk["page_start"] is not None
            and chunk["page_start"] <= target_page
            and (chunk["page_end"] is None or chunk["page_end"] >= target_page)
        ]

    if normalized_mode == "full":
        full_text = "\n\n".join(
            str(item.get("content", "")).strip()
            for item in section_list
            if str(item.get("content", "")).strip()
        ).strip()
        text_source = "sections" if full_text else "chunks"
        if not full_text:
            full_text = "\n\n".join(
                chunk["content"].strip()
                for chunk in normalized_chunks
                if chunk["content"].strip()
            )
        items = [_context_item(chunk, section_by_id) for chunk in normalized_chunks[:normalized_limit]]
        return {
            "schema": PAPER_CONTEXT_SCHEMA,
            "version": 1,
            "paper_id": paper_id,
            "mode": "full",
            "query": normalized_query,
            "section_id": None,
            "full_text": full_text,
            "text_source": text_source if full_text else "missing",
            "complete": bool(full_text and (section_list or normalized_chunks)),
            "sections": section_list,
            "items": items,
            "total": len(normalized_chunks),
            "returned": len(items),
        }

    if normalized_mode == "section":
        requested_section = str(section_id or "").strip()
        if not requested_section:
            raise error_cls("section_id is required for section mode")
        selected_section = section_by_id.get(requested_section)
        if selected_section is None:
            raise error_cls(f"unknown section_id: {requested_section}")
        selected_chunks = [
            chunk for chunk in normalized_chunks if str(chunk["section_id"] or "") == requested_section
        ]
        items = [_context_item(chunk, section_by_id) for chunk in selected_chunks[:normalized_limit]]
        return {
            "schema": PAPER_CONTEXT_SCHEMA,
            "version": 1,
            "paper_id": paper_id,
            "mode": "section",
            "query": normalized_query,
            "section_id": requested_section,
            "section": selected_section,
            "full_text": str(selected_section.get("content", "")),
            "text_source": "section",
            "complete": True,
            "items": items,
            "total": len(selected_chunks),
            "returned": len(items),
        }

    if not normalized_query:
        raise error_cls("query is required for keyword mode")
    terms = terms_fn(normalized_query)
    matches: list[dict[str, Any]] = []
    for chunk in normalized_chunks:
        for paragraph in re.split(r"\n{2,}", chunk["content"]):
            paragraph = paragraph.strip()
            if not paragraph:
                continue
            score = score_fn(normalized_query, terms, paragraph)
            if score <= 0:
                continue
            item = _context_item(chunk, section_by_id)
            item.update(
                {
                    "content": paragraph,
                    "snippet": paragraph,
                    "match_score": score,
                    "match_terms": [term for term in terms if term in paragraph.lower()],
                }
            )
            matches.append(item)
    matches.sort(key=lambda item: (-int(item["match_score"]), item["ordinal"], item["chunk_id"]))
    return {
        "schema": PAPER_CONTEXT_SCHEMA,
        "version": 1,
        "paper_id": paper_id,
        "mode": "keyword",
        "query": normalized_query,
        "section_id": None,
        "items": matches[:normalized_limit],
        "total": len(matches),
        "returned": min(len(matches), normalized_limit),
        "complete": True,
    }


__all__ = [
    "PAPER_CONTEXT_SCHEMA",
    "build_paper_context",
    "extract_query_terms",
    "score_paragraph",
]
