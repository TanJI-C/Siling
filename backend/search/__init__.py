"""Full-text and semantic search for parsed paper chunks."""

from .embeddings import (
    DeterministicEmbeddingProvider,
    EmbeddingError,
    EmbeddingProvider,
    OpenAICompatibleEmbeddingProvider,
    build_default_embedding_provider,
)
from .service import LibrarySearchService

__all__ = [
    "DeterministicEmbeddingProvider",
    "EmbeddingError",
    "EmbeddingProvider",
    "LibrarySearchService",
    "OpenAICompatibleEmbeddingProvider",
    "build_default_embedding_provider",
]
