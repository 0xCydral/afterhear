<div align="center">

<h1><picture>
  <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="docs/assets/banner-mobile-dark.svg">
  <source media="(max-width: 600px)" srcset="docs/assets/banner-mobile.svg">
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img src="docs/assets/banner.svg" alt="Afterhear banner: microphone and system audio become a transcript you can search and question" width="1600" style="width:100%;max-width:1600px;height:auto">
</picture></h1>

**Records your microphone and the system audio on this machine, writes a corrected transcript, and lets you search it and ask questions with citations.**

<a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=for-the-badge" alt="License MIT"></a>
<img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-0078D6?style=for-the-badge" alt="Windows and Linux">
<img src="https://img.shields.io/badge/Python-3.12-3776AB?style=for-the-badge&logo=python&logoColor=white" alt="Python 3.12">
<a href="https://github.com/0xCydral/afterhear/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/0xCydral/afterhear/ci.yml?style=for-the-badge&label=CI" alt="CI status"></a>
<img src="https://img.shields.io/badge/version-1.0.0-blue?style=for-the-badge" alt="Version 1.0.0">

</div>

**Users:** [What this is](#what-this-is) · [Status](#status) · [How it works](#how-it-works) · [What you need](#what-you-need) · [Build and run](#build-and-run) · [Privacy](#privacy) · [Troubleshooting and FAQ](#troubleshooting-and-faq) · [Known limits](#known-limits) · [Contributing](#contributing) · [Legal](#legal)

**Developers:** [For developers](#for-developers)

## What this is

Afterhear is a desktop app for one person. You start a recording, leave it in the tray, and come back to a transcript. The microphone and the system audio are separate tracks. Transcription runs on this machine. An OpenAI-compatible chat endpoint then rewrites the transcript into readable notes: a summary, decisions and action items. Search covers every meeting you have processed. Ask answers a question from those meetings and cites the passages it used.

The window can stay hidden while you record. Press `R` to start or stop when you are not typing in a field. The tray menu has Start recording or Stop recording, Open Afterhear, and Quit Afterhear. A left click on the tray icon opens the window.

<p align="center"><a href="docs/assets/demo.gif"><picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/demo-poster.png">
  <img src="docs/assets/demo.gif" alt="The Afterhear window on its built-in sample library, from the dev-only data=demo mode" width="1000">
</picture></a></p>

The GIF is the real app UI running on its built-in sample data (the dev-only `?data=demo` mode). It is not a real meeting. Readers who do not play motion see the still frame instead.

## Status

Version 1.0.0. You build it from a source checkout, and recording, transcription, correction, search and Ask run from that checkout. Correction and Ask call the chat endpoint you configure. Search embeddings call the embeddings endpoint you configure. [CI](.github/workflows/ci.yml) runs the offline Python selftest and the Rust tests on Ubuntu 24.04. It does not build the installer and it does not run the UI suite.

| Area | What works | Limit |
|---|---|---|
| Recording | Microphone and system audio on Linux (PipeWire or PulseAudio) and Windows (WASAPI loopback). Each track has its own toggle and a level meter. | No macOS recorder. If the output device changes mid-recording, the system track stays silent until you stop. |
| Transcription | Qwen3-ASR-1.7B. `auto` uses the GPU when PyTorch sees one and the CPU otherwise. NVIDIA goes through CUDA. AMD on Linux goes through ROCm. Both report as `cuda`. If Qwen fails to load, faster-whisper large-v3 uses the same setting. On `auto`, faster-whisper uses the GPU when CTranslate2 sees one. | `auto` is the default. `cuda` and `cpu` force a choice. The `rocm` extra resolves torch 2.11.0+rocm7.2. It was tested on a Ryzen 7000 Radeon iGPU (gfx1036), which ROCm does not list: with `HSA_OVERRIDE_GFX_VERSION=10.3.0`, Qwen3-ASR transcribed a 5 second Spanish clip correctly, using 5.6 GB of shared memory. |
| Correction | A chat endpoint rewrites the transcript with the bundled rules, plus an optional Markdown file from Settings. | Four chunks run at a time. A 45 minute meeting takes 7 to 15 minutes on a mid-size model. |
| Search and Ask | SQLite full-text search, plus vector search when the embeddings endpoint answers. Ask returns citations you can open. | If embeddings are down, search is keywords only and the app says so. |
| Desktop packages | `npx tauri build` produces an NSIS setup, a `.deb` and an AppImage. | The Python engine is not inside those packages. The app runs it from the checkout's virtualenv. |

Speaker labels are `you` for the microphone and `others` for the system audio. Afterhear does not tell the other participants apart.

## How it works

<p align="center"><img src="docs/how-it-works.svg" alt="Two audio tracks are transcribed on this machine, rewritten into one transcript, then indexed so you can search them and ask questions with citations." width="880"></p>

Two audio tracks are transcribed on this machine, merged into one transcript, rewritten by the chat endpoint you configured, and split into windows for search.

1. **Record.** The microphone goes to `mic.webm`. The speakers go to `screen.webm` (a WASAPI loopback on Windows, the default sink's PipeWire or Pulse monitor on Linux). Both tracks are padded to the same wall-clock end, so they stay within a few tens of milliseconds of each other while nothing is playing.
2. **Transcribe.** Each track is cut at quiet points into chunks of at most 30 seconds. The default backend is Qwen3-ASR-1.7B with the Qwen3 forced aligner. In the default language mode, each chunk is Spanish or English. A chunk the model labels as something else is decoded again as Spanish. Terms from the correction rules bias spelling. If Qwen fails to load, faster-whisper large-v3 takes over.
3. **Merge.** The two tracks become one `transcript.json`. The microphone is you. The system audio is everyone else. Silence fillers, repetition loops and speaker echo are flagged and kept.
4. **Correct.** The chat endpoint rewrites that transcript using the bundled rules and any custom rules file. Code checks that every source segment sits within 80 seconds of a timestamp marker. A stretch the model drops is put back as raw recognition text marked `_(sin editar)_`.
5. **Index.** The corrected text is split into windows of about 45 seconds and sent to the embeddings endpoint. Search mixes those vectors with SQLite full-text search. Ask sends the best excerpts, and your question, to the chat endpoint.

## What you need

| | |
|---|---|
| **OS** | Linux with PipeWire or PulseAudio (`pactl` and `parec`), or Windows. |
| **GPU** | NVIDIA GPUs use the CUDA 12.8 build of PyTorch. AMD GPUs on Linux use the ROCm 7.2 build. Your user must be in the `render` group (`sudo usermod -aG render $USER`, then log in again), or ROCm sees no GPU. Any machine can use the CPU. Qwen3-ASR peaks around 7.4 GB. faster-whisper large-v3 uses about 4.3 to 5.3 GB. The ASR device defaults to `auto`. It uses the GPU when PyTorch sees one (NVIDIA through CUDA, AMD through ROCm) and the CPU otherwise. Both report as `cuda`. `cuda` and `cpu` force a choice. In Settings the control reads Auto, GPU, CPU. Qwen3-ASR uses bfloat16 on GPUs that support it and float16 on the rest, and float32 on CPU. faster-whisper uses int8 on CPU. On Windows, PyTorch has no ROCm build, so Qwen3-ASR runs on the CPU there. faster-whisper can use an AMD GPU on Windows or Linux if you install CTranslate2's ROCm wheel from the CTranslate2 v4.9.1 GitHub release into the environment. The assets are `rocm-python-wheels-Windows.zip` and `rocm-python-wheels-Linux.zip`. Then pick faster-whisper as the ASR backend. That install is a manual step. The author has not tested it on AMD hardware. |
| **Python** | 3.12, installed with [uv](https://docs.astral.sh/uv/). All three extras use torch 2.11.0. `uv sync --extra cu128` installs the NVIDIA build on Linux and Windows (about 3 GB). `uv sync --extra rocm` installs the AMD build on Linux (ROCm 7.2). Officially supported Radeon cards are the RX 7000 and RX 9000 series. Older cards such as the RX 6000 may work. ROCm does not support them. `uv sync --extra cpu` installs the CPU build on any machine. `uv sync` with no extra installs PyTorch from PyPI: a CUDA build on Linux, a CPU build on Windows. |
| **Shell build** | Node.js 20, npm, and Rust (the MSVC toolchain on Windows). On Debian or Ubuntu also `build-essential`, `ffmpeg`, `libwebkit2gtk-4.1-dev`, `libsoup-3.0-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev` and `patchelf`. |
| **ffmpeg** | On `PATH`. The engine uses it to cut audio for recognition and to mix `recording.mp3` for playback. |
| **Chat endpoint** | Any OpenAI-compatible `/v1` chat API, plus an API key for a remote host. Default base URL `https://api.openai.com/v1`, model `gpt-4o-mini`. Correction, Ask and Test connection use it. |
| **Embeddings endpoint** | Any OpenAI-compatible `/v1/embeddings` API. Default `http://127.0.0.1:11434/v1`, model `nomic-embed-text` (Ollama is one program that serves that URL). |
| **Disk** | The first transcription downloads Qwen3-ASR (about 4.4 GB), the forced aligner (about 1.8 GB) and faster-whisper large-v3 (about 2.9 GB). Recordings live under the data folder in [Where files live](#where-files-live). |

## Build and run

There is no published package of the engine. From a checkout of this repository, install one torch extra, then the shell. Use `uv sync --extra cu128` for NVIDIA on Linux and Windows, `uv sync --extra rocm` for AMD on Linux, or `uv sync --extra cpu` when the machine has no GPU.

```bash
uv sync --extra cu128
npm install
npx tauri build
```

`npm run build` is the same Tauri build. The first Rust build takes a few minutes.

On Windows, start `src-tauri\target\release\afterhear.exe`, or run `src-tauri\target\release\bundle\nsis\Afterhear_1.0.0_x64-setup.exe`. On Linux the same build writes a `.deb` and an AppImage under `src-tauri/target/release/bundle/`. The unpacked binary is `src-tauri/target/release/afterhear`.

The shell starts the engine with the checkout's virtualenv. That directory is the parent of `src-tauri` at compile time. Set `AFTERHEAR_ENGINE_DIR` to the checkout if you move the binary. To install the Linux binary without sudo, copy it where you keep local programs, and launch it with `AFTERHEAR_ENGINE_DIR` set to the checkout.

While you are changing the UI or the shell:

```bash
npx tauri dev
npm run dev
uv run python -m afterhear serve --browser
```

`npm run dev` is `tauri dev`. `serve --browser` opens the same UI in a browser, with no Tauri shell.

### Using it

- The red record control, the `R` key, the tray menu, or a second launch of the binary starts and stops a recording. Processing starts when the recording stops (`pipeline.auto_process` defaults to on).
- Closing the window leaves Afterhear in the tray. Quit Afterhear stops a recording that is still running, then exits. Quit can take a minute.
- These flags talk to the running app, so you can bind them to a hotkey tool:

```text
afterhear --start-recording
afterhear --stop-recording
afterhear --toggle-recording
afterhear --show
afterhear --quit
```

`--minimized` on its own leaves a hidden window hidden. A launch with no flag shows the window.

- The library groups recordings by day and shows title, duration, time and status. A failed job shows the reason, and you can retry it.
- A meeting opens on the summary, decisions and action items. The transcript has speaker labels and timestamps. Click a line to seek the audio. You can change the playback rate, trim a recording down to its first part, and cancel a job that is still running.
- Meeting actions: rename, export notes, reprocess, re-transcribe, regenerate the transcript, reindex, open the folder, and delete (the app asks you to confirm).
- Settings holds input devices, the ASR backend and language mode, the chat endpoint, model and API key, the embeddings endpoint, the custom rules file, and start at login. Test connection sends one short prompt and shows the latency and the model that answered.
- The engine reports starting, running, or offline. Offline offers a restart and the tail of the engine log.
- The UI has a light theme and a dark theme.

**Which microphone.** Settings keeps an ordered list: a preferred microphone, an optional fallback, then the system default input. Both names start empty, so the default input is used. Devices are matched by name, because indexes change. A microphone that sends nothing within 1.5 seconds is skipped for the next one. If none of them delivers audio, the recording keeps the system track and warns you.

**API key.** A key you save in Settings goes to the operating system credential store (Windows Credential Manager, the Secret Service on Linux), under the service `afterhear-llm`, for that base URL only. The app does not show the key again. With no saved key, a key file set in Settings is read only when the host is `127.0.0.1` or `localhost`. A remote endpoint does not receive that file.

### Correction rules

The bundled rules live in `afterhear/rules/default.md`. They cover recognition artifacts, a small spelling glossary (Kubernetes, PostgreSQL, MySQL, GitHub, Python 3, TypeScript and the same kind of term), non-work stretches, and a rule that real speech is not summarized away. Doubtful names stay marked instead of being guessed.

Settings can point `postprocess.rules_path` at a Markdown file of your own. That file is appended after the bundled rules. A missing file is an error named before any chat request. People you record often belong in that file, with the spelling you want.

The engine writes `transcripcion_completa.md` when that file is missing or when Afterhear wrote it (the first line is `<!-- afterhear -->`). A file a person wrote is left in place. Afterhear's copy then goes to `transcripcion_completa.afterhear.md`.

### Where files live

```text
%APPDATA%\Afterhear\          Windows
$XDG_DATA_HOME/Afterhear      Linux, or ~/.local/share/Afterhear when XDG_DATA_HOME is unset
    settings.json
    library.db                search index; rebuild with `uv run python -m afterhear reindex`
    logs/afterhear.log
    logs/engine.log
    recordings/<YYYY-MM-DD_HH-MM-SS>/
        mic.webm              microphone, Opus
        screen.webm           system audio, Opus
        recording.mp3         both tracks mixed, for playback
        transcript.json       segments, with source, language and flags
        transcripcion_completa.md
        meta.json             timings and coverage under "pipeline"
```

Set `AFTERHEAR_HOME` to use another folder. Tests do this. An empty `recordings_dir` in settings means `<home>/recordings`.

### Engine commands

```bash
uv run python -m afterhear serve
uv run python -m afterhear process <folder> [--steps convert,asr,merge,postprocess,index] [--force]
uv run python -m afterhear reindex
uv run python -m afterhear search "merge strategy"
uv run python -m afterhear selftest
```

`serve` listens on `127.0.0.1:8765`. If that port already answers, the command says the engine is running and exits 0. `process` runs the pipeline on one recording folder, or on a recording id under the recordings directory. `search` prints matching windows. `selftest` runs every module test that ships with the package. It needs no GPU and no network.

## Privacy

Audio files and transcripts stay on this machine. Transcription does too. Afterhear does not upload a recording.

The only network calls are the ones you configured:

| Endpoint | What is sent | When |
|---|---|---|
| Chat (`llm.base_url`) | Transcript text, in chunks, plus the correction rules | The correction pass |
| Chat | The best search excerpts and your question | Ask |
| Chat | One short prompt | Test connection in Settings |
| Embeddings (`embeddings.base_url`) | Corrected transcript windows of about 45 seconds, and the text of a search or Ask query | Indexing and search |

The API key is stored in the OS credential store, not in `settings.json`. A key file is read only for `127.0.0.1` and `localhost`.

The engine accepts requests only for `127.0.0.1` or `localhost`. Any request that changes something must send the header `X-Afterhear: 1`. A page in a browser cannot start a recording on its own.

## Troubleshooting and FAQ

> [!TIP]
> When a job fails, the library row shows the reason. The same text is in `logs/afterhear.log` and `logs/engine.log` under the data folder. Attach that tail to a bug report, and remove any key or transcript you do not want to publish.

<details>
<summary><b>Where are my recordings?</b></summary>

Under the data folder in [Where files live](#where-files-live). On Linux that is `~/.local/share/Afterhear` unless `XDG_DATA_HOME` or `AFTERHEAR_HOME` is set. On Windows it is `%APPDATA%\Afterhear`. Each recording is a timestamped folder with the two audio tracks, `recording.mp3`, `transcript.json` and the corrected Markdown.

</details>

<details>
<summary><b>What leaves this machine?</b></summary>

Transcript text, for correction and for Ask, and the short windows used as embeddings. Audio does not. The hosts are whatever you typed in Settings. The defaults are `https://api.openai.com/v1` for chat and `http://127.0.0.1:11434/v1` for embeddings. Details are in [Privacy](#privacy).

</details>

<details>
<summary><b>Qwen will not load, or the GPU runs out of memory.</b></summary>

Qwen3-ASR needs on the order of 8 GB free. If it fails to load, the engine switches to faster-whisper large-v3 for later transcriptions, on the device in Settings. That device defaults to `auto`: the GPU when PyTorch sees one, and the CPU otherwise. `cuda` and `cpu` force a choice. A CPU run is much slower. A smaller meeting, or faster-whisper as the primary backend, fits in less memory (about 4.3 to 5.3 GB for large-v3 on CUDA).

</details>

<details>
<summary><b>Search finds nothing, or it only matches keywords.</b></summary>

Vector search needs the embeddings endpoint, default `http://127.0.0.1:11434/v1` with the model `nomic-embed-text`. If that service is down, search uses SQLite full-text only and shows a warning. After the endpoint is back, rebuild the index:

```bash
uv run python -m afterhear reindex
```

A recording that is still processing, or that failed correction, is not in the index yet.

</details>

<details>
<summary><b>A stretch of the transcript is marked unedited.</b></summary>

The correction pass checks coverage. Every source segment has to sit within 80 seconds of a `[mm:ss]` marker. A chunk that still fails after one retry is inserted as the raw recognition text, marked `_(sin editar)_`, so the words are not dropped. Reprocess that meeting after you change model or rules. A small model also leaves more terms marked uncertain instead of guessing a spelling.

</details>

<details>
<summary><b>I closed the window. Did the recording stop?</b></summary>

No. Closing the window keeps the process in the tray. Stop the recording from the tray menu, with `R`, or with `afterhear --stop-recording`. Quit Afterhear is what exits, and it stops a recording that is still going before it does.

</details>

<details>
<summary><b>Does it run on macOS?</b></summary>

No. The system track is a WASAPI loopback on Windows and a PipeWire or Pulse monitor on Linux. There is no recorder for macOS.

</details>

## Known limits

These are limits of version 1.0.0.

- The desktop packages do not contain the Python engine. A checkout and its virtualenv have to stay on the machine, or `AFTERHEAR_ENGINE_DIR` has to point at one. Torch is several GB, which is why it is separate.
- Participants on the system track share one label, `others`.
- The ASR comparison still needs a few minutes of hand-corrected audio. On an RTX 4070, across meetings of 5.6, 45 and 62 minutes, faster-whisper came 2 to 10 word-error points closer to the existing transcripts. Those transcripts were themselves recognition output, so the gap is not settled.

## Contributing

A useful report is a recording job that failed, a search result that is wrong, or a transcript the correction pass damaged. Use the [bug report form](https://github.com/0xCydral/afterhear/issues/new?template=bug_report.yml). Use the [feature request form](https://github.com/0xCydral/afterhear/issues/new?template=feature_request.yml) for something the app cannot do.

For code changes, read [CONTRIBUTING.md](CONTRIBUTING.md). Keep a pull request to one change, add or update a test, run `uv run python -m afterhear selftest`, and use [Conventional Commits](https://www.conventionalcommits.org/).

## Legal

Afterhear is licensed under the MIT license. See [LICENSE](LICENSE).

The UI bundles two fonts, Mona Sans and JetBrains Mono, both under the SIL Open Font License. The notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Model weights are not in the repository. The first transcription downloads them.

Afterhear is not affiliated with OpenAI, Alibaba Cloud, the Qwen project, Ollama, or any other host you point the chat or embeddings settings at. Names of those products belong to their owners. You are responsible for the meetings you record.

---

## For developers

The rest of this file is the layout, the settings keys, the tests and the model notes. You can use the app without it.

### Repository layout

| Path | What it holds |
|---|---|
| `afterhear/` | The Python engine: record, transcribe, correct, index, and the HTTP API. |
| `afterhear/__main__.py` | The `python -m afterhear` commands. |
| `afterhear/config.py` | `DEFAULTS`, the data folder, and `settings.json`. |
| `afterhear/recorder.py` | WASAPI on Windows, PipeWire or Pulse on Linux, one ffmpeg writer per track. |
| `afterhear/asr/` | Qwen3-ASR and faster-whisper, chunking, language choice, glossary terms. |
| `afterhear/pipeline.py` | Steps `convert`, `asr`, `merge`, `postprocess`, `index`, one job at a time. |
| `afterhear/postprocess.py` | The chat rewrite, the 80 second coverage check, and `_(sin editar)_`. |
| `afterhear/rules/default.md` | Bundled correction rules. A custom file is appended, not substituted. |
| `afterhear/library.py` | SQLite full-text search, embeddings, and Ask. |
| `afterhear/llm.py` | The one chat client. Keys stay in the OS credential store. |
| `afterhear/server.py` | FastAPI on `127.0.0.1:8765`. Also serves `ui/` at `/` for browser use. |
| `src-tauri/` | The Tauri 2 shell: window, tray, autostart, single instance, engine process. |
| `ui/` | The interface: HTML, CSS and JavaScript. No framework and no UI build step. Tauri copies this folder. |
| `ui/dev/fixtures.js` | Sample data for `?data=demo` and the other dev-only states. |
| `tests/` | The e2e suite. `e2e.config.ts` at the repository root configures it. |
| `docs/` | Banners, the how-it-works diagram, and the demo GIF. |

### Settings

`settings.json` is deep-merged over these defaults. A missing key keeps the default.

| Key | Default | Effect |
|---|---|---|
| `recordings_dir` | `""` | Empty means `<home>/recordings`. |
| `user_name` | `Me` | Name used for the microphone side in Ask. |
| `recorder.mic_device` | `null` | Device name. `null` is the system default input. |
| `recorder.mic_fallback` | `null` | Second device name, tried when the first sends silence. |
| `recorder.output_device` | `null` | Output whose loopback or monitor is the system track. |
| `recorder.record_mic` | `true` | Record the microphone. |
| `recorder.record_system` | `true` | Record system audio. |
| `recorder.bitrate` | `64k` | Opus bitrate for `mic.webm` and `screen.webm`. |
| `asr.backend` | `qwen3-asr` | `qwen3-asr` or `faster-whisper`. |
| `asr.model` | `""` | Empty uses the backend default: `Qwen/Qwen3-ASR-1.7B` or `large-v3`. |
| `asr.fallback_backend` | `faster-whisper` | Used when the primary model fails to load. Empty disables fallback. |
| `asr.language_mode` | `auto-es-en` | `auto-es-en`, `es`, `en`, or `auto`. |
| `asr.device` | `auto` | `auto`, `cuda`, or `cpu`. `auto` uses the GPU when PyTorch sees one and the CPU otherwise. `cuda` and `cpu` force a choice. |
| `asr.use_glossary` | `true` | Qwen biases decoding with terms from the rules. |
| `embeddings.base_url` | `http://127.0.0.1:11434/v1` | OpenAI-compatible embeddings endpoint. |
| `embeddings.model` | `nomic-embed-text` | Model name sent to that endpoint. |
| `llm.base_url` | `https://api.openai.com/v1` | OpenAI-compatible chat endpoint. |
| `llm.model` | `gpt-4o-mini` | Chat model. |
| `llm.api_key_file` | `""` | Optional file. Read only for a local host. |
| `llm.timeout_s` | `300` | Chat request timeout, in seconds. |
| `postprocess.rules_path` | `""` | Optional Markdown file appended to the bundled rules. |
| `pipeline.auto_process` | `true` | Run the pipeline when a recording stops. |
| `server.host` | `127.0.0.1` | Bind address. The host check allows this and `localhost` only. |
| `server.port` | `8765` | Bind port. |

Environment variables:

| Variable | Effect |
|---|---|
| `AFTERHEAR_HOME` | Data folder, instead of `%APPDATA%\Afterhear` or `$XDG_DATA_HOME/Afterhear`. |
| `AFTERHEAR_ENGINE_DIR` | Checkout whose `.venv` the shell launches. Default is the directory compiled into the binary. |
| `XDG_DATA_HOME` | Linux base for the data folder when `AFTERHEAR_HOME` is unset. |
| `APPDATA` | Windows base for the data folder when `AFTERHEAR_HOME` is unset. |

### Tests

```bash
uv run python -m afterhear selftest
cargo test --manifest-path src-tauri/Cargo.toml
npx e2e run
```

`selftest` runs each engine module that defines one. It does not load a GPU and it does not use the network. `cargo test` covers the shell's argument parsing, tray labels and elapsed time. `npx e2e run` is the UI suite (`npm run test:e2e` is the same script). CI runs the first two commands on Ubuntu 24.04 with Python 3.12, Node.js 20 and stable Rust. CI does not run `npx e2e run`.

`uv run python -m afterhear.bench <folder> --backends qwen3-asr,faster-whisper` compares the two ASR backends on a recording folder. It does use the GPU.

### Speech models

Defaults, from `afterhear/asr/`:

| Backend | Model | Device |
|---|---|---|
| `qwen3-asr` | `Qwen/Qwen3-ASR-1.7B` plus `Qwen3-ForcedAligner-0.6B` | `cuda` (NVIDIA CUDA or AMD ROCm) in bfloat16 when the GPU supports it, otherwise float16. `cpu` in float32. |
| `faster-whisper` | `large-v3` | `cuda` (NVIDIA CUDA or AMD ROCm) in float16, or `cpu` in int8. On `auto`, faster-whisper uses the GPU when CTranslate2 sees one. |

Figures below are from development runs on an RTX 4070, three meetings (5.6, 45 and 62 minutes). They are not a promise for another GPU.

| | Qwen3-ASR-1.7B | faster-whisper large-v3 |
|---|---|---|
| Speed, as a fraction of the audio length | 0.034 to 0.040 | 0.058 to 0.075 |
| GPU memory | 7.4 GB | 4.3 to 5.3 GB |
| Glossary terms spelled right, 45 minute Spanish meeting | 13 of 15 | 9 of 15 |

On a Spanish-English code-switching benchmark, the Qwen base model scored 4.2% word error. Whisper-turbo scored 16.1% and translated. Against the transcripts already on disk, faster-whisper was closer by 2 to 10 word-error points, and those transcripts came from recognition output, so the comparison favors it.

Phonon-2 is English only, so it is not a backend here. Its multilingual parent, Parakeet-TDT-0.6B-v3, scored 11.7% on that same code-switching benchmark.

### Credits and licenses

Afterhear is MIT licensed. See [LICENSE](LICENSE).

Python dependencies are declared in `pyproject.toml` and installed with uv. They include torch 2.11.0 (the `cu128`, `rocm`, or `cpu` extra), `qwen-asr`, `faster-whisper`, FastAPI, and `keyring`. The Tauri shell is Rust. The UI bundles Mona Sans and JetBrains Mono. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
