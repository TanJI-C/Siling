from __future__ import annotations

import asyncio
import inspect
import json
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Protocol

from .models import MemoryItem


class IntegrationUnavailable(RuntimeError):
    pass


class MemoryMirror(Protocol):
    name: str

    def sync(self, memory: MemoryItem) -> None:
        ...


def _run_result(result: Any) -> None:
    if not inspect.isawaitable(result):
        return
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        asyncio.run(result)
        return
    raise RuntimeError("cannot synchronously mirror an async integration inside a running event loop")


def _memory_text(memory: MemoryItem) -> str:
    polarity = "positive" if memory.polarity >= 0 else "negative"
    return (
        f"Research-assistant memory: {memory.memory_type} {memory.subject} "
        f"{memory.predicate} {memory.value!r}; scope={memory.scope}; polarity={polarity}; "
        f"confidence={memory.confidence:.3f}."
    )


@dataclass
class Mem0Adapter:
    """Optional write-through mirror for an already configured Mem0 client."""

    client: Any
    user_id: str = "default"
    name: str = "mem0"

    def sync(self, memory: MemoryItem) -> None:
        messages = [{"role": "user", "content": _memory_text(memory)}]
        metadata = {
            "memory_id": memory.memory_id,
            "memory_type": memory.memory_type,
            "scope": memory.scope,
            "source_event_ids": list(memory.source_event_ids),
        }
        try:
            result = self.client.add(messages, user_id=self.user_id, metadata=metadata)
        except TypeError:
            result = self.client.add(messages, user_id=self.user_id)
        _run_result(result)

    @classmethod
    def from_environment(cls) -> "Mem0Adapter | None":
        if os.getenv("LIBRARY_MEM0_ENABLED", "").lower() not in {"1", "true", "yes"}:
            return None
        try:
            from mem0 import Memory
        except ImportError as exc:
            raise IntegrationUnavailable(
                "Mem0 mirror requested but the optional 'mem0' package is not installed"
            ) from exc
        config_text = os.getenv("LIBRARY_MEM0_CONFIG")
        if config_text:
            try:
                client = Memory.from_config(json.loads(config_text))
            except (TypeError, ValueError, json.JSONDecodeError) as exc:
                raise IntegrationUnavailable("LIBRARY_MEM0_CONFIG is not valid JSON") from exc
        else:
            client = Memory()
        return cls(client, user_id=os.getenv("LIBRARY_MEM0_USER_ID", "default"))


@dataclass
class GraphitiAdapter:
    """Optional mirror for a configured Graphiti client.

    Graphiti's public API is asynchronous, so this adapter bridges it for the
    synchronous worker. The local store is updated before this mirror is called.
    """

    client: Any
    group_id: str = "research-library"
    name: str = "graphiti"

    def sync(self, memory: MemoryItem) -> None:
        result = self.client.add_episode(
            name=f"memory-{memory.memory_id}",
            episode_body=_memory_text(memory),
            source_description="local research library memory",
            reference_time=datetime.now(timezone.utc),
            group_id=self.group_id,
        )
        _run_result(result)

    @classmethod
    def from_environment(cls) -> "GraphitiAdapter | None":
        if os.getenv("LIBRARY_GRAPHITI_ENABLED", "").lower() not in {"1", "true", "yes"}:
            return None
        try:
            from graphiti_core import Graphiti
        except ImportError as exc:
            raise IntegrationUnavailable(
                "Graphiti mirror requested but the optional 'graphiti-core' package is not installed"
            ) from exc
        uri = os.getenv("LIBRARY_GRAPHITI_URI")
        user = os.getenv("LIBRARY_GRAPHITI_USER")
        password = os.getenv("LIBRARY_GRAPHITI_PASSWORD")
        if not uri or not user or not password:
            raise IntegrationUnavailable(
                "Graphiti mirror requires LIBRARY_GRAPHITI_URI, LIBRARY_GRAPHITI_USER, and LIBRARY_GRAPHITI_PASSWORD"
            )
        return cls(Graphiti(uri, user, password), os.getenv("LIBRARY_GRAPHITI_GROUP", "research-library"))


def build_mirrors_from_env() -> tuple[MemoryMirror, ...]:
    mirrors: list[MemoryMirror] = []
    mem0 = Mem0Adapter.from_environment()
    if mem0:
        mirrors.append(mem0)
    graphiti = GraphitiAdapter.from_environment()
    if graphiti:
        mirrors.append(graphiti)
    return tuple(mirrors)
