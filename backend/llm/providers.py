"""LLMProvider interface, HTTP adapters (Gemini, Groq, Ollama), MockProvider, and JSON cache."""

from __future__ import annotations

from abc import ABC, abstractmethod
import hashlib
import json
import os
from pathlib import Path
import threading
from typing import Any

import httpx

from backend.config import (
    DEFAULT_OLLAMA_BASE_URL,
    GEMINI_API_BASE_URL,
    GROQ_CHAT_COMPLETIONS_URL,
    LLM_CACHE_PATH,
    LLM_HTTP_TIMEOUT_S,
    LLM_TEMPERATURE,
)

_PLACEHOLDER_KEYS = {
    "",
    "your_gemini_api_key_here",
    "your_groq_api_key_here",
}


def compute_prompt_hash(system: str, user: str) -> str:
    """Compute a stable SHA-256 cache key over (system, user) prompts."""
    payload = json.dumps([system, user], ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def load_dotenv_map(env_path: Path | str = ".env") -> dict[str, str]:
    """Read key=value settings from .env (if present) overlaid cleanly by os.environ."""
    values: dict[str, str] = {}
    path = Path(env_path)
    if path.exists():
        for raw_line in path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key:
                values[key] = val
    for k, v in os.environ.items():
        if k in {
            "LLM_PROVIDER",
            "LLM_MODEL",
            "GEMINI_API_KEY",
            "GROQ_API_KEY",
            "OLLAMA_BASE_URL",
            "OFFLINE_MODE",
        }:
            values[k] = v
    return values


class ResponseCache:
    """Thread-safe file-backed cache mapping sha256(system, user) to response text."""

    def __init__(self, path: Path | str = LLM_CACHE_PATH) -> None:
        self.path = Path(path)
        self._lock = threading.RLock()
        self._entries: dict[str, Any] = self._load()

    def _load(self) -> dict[str, Any]:
        if not self.path.exists():
            return {}
        try:
            raw = self.path.read_text(encoding="utf-8").strip()
            if not raw:
                return {}
            data = json.loads(raw)
            return data if isinstance(data, dict) else {}
        except (OSError, json.JSONDecodeError):
            return {}

    def _persist(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(
            json.dumps(self._entries, indent=2, sort_keys=True, ensure_ascii=True) + "\n",
            encoding="utf-8",
        )

    def get(self, system: str, user: str) -> str | None:
        """Return cached completion text for (system, user), or None on miss."""
        key = compute_prompt_hash(system, user)
        with self._lock:
            entry = self._entries.get(key)
            if isinstance(entry, str):
                return entry
            if isinstance(entry, dict) and isinstance(entry.get("response"), str):
                return str(entry["response"])
            return None

    def set(
        self, system: str, user: str, response: str, *, provider: str = "unknown"
    ) -> str:
        """Store completion text under sha256(system, user) and persist JSON to disk."""
        key = compute_prompt_hash(system, user)
        with self._lock:
            self._entries[key] = {
                "provider": provider,
                "response": response,
            }
            self._persist()
        return key


class LLMProvider(ABC):
    """Abstract interface for compiler and explainer LLM providers."""

    provider_name: str = "BASE"

    def __init__(
        self,
        *,
        model: str = "",
        cache: ResponseCache | None = None,
    ) -> None:
        self.model = model
        self.cache = cache

    @abstractmethod
    def complete(self, system: str, user: str) -> str:
        """Execute completion for (system, user) prompts and return raw text."""


class MockProvider(LLMProvider):
    """Offline MOCK provider returning cached or scripted completions."""

    provider_name = "MOCK"

    def __init__(
        self,
        *,
        model: str = "mock-offline",
        cache: ResponseCache | None = None,
        scripted_responses: list[str] | None = None,
        default_miss_response: str = "{}",
    ) -> None:
        super().__init__(model=model, cache=cache if cache is not None else ResponseCache())
        self._scripted = list(scripted_responses) if scripted_responses is not None else None
        self._default_miss = default_miss_response

    def complete(self, system: str, user: str) -> str:
        """Return next scripted response (for tests), cached entry, or default miss."""
        if self._scripted is not None:
            if self._scripted:
                return self._scripted.pop(0)
            return self._default_miss

        if self.cache is not None:
            cached = self.cache.get(system, user)
            if cached is not None:
                return cached
        return self._default_miss


class GeminiProvider(LLMProvider):
    """Google Gemini API provider using httpx over REST JSON."""

    provider_name = "GEMINI"

    def __init__(
        self,
        *,
        model: str,
        api_key: str,
        base_url: str = GEMINI_API_BASE_URL,
        timeout_s: float = LLM_HTTP_TIMEOUT_S,
        cache: ResponseCache | None = None,
    ) -> None:
        if not model.strip():
            raise ValueError("LLM_MODEL must be set in .env or environment for Gemini.")
        if api_key.strip() in _PLACEHOLDER_KEYS:
            raise ValueError("GEMINI_API_KEY must be set cleanly (not placeholder).")
        super().__init__(model=model.strip(), cache=cache if cache is not None else ResponseCache())
        self._api_key = api_key.strip()
        self._base_url = base_url.rstrip("/")
        self._timeout_s = timeout_s

    def complete(self, system: str, user: str) -> str:
        if self.cache is not None:
            cached = self.cache.get(system, user)
            if cached is not None:
                return cached

        url = f"{self._base_url}/models/{self.model}:generateContent"
        headers = {
            "x-goog-api-key": self._api_key,
            "Content-Type": "application/json",
        }
        payload = {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": user}]}],
            "generationConfig": {"temperature": LLM_TEMPERATURE},
        }
        with httpx.Client(timeout=self._timeout_s) as client:
            resp = client.post(url, headers=headers, json=payload)
            resp.raise_for_status()
            data = resp.json()

        candidates = data.get("candidates") or []
        parts = ((candidates[0].get("content") or {}).get("parts") or []) if candidates else []
        text = str(parts[0].get("text", "")) if parts else ""
        if self.cache is not None and text:
            self.cache.set(system, user, text, provider=self.provider_name)
        return text


class GroqProvider(LLMProvider):
    """Groq OpenAI-compatible chat completions provider using httpx."""

    provider_name = "GROQ"

    def __init__(
        self,
        *,
        model: str,
        api_key: str,
        endpoint_url: str = GROQ_CHAT_COMPLETIONS_URL,
        timeout_s: float = LLM_HTTP_TIMEOUT_S,
        cache: ResponseCache | None = None,
    ) -> None:
        if not model.strip():
            raise ValueError("LLM_MODEL must be set in .env or environment for Groq.")
        if api_key.strip() in _PLACEHOLDER_KEYS:
            raise ValueError("GROQ_API_KEY must be set cleanly (not placeholder).")
        super().__init__(model=model.strip(), cache=cache if cache is not None else ResponseCache())
        self._api_key = api_key.strip()
        self._endpoint_url = endpoint_url
        self._timeout_s = timeout_s

    def complete(self, system: str, user: str) -> str:
        if self.cache is not None:
            cached = self.cache.get(system, user)
            if cached is not None:
                return cached

        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }
        payload = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            "temperature": LLM_TEMPERATURE,
        }
        with httpx.Client(timeout=self._timeout_s) as client:
            resp = client.post(self._endpoint_url, headers=headers, json=payload)
            resp.raise_for_status()
            data = resp.json()

        choices = data.get("choices") or []
        text = str((choices[0].get("message") or {}).get("content", "")) if choices else ""
        if self.cache is not None and text:
            self.cache.set(system, user, text, provider=self.provider_name)
        return text


class OllamaProvider(LLMProvider):
    """Local Ollama REST chat provider using httpx."""

    provider_name = "OLLAMA"

    def __init__(
        self,
        *,
        model: str,
        base_url: str = DEFAULT_OLLAMA_BASE_URL,
        timeout_s: float = LLM_HTTP_TIMEOUT_S,
        cache: ResponseCache | None = None,
    ) -> None:
        if not model.strip():
            raise ValueError("LLM_MODEL must be set in .env or environment for Ollama.")
        super().__init__(model=model.strip(), cache=cache if cache is not None else ResponseCache())
        self._base_url = base_url.rstrip("/")
        self._timeout_s = timeout_s

    def complete(self, system: str, user: str) -> str:
        if self.cache is not None:
            cached = self.cache.get(system, user)
            if cached is not None:
                return cached

        url = f"{self._base_url}/api/chat"
        payload = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            "stream": False,
            "options": {"temperature": LLM_TEMPERATURE},
        }
        with httpx.Client(timeout=self._timeout_s) as client:
            resp = client.post(url, json=payload)
            resp.raise_for_status()
            data = resp.json()

        text = str((data.get("message") or {}).get("content", ""))
        if self.cache is not None and text:
            self.cache.set(system, user, text, provider=self.provider_name)
        return text


def get_llm_provider(
    *,
    env_path: Path | str = ".env",
    cache: ResponseCache | None = None,
) -> LLMProvider:
    """Instantiate configured LLMProvider from LLM_PROVIDER / LLM_MODEL in .env."""
    env = load_dotenv_map(env_path)
    offline = env.get("OFFLINE_MODE", "false").lower() == "true"
    provider_name = ("MOCK" if offline else env.get("LLM_PROVIDER", "MOCK")).strip().upper()
    model = env.get("LLM_MODEL", "").strip()
    active_cache = cache if cache is not None else ResponseCache()

    if provider_name == "MOCK":
        return MockProvider(model=model or "mock-offline", cache=active_cache)
    if provider_name == "GEMINI":
        return GeminiProvider(
            model=model,
            api_key=env.get("GEMINI_API_KEY", ""),
            cache=active_cache,
        )
    if provider_name == "GROQ":
        return GroqProvider(
            model=model,
            api_key=env.get("GROQ_API_KEY", ""),
            cache=active_cache,
        )
    if provider_name == "OLLAMA":
        return OllamaProvider(
            model=model,
            base_url=env.get("OLLAMA_BASE_URL", DEFAULT_OLLAMA_BASE_URL),
            cache=active_cache,
        )
    raise ValueError(f"Unsupported LLM_PROVIDER={provider_name!r}")
