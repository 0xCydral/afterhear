"""Language decisions shared by both ASR backends.

auto-es-en is the default because this user's meetings are Spanish, English or Spanglish, and Qwen3-ASR's
own detection once labelled Colombian Spanish as Portuguese and decoded it in Portuguese. So a chunk is
decoded in Spanish or English only: faster-whisper takes the likelier of the two from its language
probabilities, qwen3-asr re-runs a chunk in Spanish when it detected anything else.

    uv run python -m afterhear.asr --selftest
"""

MODES = ("auto-es-en", "es", "en", "auto")


def check_mode(mode: str) -> str:
    if mode not in MODES:
        raise ValueError(f"language_mode must be one of {MODES}, got {mode!r}")
    return mode


def pick_es_en(probs: dict[str, float]) -> str:
    """The likelier of Spanish and English; Spanish on a tie, since a wrong English decode of Spanish is worse."""
    return "es" if probs.get("es", 0.0) >= probs.get("en", 0.0) else "en"


def needs_spanish_rerun(code: str, text: str) -> bool:
    """A decoded chunk whose language is neither es nor en. An unlabelled chunk with no text is silence, not a rerun."""
    return code not in ("es", "en") and bool(code or text.strip())


def selftest() -> None:
    for mode in MODES:
        assert check_mode(mode) == mode
    try:
        check_mode("pt")
    except ValueError:
        pass
    else:
        raise AssertionError("an unknown mode must raise")

    assert pick_es_en({"es": 0.2, "en": 0.7, "pt": 0.1}) == "en"
    assert pick_es_en({"es": 0.5, "en": 0.3, "pt": 0.2}) == "es"
    assert pick_es_en({"pt": 0.9, "es": 0.06, "en": 0.04}) == "es", "portuguese mass must not decide es vs en"
    assert pick_es_en({"es": 0.4, "en": 0.4}) == "es" and pick_es_en({}) == "es"

    assert needs_spanish_rerun("pt", "hola que tal")
    assert needs_spanish_rerun("it", "ciao") and needs_spanish_rerun("", "text with no language tag")
    assert not needs_spanish_rerun("es", "hola") and not needs_spanish_rerun("en", "hello")
    assert not needs_spanish_rerun("", "") and not needs_spanish_rerun("", "  ")
    assert needs_spanish_rerun("pt", ""), "a labelled chunk is re-run even when the text came back empty"
    print("language selftest ok")
