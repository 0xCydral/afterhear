"""The one client for the LLM: an OpenAI-compatible chat endpoint, the LiteLLM gateway by default.

Callers ask for a completion and get text back. Base URL, credentials, timeout and retries live here and
nowhere else, so pointing the app at another provider is a settings change.

Credentials. An API key is stored per base URL in the operating system credential store through keyring
(Windows Credential Manager, the Secret Service on Linux), under the service "afterhear-llm" and the
normalised base URL as user name. A key saved before the rename sits under "pensadero-llm": it is still
read, and the next save moves it to the new service and removes the old entry. When no keyring backend is
available, reads behave as an empty store.
The key for
a request is, in order: the key stored for this exact base URL; the api_key_file, but only when the host is
127.0.0.1 or localhost (that file holds the local gateway key, which a remote provider must never see);
else "none", which local servers such as llama-server accept. Nothing here returns or logs a key: callers get
key_source(), a label.

    python -m afterhear.llm --selftest
"""
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import keyring
import keyring.errors
import openai
from openai import OpenAI

SERVICE = "afterhear-llm"
LEGACY_SERVICE = "pensadero-llm"   # where a key saved before the rename still lives; read, never written
LOCAL_HOSTS = ("127.0.0.1", "localhost")


class LLMError(RuntimeError):
    """The endpoint failed or returned nothing usable."""


def normalise_url(url: str) -> str:
    """Lowercased scheme and host, no trailing slash, no fragment: the key under which a base URL is stored."""
    parts = urlsplit(url.strip())
    return urlunsplit((parts.scheme.lower(), parts.netloc.lower(), parts.path.rstrip("/"), parts.query, ""))


def is_local(url: str) -> bool:
    return urlsplit(url.strip()).hostname in LOCAL_HOSTS


def _legacy_service() -> str:
    """The pre-rename service for the same key: LEGACY_SERVICE, or SERVICE with the old prefix when the selftest has
    swapped SERVICE, so a test can never read or write the real credential store."""
    if SERVICE == "afterhear-llm":
        return LEGACY_SERVICE
    return SERVICE.replace("Afterhear", "Pensadero").replace("afterhear", "pensadero")


def store_key(base_url: str, key: str) -> None:
    try:
        keyring.set_password(SERVICE, normalise_url(base_url), key.strip())
    except Exception as exc:   # keyring backends raise KeyringError, but a broken backend finds others
        raise LLMError(f"could not store the API key: {type(exc).__name__}") from None
    legacy = _legacy_service()
    if legacy != SERVICE:
        try:
            keyring.delete_password(legacy, normalise_url(base_url))
        except Exception:
            pass   # no old entry, or a backend that will not delete: the key is stored, which is the job


def clear_key(base_url: str) -> None:
    for service in dict.fromkeys((SERVICE, _legacy_service())):
        try:
            keyring.delete_password(service, normalise_url(base_url))
        except keyring.errors.PasswordDeleteError:
            pass   # nothing was stored
        except Exception as exc:
            raise LLMError(f"could not remove the API key: {type(exc).__name__}") from None


def _stored_key(base_url: str) -> str | None:
    user = normalise_url(base_url)
    for service in dict.fromkeys((SERVICE, _legacy_service())):
        try:
            key = keyring.get_password(service, user)
        except Exception:
            continue   # an unreadable or missing store behaves like an empty one; the request then fails with its own 401
        if key:
            return key
    return None


def _file_key(cfg: dict) -> str | None:
    if not is_local(cfg["base_url"]) or not cfg.get("api_key_file"):
        return None
    try:
        return Path(cfg["api_key_file"]).expanduser().read_text(encoding="utf-8").strip() or None
    except OSError:
        return None


def _resolve(cfg: dict) -> tuple[str, str]:
    """(source, key). Private: only LLMClient may hold the key."""
    key = _stored_key(cfg["base_url"])
    if key:
        return "stored", key
    key = _file_key(cfg)
    if key:
        return "file", key
    return "none", "none"


def key_source(settings: dict) -> str:
    """"stored", "file" or "none": where the key for settings["llm"]["base_url"] would come from."""
    return _resolve(settings["llm"])[0]


class LLMClient:
    def __init__(self, settings: dict):
        cfg = settings["llm"]
        _, self._key = _resolve(cfg)
        self.model = cfg["model"]
        self.base_url = cfg["base_url"]
        self._client = OpenAI(base_url=self.base_url, api_key=self._key, timeout=cfg["timeout_s"], max_retries=2)

    def _complete(self, client: OpenAI, system: str, user: str, max_tokens: int, temperature: float):
        try:
            return client.chat.completions.create(
                model=self.model,
                messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
                max_tokens=max_tokens,
                temperature=temperature,
            )
        except (openai.AuthenticationError, openai.PermissionDeniedError) as exc:
            where = "set the API key in Settings > Language model" if not is_local(self.base_url) \
                else "check the key file in Settings > Language model"
            raise LLMError(f"{self.base_url} answered {exc.status_code}: {where}.") from None
        except Exception as exc:  # openai raises a family of APIError subclasses; callers need one type
            text = str(exc).replace(self._key, "***") if self._key != "none" else str(exc)
            raise LLMError(f"{self.model} at {self.base_url}: {text}") from None

    def chat(self, system: str, user: str, max_tokens: int = 16000, temperature: float = 0.2) -> str:
        """One completion. max_tokens is generous because the gateway's models may reason first."""
        response = self._complete(self._client, system, user, max_tokens, temperature)
        text = (response.choices[0].message.content or "") if response.choices else ""
        if not text.strip():
            raise LLMError(f"{self.model} at {self.base_url}: empty completion")
        return text

    def ping(self) -> dict:
        """The Settings "Test connection": one tiny completion, one try, 30 s. max_tokens is 256 rather than 20:
        the gateway's auto model sometimes spends all 20 on reasoning and answers 500 "budget_spent_reasoning"
        (seen live), which would report a working connection as broken. A reply of "" is still ok."""
        start = time.monotonic()
        response = self._complete(self._client.with_options(timeout=30, max_retries=0),
                                  "You are a connection test.", "Reply with the single word: ok", 256, 0)
        reply = (response.choices[0].message.content or "") if response.choices else ""
        return {"latency_s": round(time.monotonic() - start, 2), "served_model": response.model or self.model,
                "reply": reply.strip()[:40]}


def use_memory_keyring() -> dict:
    """Selftests only: swap keyring for an in-memory backend so no test touches the OS credential store. Returns its
    {(service, username): password} dict."""
    from keyring.backend import KeyringBackend

    class MemoryKeyring(KeyringBackend):
        priority = 1
        store: dict = {}

        def get_password(self, service, username):
            return self.store.get((service, username))

        def set_password(self, service, username, password):
            self.store[(service, username)] = password

        def delete_password(self, service, username):
            if (service, username) not in self.store:
                raise keyring.errors.PasswordDeleteError("not stored")
            del self.store[(service, username)]

    keyring.set_keyring(MemoryKeyring())
    return MemoryKeyring.store


def selftest() -> None:
    import tempfile
    from types import SimpleNamespace

    import httpx

    memory = use_memory_keyring()
    global SERVICE
    SERVICE = "afterhear-llm-selftest"   # even a fake backend never shares the production name

    # normalisation
    assert normalise_url("HTTPS://API.Example.COM/V1/") == "https://api.example.com/V1"
    assert normalise_url(" http://127.0.0.1:8000/v1 ") == "http://127.0.0.1:8000/v1"
    assert normalise_url("https://a.b") == "https://a.b" and normalise_url("https://a.b/") == "https://a.b"
    assert is_local("http://127.0.0.1:8000/v1") and is_local("HTTP://LocalHost:11434") and not is_local("https://127.0.0.1.evil.example/v1")
    assert not is_local("https://localhost.evil.example") and not is_local("https://example.com/localhost")

    with tempfile.TemporaryDirectory() as tmp:
        keyfile = Path(tmp) / "gateway.secret"
        keyfile.write_text("sk-file-999\n", encoding="utf-8")

        def settings(url: str, file=keyfile) -> dict:
            return {"llm": {"base_url": url, "model": "m", "api_key_file": str(file), "timeout_s": 5}}

        def key_of(url: str, file=keyfile) -> str:
            return LLMClient(settings(url, file))._key

        local, remote = "http://127.0.0.1:8000/v1", "https://api.example.com/v1"
        # precedence stored > file > none; the file only for local hosts
        assert key_source(settings(local)) == "file" and key_of(local) == "sk-file-999"
        assert key_source(settings(remote)) == "none" and key_of(remote) == "none", "a remote URL never gets the file key"
        assert key_source(settings("https://localhost.evil.example/v1")) == "none"
        assert key_source(settings(local, Path(tmp) / "missing")) == "none" and key_of(local, Path(tmp) / "missing") == "none"
        store_key(local, "sk-test-123")
        assert key_source(settings(local)) == "stored" and key_of(local) == "sk-test-123", "stored beats the file"
        assert key_source(settings(remote)) == "none", "a key is per base URL"
        store_key("HTTPS://API.Example.com/v1/", "  sk-test-456 ")
        assert key_source(settings(remote)) == "stored" and key_of(remote) == "sk-test-456", "normalised and stripped"
        assert memory[(SERVICE, "https://api.example.com/v1")] == "sk-test-456"
        assert key_of("https://api.example.com/v1/") == "sk-test-456" and key_of("https://api.example.com") == "none"
        # clear
        clear_key(remote)
        assert key_source(settings(remote)) == "none" and key_of(remote) == "none"
        clear_key(remote)   # clearing an absent key is not an error
        clear_key(local)
        assert key_source(settings(local)) == "file", "clearing the stored key falls back to the file"

        # a key saved before the rename under the old service name is still read, and saving moves it across
        legacy = _legacy_service()
        assert legacy != SERVICE and "selftest" in legacy and "pensadero" in legacy, legacy
        memory[(legacy, "https://old.example.com/v1")] = "sk-legacy-111"
        assert key_of("https://old.example.com/v1") == "sk-legacy-111", "a pre-rename key is still read"
        assert key_source(settings("https://old.example.com/v1")) == "stored"
        store_key("https://old.example.com/v1", "sk-legacy-222")   # saving writes the new service and drops the old
        assert memory[(SERVICE, "https://old.example.com/v1")] == "sk-legacy-222", memory
        assert (legacy, "https://old.example.com/v1") not in memory, "the old entry is gone after a save"
        assert key_of("https://old.example.com/v1") == "sk-legacy-222"
        # the new service wins when both hold a key; removing clears both
        memory[(legacy, "https://both.example.com/v1")] = "sk-legacy-333"
        memory[(SERVICE, "https://both.example.com/v1")] = "sk-new-444"
        assert key_of("https://both.example.com/v1") == "sk-new-444", "the new service wins"
        clear_key("https://both.example.com/v1")
        assert (legacy, "https://both.example.com/v1") not in memory, "removing clears the old entry too"
        assert (SERVICE, "https://both.example.com/v1") not in memory, "removing clears the new entry"
        assert key_of("https://both.example.com/v1") == "none"
        memory[(legacy, "https://only-old.example.com/v1")] = "sk-legacy-555"
        clear_key("https://only-old.example.com/v1")   # removing a key that lives only in the old service
        assert (legacy, "https://only-old.example.com/v1") not in memory, "removing clears an old-only key"
        clear_key("https://old.example.com/v1")

        # a 401/403 names the Settings and never the key; other errors have the key scrubbed
        store_key(remote, "sk-test-789")

        def failing(exc):
            c = LLMClient(settings(remote))
            c._client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **kw: (_ for _ in ()).throw(exc))),
                                        with_options=lambda **kw: c._client)
            return c

        req = httpx.Request("POST", remote + "/chat/completions")
        for status, cls in ((401, openai.AuthenticationError), (403, openai.PermissionDeniedError)):
            exc = cls("bad key sk-test-789", response=httpx.Response(status, request=req), body=None)
            for call in (lambda c: c.chat("s", "u"), lambda c: c.ping()):
                try:
                    call(failing(exc))
                    raise AssertionError("must raise")
                except LLMError as err:
                    assert str(status) in str(err) and "set the API key in Settings" in str(err), err
                    assert "sk-test" not in str(err), err
        try:
            failing(RuntimeError("boom sk-test-789 boom")).chat("s", "u")
            raise AssertionError("must raise")
        except LLMError as err:
            assert "sk-test-789" not in str(err) and "boom ***" in str(err), err
        local_denied = LLMClient(settings(local))
        local_denied._client = failing(openai.AuthenticationError("x", response=httpx.Response(401, request=req), body=None))._client
        try:
            local_denied.chat("s", "u")
        except LLMError as err:
            assert "check the key file" in str(err), err
        clear_key(remote)

        # ping and chat on a fake completion
        reply = SimpleNamespace(model="served-1", choices=[SimpleNamespace(message=SimpleNamespace(content=" ok" + "x" * 60))])
        fake = LLMClient(settings(local))
        fake._client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **kw: reply)),
                                       with_options=lambda **kw: fake._client)
        out = fake.ping()
        assert out["served_model"] == "served-1" and len(out["reply"]) == 40 and out["reply"].startswith("okx") and out["latency_s"] >= 0, out
        assert fake.chat("s", "u").startswith(" ok")
        reply.choices[0].message.content = ""
        assert fake.ping()["reply"] == "", "an empty reply from a reasoning model still proves the connection"
        try:
            fake.chat("s", "u")
            raise AssertionError("an empty completion is an error for chat")
        except LLMError as err:
            assert "empty completion" in str(err)
    assert not memory,"every test credential was cleared"
    print("llm selftest ok")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
