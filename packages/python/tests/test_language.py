"""The persona's ``language``: instruction, greeting, provider settings and validation."""

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from pathlib import Path

import pytest
import respx
from test_review_highs import BRAIN_AUTH, Provider, bearer, brain_body, build, create, http

from ixylor_persona import (
    AnamSettings,
    BrainContext,
    PersonaConfigError,
    PersonaServer,
    TavusSettings,
    build_persona,
    load_personas,
)
from ixylor_persona._ownership import owned_tavus_mark
from ixylor_persona.brains import FallbackBrain, Finished, LLMError, TextDelta
from ixylor_persona.brains.testing import FakeLLM
from ixylor_persona.config import Persona
from ixylor_persona.models import Attempt, Session
from ixylor_persona.providers.anam import AnamAdapter
from ixylor_persona.providers.tavus import TavusAdapter

SID = "ps_" + "a" * 26
BRAIN = "/persona/brain/chat/completions"
SPANISH = (
    "Always speak Spanish. Every reply must be in Spanish for the whole conversation, even if "
    "these instructions, earlier messages or the user use another language."
)
ANAM = AnamSettings(avatar_id="a", voice_id="v")
TAVUS = TavusSettings(face_id="f")


def draft(**settings: object) -> Persona:
    return build_persona(
        **{"prompt": "Coach.", "anam": ANAM, "tavus": TAVUS, **settings}  # type: ignore[arg-type]
    )


def coach(**settings: object) -> list[Persona]:
    order = settings.pop("providers", ["anam", "tavus"])
    return [draft(name="coach", greeting="Hello!", providers=order, **settings)]


def anam_config(persona: Persona, *, attempts: int = 0) -> dict[str, object]:
    session = Session(SID, persona, "anam")
    session.attempts = [Attempt("tavus", created=True) for _ in range(attempts)]
    config = AnamAdapter("k", "llm").token_body(session, persona)["personaConfig"]
    assert isinstance(config, dict)
    return config


def tavus_body(persona: Persona) -> dict[str, object]:
    session = Session(SID, persona, "tavus", attempts=[Attempt("tavus", key="a" * 12)])
    return TavusAdapter("k", "s", "c", "https://host").conversation_body(session, persona, "pal")


def spoken(provider: Provider) -> list[str | None]:
    """Greetings the provider was asked to speak, one per start."""
    greetings: list[str | None] = []
    start = provider.start

    async def record(session: Session, persona: Persona) -> dict[str, str]:
        greetings.append(persona.greeting)
        return await start(session, persona)

    provider.start = record  # type: ignore[method-assign]
    return greetings


# --- Validation ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("given", "stored"),
    [
        ("es", "es"),
        (" ES ", "es"),
        ("pt-br", "pt-BR"),
        ("zh-hant-tw", "zh-Hant-TW"),
        ("yue", "yue"),
    ],
)
def test_language_is_normalized(given: str, stored: str) -> None:
    order = ["anam"] if stored == "yue" else ["anam", "tavus"]
    assert draft(language=given, providers=order).language == stored


@pytest.mark.parametrize(
    ("value", "message"),
    [
        ("Spanish", 'use the code "es"'),
        ("xx", 'unknown language "xx"'),
        ("", 'such as "es" or "pt-BR"'),
        ("es_MX", 'such as "es" or "pt-BR"'),
        (7, "string"),
    ],
)
def test_invalid_language_names_the_field(value: object, message: str) -> None:
    with pytest.raises(PersonaConfigError, match=message) as error:
        draft(language=value)
    assert error.value.field == "language"


def test_language_a_provider_does_not_offer_is_refused_before_the_call() -> None:
    with pytest.raises(PersonaConfigError, match="Tavus") as error:
        draft(language="sw", providers=["anam", "tavus"])
    assert error.value.field == "language"
    assert draft(language="sw", providers=["anam"]).language == "sw"
    with pytest.raises(PersonaConfigError, match=r"providers\.anam\.language"):
        draft(language="ka", providers=["tavus", "anam"])
    # The provider's own setting is the way out when Anam accepts more than its list says.
    own = AnamSettings(avatar_id="a", voice_id="v", language="ka")
    assert draft(language="ka", providers=["tavus", "anam"], anam=own).language == "ka"


async def test_inherited_order_is_checked_when_the_session_is_prepared() -> None:
    _, server, _, _ = build()
    with pytest.raises(PersonaConfigError) as error:
        await server.validate_persona(draft(language="sw"), "none")
    assert error.value.field == "language"


def test_persona_files_accept_language_and_yaml_norway(tmp_path: Path) -> None:
    file = tmp_path / "personas.yaml"
    providers = "failover: {order: [tavus]}\n  providers: {tavus: {face_id: f}}\n"
    file.write_text(
        f"- name: spanish\n  language: es\n  language_instruction: Habla.\n  {providers}"
        f"- name: norwegian\n  language: no\n  {providers}",
        encoding="utf-8",
    )
    spanish, norwegian = load_personas(file)
    assert (spanish.language, spanish.language_instruction) == ("es", "Habla.")
    assert norwegian.language == "no"  # YAML reads an unquoted `no` as false
    schema = Persona.model_json_schema()["properties"]
    assert {"language", "language_instruction"} <= schema.keys()


# --- Provider requests --------------------------------------------------------------------


def test_without_language_requests_are_unchanged() -> None:
    persona = draft(providers=["anam", "tavus"], greeting="Hi")
    hosted = draft(brain="provider", anam=AnamSettings(avatar_id="a", voice_id="v", llm_id="l"))
    assert "languageCode" not in anam_config(persona)
    assert "languages" not in tavus_body(persona)["properties"]  # type: ignore[operator]
    assert anam_config(hosted)["systemPrompt"] == "Coach."
    context = tavus_body(hosted)["conversational_context"]
    assert context == f"[[psdk:{SID}.{'a' * 12}]]"


def test_providers_get_their_own_form_of_the_language() -> None:
    persona = draft(language="pt-BR", providers=["anam", "tavus"])
    config = anam_config(persona)
    assert config["languageCode"] == "pt"
    assert tavus_body(persona)["properties"]["languages"] == ["pt"]  # type: ignore[index]
    # The SDK brain owns the prompt: the provider gets the placeholder only.
    assert "Portuguese" not in str(config["systemPrompt"])
    assert "Portuguese" not in str(tavus_body(persona)["conversational_context"])


def test_anam_language_wins_for_anam_only() -> None:
    own = AnamSettings(avatar_id="a", voice_id="v", language="en")
    persona = draft(language="es", providers=["anam", "tavus"], anam=own)
    assert anam_config(persona)["languageCode"] == "en"
    assert tavus_body(persona)["properties"]["languages"] == ["es"]  # type: ignore[index]


@pytest.mark.parametrize(
    ("settings", "seconds"),
    [
        ({}, 5),
        ({"language": "en-GB"}, 5),
        ({"language": "es"}, 2),
        ({"anam": AnamSettings(avatar_id="a", voice_id="v", language="es")}, 5),
        ({"language": "es", "anam": AnamSettings(avatar_id="a", voice_id="v", language="en")}, 5),
    ],
)
def test_hands_free_waits_as_long_as_anam_does_in_that_language(
    settings: dict[str, object], seconds: int
) -> None:
    persona = draft(providers=["anam"], **settings)
    detection = anam_config(persona)["voiceDetectionOptions"]
    assert detection["silenceBeforeAutoEndTurnSeconds"] == seconds  # type: ignore[index]
    # The browser returns to the same value when it leaves push to talk.
    sets = PersonaServer._ptt_config(persona)["anam"]
    assert sets["hands_free"]["silenceBeforeAutoEndTurnSeconds"] == seconds  # type: ignore[index]
    assert sets["push_to_talk"]["silenceBeforeAutoEndTurnSeconds"] == 0.8  # type: ignore[index]


def test_hosted_llms_are_told_the_language() -> None:
    anam = AnamSettings(avatar_id="a", voice_id="v", llm_id="l")
    tavus = TavusSettings(face_id="f", pal_id="pal")
    persona = draft(brain="provider", language="es", anam=anam, tavus=tavus)
    assert anam_config(persona)["systemPrompt"] == f"Coach.\n\n{SPANISH}"
    # Also after a failover, when Anam continues a call another provider began.
    assert anam_config(persona, attempts=1)["systemPrompt"] == f"Coach.\n\n{SPANISH}"
    body = tavus_body(persona)
    assert str(body["conversational_context"]).endswith(f"\n\n{SPANISH}")
    assert owned_tavus_mark(body) == (SID, "a" * 12)


def test_saved_anam_persona_keeps_its_own_prompt_and_language() -> None:
    saved = AnamSettings(persona_id="saved")
    with pytest.warns(UserWarning, match="saved Anam persona"):
        (persona,) = load_personas([draft(brain="provider", language="es", anam=saved)])
    assert not {"systemPrompt", "languageCode"} & anam_config(persona).keys()
    override = AnamSettings(persona_id="saved", prompt_override="Sell.")
    persona = draft(brain="provider", language="es", anam=override)
    assert anam_config(persona)["systemPrompt"] == f"Sell.\n\n{SPANISH}"


@pytest.mark.parametrize(
    ("instruction", "prompt"), [("", "Coach."), ("Tutea.", "Coach.\n\nTutea.")]
)
def test_instruction_can_be_replaced_or_turned_off(instruction: str, prompt: str) -> None:
    anam = AnamSettings(avatar_id="a", voice_id="v", llm_id="l")
    persona = draft(
        brain="provider",
        providers=["anam"],
        anam=anam,
        language="es",
        language_instruction=instruction,
    )
    config = anam_config(persona)
    assert config["systemPrompt"] == prompt and config["languageCode"] == "es"


@respx.mock
async def test_strict_check_asks_tavus_about_the_language() -> None:
    respx.get("https://tavusapi.com/v2/replicas/f").respond(json={"status": "completed"})
    respx.get("https://tavusapi.com/v2/pals/pal").respond(
        json={"layers": {"llm": {"base_url": "https://host/persona/brain/v1"}}}
    )
    probe = respx.post("https://tavusapi.com/v2/conversations").respond(json={"status": "ended"})

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        yield "ok"

    server = PersonaServer(
        brain=brain,
        public_base_url="https://host",
        brain_secret="secret",
        tavus_callback_secret="callback",
        tavus_api_key="tk",
        tavus_pal_id="pal",
    )
    await server.validate_persona(draft(providers=["tavus"], language="es"), "strict")
    assert json.loads(probe.calls.last.request.content)["properties"] == {"languages": ["es"]}
    await server.validate_persona(draft(providers=["tavus"]), "strict")
    assert "properties" not in json.loads(probe.calls.last.request.content)


# --- Brains -------------------------------------------------------------------------------


@pytest.mark.parametrize("instruction", [None, ""])
async def test_custom_brain_sees_the_language_across_a_provider_switch(
    instruction: str | None,
) -> None:
    seen: list[tuple[str | None, str]] = []

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        seen.append((ctx.persona.language, ctx.persona.prompt))
        yield "Hola"

    personas = coach(language="es", language_instruction=instruction)
    app, server, _, _ = build(personas=personas, brain=brain)
    async with http(app) as c:
        sid, token = await create(c)
        await c.post(BRAIN, json=brain_body(sid, "one"), headers=BRAIN_AUTH)
        await c.post(BRAIN, json=brain_body(sid, "two"), headers=BRAIN_AUTH)
        switch = await c.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": "anam", "reason": "manual"},
            headers=bearer(token),
        )
        assert switch.status_code == 200
        await c.post(BRAIN, json=brain_body(sid, "three"), headers=BRAIN_AUTH)
        session = await server.store.get(sid)
    prompt = "Coach." if instruction == "" else f"Coach.\n\n{SPANISH}"
    assert seen == [("es", prompt)] * 3
    assert session is not None and session.persona.prompt == "Coach."


async def test_every_llm_of_the_chain_gets_the_instruction() -> None:
    down = FakeLLM([LLMError("error")])
    up = FakeLLM([TextDelta("Hola")])
    app, _, _, _ = build(
        personas=[draft(name="coach", language="es")],
        brain=None,
        brains={"down": down, "up": up},
        brain_options={"exhausted_line": ""},
    )
    async with http(app) as c:
        sid, _ = await create(c)
        assert "Hola" in (await c.post(BRAIN, json=brain_body(sid), headers=BRAIN_AUTH)).text
    assert [r.system for r in down.requests + up.requests] == [f"Coach.\n\n{SPANISH}"] * 2


# --- Spoken lines -------------------------------------------------------------------------


async def test_greeting_and_final_line_are_translated_once_per_server() -> None:
    llm = FakeLLM([TextDelta("¡Ho"), TextDelta("la!\n")])
    app, server, anam, tavus = build(personas=coach(language="es"), brain=None, brains={"a": llm})
    greetings, repeated = spoken(anam), spoken(tavus)
    async with http(app) as c:
        sid, token = await create(c)
        await create(c)
        switch = await c.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": "anam", "reason": "manual"},
            headers=bearer(token),
        )
        session = await server.store.get(sid)
    assert greetings == ["¡Hola!"] * 2 and repeated == [None]
    assert switch.json()["client_config"]["greeting"] is False
    texts = [request.messages[0]["content"] for request in llm.requests]
    assert sorted(texts) == ["Hello!", "Sorry, I can't answer that right now."]
    assert all("into Spanish" in request.system for request in llm.requests)
    assert session is not None and session.persona.brain.exhausted_line == "¡Hola!"
    assert server.personas["coach"].greeting == "Hello!"


async def test_translation_uses_the_next_llm_and_leaves_no_session_state() -> None:
    async def own(ctx: BrainContext) -> AsyncIterator[str]:
        pytest.fail("an application function must never be asked to translate")
        yield ""

    down, up = FakeLLM([LLMError("error")]), FakeLLM([TextDelta("¡Hola!")])
    chain = FallbackBrain({"own": own, "down": down, "up": up}, ["own", "down", "up"])
    app, _, anam, _ = build(personas=coach(language="es"), brain=chain)
    greetings = spoken(anam)
    async with http(app) as c:
        await create(c)
    assert greetings == ["¡Hola!"] and down.requests and not chain._sessions


@pytest.mark.parametrize(
    "script", [[LLMError("error")], [Finished("refusal")], [TextDelta(" ")], [asyncio.Event()]]
)
async def test_call_starts_with_the_written_greeting_when_translation_fails(
    script: list[TextDelta | Finished | LLMError | asyncio.Event],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr("ixylor_persona.server._TRANSLATION_SECONDS", 0.05)
    app, server, anam, _ = build(
        personas=coach(language="es"), brain=None, brains={"a": FakeLLM(script)}
    )
    greetings = spoken(anam)
    async with http(app) as c:
        sid, _ = await create(c)
        session = await server.store.get(sid)
    assert greetings == ["Hello!"]
    assert session is not None and session.persona.brain.exhausted_line is None
    failed = [r for r in caplog.records if r.message == "language.translation_failed"]
    assert failed and "Hello!" not in caplog.text


@pytest.mark.parametrize("settings", [{}, {"language": "es", "language_instruction": ""}])
async def test_no_translation_without_language_or_with_the_instruction_off(
    settings: dict[str, object],
) -> None:
    llm = FakeLLM([TextDelta("no")])
    app, _, anam, _ = build(personas=coach(**settings), brain=None, brains={"a": llm})
    greetings = spoken(anam)
    async with http(app) as c:
        await create(c)
    assert greetings == ["Hello!"] and not llm.requests


async def test_hosted_persona_and_english_need_only_the_greeting() -> None:
    llm = FakeLLM([TextDelta("Hi there!")])
    for settings in ({"language": "en"}, {"language": "es", "brain": "provider"}):
        app, _, anam, _ = build(
            personas=coach(providers=["anam"], **settings), brain=None, brains={"a": llm}
        )
        greetings = spoken(anam)
        async with http(app) as c:
            await create(c)
        assert greetings == ["Hi there!"]
    assert [request.messages[0]["content"] for request in llm.requests] == ["Hello!"] * 2


async def test_custom_brain_speaks_the_greeting_as_written(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO, "ixylor_persona.server")
    app, _, anam, _ = build(personas=coach(language="es"))
    greetings = spoken(anam)
    async with http(app) as c:
        await create(c)
    assert greetings == ["Hello!"] and "language.not_translated" in caplog.messages


async def test_cancelled_start_during_translation_frees_its_place() -> None:
    llm = FakeLLM([asyncio.Event()])
    app, server, _, _ = build(personas=coach(language="es"), brain=None, brains={"a": llm})
    async with http(app):
        start = asyncio.create_task(server.create_session(server.personas["coach"]))
        async with asyncio.timeout(1):
            while not llm.requests:
                await asyncio.sleep(0)
        start.cancel()
        with pytest.raises(asyncio.CancelledError):
            await start
        assert await server.store.list_active() == [] and all(llm.closed)
