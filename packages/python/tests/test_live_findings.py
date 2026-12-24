"""Problems only real provider calls showed."""

from datetime import timedelta

import pytest
from test_server import brain_body, client, create, fixture

from ixylor_persona.brain import ptt_text_hash
from ixylor_persona.brains.google import GoogleBrain
from ixylor_persona.marker import strip_noise
from ixylor_persona.models import PendingCommit, utcnow

BRAIN = "/persona/brain/chat/completions"
AUTH = {"Authorization": "Bearer secret"}


def test_gemini_uses_the_api_version_that_serves_latest_models() -> None:
    brain = GoogleBrain(model="gemini-flash-latest", api_key="key")
    assert brain._client._api_client._http_options.api_version == "v1beta"


@pytest.mark.parametrize(
    ("heard", "spoken"),
    [
        ("**Inaudible** I would like a raise.", "I would like a raise."),
        ("Hello [inaudible] there (Inaudible)", "Hello there"),
        ("The recording was inaudible.", "The recording was inaudible."),
        ("**Inaudible**", ""),
    ],
)
def test_noise_marks_are_not_speech(heard: str, spoken: str) -> None:
    assert strip_noise(heard) == spoken


@pytest.mark.parametrize("mode", ["hands_free", "push_to_talk"])
async def test_the_brain_and_the_history_get_only_what_was_said(mode: str) -> None:
    app, server, _, _, seen, _ = fixture()
    heard = "**Inaudible** I would like a raise."
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        session = await server.store.get(sid)
        assert session
        session.input_mode = mode  # type: ignore[assignment]
        # A 0.4.2 browser commits the text with the mark still in it.
        session.ptt_commits = [
            PendingCommit("t1", ptt_text_hash(heard), utcnow() + timedelta(seconds=30))
        ]
        answer = await http.post(BRAIN, json=brain_body(sid, heard), headers=AUTH)
        assert "Hello" in answer.text
        assert seen[-1].messages[-1]["content"] == "I would like a raise."
        assert session.history[0].text == "I would like a raise."
