"""Conversation engine adapters: gemini, deepgram, openai (+ mock for tests)."""
from .base import ConversationEngine, EngineCallbacks, EngineError

__all__ = ["ConversationEngine", "EngineCallbacks", "EngineError"]
