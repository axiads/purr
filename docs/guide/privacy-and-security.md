# Privacy and security

purr has no account, no telemetry and no analytics. Your sessions, settings, memory and keys stay
in purr's data folder on your computer. This page lists every case where something leaves your
computer, and what protects you while the agent works.

## What leaves your computer, and when

| When | What is sent | To where |
| --- | --- | --- |
| You use a **local model** | Nothing leaves the computer (or only goes to the server address you entered, for a server on your network) | Your engine |
| You use a **cloud model** you connected | Your conversation, attached file contents and the run's tool results | That provider only (OpenAI, Anthropic, DeepSeek or OpenRouter), with that connection's key |
| **Web access** is on and the agent uses a web tool | The search words or the page address | DuckDuckGo Lite (or your search server), the page the model asked for, Wikipedia, GitHub or Stack Overflow |
| You click **Install** or **Download** in the setup or in **Settings > AI** | Requests for engine and model files | GitHub releases and Hugging Face (with your Hugging Face token, if you set one) |
| An engine downloads by itself | Requests from that engine | Ollama pulls models from the Ollama library; Strata's installer and packs come from Strata's own sources; vLLM's installer fetches Python and vLLM from PyPI; vLLM fetches model weights from Hugging Face |
| You add a skill **From a link** | A request for that link | Only the link you typed (and the GitHub API for a GitHub folder) |
| **Check for updates automatically** is on (default) | A request for the latest release, with no information about you | `api.github.com` once a day; downloads from GitHub only after you click **Update now** |
| You add an **MCP server** | Whatever that server does | The server may use the network itself; purr sends nothing new for it |

Nothing else. The hardware check of the setup wizard, document reading, charts, the canvas and
memory all run on your computer.

## Downloads are checked

Every engine and model file purr downloads itself comes from a fixed list of sources, over
https, and every redirect is checked against that list. Its SHA-256 checksum must match before it
is unpacked or used. Updates are checked the same way, and on macOS also by their signature.

## Where your data is

| What | Where (inside purr's data folder) |
| --- | --- |
| Sessions, projects, settings, connections and their API keys | `purr-data.json` |
| Memory facts | `memory.json` |
| Global skills | `skills/` |
| Engines purr installed, and their logs | `engines/` |
| Downloaded model files | `models/` (or the folder you chose) |
| Update log | `updates/update.log` |
| MCP call log | `mcp-audit.log` |

The data folder is `~/.config/purr` on Linux, `%APPDATA%\purr` on Windows and
`~/Library/Application Support/purr` on macOS.

**API keys and tokens** (cloud keys, the Hugging Face token, the GitHub token, MCP headers) are
stored in these files without encryption. purr never shows them again after you save them and
never writes them to logs or error messages, but anyone who can read your user account's files
can read them. Protect your account with a password and do not share the data folder.

## What protects you while the agent works

- **Work folder**: file tools only work inside the session's work folder (or your home folder
  with Computer access on).
- **Protected folders**: `~/.ssh`, `~/.gnupg`, browser profiles, keyrings, purr's own data and
  any folder you add are refused in every mode. See
  [Computer access and protected folders](coding-agent.md#computer-access-and-protected-folders).
- **Approvals**: in **Ask** mode, edits, moves, renames, commands and MCP tools wait for your
  **Approve**. See [Permissions](coding-agent.md#permissions-ask-auto-accept-edits-bypass).
- **No shell tricks**: commands run as a plain program with arguments, without a shell, so
  `;`, `|` and `$(...)` are not interpreted.
- **Undo**: every file change of a run is recorded and can be reversed with **Undo changes**.
- **Safe previews**: web pages in the canvas run in a closed box without internet or file
  access; SVG pictures and charts are cleaned of scripts before they are shown.
- **Engines on localhost**: engines purr starts listen only on `127.0.0.1`, and llama.cpp, Basalt
  and vLLM started by purr get a private access key.

A word of caution: documents and web pages can contain text written to trick an AI model into
doing something else. The safeguards above limit what a fooled model can do, which is one more
reason to keep **Ask** on for folders that matter.
