"""ASR vocabulary from the bundled rules and an optional custom rules file.

Bold terms in the correction table and on the People line become decoding context for qwen3-asr. The bundled
rules (afterhear/rules/default.md) carry portable technical terms; a custom file, postprocess.rules_path, can
add names and domain vocabulary.

    uv run python -m afterhear.asr --selftest
"""
import logging
import re

from afterhear.rules import RuleError, load_rules_text

log = logging.getLogger("afterhear.asr")

_BOLD = re.compile(r"\*\*(.+?)\*\*")


def extract_terms(rules_text: str) -> list[str]:
    """Bold terms of the correction table, then of the People line, deduplicated in file order."""
    sections = re.findall(r"^## Correcting the ASR\s*$(.*?)(?=^## |\Z)", rules_text, re.S | re.M)
    terms: list[str] = []
    for body in sections:
        for line in body.splitlines():
            cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
            if line.lstrip().startswith("|") and len(cells) >= 2:
                terms += _BOLD.findall(cells[1])
        people = re.search(r"^People:(.*?)(?:\n\s*\n|\Z)", body, re.S | re.M)
        if people:
            for name in _BOLD.findall(people.group(1)):
                terms += [part.strip() for part in name.split("/")]
    if not terms:
        raise ValueError("no bold terms found")
    return list(dict.fromkeys(term for term in terms if term))


def load_terms(custom_path: str = "") -> list[str]:
    """Terms from bundled and custom rules, or [] (logged) when the rules cannot be read."""
    try:
        return extract_terms(load_rules_text(custom_path)[1])
    except (OSError, ValueError, RuleError) as exc:
        log.warning("asr context: no glossary (%s); running without context", exc)
        return []


def selftest() -> None:
    rules = """# Rules

## Correcting the ASR

| ASR produces | Correct form |
|---|---|
| cube errors | **Kubernetes** |
| post gres | **PostgreSQL** |
| again | **Kubernetes** |

People: **Alex** is the user. **Sam/Robin** is a participant.

## Next section

| a | b |
|---|---|
| x | **Ignored** |
"""
    assert extract_terms(rules) == ["Kubernetes", "PostgreSQL", "Alex", "Sam", "Robin"]
    for bad in ("# no section here", "## Correcting the ASR\n\nnothing bold at all\n"):
        try:
            extract_terms(bad)
        except ValueError:
            pass
        else:
            raise AssertionError("rules without terms must raise")
    # the bundled rules carry the portable technical terms
    assert "Kubernetes" in load_terms() and "TypeScript" in load_terms()
    assert load_terms("/definitely/not/here/rules.md") == []
    print("glossary selftest ok")


if __name__ == "__main__" and "--selftest" in __import__("sys").argv:
    selftest()
