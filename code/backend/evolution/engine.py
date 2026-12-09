from __future__ import annotations

import math
import re
from collections import Counter
from datetime import datetime, timezone
from typing import Any

from backend.core import json_dumps, parse_utc_timestamp, utc_now

from .memory import MemoryService
from .models import FeedbackEvent, MemoryItem, PaperRecord, Recommendation
from .store import SQLiteStore


TOKEN_RE = re.compile(r"[a-z][a-z0-9_+#-]{1,}|[\u4e00-\u9fff]")
STOPWORDS = {
    "the", "and", "for", "with", "from", "that", "this", "are", "into",
    "using", "based", "via", "over", "under", "between", "towards", "paper",
    "study", "方法", "研究", "基于", "一种", "以及",
}

EVENT_POLARITY = {
    "liked": 1.0,
    "saved": 0.8,
    "opened": 0.15,
    "viewed": 0.15,
    "skipped": -0.12,
    "disliked": -0.9,
    "not_relevant": -1.0,
}


def _parse_time(value: str | None) -> datetime:
    if not value:
        return datetime.now(timezone.utc)
    return parse_utc_timestamp(value, strict=True)  # type: ignore[return-value]


def _decay(weight: float, updated_at: str, now: datetime, half_life_days: float) -> float:
    age_days = max(0.0, (now - _parse_time(updated_at)).total_seconds() / 86400)
    return weight * math.exp(-math.log(2) * age_days / half_life_days)


def extract_features(paper: PaperRecord) -> Counter[str]:
    """Create lightweight, deterministic features before an embedding model is added."""
    counter: Counter[str] = Counter()
    for tag in paper.tags:
        phrase = re.sub(r"\s+", "_", tag.strip().lower())
        if phrase:
            counter[f"tag:{phrase}"] += 4
        for token in TOKEN_RE.findall(tag.lower()):
            if token not in STOPWORDS:
                counter[token] += 3
    for token in TOKEN_RE.findall(f"{paper.title} {paper.abstract}".lower()):
        if token not in STOPWORDS:
            counter[token] += 2 if token in paper.title.lower() else 1
    if paper.venue:
        counter[f"venue:{paper.venue.strip().lower()}"] += 2
    return Counter(dict(counter.most_common(80)))


def extract_memory_features(memory: MemoryItem) -> Counter[str]:
    """Map an accepted textual claim to conservative ranking features."""
    if memory.memory_type not in {"preference", "project", "constraint"}:
        return Counter()
    if isinstance(memory.value, str):
        text = memory.value
    else:
        text = json_dumps(memory.value)
    counter: Counter[str] = Counter()
    phrase = re.sub(r"\s+", "_", text.strip().lower())
    if phrase and len(phrase) <= 120:
        counter[f"tag:{phrase}"] += 3
    for token in TOKEN_RE.findall(text.lower()):
        if token not in STOPWORDS:
            counter[token] += 2
    return counter


class EvolutionEngine:
    def __init__(
        self,
        store: SQLiteStore,
        profile_id: str = "default",
        half_life_days: float = 90.0,
        memory_service: MemoryService | None = None,
    ):
        self.store = store
        self.profile_id = profile_id
        self.half_life_days = half_life_days
        self.memory_service = memory_service or MemoryService.from_environment(
            store, profile_id=profile_id
        )

    def apply_feedback(
        self,
        paper_id: str,
        event_type: str,
        payload: dict[str, Any] | None = None,
        created_at: str | None = None,
    ) -> dict[str, Any]:
        paper = self.store.get_paper(paper_id)
        if paper is None:
            raise ValueError(f"unknown paper_id: {paper_id}")

        payload = payload or {}
        event = FeedbackEvent(
            paper_id=paper_id,
            event_type=event_type,
            payload=payload,
            created_at=created_at or utc_now(),
        )
        polarity = self._event_polarity(event_type, payload)
        event_id = self.store.record_feedback(event)
        old_state, version = self.store.load_profile(self.profile_id)
        new_state = self._copy_state(old_state)
        features = extract_features(paper)
        explicit_topics = payload.get("topics", [])
        for topic in explicit_topics:
            normalized = str(topic).strip().lower()
            if normalized:
                features[f"topic:{normalized}"] += 6

        changed: dict[str, float] = {}
        now = _parse_time(event.created_at)
        feature_state = new_state.setdefault("features", {})
        for feature, count in features.items():
            item = feature_state.get(feature, {})
            current = _decay(
                float(item.get("weight", 0.0)),
                item.get("updated_at", event.created_at),
                now,
                self.half_life_days,
            )
            delta = polarity * min(1.0, count / 6.0)
            updated = max(-5.0, min(5.0, current + delta))
            feature_state[feature] = {
                "weight": round(updated, 8),
                "updated_at": event.created_at,
                "positive_count": int(item.get("positive_count", 0)) + (1 if delta > 0 else 0),
                "negative_count": int(item.get("negative_count", 0)) + (1 if delta < 0 else 0),
            }
            changed[feature] = round(updated - current, 8)

        stats = new_state.setdefault("stats", {})
        stats["feedback_events"] = int(stats.get("feedback_events", 0)) + 1
        stats["positive_events"] = int(stats.get("positive_events", 0)) + (1 if polarity > 0 else 0)
        stats["negative_events"] = int(stats.get("negative_events", 0)) + (1 if polarity < 0 else 0)
        stats["last_event_at"] = event.created_at
        stats.setdefault("seen_papers", {})[paper_id] = event.created_at
        new_state["profile_id"] = self.profile_id
        self._prune_features(new_state, now)

        self.store.save_profile(self.profile_id, new_state, version + 1)
        self.store.log_evolution(
            self.profile_id,
            event_type,
            old_state,
            new_state,
            {
                "event_id": event_id,
                "paper_id": paper_id,
                "polarity": polarity,
                "changed_features": changed,
            },
        )
        try:
            memory = self.memory_service.observe_feedback(event_id, event, paper)
        except Exception as exc:
            # A model or optional mirror must never roll back deterministic learning.
            memory = {
                "status": "failed",
                "event_id": event_id,
                "error": str(exc)[:500],
            }
        return {
            "event_id": event_id,
            "version": version + 1,
            "polarity": polarity,
            "changed_features": changed,
            "memory": memory,
        }

    def evolve(self, now: str | None = None) -> dict[str, Any]:
        old_state, version = self.store.load_profile(self.profile_id)
        new_state = self._copy_state(old_state)
        current_time = _parse_time(now or utc_now())
        self._prune_features(new_state, current_time)
        new_state.setdefault("stats", {})["last_evolved_at"] = current_time.isoformat()
        self.store.save_profile(self.profile_id, new_state, version + 1)
        self.store.log_evolution(
            self.profile_id,
            "scheduled_evolution",
            old_state,
            new_state,
            {"pruned_or_decayed": True},
        )
        return {"version": version + 1, "feature_count": len(new_state.get("features", {}))}

    def recommend(self, limit: int = 10, include_seen: bool = False) -> list[Recommendation]:
        state, _ = self.store.load_profile(self.profile_id)
        seen = set(state.get("stats", {}).get("seen_papers", {}))
        now = datetime.now(timezone.utc)
        memory_weights = self._memory_weights()
        scored: list[Recommendation] = []
        for paper in self.store.list_papers():
            if not include_seen and paper.paper_id in seen:
                continue
            scored.append(self._score(paper, state, now, memory_weights))
        scored.sort(key=lambda item: (-item.score, item.paper_id))
        return scored[: max(0, limit)]

    def recommend_and_save(self, limit: int = 10, include_seen: bool = False) -> tuple[int, list[Recommendation]]:
        recommendations = self.recommend(limit=limit, include_seen=include_seen)
        run_id = self.store.save_recommendations(
            recommendations,
            profile_id=self.profile_id,
            config={"limit": limit, "include_seen": include_seen},
        )
        return run_id, recommendations

    def _score(
        self,
        paper: PaperRecord,
        state: dict[str, Any],
        now: datetime,
        memory_weights: dict[str, float] | None = None,
    ) -> Recommendation:
        feature_state = state.get("features", {})
        memory_weights = memory_weights or {}
        positive: list[tuple[float, str]] = []
        negative: list[tuple[float, str]] = []
        score = 0.0
        for feature, count in extract_features(paper).items():
            item = feature_state.get(feature, {})
            weight = _decay(
                float(item.get("weight", 0.0)),
                item.get("updated_at"),
                now,
                self.half_life_days,
            )
            direct_contribution = weight * min(1.0, count / 6.0)
            memory_contribution = memory_weights.get(feature, 0.0) * min(1.0, count / 6.0)
            contribution = direct_contribution + memory_contribution
            score += contribution
            if contribution > 0:
                label = f"记忆:{feature}" if memory_contribution and not direct_contribution else feature
                positive.append((contribution, label))
            elif contribution < 0:
                label = f"记忆:{feature}" if memory_contribution and not direct_contribution else feature
                negative.append((contribution, label))

        reasons = [f"匹配偏好: {feature} ({value:+.2f})" for value, feature in sorted(positive, reverse=True)[:3]]
        reasons.extend(f"避开倾向: {feature} ({value:+.2f})" for value, feature in sorted(negative)[:2])
        if not reasons:
            reasons.append("当前画像中没有足够的直接行为信号")
        return Recommendation(paper_id=paper.paper_id, score=score, reasons=tuple(reasons))

    def _memory_weights(self) -> dict[str, float]:
        weights: Counter[str] = Counter()
        for memory in self.store.list_memory_items(
            profile_id=self.profile_id,
            status="active",
            limit=100,
        ):
            strength = memory.polarity * memory.confidence * memory.importance
            for feature, count in extract_memory_features(memory).items():
                weights[feature] += strength * min(1.0, count / 3.0)
        return {
            feature: max(-3.0, min(3.0, weight))
            for feature, weight in weights.items()
        }

    def _event_polarity(self, event_type: str, payload: dict[str, Any]) -> float:
        if event_type == "viewed" or event_type == "opened":
            seconds = max(0.0, float(payload.get("duration_seconds", 0.0)))
            return min(0.5, 0.05 + math.log1p(seconds) / 12)
        if event_type in EVENT_POLARITY:
            return EVENT_POLARITY[event_type]
        if event_type == "feedback":
            return max(-1.0, min(1.0, float(payload.get("weight", 0.0))))
        raise ValueError(f"unsupported event_type: {event_type}")

    def _prune_features(self, state: dict[str, Any], now: datetime) -> None:
        features = state.setdefault("features", {})
        for name, item in list(features.items()):
            item["weight"] = round(
                _decay(float(item.get("weight", 0.0)), item.get("updated_at", now.isoformat()), now, self.half_life_days),
                8,
            )
            if abs(item["weight"]) < 0.03:
                del features[name]
        if len(features) > 500:
            keep = sorted(features, key=lambda key: abs(features[key]["weight"]), reverse=True)[:500]
            state["features"] = {key: features[key] for key in keep}

    @staticmethod
    def _copy_state(state: dict[str, Any]) -> dict[str, Any]:
        import copy

        return copy.deepcopy(state)
