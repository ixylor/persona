"""Conversation languages: names for the LLM and the codes each provider documents."""

from __future__ import annotations

import re

_NAMES = {
    "af": "Afrikaans",
    "ar": "Arabic",
    "az": "Azerbaijani",
    "be": "Belarusian",
    "bg": "Bulgarian",
    "bn": "Bengali",
    "bs": "Bosnian",
    "ca": "Catalan",
    "cs": "Czech",
    "cy": "Welsh",
    "da": "Danish",
    "de": "German",
    "el": "Greek",
    "en": "English",
    "es": "Spanish",
    "et": "Estonian",
    "fa": "Persian",
    "fi": "Finnish",
    "fr": "French",
    "gl": "Galician",
    "gu": "Gujarati",
    "ha": "Hausa",
    "he": "Hebrew",
    "hi": "Hindi",
    "hr": "Croatian",
    "hu": "Hungarian",
    "hy": "Armenian",
    "id": "Indonesian",
    "is": "Icelandic",
    "it": "Italian",
    "ja": "Japanese",
    "ka": "Georgian",
    "kk": "Kazakh",
    "kn": "Kannada",
    "ko": "Korean",
    "ln": "Lingala",
    "lt": "Lithuanian",
    "lv": "Latvian",
    "mi": "Maori",
    "mk": "Macedonian",
    "ml": "Malayalam",
    "mr": "Marathi",
    "ms": "Malay",
    "mt": "Maltese",
    "ne": "Nepali",
    "nl": "Dutch",
    "no": "Norwegian",
    "oc": "Occitan",
    "pa": "Punjabi",
    "pl": "Polish",
    "pt": "Portuguese",
    "ro": "Romanian",
    "ru": "Russian",
    "sk": "Slovak",
    "sl": "Slovenian",
    "sr": "Serbian",
    "sv": "Swedish",
    "sw": "Swahili",
    "ta": "Tamil",
    "te": "Telugu",
    "tg": "Tajik",
    "th": "Thai",
    "tl": "Tagalog",
    "tr": "Turkish",
    "uk": "Ukrainian",
    "ur": "Urdu",
    "vi": "Vietnamese",
    "yue": "Cantonese",
    "zh": "Chinese",
}
# Each provider's documented list, written as what it leaves out.
ANAM_LANGUAGES = frozenset(_NAMES) - {"ka", "ml", "pa"}
"""https://anam.ai/docs/personas/voices/multilingual"""
TAVUS_LANGUAGES = frozenset(_NAMES) - {
    *("af", "az", "be", "bs", "ca", "cy", "et", "fa", "gl", "ha", "hy", "is", "kk"),
    *("ln", "lt", "lv", "mi", "mk", "mt", "ne", "oc", "sl", "sr", "sw", "tg", "yue"),
}
"""https://docs.tavus.io/sections/conversational-video-interface/language-support"""
_TAG = re.compile(r"([a-z]{2,3})(-[a-z]{4})?(-(?:[a-z]{2}|[0-9]{3}))?")


def normalize_language(value: str) -> str:
    """Return a known language tag in its usual spelling, such as ``es`` or ``pt-BR``."""
    given = value.strip().lower()
    for code, name in _NAMES.items():
        if given == name.lower():
            raise ValueError(f'language: use the code "{code}" for {name}')
    match = _TAG.fullmatch(given)
    if match is None:
        raise ValueError('language: expected a language code such as "es" or "pt-BR"')
    code, script, region = match.groups(default="")
    if code not in _NAMES:
        raise ValueError(f'language: unknown language "{code}"; use one of {", ".join(_NAMES)}')
    return code + script.title() + region.upper()


def base_language(tag: str) -> str:
    """Return the code without script and region: the only form both providers accept."""
    return tag.split("-", 1)[0]


def language_label(tag: str) -> str:
    """Name a language for an LLM, for example ``Portuguese (pt-BR)``."""
    code = base_language(tag)
    return _NAMES[code] if tag == code else f"{_NAMES[code]} ({tag})"
