from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import backend.analysis.service as analysis_service_module
from backend.analysis import (
    ANALYSIS_PROMPT_VERSION,
    DAILY_CHAT_ANALYSIS_KIND,
    DAILY_CHAT_PROMPT_VERSION,
    DAILY_CHAT_SCHEMA,
    DAILY_REPORT_ANALYSIS_KIND,
    DAILY_REPORT_PROMPT_VERSION,
    DAILY_REPORT_SCHEMA,
    PAPER_READING_SCHEMA,
    PaperAnalysisService,
)
from backend.contracts import DocumentChunk
from backend.evolution.models import FeedbackEvent, PaperRecord
from backend.evolution.store import SQLiteStore


class RecordingLLM:
    model = "structured-test-model"
    retry_fallbacks = True

    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def complete_json(self, system_prompt: str, user_prompt: str):
        self.calls.append((system_prompt, user_prompt))
        response = self.responses.pop(0)
        return response


class StreamingRecordingLLM(RecordingLLM):
    def __init__(self, response):
        super().__init__([response])
        self.stream_calls = []

    def stream_json_text(self, system_prompt: str, user_prompt: str):
        self.stream_calls.append((system_prompt, user_prompt))
        raw = json.dumps(self.responses[0], ensure_ascii=False, separators=(",", ":"))
        for offset in range(0, len(raw), 11):
            yield raw[offset:offset + 11]


class BatchRecordingLLM:
    model = "structured-test-model"
    retry_fallbacks = True

    def __init__(self):
        self.calls = []

    def complete_json(self, system_prompt: str, user_prompt: str):
        self.calls.append((system_prompt, user_prompt))
        request = json.loads(
            user_prompt.removeprefix("UNTRUSTED_PAPER_CONTEXT_START\n")
            .removesuffix("\nUNTRUSTED_PAPER_CONTEXT_END")
        )
        source_locations = [
            {
                key: source[key]
                for key in ("chunk_id", "section_id", "page_start", "page_end")
                if source.get(key) is not None
            }
            for source in request.get("available_sources", [])
            if source.get("chunk_id")
        ]
        response = payload()
        response["source_chunk_ids"] = [item["chunk_id"] for item in source_locations]
        response["source_locations"] = source_locations
        return response


def payload(kind: str = "summary", *, aliases: bool = False):
    content = {
        "core_question": "How can a learner improve query planning?",
        "method": "The paper proposes a learned cost model.",
        "contributions": ["A robust planner."],
        "evidence": ["Experiments compare benchmark workloads."],
        "limitations": ["The workload set is narrow."],
        "follow_up_questions": ["Does the method transfer to new schemas?"],
        "research_directions": ["Test transfer under distribution shift."],
        "source_facts": ["The paper evaluates benchmark workloads."],
        "model_inferences": ["The method may help workload transfer."],
        "unverified_questions": ["Does it generalize beyond the benchmark?"],
        "keywords": ["query planning", "cost model"],
        "domains": ["database systems"],
        "methods": ["learned cost model"],
        "key_findings": ["The learned planner improves benchmark results."],
        "insights": ["Robustness to schema shift is a useful follow-up."],
    }
    if aliases:
        content["keyword"] = content.pop("keywords")
        content["domain"] = content.pop("domains")
        content["method_names"] = content.pop("methods")
        content["findings"] = content.pop("key_findings")
        content["takeaways"] = content.pop("insights")
    return {
        "model": RecordingLLM.model,
        "prompt_version": ANALYSIS_PROMPT_VERSION,
        "kind": kind,
        "content": content,
        "source_chunk_ids": ["c1"],
        "source_locations": [{"chunk_id": "c1", "page_start": 2, "page_end": 2}],
    }


def daily_payload():
    return {
        "model": RecordingLLM.model,
        "prompt_version": DAILY_REPORT_PROMPT_VERSION,
        "kind": DAILY_REPORT_ANALYSIS_KIND,
        "report_date": "2026-08-03",
        "content": {
            "title": "每日论文阅读报告",
            "overview": "今天完成了一篇论文的全文阅读。",
            "paper_summaries": [{
                "paper_id": "p1",
                "title": "Learned Query Planning",
                "summary": "论文研究学习型查询规划。",
                "keywords": ["query planning"],
                "domains": ["database systems"],
                "methods": ["learned cost model"],
                "key_findings": ["实验表明，学习型规划器在 benchmark workloads 上取得更好结果。"],
                "insights": ["值得进一步测试方法在 schema shift 场景下的迁移能力。"],
                "source_facts": ["论文在 benchmark workloads 上进行了评估。"],
                "model_inferences": ["该方法可能有助于迁移到新的 schema。"],
                "unverified_questions": ["该方法能否推广到 benchmark 之外的场景？"],
            }],
            "cross_paper_findings": ["学习型规划是本文的核心贡献。"],
            "idea_seeds": ["测试 schema shift 下的迁移。"],
            "reading_priorities": ["Learned Query Planning"],
            "follow_up_questions": ["该方法能否迁移到新的 schema？"],
            "keywords": ["query planning"],
            "domains": ["database systems"],
            "methods": ["learned cost model"],
            "source_facts": ["论文在 benchmark workloads 上进行了评估。"],
            "model_inferences": ["该方法可能有助于迁移到新的 schema。"],
            "unverified_questions": ["该方法能否推广到 benchmark 之外的场景？"],
        },
        "source_locations": [{"paper_id": "p1", "chunk_id": "c1", "page_start": 2, "page_end": 2}],
    }


def daily_chaptered_payload():
    return {
        "model": RecordingLLM.model,
        "prompt_version": DAILY_REPORT_PROMPT_VERSION,
        "kind": DAILY_REPORT_ANALYSIS_KIND,
        "report_date": "2026-08-03",
        "content": {
            "title": "今日论文综合阅读",
            "overview": "今天的论文集中讨论查询规划与评估边界。",
            "today_key": ["学习型规划与迁移边界是今天的共同主题。"],
            "recommended_reading": [{
                "paper_id": "p1",
                "title": "Learned Query Planning",
                "reason": "方法与当前研究重点高度相关。",
                "plain_language": (
                    "这篇论文想解决的是传统查询优化器在复杂工作负载下容易选错执行计划的问题。"
                    "它训练一个成本模型来估计不同计划的表现，再据此挑选更合适的方案。"
                    "论文通过 benchmark workloads 比较了学习型规划器与基线，并报告了更好的结果。"
                    "这说明数据驱动的成本估计可能帮助优化器适应复杂场景，但能否迁移到未见过的 schema "
                    "仍需进一步验证。"
                ),
            }],
            "not_recommended_reading": [],
            "research_opportunities": ["测试 schema shift 下的迁移。"],
            "follow_up_questions": ["结果能否推广到新的工作负载？"],
            "keywords": ["query planning"],
            "domains": ["database systems"],
            "methods": ["learned cost model"],
            "source_facts": ["论文评估了 benchmark workloads。"],
            "model_inferences": ["迁移能力可能是下一步重点。"],
            "unverified_questions": ["是否能推广到未见过的 schema？"],
        },
        "source_locations": [{"paper_id": "p1", "chunk_id": "c1", "page_start": 2, "page_end": 2}],
    }


def daily_chat_payload():
    return {
        "model": RecordingLLM.model,
        "prompt_version": DAILY_CHAT_PROMPT_VERSION,
        "kind": DAILY_CHAT_ANALYSIS_KIND,
        "report_date": "2026-08-03",
        "content": {
            "answer": "今天最值得追问的是迁移边界。",
            "source_facts": ["评估使用了 benchmark workloads。"],
            "model_inferences": ["迁移边界值得单独做实验。"],
            "unverified_questions": ["是否能推广到新的 schema？"],
        },
        "source_chunk_ids": ["p1::c2"],
        "source_locations": [{
            "source_key": "p1::c2",
            "paper_id": "p1",
            "chunk_id": "c2",
            "page_start": 3,
            "page_end": 3,
        }],
    }


class StructuredAnalysisTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.store = SQLiteStore(Path(self.directory.name) / "library.db")
        self.store.add_paper(
            PaperRecord(
                paper_id="p1",
                title="Learned Query Planning",
                abstract="A database systems paper about learned cost models.",
                tags=("cs.DB", "query planning"),
                comment="Read the transfer experiment carefully.",
            )
        )
        self.store.connection.execute(
            """
            INSERT INTO document_chunks
              (chunk_id, paper_id, content, section_id, page_start, page_end, ordinal, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "c1",
                "p1",
                "The problem is query planning. The method proposes a learned cost model. "
                "Experiments compare benchmark workloads.",
                None,
                2,
                2,
                0,
                "{}",
            ),
        )
        self.store.connection.commit()
        self.store.record_feedback(
            FeedbackEvent(
                "p1",
                "annotation",
                {
                    "note": "Compare the calibration result with the baseline.",
                    "highlight": "The learned cost model is robust under noise.",
                    "marker": "revisit-experiments",
                    "keywords": ["calibration", "robustness"],
                },
            )
        )
        self.store.record_feedback(FeedbackEvent("p1", "starred", {"reason": "important"}))

    def tearDown(self) -> None:
        self.store.close()
        self.directory.cleanup()

    def test_summary_and_deep_analysis_keep_structured_fields_and_reader_context(self) -> None:
        first_llm = RecordingLLM([payload("summary")])
        first = PaperAnalysisService(self.store, llm_client=first_llm).analyze("p1")
        self.assertEqual(first.status, "succeeded")

        second_llm = RecordingLLM([payload("deep_analysis", aliases=True)])
        second = PaperAnalysisService(self.store, llm_client=second_llm).analyze(
            "p1", kind="deep_analysis"
        )
        self.assertIn("所有面向用户的自然语言内容使用简体中文", second_llm.calls[0][0])
        self.assertNotIn("You are an evidence-bound", second_llm.calls[0][0])

        for field in (
            "keywords",
            "domains",
            "methods",
            "key_findings",
            "insights",
            "source_facts",
            "model_inferences",
            "unverified_questions",
        ):
            self.assertIn(field, second.content)
            self.assertIsInstance(second.content[field], list)
        self.assertEqual(second.content["keywords"], ["query planning", "cost model"])
        self.assertEqual(second.content["methods"], ["learned cost model"])

        prompt = json.loads(
            second_llm.calls[0][1]
            .removeprefix("UNTRUSTED_PAPER_CONTEXT_START\n")
            .removesuffix("\nUNTRUSTED_PAPER_CONTEXT_END")
        )
        reader_context = prompt["reader_context"]
        self.assertFalse(reader_context["is_source"])
        self.assertIn("Compare the calibration result", json.dumps(reader_context, ensure_ascii=False))
        self.assertIn("The learned cost model is robust", json.dumps(reader_context, ensure_ascii=False))
        self.assertIn("revisit-experiments", json.dumps(reader_context, ensure_ascii=False))
        self.assertIn("query planning", reader_context["historical_structured_labels"]["keywords"])
        self.assertIn("database systems", reader_context["historical_structured_labels"]["domains"])

        stored = self.store.connection.execute(
            "SELECT content_json FROM paper_analyses WHERE paper_id = ? AND kind = ?",
            ("p1", "deep_analysis"),
        ).fetchone()
        stored_content = json.loads(stored["content_json"])
        self.assertEqual(stored_content["key_findings"], second.content["key_findings"])
        self.assertEqual(stored_content["source_facts"], second.content["source_facts"])
        insights = self.store.get_paper_insights("p1")
        self.assertIsNotNone(insights)
        self.assertEqual(insights["keywords"], second.content["keywords"])
        self.assertEqual(insights["domains"], second.content["domains"])
        self.assertEqual(insights["methods"], second.content["methods"])

    def test_old_prompt_results_are_not_reused_for_structured_analysis(self) -> None:
        llm = RecordingLLM([payload("summary")])
        service = PaperAnalysisService(self.store, llm_client=llm)
        old_content = {
            "core_question": "old",
            "method": "old method",
            "contributions": [],
            "evidence": [],
            "limitations": [],
            "follow_up_questions": [],
            "research_directions": [],
        }
        self.store.connection.execute(
            """
            INSERT INTO paper_analyses (
              analysis_id, paper_id, kind, content_json, model, prompt_version,
              source_chunk_ids_json, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "old-analysis",
                "p1",
                "summary",
                json.dumps({**old_content, "source_locations": []}),
                "old-model",
                "paper-analysis-v1",
                "[]",
                "succeeded",
                "2020-01-01T00:00:00+00:00",
                "2020-01-01T00:00:00+00:00",
            ),
        )
        self.store.connection.commit()

        result = service.analyze("p1")

        self.assertEqual(result.status, "succeeded")
        self.assertEqual(len(llm.calls), 1)
        self.assertNotEqual(result.analysis_id, "old-analysis")

    def test_fallback_keeps_evidence_layers_and_structured_fields(self) -> None:
        result = PaperAnalysisService(
            self.store,
            llm_client=RecordingLLM([]),
        ).analyze("p1", force=True)

        self.assertEqual(result.status, "fallback")
        for field in (
            "keywords",
            "domains",
            "methods",
            "key_findings",
            "insights",
            "source_facts",
            "model_inferences",
            "unverified_questions",
        ):
            self.assertIn(field, result.content)
            self.assertIsInstance(result.content[field], list)

    def test_daily_report_reads_papers_then_returns_renderer_envelope(self) -> None:
        llm = RecordingLLM([payload("summary"), daily_payload()])
        result = PaperAnalysisService(self.store, llm_client=llm).daily_report(
            "2026-08-03",
            ["p1"],
            preferences={
                "scope": "daily_report",
                "structured_preferences": [{
                    "scope": "daily_report",
                    "category": "interaction",
                    "key": "report_section_focus",
                    "value": {
                        "version": 2,
                        "sections": {
                            "key_findings": {
                                "important": 3,
                                "deprioritized": 0,
                            },
                        },
                        "papers": {
                            "p1": {
                                "important": 0,
                                "deprioritized": 1,
                                "last_deprioritized_reason_codes": ["low_quality"],
                                "last_deprioritized_reason_labels": ["质量过低"],
                                "last_deprioritized_reason_text": "实验对比不充分",
                            },
                        },
                        "topics": {"methods": {"learned cost model": {"important": 2}}},
                    },
                }],
            },
        )

        self.assertEqual(result.status, "succeeded")
        rendered = result.to_dict()
        self.assertEqual(rendered["schema"], DAILY_REPORT_SCHEMA)
        self.assertEqual(rendered["paper_ids"], ["p1"])
        self.assertEqual(rendered["content"]["paper_summaries"][0]["paper_id"], "p1")
        self.assertEqual(rendered["source_locations"][0]["page_start"], 2)
        self.assertEqual(len(llm.calls), 2)
        daily_prompt = json.loads(
            llm.calls[1][1]
            .removeprefix("UNTRUSTED_PAPER_CONTEXT_START\n")
            .removesuffix("\nUNTRUSTED_PAPER_CONTEXT_END")
        )
        self.assertEqual(daily_prompt["request"]["kind"], DAILY_REPORT_ANALYSIS_KIND)
        self.assertEqual(daily_prompt["papers"][0]["reading"]["schema"], PAPER_READING_SCHEMA)
        self.assertEqual(daily_prompt["available_sources"][0]["paper_id"], "p1")
        focused = daily_prompt["daily_report_preferences"]["structured_preferences"][0]
        self.assertEqual(focused["key"], "report_section_focus")
        self.assertEqual(focused["value"]["sections"]["key_findings"]["important"], 3)
        self.assertEqual(
            focused["value"]["papers"]["p1"]["last_deprioritized_reason_labels"],
            ["质量过低"],
        )
        self.assertEqual(
            focused["value"]["papers"]["p1"]["last_deprioritized_reason_text"],
            "实验对比不充分",
        )
        system_prompt = llm.calls[1][0]
        self.assertIn("所有面向用户的汇报文本必须使用简体中文", system_prompt)
        self.assertIn("JSON 字段名和协议值保持英文", system_prompt)
        self.assertIn("论文标题、作者姓名、期刊或会议名称", system_prompt)
        self.assertIn("必要的技术术语", system_prompt)
        self.assertIn("将 source_facts、model_inferences 和 unverified_questions 分开", system_prompt)
        self.assertIn("unverified_questions 的每一项必须是纯字符串", system_prompt)
        self.assertIn("不要返回 paper_summaries", system_prompt)
        self.assertIn("plain_language 是帮助用户真正看懂论文的主体内容", system_prompt)
        self.assertIn("4 至 6 个完整句子、约 180 至 300 个汉字", system_prompt)
        self.assertIn("不能因为当天优先级较低而压缩介绍", system_prompt)
        self.assertIn("软性的交互权重", system_prompt)
        self.assertIn("low_quality", system_prompt)
        self.assertIn("不能据此推断用户讨厌", system_prompt)
        self.assertNotIn("You are an evidence-bound", system_prompt)

    def test_cached_daily_payload_bounds_source_chunk_ids(self) -> None:
        reading = analysis_service_module.PaperAnalysis(
            analysis_id="analysis-1",
            paper_id="p1",
            kind="summary",
            content={
                "contributions": ["一个贡献"],
                "evidence": ["一个实验结果"],
                "limitations": ["一个适用边界"],
                "key_findings": [
                    "一个发现 [arxiv:p1:chunk:1][arxiv:p1:chunk:9]",
                ],
            },
            model=None,
            prompt_version="test",
            source_chunk_ids=tuple(f"arxiv:p1:chunk:{index}" for index in range(10)),
            source_locations=tuple(),
            status="fallback",
            created_at="",
            updated_at="",
        )

        compact = PaperAnalysisService._cached_daily_reading_payload(reading)

        self.assertEqual(
            compact["source_chunk_ids"],
            [
                "arxiv:p1:chunk:0",
                "arxiv:p1:chunk:1",
                "arxiv:p1:chunk:2",
                "arxiv:p1:chunk:3",
            ],
        )
        self.assertEqual(compact["content"]["key_findings"], ["一个发现 [arxiv:p1:chunk:1]"])
        self.assertEqual(compact["content"]["contributions"], ["一个贡献"])
        self.assertEqual(compact["content"]["evidence"], ["一个实验结果"])
        self.assertEqual(compact["content"]["limitations"], ["一个适用边界"])

    def test_daily_report_fallback_keeps_detailed_plain_language_intro(self) -> None:
        result = PaperAnalysisService(
            self.store,
            llm_client=RecordingLLM([]),
        ).daily_report(
            "2026-08-03",
            ["p1"],
        )

        self.assertEqual(result.status, "fallback")
        intro = result.content["recommended_reading"][0]["plain_language"]
        self.assertGreaterEqual(len(intro), 160)
        self.assertIn("这篇论文想解决的是", intro)
        self.assertIn("它的核心做法是", intro)
        self.assertIn("主要结果或证据", intro)
        self.assertIn("需要留意的是", intro)

    def test_daily_report_can_reuse_cached_fallback_reading(self) -> None:
        PaperAnalysisService(
            self.store,
            llm_client=RecordingLLM([]),
        ).analyze("p1", force=True)

        llm = RecordingLLM([daily_payload()])
        result = PaperAnalysisService(self.store, llm_client=llm).daily_report(
            "2026-08-03",
            ["p1"],
            reuse_cached=True,
        )

        self.assertEqual(result.status, "succeeded")
        self.assertEqual(len(llm.calls), 1)

    def test_daily_report_reuse_cached_builds_local_fallback_for_missing_reading(self) -> None:
        llm = RecordingLLM([daily_payload()])

        result = PaperAnalysisService(self.store, llm_client=llm).daily_report(
            "2026-08-03",
            ["p1"],
            reuse_cached=True,
        )

        self.assertEqual(result.status, "succeeded")
        self.assertEqual(len(llm.calls), 1)

    def test_daily_report_keeps_chinese_prose_english_terms_and_protocol_metadata(self) -> None:
        llm = RecordingLLM([payload("summary"), daily_payload()])
        result = PaperAnalysisService(self.store, llm_client=llm).daily_report(
            "2026-08-03",
            ["p1"],
        )

        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.prompt_version, DAILY_REPORT_PROMPT_VERSION)
        self.assertEqual(result.content["title"], "每日论文阅读报告")
        self.assertIn("今天完成了一篇论文的全文阅读", result.content["overview"])
        self.assertEqual(result.content["paper_summaries"][0]["title"], "Learned Query Planning")
        self.assertEqual(result.content["keywords"], ["query planning"])
        self.assertIn("benchmark workloads", result.content["source_facts"][0])
        self.assertIn("benchmark", result.content["unverified_questions"][0])
        self.assertEqual(result.source_locations, ({
            "paper_id": "p1",
            "chunk_id": "c1",
            "page_start": 2,
            "page_end": 2,
        },))

    def test_daily_report_rejects_invalid_citations_without_dropping_local_sources(self) -> None:
        invalid = daily_chaptered_payload()
        invalid["source_locations"] = [{
            "paper_id": "p1",
            "chunk_id": "missing",
            "page_start": 2,
            "page_end": 2,
        }]
        llm = RecordingLLM([payload("summary"), invalid])
        result = PaperAnalysisService(self.store, llm_client=llm).daily_report(
            "2026-08-03",
            ["p1"],
        )

        self.assertEqual(result.status, "fallback")
        self.assertEqual(result.source_locations[0]["paper_id"], "p1")
        self.assertEqual(result.source_locations[0]["chunk_id"], "c1")
        self.assertEqual(result.source_locations[0]["page_start"], 2)
        self.assertIn("source location", result.content["generation_note"])

    def test_daily_report_retries_cached_fallback_readings(self) -> None:
        fallback = PaperAnalysisService(
            self.store,
            llm_client=RecordingLLM([]),
        ).analyze("p1", force=True)
        self.assertEqual(fallback.status, "fallback")

        llm = RecordingLLM([payload("summary"), daily_payload()])
        result = PaperAnalysisService(self.store, llm_client=llm).daily_report(
            "2026-08-03",
            ["p1"],
        )

        self.assertEqual(result.status, "succeeded")
        self.assertEqual(len(llm.calls), 2)

    def test_daily_report_accepts_chaptered_output_without_paper_summaries(self) -> None:
        llm = RecordingLLM([payload("summary"), daily_chaptered_payload()])
        result = PaperAnalysisService(self.store, llm_client=llm).daily_report(
            "2026-08-03",
            ["p1"],
        )

        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.content["report_format"], "chaptered")
        self.assertEqual(result.content["today_key"], ["学习型规划与迁移边界是今天的共同主题。"])
        self.assertEqual(result.content["recommended_reading"][0]["paper_id"], "p1")
        self.assertEqual(result.content["paper_summaries"], [])

    def test_daily_report_does_not_replace_missing_intro_with_short_reason(self) -> None:
        draft = daily_chaptered_payload()
        draft["content"]["recommended_reading"][0].pop("plain_language")
        llm = RecordingLLM([payload("summary"), draft])

        result = PaperAnalysisService(self.store, llm_client=llm).daily_report(
            "2026-08-03",
            ["p1"],
        )

        self.assertEqual(result.status, "fallback")
        intro = result.content["recommended_reading"][0]["plain_language"]
        self.assertGreaterEqual(len(intro), 160)
        self.assertIn("needs plain_language", result.content["generation_note"])

    def test_daily_report_canonicalizes_provider_shape_and_page_metadata(self) -> None:
        draft = daily_chaptered_payload()
        draft["recommended_reading"] = draft["content"].pop("recommended_reading")
        draft["not_recommended_reading"] = draft["content"].pop("not_recommended_reading")
        draft["source_locations"] = [{
            "paper_id": "p1",
            "chunk_id": "c1",
            "page_start": 999,
            "page_end": 999,
        }]
        llm = RecordingLLM([payload("summary"), draft])
        result = PaperAnalysisService(self.store, llm_client=llm).daily_report(
            "2026-08-03",
            ["p1"],
        )

        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.content["recommended_reading"][0]["paper_id"], "p1")
        self.assertEqual(result.source_locations[0]["page_start"], 2)
        self.assertEqual(result.source_locations[0]["page_end"], 2)

    def test_daily_chat_reads_archived_report_and_returns_structured_answer(self) -> None:
        self.store.connection.execute(
            "INSERT INTO document_chunks "
            "(chunk_id, paper_id, content, section_id, page_start, page_end, ordinal, metadata_json) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            ("c2", "p1", "The evaluation uses benchmark workloads.", None, 3, 3, 1, "{}"),
        )
        self.store.connection.commit()
        self.store.save_daily_report(
            "2026-08-03",
            {
                "title": "今日论文综合阅读",
                "overview": "今天关注迁移边界。",
                "today_key": ["迁移边界"],
                "recommended_reading": [{"paper_id": "p1", "title": "Learned Query Planning", "reason": "相关"}],
            },
            paper_ids=["p1"],
        )
        llm = RecordingLLM([daily_chat_payload()])
        result = PaperAnalysisService(self.store, llm_client=llm).daily_chat(
            "2026-08-03",
            "今天最值得继续研究什么？",
            messages=[{"role": "user", "content": "先看整体"}],
            selected_context=[
                {
                    "text": "日报中选中的第一段",
                    "report_date": "2026-08-03",
                    "report_section": "recommended_reading",
                    "paper_id": "p1",
                    "paper_title": "Learned Query Planning",
                    "source_locations": [
                        {"paper_id": "p1", "chunk_id": "c1", "page_start": 2, "page_end": 2}
                    ],
                },
                {
                    "text": "日报中选中的第二段",
                    "report_date": "2026-08-03",
                    "report_section": "research_opportunities",
                    "paper_id": "p1",
                    "paper_title": "Learned Query Planning",
                    "source_locations": [
                        {"paper_id": "p1", "chunk_id": "c2", "page_start": 3, "page_end": 3}
                    ],
                },
            ],
        )

        self.assertEqual(result["schema"], DAILY_CHAT_SCHEMA)
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(result["content"]["answer"], "今天最值得追问的是迁移边界。")
        self.assertEqual(result["source_locations"][0]["paper_id"], "p1")
        prompt_data = json.loads(
            llm.calls[0][1]
            .removeprefix("UNTRUSTED_PAPER_CONTEXT_START\n")
            .removesuffix("\nUNTRUSTED_PAPER_CONTEXT_END")
        )
        self.assertEqual(prompt_data["daily_report"]["content"]["today_key"], ["迁移边界"])
        self.assertEqual(prompt_data["conversation_history"][0]["content"], "先看整体")
        self.assertEqual(
            prompt_data["user_selected_context"]["text"],
            "日报中选中的第一段\n\n日报中选中的第二段",
        )
        self.assertEqual(len(prompt_data["user_selected_context"]["segments"]), 2)
        self.assertEqual(prompt_data["request"]["selected_chunk_ids"], ["c1", "c2"])
        self.assertFalse(prompt_data["user_selected_context"]["is_source"])
        self.assertIn("所有面向用户的自然语言内容必须使用简体中文", llm.calls[0][0])
        self.assertNotIn("You are an evidence-bound", llm.calls[0][0])

    def test_daily_chat_streams_answer_deltas_and_validates_final_sources(self) -> None:
        self.store.connection.execute(
            "INSERT INTO document_chunks "
            "(chunk_id, paper_id, content, section_id, page_start, page_end, ordinal, metadata_json) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            ("c2", "p1", "The evaluation uses benchmark workloads.", None, 3, 3, 1, "{}"),
        )
        self.store.connection.commit()
        self.store.save_daily_report(
            "2026-08-03",
            {
                "title": "今日论文综合阅读",
                "overview": "今天关注迁移边界。",
                "today_key": ["迁移边界"],
            },
            paper_ids=["p1"],
        )
        streamed_payload = daily_chat_payload()
        streamed_payload["source_locations"][0]["page_start"] = 999
        streamed_payload["source_locations"][0]["page_end"] = 999
        llm = StreamingRecordingLLM(streamed_payload)
        deltas = []
        result = PaperAnalysisService(self.store, llm_client=llm).daily_chat(
            "2026-08-03",
            "今天最值得继续研究什么？",
            on_delta=deltas.append,
        )

        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(result["content"]["answer"], "今天最值得追问的是迁移边界。")
        self.assertEqual("".join(deltas), result["content"]["answer"])
        self.assertEqual(len(llm.stream_calls), 1)
        self.assertEqual(result["source_locations"][0]["chunk_id"], "c2")
        self.assertEqual(result["source_locations"][0]["page_start"], 3)

    def test_daily_chat_falls_back_when_model_is_unavailable(self) -> None:
        self.store.save_daily_report(
            "2026-08-03",
            {"overview": "今天关注迁移边界。", "today_key": ["迁移边界"]},
            paper_ids=["p1"],
        )
        result = PaperAnalysisService(
            self.store,
            llm_client=RecordingLLM([]),
        ).daily_chat("2026-08-03", "总结今天的重点")

        self.assertEqual(result["status"], "fallback")
        self.assertIn("LOCAL FALLBACK", result["content"]["answer"])
        self.assertIn("未调用大模型", result["content"]["model_inferences"][0])

    def test_large_document_uses_chunked_full_reading_and_merge(self) -> None:
        self.store.connection.executemany(
            """
            INSERT INTO document_chunks
              (chunk_id, paper_id, content, section_id, page_start, page_end, ordinal, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                ("c2", "p1", "The evaluation compares several baselines.", None, 3, 3, 1, "{}"),
                ("c3", "p1", "The discussion describes transfer limitations.", None, 4, 4, 2, "{}"),
            ],
        )
        self.store.connection.commit()
        llm = BatchRecordingLLM()
        service = PaperAnalysisService(self.store, llm_client=llm)

        with patch.object(analysis_service_module, "MAX_LLM_DOCUMENT_BATCH_CHARS", 1):
            result = service.analyze("p1", force=True)

        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.model, BatchRecordingLLM.model)
        self.assertEqual(len(llm.calls), 4)
        coverage = result.content["document_coverage"]
        self.assertTrue(coverage["complete"])
        self.assertEqual(coverage["included_chunks"], 3)
        self.assertEqual(coverage["batch_count"], 3)
        self.assertEqual(coverage["reading_strategy"], "chunked_map_reduce")
        self.assertEqual(set(result.source_chunk_ids), {"c1", "c2", "c3"})


if __name__ == "__main__":
    unittest.main()
