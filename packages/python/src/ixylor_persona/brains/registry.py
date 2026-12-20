"""Environment factories for the three optional adapters."""

import os
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Literal, cast

from ._types import LLMAdapter

_Env = Mapping[str, str]
_AZURE = tuple(
    "AZURE_OPENAI_" + key for key in ("ENDPOINT", "DEPLOYMENT", "API_VERSION", "API_KEY")
)
_VERTEX = ("GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION")


@dataclass(frozen=True)
class _Spec:
    required: Callable[[_Env], tuple[str, ...]]
    create: Callable[[_Env], LLMAdapter]

    def configured(self, env: _Env) -> bool:
        return all(env.get(key, "").strip() for key in self.required(env))


def _azure(env: _Env) -> LLMAdapter:
    from .azure_openai import AzureOpenAIBrain

    return AzureOpenAIBrain(
        endpoint=env[_AZURE[0]],
        deployment=env[_AZURE[1]],
        api_version=env[_AZURE[2]],
        api_key=env[_AZURE[3]],
    )


def _anthropic(env: _Env) -> LLMAdapter:
    from .anthropic import AnthropicBrain

    effort = env.get("PERSONA_ANTHROPIC_EFFORT") or None
    if effort not in (None, "low", "medium", "high", "max"):
        raise ValueError("Invalid PERSONA_ANTHROPIC_EFFORT")
    return AnthropicBrain(
        api_key=env["ANTHROPIC_API_KEY"],
        model=env.get("PERSONA_ANTHROPIC_MODEL") or "claude-opus-5-5",
        effort=cast(Literal["low", "medium", "high", "max"] | None, effort),
    )


def _google_keys(env: _Env) -> tuple[str, ...]:
    keys = ("PERSONA_GOOGLE_MODEL",)
    if env.get("GOOGLE_GENAI_USE_VERTEXAI", "").lower() == "true" and (
        all(env.get(k, "").strip() for k in _VERTEX)
        or not (env.get("GEMINI_API_KEY", "").strip() or env.get("GOOGLE_API_KEY", "").strip())
    ):
        return keys + _VERTEX
    return keys + ("GOOGLE_API_KEY" if env.get("GOOGLE_API_KEY", "").strip() else "GEMINI_API_KEY",)


def _google(env: _Env) -> LLMAdapter:
    from .google import GoogleBrain

    keys = _google_keys(env)
    if len(keys) == 3:
        return GoogleBrain(
            model=env[keys[0]], vertexai=True, project=env[keys[1]], location=env[keys[2]]
        )
    return GoogleBrain(model=env[keys[0]], api_key=env[keys[1]])


_BUILTINS: Mapping[str, _Spec] = MappingProxyType(
    {
        "azure": _Spec(lambda env: _AZURE, _azure),
        "anthropic": _Spec(lambda env: ("ANTHROPIC_API_KEY",), _anthropic),
        "google": _Spec(_google_keys, _google),
    }
)


def _validate_brain_env_order(order: Iterable[object], env: _Env) -> None:
    for name in order:
        if isinstance(name, str) and (spec := _BUILTINS.get(name)) and not spec.configured(env):
            missing = [key for key in spec.required(env) if not env.get(key, "").strip()]
            raise ValueError(f"brain_order: {name} requires {', '.join(missing)}")


def _validate_builtin_order(order: Iterable[object], env: _Env) -> None:
    names = tuple(order)
    if not names or any(not isinstance(name, str) or name not in _BUILTINS for name in names):
        raise ValueError("PERSONA_BRAIN_ORDER must contain built-in brain names")
    if len(set(names)) != len(names):
        raise ValueError("PERSONA_BRAIN_ORDER must contain unique model names")
    _validate_brain_env_order(names, env)


def brains_from_env(env: Mapping[str, str] | None = None) -> dict[str, LLMAdapter]:
    """Construct every configured built-in in registry order."""
    env = os.environ if env is None else env
    return {name: spec.create(env) for name, spec in _BUILTINS.items() if spec.configured(env)}
