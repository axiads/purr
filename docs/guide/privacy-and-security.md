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
| Run checkpoints and original tool results used for recovery | `agent-history/` |
| Memory facts | `memory.json` |
| Global skills | `skills/` |
| Engines purr installed, and their logs | `engines/` |
| Downloaded model files | `models/` (or the folder you chose) |
| Update log | `updates/update.log` |
| MCP call log | `mcp-audit.log` |

The data folder is `~/.config/purr` on Linux, `%APPDATA%\purr` on Windows and
`~/Library/Application Support/purr` on macOS.

**API keys and tokens** (cloud keys, the Hugging Face token, the GitHub token, MCP environment
values and headers) are encrypted before they are saved, using your system's credential storage
through Electron safeStorage. purr never sends stored values back to the interface. New data
files are accessible only to your user on systems that support Unix file permissions.

Unlock your system keyring before saving credentials. On Linux, configure GNOME Keyring or
KWallet; the unprotected `basic_text` fallback is refused. If secure storage is unavailable,
purr reports an error instead of saving secrets as plain text. A profile containing encrypted
credentials is not overwritten when those credentials cannot be decrypted.

Older profiles with plain text credentials remain readable and are encrypted on their next
successful save. Old backups may still contain plain text; protect or remove those separately.
Encryption depends on your operating system account and does not protect against programs
already running with your account's access. Do not share the data folder.

## What protects you while the agent works

- **Work folder**: file tools only work inside the session's work folder (or your home folder
  with Computer access on).
- **Protected folders**: built-in file tools refuse `~/.ssh`, `~/.gnupg`, browser profiles,
  keyrings, purr's own data and any folder you add, in every mode. See
  [Computer access and protected folders](coding-agent.md#computer-access-and-protected-folders).
- **Approvals**: in **Ask** mode, edits, moves, renames, commands and MCP tools wait for your
  **Approve**. See [Permissions](coding-agent.md#permissions-ask-auto-accept-edits-bypass).
- **Commands**: the command launcher passes arguments directly to a program, so it does not
  expand shell operators such as `;`, `|` and `$(...)`. A program, script or interpreter you
  approve still runs with your user account's permissions. Its working folder is not an OS
  sandbox: it can access files outside the project, including protected folders, or use the
  network. The argument checks do not restrict what the program itself can do. Review commands
  before approving them; Bypass mode skips that approval.
- **Undo**: changes made through the built-in file tools can be reversed with **Undo changes**.
  Changes made by commands or MCP servers are not covered.
- **Safe previews**: web pages in the canvas run in a closed box without internet or file
  access; SVG pictures and charts are cleaned of scripts before they are shown.
- **Engines on localhost**: engines purr starts listen only on `127.0.0.1`, and llama.cpp, Basalt
  and vLLM started by purr get a private access key.

A word of caution: documents and web pages can contain text written to trick an AI model into
doing something else. The safeguards above limit what a fooled model can do, which is one more
reason to keep **Ask** on for folders that matter.
