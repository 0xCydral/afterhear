"""Portable transcript-correction rules.

The bundled rules (rules/default.md, shipped with the package) work on every installation. An optional
custom Markdown file adds guidance after them, set in Settings as postprocess.rules_path. The combined text
must contain the required section headings, so a broken custom file fails loudly instead of silently
dropping the corrections.

    python -m afterhear.rules --selftest
"""
import sys
from pathlib import Path

DEFAULT_RULES = Path(__file__).with_name("rules") / "default.md"
WANTED = ("ASR artifacts", "Correcting the ASR", "Non-work stretches", "Pitfalls")
REQUIRED = ("ASR artifacts", "Correcting the ASR", "Non-work stretches")


class RuleError(RuntimeError):
    """The rules file is missing or lacks a required section."""


def load_rules_text(custom_path: str = "") -> tuple[str, str]:
    """Return a display label and the bundled rules followed by optional custom rules."""
    try:
        bundled = DEFAULT_RULES.read_text(encoding="utf-8")
    except OSError as exc:
        raise RuleError(f"{DEFAULT_RULES}: bundled rules not found") from exc
    label = "bundled defaults"
    if not custom_path:
        return label, bundled
    path = Path(custom_path).expanduser()
    try:
        custom = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise RuleError(f"{path}: custom rules file not found") from exc
    return f"{label} + custom rules ({path})", bundled.rstrip() + "\n\n" + custom.strip() + "\n"


def rule_sections(text: str, label: str) -> str:
    """Keep the rule sections used by the postprocessing prompt, in file order."""
    sections: list[list] = []
    current, fenced = None, False
    for line in text.splitlines():
        if line.startswith("```"):
            fenced = not fenced
        if not fenced and line.startswith("## "):
            current = line[3:].strip()
            sections.append([current, [line]])
        elif current:
            sections[-1][1].append(line)
    for need in REQUIRED:
        if not any(heading.startswith(need) for heading, _ in sections):
            raise RuleError(f"{label}: no '## {need}' section")
    return "\n".join("\n".join(lines).rstrip() + "\n" for heading, lines in sections if heading.startswith(WANTED))


def selftest() -> None:
    import tempfile

    # the bundled file loads and carries every required section
    label, bundled = load_rules_text()
    assert label == "bundled defaults", label
    for need in REQUIRED:
        assert f"## {need}" in bundled, need
    assert rule_sections(bundled, label).startswith("## ASR artifacts")

    # sections kept in file order, a heading outside WANTED dropped, errors name label + heading
    text = ("# Title\n\nintro\n\n## Correcting the ASR\n\ntext\n\n## ASR artifacts\n\nart\n\n"
            "## Non-work stretches\n\nquiet\n\n## Pitfalls\n\npit\n\n## Unrelated\n\nno\n")
    got = rule_sections(text, "S.md")
    assert got.index("## Correcting the ASR") < got.index("## ASR artifacts") < got.index("## Pitfalls"), got
    assert "## Unrelated" not in got
    for missing in REQUIRED:
        try:
            rule_sections(text.replace(f"## {missing}", f"### {missing}"), "S.md")
            raise AssertionError("no error")
        except RuleError as exc:
            assert "S.md" in str(exc) and missing in str(exc), str(exc)

    # a custom file is appended after the bundled rules; a missing one is an error that names the path
    with tempfile.TemporaryDirectory() as tmp:
        custom = Path(tmp) / "rules.md"
        custom.write_text("\n## Correcting the ASR\n\n| a | b |\n|---|---|\n| q | **Custom** |\n", encoding="utf-8")
        label, combined = load_rules_text(str(custom))
        assert label.startswith("bundled defaults + custom rules") and "**Custom**" in combined
        assert combined.startswith(bundled.rstrip()) and rule_sections(combined, label).count("## Correcting the ASR") == 2
        try:
            load_rules_text(str(Path(tmp) / "missing.md"))
            raise AssertionError("no error")
        except RuleError as exc:
            assert "missing.md" in str(exc)
    print("rules selftest ok")


if __name__ == "__main__" and "--selftest" in sys.argv:
    selftest()
