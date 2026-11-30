"""Afterhear: a local meeting recorder (mic + system audio, GPU transcription, search).

The only thing this package file does is the log: one rotating-free file under the app home, shared by the
pipeline and the server, so a failure in any thread leaves a traceback somewhere findable.
"""
import logging

_configured: set[str] = set()
logging.getLogger("afterhear").addHandler(logging.NullHandler())   # silent until setup_logging()


def setup_logging() -> logging.Logger:
    """Attach a file handler for config.log_path() to the "afterhear" logger, once per log path."""
    from afterhear import config
    log = logging.getLogger("afterhear")
    path = str(config.log_path())
    if path not in _configured:
        handler = logging.FileHandler(path, encoding="utf-8")
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
        log.addHandler(handler)
        log.setLevel(logging.INFO)
        _configured.add(path)
    return log


def close_logging() -> None:
    """Release the log file (tests need this to delete their temp home on Windows)."""
    log = logging.getLogger("afterhear")
    for handler in [h for h in log.handlers if isinstance(h, logging.FileHandler)]:
        handler.close()
        log.removeHandler(handler)
    _configured.clear()
