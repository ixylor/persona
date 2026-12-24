"""How the Anam avatar acts: Cara 4 director notes."""

import warnings
from pathlib import Path

import pytest
from test_language import anam_config

from ixylor_persona import AnamSettings, PersonaConfigError, build_persona, load_personas
from ixylor_persona.config import Persona


def draft(**anam: object) -> Persona:
    settings = {"avatar_id": "a", "voice_id": "v", **anam}
    return build_persona(prompt="Coach.", providers=["anam"], anam=AnamSettings(**settings))  # type: ignore[arg-type]


def test_notes_are_sent_in_anams_spelling() -> None:
    warm = draft(
        avatar_model="cara-4.1-express",
        director_notes={"preset_style": "warm", "expressivity": 0},
    )
    assert anam_config(warm)["directorNotes"] == {"presetStyle": "warm", "expressivity": 0}
    own = draft(
        director_notes={
            "custom_style_prompt": "Calm and serious.",
            "custom_idling_style_prompt": "Listens closely.",
        }
    )
    assert anam_config(own)["directorNotes"] == {
        "customStylePrompt": "Calm and serious.",
        "customIdlingStylePrompt": "Listens closely.",
    }


def test_nothing_is_sent_without_notes() -> None:
    assert "directorNotes" not in anam_config(draft())
    assert "directorNotes" not in anam_config(draft(director_notes={}))


@pytest.mark.parametrize(
    ("notes", "message"),
    [
        ({"preset_style": "warm", "custom_style_prompt": "Calm."}, "preset_style"),
        ({"preset_style": "warm", "custom_idling_style_prompt": "Calm."}, "preset_style"),
        ({"preset_style": "bored"}, "neutral"),
        ({"expressivity": 1.1}, "less than or equal to 1"),
        ({"custom_style_prompt": "x" * 2001}, "2000"),
        ({"presetStyle": "warm"}, "Extra inputs"),
    ],
)
def test_notes_anam_would_refuse_are_refused_early(notes: dict, message: str) -> None:
    with pytest.raises(PersonaConfigError, match=message):
        draft(director_notes=notes)


def test_notes_anam_would_ignore_are_reported() -> None:
    notes = {"preset_style": "warm"}
    with pytest.raises(PersonaConfigError, match="persona_id"):
        AnamSettings(persona_id="saved", director_notes=notes)  # type: ignore[arg-type]
    with pytest.raises(PersonaConfigError, match="cara-3"):
        draft(avatar_model="cara-3", director_notes=notes)
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        draft(avatar_model="cara-4", director_notes=notes)


def test_notes_work_in_persona_files(tmp_path: Path) -> None:
    (tmp_path / "coach.yaml").write_text(
        "name: coach\nprompt: Coach.\nfailover: {order: [anam]}\n"
        "providers:\n  anam:\n    avatar_id: a\n    voice_id: v\n"
        "    director_notes: {preset_style: supportive, expressivity: 0.5}\n",
        encoding="utf-8",
    )
    (coach,) = load_personas(tmp_path)
    assert anam_config(coach)["directorNotes"] == {
        "presetStyle": "supportive",
        "expressivity": 0.5,
    }
