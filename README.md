<div align="center">

<img src="docs/assets/purr-logo.svg" alt="purr logo" width="112" height="112">

<h1>purr</h1>

<p><b>Your local AI agent: chat, documents and code, on your own computer.</b></p>

<p>An open-source agent harness with its own agent loop, tools, approvals and context compaction, built for 7B to 35B local models.</p>

<p>Local models or a cloud API with your own key. No account, no telemetry, no runtime dependencies.</p>

<p>
  <a href="#features">Features</a> &middot;
  <a href="#install">Install</a> &middot;
  <a href="docs/guide/index.md">Documentation</a> &middot;
  <a href="#build-from-source">Build from source</a> &middot;
  <a href="#privacy">Privacy</a> &middot;
  <a href="https://purr.axiads.com/">Website</a>
</p>

<p>
  <a href="https://github.com/axiads/purr/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/axiads/purr?label=release&style=flat-square&labelColor=1f2328&color=0d9488"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-0d9488?style=flat-square&labelColor=1f2328&color=0d9488"></a>
  <a href="#install"><img alt="Platforms: Linux, Windows, macOS" src="https://img.shields.io/badge/platforms-Linux%20%7C%20Windows%20%7C%20macOS-0d9488?style=flat-square&labelColor=1f2328&color=0d9488"></a>
  <a href="https://github.com/axiads/purr/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/axiads/purr?style=flat-square&labelColor=1f2328&color=0d9488"></a>
  <a href="#zero-runtime-dependencies"><img alt="Zero runtime dependencies" src="https://img.shields.io/badge/runtime%20dependencies-0-0d9488?style=flat-square&labelColor=1f2328&color=0d9488"></a>
</p>

<br>

<img src="docs/assets/screenshots/coding-agent.png" alt="The coding agent in a project: the run with its steps and the Files changed block, the new component open in the editor, the Explorer on the right" width="100%">

<sub>The coding agent adds a component to a small website project: the run, the files it changed, the editor and the Explorer.</sub>

<br><br>

<img src="docs/assets/demo.gif" alt="An animated demo: a prompt is typed in a project, the run card reads the request, writes at a live tokens per second count and steps through its plan, the new page appears under Files changed and opens in the canvas with a live preview" width="960">

<sub>From prompt to a new file in the project and its live preview in the canvas (idle waits sped up).</sub>

<p><b>If purr helps you, a &#11088; on GitHub helps others find it.</b></p>

</div>

## Features

purr is a local-first AI agent for your desktop. Chat with a model, hand it your documents, let it
work on a code project, and watch what it builds on a side canvas, with local engines on your own
machine or with a cloud API you connect yourself. It runs on Linux, Windows and macOS.

- **Chat** with streaming answers, thinking controls, rich rendering (tables, code with syntax
  highlighting, charts, sanitized SVG, math) and a live context meter.
- **Documents**: attach PDF, DOCX, XLSX, CSV, Markdown, text or images; purr parses them locally,
  with its own parsers, and the agent can search, extract tables and write reports.
- **Coding agent**: one agent with file, edit, shell, plan and web tools, working inside the folder
  you choose. Destructive steps ask for your approval first, built-in file changes can be undone, and a
  built-in explorer, editor and source control panel show what changed.
- **Canvas**: pages, documents, SVG and code the model produces open in a side canvas with a live,
  sandboxed preview and version history.
- **Local engines**: purr works with Ollama, llama.cpp, LM Studio, vLLM, Strata and Basalt, plus
  any OpenAI-compatible server. The setup wizard reads your GPU and memory, recommends the engine
  and model that fit (Strata on RTX 30 cards, Basalt on RTX 50 cards, Ollama or llama.cpp
  elsewhere) with a sourced speed estimate, then downloads, starts and connects it with live
  progress. Launch settings are tuned to your hardware (GPU layers, context, flash attention,
  multi-token prediction where the engine supports it), with an Advanced panel to change them.
- **Optimize**: for engines you already run, purr reads their current settings and tells you what
  to change (a model split between GPU and RAM, a context too small for the agent) and why.
- **Made for small local models**: one small JSON action per turn, local JSON repair, native tool
  calls and the XML/DSML call formats some models fall back to, compact prompts and automatic
  context management, so 7B to 35B models stay useful. The run always shows what it is waiting
  for and never cuts off a slow model that is still writing.
- **Cloud APIs**: connect OpenAI, Anthropic (Claude), DeepSeek or OpenRouter with your own key.
- **Memory**: purr remembers short facts about you and your work across sessions: when you say
  "remember" or "from now on", when the agent decides to save one, and automatically from longer
  conversations. Facts are global or per project, listed and deletable in Settings, and stored
  only on your computer.
- **Projects, skills and MCP**: group sessions by project, add Agent Skills, and connect Model
  Context Protocol servers.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/chat.png" alt="A chat answer with a comparison table and a highlighted code block, dark theme"></td>
    <td width="50%"><img src="docs/assets/screenshots/chat-light.png" alt="The same chat answer in the light theme"></td>
  </tr>
  <tr>
    <td><sub>Chat: a comparison table and highlighted code in one answer.</sub></td>
    <td><sub>The same answer in the light theme.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/screenshots/canvas.png" alt="An HTML page the model wrote, previewed live in the canvas next to the chat"></td>
    <td><img src="docs/assets/screenshots/chart.png" alt="A bar chart rendered by purr from the data in the answer"></td>
  </tr>
  <tr>
    <td><sub>Canvas: a page the model wrote, with a live, sandboxed preview.</sub></td>
    <td><sub>Charts: purr draws the chart from the data in the answer.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/screenshots/coding-agent-diff.png" alt="The diff of a file the agent changed, opened from the Files changed block"></td>
    <td><img src="docs/assets/screenshots/connections.png" alt="Settings, Add a provider: cloud providers and other servers"></td>
  </tr>
  <tr>
    <td><sub>Every change the agent makes opens as a diff, and the run can be undone.</sub></td>
    <td><sub>Settings > AI: local engines, cloud APIs with your own key and other servers.</sub></td>
  </tr>
</table>

<sub>Real screenshots of the app, made by <code>scripts/readme-screenshots.mjs</code> with a scripted local demo model and a made-up demo project.</sub>

## Documentation

New to local AI? The [user guide](docs/guide/index.md) explains everything step by step, in
plain words:

- [Getting started](docs/guide/getting-started.md): install purr, run the setup wizard (engine,
  model, server, connection) and send your first message.
- [Engines](docs/guide/engines.md) and [Models](docs/guide/models.md): what runs your model, and
  which model fits your graphics card or memory.
- [Troubleshooting](docs/guide/troubleshooting.md): engine not starting, out of memory, slow
  answers, ports, install warnings and where the logs are.

The guide also covers [connections and API keys](docs/guide/connections.md),
[chat and documents](docs/guide/chat-and-documents.md), the
[coding agent](docs/guide/coding-agent.md), [canvas and files](docs/guide/canvas-and-files.md),
[web research](docs/guide/web-research.md), [memory, skills and MCP](docs/guide/memory-skills-mcp.md),
[settings](docs/guide/settings.md), [updates](docs/guide/updates.md),
[privacy and security](docs/guide/privacy-and-security.md) and a [FAQ](docs/guide/faq.md).

## Download

<p align="center">
  <a href="https://github.com/axiads/purr/releases"><b>Download purr from the Releases page</b></a>
  &middot;
  <a href="https://purr.axiads.com/">purr.axiads.com</a>
</p>

Pick the file for your platform below. purr is free and open source (MIT).

## Install

Download the file for your platform from the
[Releases page](https://github.com/axiads/purr/releases).

### Linux (x64)

purr needs a 64-bit (x86_64) Linux with glibc 2.25 or newer and the usual desktop libraries
(GTK 3, NSS, ALSA, Mesa). In practice that is any desktop distribution from 2018 on.
ARM Linux builds are not available yet.

| Distribution | Recommended file |
| --- | --- |
| Ubuntu 20.04+, Linux Mint 20+, Pop!_OS, Zorin OS, elementary OS | deb |
| Debian 11+ | deb |
| Fedora 36+, RHEL / Rocky / Alma 9+ | AppImage or tar.gz |
| openSUSE, Arch, Manjaro, EndeavourOS | AppImage or tar.gz |

- **deb** (Debian, Ubuntu and derivatives): `purr_<version>_amd64.deb`. Install it with
  `sudo apt install ./purr_<version>_amd64.deb`. This is the simplest option on Ubuntu.
- **AppImage**: `purr-<version>-linux-x86_64.AppImage`. Make it executable
  (`chmod +x purr-*.AppImage`) and run it. On Ubuntu 22.04 and newer, AppImages need FUSE 2:
  `sudo apt install libfuse2`.
- **tar.gz**: `purr-<version>-linux-x64.tar.gz`. Extract it anywhere and run `./purr` inside.

**Ubuntu 24.04 and newer** restrict the sandbox Electron apps use. If an AppImage or the
tar.gz build stops at start with a sandbox error, install the deb package instead.

### Windows (x64)

- **Installer**: `purr-<version>-win-x64-setup.exe`.
- **Portable zip**: `purr-<version>-win-x64.zip`. Extract it and run `purr.exe`.

If the build is not code-signed, Windows SmartScreen shows "Windows protected your PC" on the
first start. Click **More info**, then **Run anyway**.

### macOS (Apple silicon and Intel)

- **Disk image**: `purr-<version>-mac-arm64.dmg` (Apple silicon) or `purr-<version>-mac-x64.dmg`
  (Intel). Open it and drag purr to Applications.
- **zip**: `purr-<version>-mac-arm64.zip` or `purr-<version>-mac-x64.zip`.

If the build is not signed and notarized with a Developer ID, Gatekeeper blocks the first start
("purr cannot be opened" or "purr is damaged"). Right-click purr in Applications and choose
**Open**, or allow it under System Settings > Privacy & Security, or run:

```sh
xattr -dr com.apple.quarantine /Applications/purr.app
```

## Updates

purr checks for a new release once a day (and 10 seconds after it starts). When a newer
version exists, a small **Update vX.Y.Z** pill appears in the title bar, left of the theme
toggle. Click it to see the version, the date and the release notes.

- **Update now** downloads the file for your system, checks its SHA-256 against the
  `SHA256SUMS.txt` of the same release and only then offers **Restart to update**. Nothing
  is installed until you click it. A download that fails the checksum is deleted.
- **AppImage** (Linux): the new AppImage replaces the one you run, then purr restarts.
- **Installer** (Windows): the new `-setup.exe` runs silently and starts purr again.
- **macOS**: the new app must be signed by the same developer (Team ID) as the one you run;
  then it replaces the app bundle and purr restarts. An unsigned (ad-hoc) build, or purr run
  from the disk image or a read-only folder, shows **Download** instead.
- **deb, tar.gz, the Windows zip**: purr cannot update itself; **Download** opens the right
  file in your browser (for the deb, update with your package manager).
- **Skip this version** hides the pill until a newer version comes out.

Turn the check off in Settings > About (**Check for updates automatically**); off, purr sends no request at
all. **Check now** in the same place asks right away. The check asks
`api.github.com` for the latest release, with a plain User-Agent and nothing about you.
GitHub allows 60 such requests per hour for everyone behind the same internet address; when
it refuses (or fails), purr reads the latest version from the `github.com/axiads/purr/releases/latest`
page instead and waits for GitHub's reset time before asking the API again. If both fail,
Settings > About says why in plain words (for example "GitHub is busy, will try again in 12 min"
or "No internet connection"). Downloads come only from `github.com`,
`objects.githubusercontent.com` and `release-assets.githubusercontent.com` over https, and
are checked against `SHA256SUMS.txt` on either route.

## Build from source

You need Node.js 22.12 or newer and npm.

```sh
git clone https://github.com/axiads/purr.git
cd purr
npm ci
npm run dev          # development build with hot reload
npm run typecheck
npm run build
npm run dist:linux   # or dist:win / dist:mac, output in release/
```

Packages for a platform are best built on that platform. The developer notes in
`docs/DEVELOPMENT.md` describe the test scripts, the runtime verification suite and the
architecture.

## Zero runtime dependencies

purr ships no third-party runtime packages: the `package.json` has no `dependencies`. The model
providers, document parsers, the agent loop, rendering and the setup manager are written in
TypeScript in this repository, on top of Electron, Node built-ins and the web platform. The
development tools (Electron, electron-vite, electron-builder, TypeScript) are build-time only.

## Privacy

Everything stays on your computer unless you connect a cloud API. There is no telemetry, no
analytics and no account. Your sessions, settings, memory and keys live in your user profile.

- With a local engine, model traffic stays on your machine (or on the server address you
  entered).
- With a cloud connection you added, purr sends your conversation to that provider, with that
  connection's key, and only for that connection.
- Web access for the agent (`fetch_url` and `web_search`) is a setting: `fetch_url` reaches only
  the URL the model asked for, `web_search` uses DuckDuckGo Lite or the search endpoint you set.
- The setup wizard downloads engines and models only when you start an install, from GitHub
  releases and Hugging Face, and checks the SHA-256 before anything is unpacked.
- MCP servers you add may use the network themselves; purr sends nothing new on their behalf.
- The update check (on by default, Settings > About) asks GitHub for the latest release once a
  day; it sends no user data, and downloads an update only when you click **Update now**.

## Trademarks

OpenAI, Claude/Anthropic, DeepSeek, OpenRouter and the other product names are trademarks of
their owners; purr is not affiliated. Their logos are used only to identify the service a
connection talks to (see `docs/third-party-logos.md`).

## License

MIT, see [LICENSE](LICENSE). Contact: office@axiads.com

---

<sub>Built by [Axiads](https://axiads.com).</sub>
