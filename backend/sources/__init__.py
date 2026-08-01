"""Paper source adapter contracts."""

from .base import PaperSource, SourceCursor

__all__ = ["PaperSource", "SourceCursor"]
"""Paper source adapters."""

from .arxiv import ArxivConfig, ArxivSource, configured_sources

__all__ = ["ArxivConfig", "ArxivSource", "configured_sources"]
