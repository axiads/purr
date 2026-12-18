# purr: developer notes

This file is the detailed developer reference (features in depth, scripts, runtime verification,
architecture). The user-facing overview, downloads and install notes are in the repository
`README.md`.

purr is a local-first AI agent desktop app. It connects to the local language models already
running on your machine (Ollama, llama.cpp, LM Studio and more) or to a cloud API you add
yourself, can read and act on the files you attach, and keeps everything on your computer. No
telemetry, no account.

Built with Electron + TypeScript (electron-vite, electron-builder) and **zero runtime
dependencies**: every backend piece - HTTP providers, document parsers, the agent loop - is
written from scratch in TypeScript inside this repository, using Node built-ins only
(`node:http`, `node:zlib`, `node:fs`, `node:path`, `node:crypto`). The codebase is small enough to
audit line by line.

## Features

- **Frameless window** with custom minimize / maximize / close controls (minimum size 1100x720),
  frozen visual design: dark palette, cat logo, consistent typography and layout.
- **Multi-provider local engine detection.** purr probes `http://localhost:11434` (Ollama),
  `:1234` (LM Studio) and `:8080` (llama.cpp server) in parallel, plus any manual endpoint you add
  in Settings. A port counts as a provider only when the expected shape answers (`/api/tags` for
  Ollama, `/v1/models` for OpenAI-compatible servers), so a stray dev server never becomes a false
  positive.
- **First-run setup wizard.** When purr starts with no provider online and the wizard has not been
  skipped, a "Get started" modal probes the machine (RAM, GPU/VRAM, disk, OS), lists the engines
  it finds and recommends an engine and a model that fit the hardware. Install runs per user,
  without elevation: the engine downloads from its fixed release source with progress, speed,
  resume and cancel, the SHA-256 is checked before unpacking, the engine starts on a free
  localhost port and is registered as a purr endpoint with the model selected. "Skip" closes it
  for good; "I already have a server" opens the endpoints settings instead.
- **Engines & models manager.** A settings-popover button opens a manager for five engines
  (Ollama, llama.cpp, Strata, Basalt, vLLM): install / update / start / stop / remove with
  running, version and unsupported badges; catalog models with download / delete; custom models
  (an Ollama tag, or a GGUF from a Hugging Face repo + file); a models-folder picker, a
  "Keep engines running after purr quits" toggle and a Hugging Face token field. Engines purr
  started are killed on quit unless that toggle is on. An engine that answers on its port but that
  purr did not install is shown as **external**: its row offers no Install and no Stop, because
  purr only stops engines it started.
- **Real model list with real metadata**: size, quantization, family, parameter count, context
  length (via Ollama `/api/show`), loaded VRAM (via `/api/ps`), vision capability when probed.
- **Guarded agent loop.** With the engine online, messages route through an agent that can plan
  steps and use an explicit tool set of fourteen: `list_files`, `read_document`,
  `search_in_documents`, `extract_table`, `move_file`, `rename_file`, `write_report`,
  `remember_fact`, `forget_fact`, `run_shell`, `edit_file`, `fetch_url`, `update_plan`,
  `web_search`. Every path is guarded:
  safe-path checks plus containment in the work folder or the explicitly attached files.
  This containment applies to file tools. Approved commands run with the user's OS permissions;
  their working folder and argument checks are not a filesystem sandbox.
  Destructive tools (move, rename, `edit_file`, `run_shell`) ask for confirmation with a
  human-readable preview first (on by default; the confirmation preference in settings turns it off); `run_shell` runs without shell semantics (a quote-aware tokenizer,
  no `;`/`|`/`$()` expansion), and `fetch_url` only reaches the URL the model asked for, and only
  while the `fetchUrls` setting is on.
- **Conversation history.** A chat turn or a follow-up agent run sees the session's earlier
  exchanges: each past message capped at 1500 chars, the last 12 messages and 6000 chars in total,
  a finished run entering as its answer plus the names of the files it wrote. Failed, stopped and
  demo turns never enter the history, and the history is re-validated in the main process, so a
  `system` entry can never be injected from the renderer.
- **Deterministic context compaction.** Before every model turn the conversation is measured
  against the model's context window (the configured context override, else the probed context
  length, else 8192 tokens); above 70% of the usable budget the older tool observations are
  replaced by one-line stubs and their tool calls shortened (the last two observations always stay
  complete), and if it is still over, the kept observations are cut. The run's step line carries
  `context compacted (N)`; compaction never spends a model call, and a conversation that no longer
  fits ends with a readable error instead of a failed request.
- **Session summary and run notes.** A long conversation can be compacted with the local model:
  the composer's `Compact` button asks the model to summarize the covered messages (the last 4 are
  always kept out), shows a collapsed `Conversation compacted · N messages summarized` marker with
  a `Clear summary` action that restores the full history, and above half the window the summary is
  made automatically and silently. Inside an agent run, compaction can summarize the stubbed steps
  into run notes that travel in the system message (at most 3 summary calls per run, the rest
  deterministic); a failing summarizer falls back to plain stubs and says so in the run state.
- **Dynamic plan and self-verification.** The model drives the run card's plan with `update_plan`
  (up to 10 steps, validated, at most one running); the card's steps and check marks follow the
  model's plan from the first valid call on. In any mode, a reply that comes after a tool that
  changed files (`edit_file`, `write_report`, `move_file`, `rename_file`, `run_shell`) with no
  check since then is sent back with an exact verification nudge (at most one per run); the
  `docs` and `files` mode briefs also ask for that check up front. Runs that change nothing are
  never nudged.
- **Undo changes.** Every run with a work folder keeps a checkpoint of its file edits, moves and
  created reports under `.purr/undo/<runId>/` (newest 20 runs kept). A finished, stopped or failed
  run card shows `Undo changes`: one click restores the edited bytes, moves files back and moves
  created reports into `removed/`, toasts how many were restored and skipped (a file changed after
  the run is skipped, never overwritten). The `.purr/` folder is internal: no tool can read or
  write it, and a `run_shell` argv carrying a `.purr` segment is refused.
- **Code mode.** A fifth mode, `Code`, points the agent at code work: `list_files` walks the
  project tree (skipping `node_modules`, `.git`, `dist` and the other build folders and never
  descending into a symlinked folder), `read_file` returns numbered lines and refuses binary
  files, `search_code` finds a substring or a regex (each file scanned in a time-budgeted
  worker), and `edit_file` / `write_file` change any text file in the work folder - still
  confirmed as destructive and still covered by Undo changes.
- **Web search.** `web_search` (read-only, available in every mode while `fetchUrls` - "Allow web
  access" - is on) queries the search endpoint: an empty `searchEndpoint` setting posts to DuckDuckGo
  Lite (`lite.duckduckgo.com`) and parses its result page; a configured http(s) endpoint is queried
  as SearXNG JSON. Results become an observation of at most 8 KB (titles, URLs, snippets, http(s)
  links only); redirects, timeouts and server errors are tool errors, never a crash. The endpoint
  is configurable in the settings popover; the DuckDuckGo Lite default is an open owner decision.
- **Hard guards against local-model failure modes**: max 12 steps per run, identical-call trip
  after three consecutive repeats, 30 s per call / 120 s per step timeouts, a per-model agent turn
  token budget (2048 by default with reasoning off, 8192 otherwise, configurable per model under
  "agent turn tokens"), and one JSON-repair retry with a corrective system message before a run
  ends with a clear error - never a hang. A turn cut by the token limit ends the run with a
  readable error instead of a corrective retry. One AbortController per run cancels the model
  stream and the tool loop together; the stop button always wins.
- **Thinking controls.** A composer thinking button toggles reasoning off and back to the last
  level used; the level dropdown picks Auto (server default), Off, Low, Medium or High. The choice
  is stored per session and persisted; a new session starts at Auto, which sends the selected
  model's configured default thinking level if it has one. Models that report no thinking support (Ollama `thinking.values: [false]`) get the
  controls disabled with an explanatory title. Reasoning text streams into a collapsed
  "Thinking · N s" block above the answer, is never re-sent to the model, never parsed as the
  agent's JSON answer and never exported. On OpenAI-compatible servers the level is sent as both
  `reasoning_effort` and `chat_template_kwargs.enable_thinking`; a server that rejects them with a
  400 gets one retry without the extras (the reasoning and sampling fields), and the provider is
  remembered for the rest of the app session.
- **Real local document parsing** (100% local, no libraries): `.pdf` (FlateDecode streams,
  `Tj`/`TJ`/`'`/`"` text operators, scanned detection), `.docx`, `.xlsx` (shared strings + first
  worksheet), `.csv` (separator detection with quoted fields), `.txt`, `.md`, `.json`, and images
  as base64 for vision models. A chunker respects the model context window and tells you what was
  left out.
- **Live streaming telemetry**: time-to-first-token, live and final tok/s, VRAM bar, online /
  offline status. Run cards show real step durations, KPI cards, tables and artifacts produced by
  the run.
- **Context meter and per-answer stats.** The composer shows a live context meter - the token
  estimate against the selected model's context window, switching to the server-reported count
  when the provider sends usage - and every answer carries a stats line with tok/s, tokens and
  time to first token.
- **Native filesystem integration** through a sandboxed IPC bridge (`window.purr`): folder and
  multi-file dialogs, one-level folder listing with on-disk sizes, text and image previews, CSV /
  text / PDF export written to the work folder or via a save dialog.
- **Persistence**: sessions, history, settings, projects and the work folder stored as atomic JSON
  in `app.getPath('userData')`, with a versioned schema and migrations (v1 data files migrate to v2
  and v2 to v3 on first boot). Corrupt state falls back to defaults instead of crashing boot.
- **Projects.** Sessions can be grouped under project folders in the sidebar (collapsible heads,
  everything else under `General`). A per-project `+` inherits the project folder as the session
  work folder, and a `.purr/instructions.md` inside the project root is prepended to the agent's
  system context.
- **Memory.** The agent can remember and forget facts (`remember_fact` / `forget_fact`, stored in
  `memory.json` under userData, global or per-project scope), the settings popover lists and deletes
  them, and leaving a session with enough new messages triggers one background extraction per
  minute that asks the local model for 1-3 durable facts.
- **Skills.** The open Agent Skills format: a skill is a folder with a `SKILL.md` (YAML
  frontmatter `name` and `description`, a markdown body), discovered from `<userData>/skills/`
  and the project's `.purr/skills/` (a project skill overrides the global one). Enabled skills
  are listed in the system prompt as name + description (cap 20 skills, 2400 chars) and the
  agent activates one with `use_skill`, reading its extra files with `read_skill_file`. Skill
  scripts never run by themselves: only through `run_shell`, with its confirmation.
- **MCP servers.** Settings can add Model Context Protocol servers - stdio (a command purr
  spawns) or Streamable HTTP (a URL) - whose tools the agent can call. Each tool shows up as
  `mcp__<server>__<tool>`, passes the same confirmation as the built-in destructive tools, and
  every call is written to an audit log. purr itself sends nothing new to the network; a server
  reaches out on its own only when the user added it.
- **System prompt.** The settings popover offers preset chips (Default, Concise, and more) and a
  free-text box; the custom prompt replaces the default one in every run while the strict-contract
  lines stay English and fixed.
- **Rich rendering in chat.** Model answers are parsed into blocks: sanitized inline `<svg>` (with
  Download SVG / Download PNG buttons), validated chart specs rendered as bar/line/pie SVG, GFM
  tables, lists and code blocks with a Copy button, tokenized and syntax-highlighted with the
  frozen accent palette. Markdown also renders headings, horizontal rules, blockquotes, nested
  bold / italic and `$$math$$` (the raw TeX in the title attribute, no math library), and inline
  `code` plus fenced blocks stay code even while an answer streams. Anything that does not validate -
  or any SVG carrying a script, event handler or external reference - degrades to a plain code box,
  never to executable markup.
- **Canvas artifacts.** Pages, documents and code the model produces open in a side canvas with a
  live preview - HTML in a sandboxed iframe (`allow-scripts` only, from a `purr-artifact://`
  origin), SVG, markdown and code - plus version arrows (v1 / v2), Copy, Download and Save to
  folder. The panel expands to the full width, carries Desktop / Mobile / Fit presets and a drag
  handle that resizes it between 280 px and 60% of the window (persisted).
- **Per-model configuration.** The settings popover lists every model of the last probe with an
  `Edit` row: context window override, max answer tokens, agent turn tokens, default thinking
  level and the sampling fields (temperature, top_p, top_k, min_p, repeat penalty, presence
  penalty, seed), filled by preset chips (Server default, Precise, Balanced, Creative). Every value
  is checked when it is entered (an invalid number is not saved, the input goes back to the value
  in effect and a toast names the field and its range) and validated again in the main process on
  save. Models that disappear from the probe keep their config under "not detected" until reset.
- **Settings UI** for manual endpoints (Ollama or OpenAI-compatible), default model, the models
  editor above, context reserve, token-estimate divisor, confirmation preference, step cap, system
  prompt, the `fetchUrls` web-access toggle ("Allow web access (fetch_url, web_search)"), the
  search endpoint row (`searchEndpoint`, empty = DuckDuckGo Lite default; anything that is not a
  trimmed http(s) URL normalizes back to empty) and the memory list.
- **Elegant demo fallback while the engine is offline** - it is never used once a provider
  answers.

## Quickstart

### Prerequisites

- Node.js 20+ and npm (for development).
- A local model server. Any of these works:

**Ollama** (https://ollama.com):

```sh
ollama pull qwen2.5:7b
ollama serve   # listens on http://localhost:11434
```

**llama.cpp server**:

```sh
llama-server -m /path/to/model.gguf   # OpenAI-compatible, listens on http://localhost:8080
```

**LM Studio**: enable the local server in the Developer tab
(OpenAI-compatible, default http://localhost:1234).

purr detects whichever of these is running and lists their models. You can also add endpoints
manually in Settings (kind, URL, label); each is probed on save. Or let purr install one for you:
on first run with no provider online, the setup wizard probes the machine, recommends an engine
and a model that fit and installs them per user (Features above).

### Run from source

```sh
npm install
npm run dev          # electron-vite dev server with hot reload
```

### Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | electron-vite dev server with hot reload |
| `npm run typecheck` | `tsc --noEmit` for the node and web tsconfigs |
| `npm run build` | production build into `out/` |
| `npm run test:runtime` | electron-vite build + `electron-builder --linux dir` + the runtime suite against `release/linux-unpacked/purr`, hidden, on its own temporary HOME |
| `npm run test:impact` | before the runtime suite: lists the runtime checks, fake servers and screenshot scripts that still use an element id, class or user-visible text the change removed from `src/` (since the last `release:` commit, uncommitted changes included); read and update those first, then run the suite once |
| `npm run dist:linux` | build + electron-builder: AppImage, tar.gz and deb (x64) in `release/` |
| `npm run dist:win` | build + electron-builder: NSIS installer and zip (x64) in `release/` |
| `npm run dist:mac` | build + electron-builder: `.dmg` and `.zip` (arm64 and x64) in `release/` |
| `node scripts/smoke-packaged.mjs <binary>` | boots a packaged Linux build hidden, on a temporary HOME, and checks that its window loads |
| `node scripts/readme-screenshots.mjs` | after `npm run build`: regenerates the README screenshots in `docs/assets/screenshots/` from the real app, hidden (Linux, headless Ozone), on a temporary HOME with a scripted local fake model and a made-up demo project |
| `node scripts/make-icons.mjs` | regenerate `build/icon.ico` and `build/icon.icns` from `build/icon.svg` |
| `node scripts/make-fixtures.mjs` | regenerate the binary test fixtures under `tests/fixtures/` |
| `node scripts/test-parsers.mjs` | PDF/DOCX/XLSX/CSV parsing checks on the generated fixtures |
| `node scripts/test-guards.mjs` | tool-set, prompt-injection, tokenizer and settings-normalization guards |
| `node scripts/test-continuity.mjs` | M5C continuity checks: history, compaction, plan/verify, undo, summary, run notes (C1-C24) |
| `node scripts/test-deps.mjs` | zero-runtime-dependency guard |
| `node scripts/test-provider-auth.mjs` | provider auth/key handling |
| `node scripts/test-projects.mjs` | project store, instructions and scope rules (unit) |
| `node scripts/test-projects-ui.mjs` | sidebar project groups and per-project `+` (DOM) |
| `node scripts/test-memory.mjs` | memory store: dedupe, ceiling, scopes, atomic write, extraction parse |
| `node scripts/test-memory-ui.mjs` | settings memory tab and switch-away extraction (DOM) |
| `node scripts/test-rich-render.mjs` | rich-block parsing, SVG sanitization and chart validation (pure half) |
| `node scripts/test-rich-render-dom.mjs` | rich rendering into the DOM (bubbles, codebox, table) |
| `node scripts/test-shell-edit.mjs` | `run_shell` tokenizer/confirm flow and `edit_file` uniqueness |
| `node scripts/test-fetch-url.mjs` | `fetch_url` gating, cleaning, redirect and cap rules |
| `node scripts/test-settings-popover.mjs` | settings popover interactions (DOM) |
| `node scripts/test-model-config.mjs` | M5D model config, wire mapping, ThinkSplitter and the 400 fallback (MC1-MC10) |
| `node scripts/test-model-settings.mjs` | the settings models editor and presets (DOM) |
| `node scripts/test-runtime-harness.mjs` | the runtime harness helpers: private HOME, process tracking, free ports |
| `node scripts/test-sidebar-width.mjs` | sidebar width and the settings popover overflow rules (DOM) |
| `node scripts/test-setup.mjs` | setup unit checks: hardware parsers, recommendations, catalog validation, asset picking, downloader (resume, hash, allowlist, disk), archive readers, free port + health poll, settings (S1-S9) |
| `node scripts/test-setup-ui.mjs` | first-run wizard and Engines & models manager interactions over CDP (skip/retry, install plan, custom GGUF, manager rows, crash toast) |
| `node scripts/test-packaging.mjs` | package metadata and artifact guards |
| `node scripts/test-expansion-plan.mjs` | M5A/M5B wiring guards over the source tree |
| `node scripts/verify-runtime.mjs` | end-to-end checks over CDP against the packaged app (boot/engine/store checks, the M2-M5 regression checks and the whole V1-V47 matrix: the M5C V17-V23 plus the V24b/V24c summary, M5D V25-V30, M5E V31-V36 and M5F rows 30-40 V37-V47 checks - V16, V30 and V36 are the whole-run regression tails - including the V47 MCP Streamable HTTP check, the sidebar-width checks and the hidden-window/console checks); run it through `npm run test:runtime` |

## Building for each OS

All targets are built from the same tree with electron-builder (output in `release/`; the
`dist:*` scripts pass `--publish never`, nothing is uploaded from a local build):

- **Linux**: `npm run dist:linux` - AppImage, tar.gz and deb (x64). The deb target uses the
  fpm/ruby bundled by electron-builder; on distributions without `libcrypt.so.1` (Fedora 39+
  ships only `libcrypt.so.2`), install `libxcrypt-compat` or run the build with
  `LD_LIBRARY_PATH=<dir-with-libcrypt.so.1>`. The AppImage and tar.gz targets are unaffected.
- **Windows**: `npm run dist:win` - NSIS installer (`.exe`) and a portable zip (x64). Building on
  Windows is the most straightforward.
- **macOS**: `npm run dist:mac` - `.dmg` and `.zip` for arm64 and x64, with the hardened runtime
  and the entitlements in `build/entitlements.mac.plist` (`build/entitlements.mac.inherit.plist`
  for the helpers). Build on macOS.

Release builds are made by `.github/workflows/release.yml` on a `v*.*.*` tag (or a manual run):
Linux, Windows and macOS runners typecheck, build, run the fast unit gates, package and upload
everything to a draft GitHub Release.

### Unsigned builds

Signing happens only when the signing secrets are configured in the GitHub repository; without
them the builds are **unsigned** (macOS gets an ad-hoc signature so the app starts on Apple
silicon):

- **macOS**: an unsigned or ad-hoc signed `.dmg`/`.app` triggers Gatekeeper. On first launch,
  right-click the app and choose *Open* (or allow it under System Settings > Privacy & Security),
  or run `xattr -dr com.apple.quarantine /Applications/purr.app`. With the secrets
  `MAC_CSC_LINK` (Developer ID Application certificate, base64 .p12), `MAC_CSC_KEY_PASSWORD`,
  `APPLE_API_KEY_P8` (App Store Connect API key, base64 .p8), `APPLE_API_KEY_ID` and
  `APPLE_API_ISSUER`, the workflow signs with electron-builder (`CSC_LINK`, `CSC_KEY_PASSWORD`) and
  notarizes (`APPLE_API_KEY` as the path of the .p8, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`).
- **Windows**: an unsigned NSIS installer triggers SmartScreen ("Windows protected your PC").
  Click *More info* -> *Run anyway*. With `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` set, the
  workflow signs the Windows build.

### Icons

`build/icon.svg` is the source of truth. `build/icon.png` (512x512) is used by the Linux targets
and at runtime; `build/icon.ico` and `build/icon.icns` are generated from the same SVG by
`node scripts/make-icons.mjs` (ImageMagick renders the PNGs, a small Node script assembles the
ICO/ICNS containers with built-ins only) and are committed as binary assets, so a plain
`npm install && npm run dist:win` needs no extra tooling.

## Runtime verification

The repository ships its own end-to-end suite, driven over the Chrome DevTools Protocol against
the packaged app. Run it with the npm script, which rebuilds only `release/linux-unpacked`
(the dist artifacts in `release/` stay untouched):

```sh
npm run test:runtime   # electron-vite build && electron-builder --linux dir && node scripts/verify-runtime.mjs
```

Supporting suites (all pure Node, no display needed) are listed in the scripts table above;
the unit gates of one change are its focused test plus the full list, each printing
`PASS`/`FAIL` per check with a positive control for every guard.

`verify-runtime.mjs` always spawns its own fake engines and fake MCP servers
(`scripts/fake-ollama.mjs`, `fake-openai.mjs`, `fake-agent-server.mjs`, `fake-keyed-agent.mjs`,
`fake-fetch-server.mjs`, `fake-search-server.mjs`, `fake-setup-server.mjs`,
`fake-strata-signal.mjs`, the stdio MCP fakes `fake-mcp-modern.mjs`, `fake-mcp-legacy.mjs`,
`fake-mcp-silent.mjs`, `fake-mcp-32601.mjs`, `fake-mcp-ignore-stdin.mjs` and the `node:http`
`fake-mcp-http.mjs` that serves the Streamable HTTP transport for the V47 check), so the checks are
deterministic without a real model and the MCP checks never reach a real MCP server. Every fake
listens on an ephemeral port and reports it (`PURR_FAKE_READY <name> <port>`); the app under test
gets the actual ports through the test-only `PURR_TEST_PROBE_PORTS` (honoured only with
`PURR_TEST_HIDDEN=1`), and dummy listeners on the default engine ports 11434/1234/8080 prove the
suite never connects to them, so two checkouts can run `npm run test:runtime` at the same time. `fake-setup-server.mjs` fakes the GitHub release API, the
Hugging Face tree/resolve API and the installed engine, so the M5E setup checks (V31-V35) never
touch the real network and never install a real engine. It runs every app instance hidden
(`PURR_TEST_HIDDEN=1`: the main window is created hidden and never shown, no window on screen),
with its own private `HOME` and `--user-data-dir` created under the OS temp dir and removed at
the end, whatever `HOME` the caller had. It stops only the processes it spawned (tracked child
PIDs and their process groups), never a purr running elsewhere, and never touches the real purr
profile (`~/.config/purr`). The suite ends with `ALL_CHECKS_PASSED` when every check passed.
Test fixtures under `tests/fixtures/` are generated by `scripts/make-fixtures.mjs` and are not
committed.

## Architecture

```
renderer (UI only, no business logic)
  src/renderer/src/main.ts        session state, rendering, composer
  src/renderer/src/agentView.ts   AgentEvent -> DOM (run card, stepper, KPI, tables, artifacts)
  src/renderer/src/settingsView.ts  settings popover
  src/renderer/src/setupView.ts   first-run wizard + Engines & models manager (rules in setupPlan.ts)
      |  typed IPC (contextBridge, sandboxed preload)
preload  src/preload/index.ts     window.purr API surface
      |
main process
  src/main/domains/providers/internal/   detect.ts, ollamaProvider.ts, openaiProvider.ts, wire.ts
  src/main/domains/documents/internal/parsers/        pdf.ts, docx.ts, xlsx.ts, csv.ts, text.ts, chunker.ts, zip.ts, images.ts
  src/main/domains/agent-runtime/internal/       loop.ts, tools.ts, guards.ts, jsonRepair.ts, prompts.ts
  src/main/domains/setup/internal/       hardware.ts, catalog.ts, recommend.ts, releases.ts, download.ts, archive.ts,
                        engines.ts, installers.ts, uv.ts, runner.ts, manager.ts, sourceOrigin.ts, ipc.ts
  src/main/domains/documents/internal/files.ts     guarded fs operations (parsed reads, moves)
  src/main/domains/memory/internal/memory.ts    memory.json store + background extraction helpers
  src/main/domains/documents/internal/projects.ts  project store, instructions, session scope
  src/main/domains/memory/internal/store.ts     v3 schema: sessions + projects + settings + migrations
  src/main/index.ts     app lifecycle, window security and IPC registration
```

Principles: the agent loop lives in the main process and the renderer only renders idempotent
events; built-in file writes go through the document and safety gates; one AbortController per run
cancels stream and tools together; no new runtime dependencies, no new visual language.

## Privacy

There is no telemetry or analytics. Automatic update checks contact GitHub by default;
Settings > About can disable them. Updates download only when the user requests them. Model traffic goes only to
the endpoints you configure: a local engine, or a cloud API (OpenAI, Anthropic, DeepSeek,
OpenRouter) for a connection you added, with that connection's key. The
agent's two network tools are off unless the "Allow web access" setting is on:
`fetch_url` reaches exactly the URL the model asked for, and `web_search` reaches DuckDuckGo Lite
or the configured search endpoint, with the query the model sent. The setup downloads are the
other way out, and only when you start them. What purr downloads itself (engine releases,
installers and model files) comes from the fixed allowlisted sources (GitHub releases and
Hugging Face), every redirect hop is checked against that allowlist, and the SHA-256 is
verified before anything is unpacked or run. Some engines then fetch on their own, outside that
allowlist: an Ollama model pull is made by the local Ollama server from the Ollama registry, the
Strata installer downloads Strata from its own feed (checked by its manifest), and the vLLM
install runs uv, which downloads a managed Python and installs vLLM from PyPI; vLLM downloads its
weights when it first serves a model.

## License

MIT, see `LICENSE`.
## Standard validation

Run `npm run check` before opening a pull request. It checks TypeScript, the fast source
regressions, the production build, the incremental-history interaction test, all non-UI unit gates and documentation links. On headless
Linux use `xvfb-run -a npm run check`, since some integration gates still launch Electron.
The pull request workflow runs this same command. `npm test` alone runs only the fast
regressions and credential codec tests, not the complete behavioral suite.

`npm run test:ui` runs all unit gates, including the interactive UI checks. For packaging and
full application checks, use `npm run test:runtime` on Linux. Cross-platform release checks
remain in the release workflow.

Credentials are encoded only at the persistence boundary in `settingsSecrets.ts`; the main
process retains plain values for provider requests and returns redacted settings over IPC.
The `secretStorage.ts` adapter uses Electron's asynchronous safeStorage API and refuses
Linux's `basic_text` backend. Locked keyrings and decryption errors block profile overwrites.
Commands run with the user's OS permissions; argument checks and cwd are not an OS sandbox.
Undo covers built-in file changes, not command or MCP side effects.

## Performance measurements

Run `npm run bench:performance` to build the app and measure synthetic CSV, DOCX, PDF and
XLSX processing, cache hits, a 4,000-file project and a conversation with 600 messages.
The report is saved as `performance-results/latest.json` (ignored by Git). The benchmark
uses a temporary profile, disables automatic provider probes and updates, and removes its
fixtures and only its own Electron processes on completion. No model or real user profile
is used. A graphical display is needed for the hidden Electron window; on headless Linux
use `xvfb-run -a npm run bench:performance`.

Options after `--`: `--samples 5`, `--backend-only`, `--renderer-only`, and
`--output /path/to/report.json`. For a built checkout you can run the Node script directly.
Do not run two benchmark instances together or compare timings across machines as if they
were regressions. The JSON includes every sample and machine metadata. Disk caches are not
cleared; a cold parse means a new application-cache key, not cold storage. Startup is one
spawn-to-ready observation including CDP polling; conversation switches are repeated.
Renderer JS heap and main-process RSS are snapshots, not total application or idle memory.

The [initial measurements and priorities](performance/2026-12-18.md) document the first
baseline and the optimizations verified against it. Timing limits are not CI gates; the
behavior of optimized parsing and search paths is covered by `npm test` and the code-tools
gates instead.

The [incremental-history follow-up](performance/2026-12-18-history.md) records the conversation
rendering improvement. `npm run test:history` tests it with a real hidden Electron window,
including scroll anchoring, summaries, preview identity, session switches, streaming and Stop.
It is included in `npm run check`; a display or `xvfb-run` is required on Linux.

## Long coding regression checks

`npm run test:long-coding` exercises context accounting, rolling compaction, read recovery,
verification outcomes and foreground process cancellation. `npm run test:long-coding:ui`
also checks automatic and manual compaction cancellation in real Electron. Both are part
of `npm run check`; UI checks require a display or `xvfb-run` on Linux. See the
[fix report](audits/long-coding-2026-12-18-fixes.md) for coverage and limits.

Context configuration is automatic. The shared policy and server-count validity rules are
documented in the [automatic context report](audits/automatic-context-2026-12-18.md).
The former reserve and divisor keys are retained only for profile compatibility.

The [compaction implementation report](audits/compaction-forja-2026-12-18-fixes.md) explains
transactional checkpoints, per-session transcripts, original-result references and recovery.
`tests/checkpoint.test.mjs` and the long-coding harness cover the invariants. The optional
`node scripts/eval-compaction.mjs BASE_URL MODEL_ID REPORT_JSON` runs a small synthetic
evaluation against a local model; it does not replace coding quality benchmarks.
