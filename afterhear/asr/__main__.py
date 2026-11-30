"""python -m afterhear.asr --selftest runs the selftest of every module in this package; none needs a GPU."""
import sys

from afterhear import asr
from afterhear.asr import chunks, glossary, language, qwen, whisper

if __name__ == "__main__":
    if "--selftest" in sys.argv:
        for module in (chunks, language, glossary, asr, whisper, qwen):
            module.selftest()
    else:
        print(__doc__)
