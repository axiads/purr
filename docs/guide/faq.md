# FAQ

## Is purr free?

Yes. purr is free and open source (MIT license). Local models are free to use. Cloud providers
bill their own accounts; purr adds nothing.

## Do I need an account?

No. purr has no account and no sign-in. Only cloud providers need an account with them.

## Does purr work offline?

Yes, with a local model. Once the engine and the model are installed, chatting, documents and
the coding agent work without internet. Web research, cloud models, updates and new downloads
need a connection.

## Does purr send my data anywhere?

Not with a local model. With a cloud model, your conversation goes to that provider. The full
list is in [Privacy and security](privacy-and-security.md).

## Which model should I start with?

Let the setup wizard choose: it picks the largest model that fits your computer. If you want to
choose yourself, start with a 4B model (for example Qwen3 4B) and move up to 8B if answers are
fast enough. See [Models](models.md).

## My computer has no graphics card. Can I use purr?

Yes. Small models (1B to 4B) run on the processor alone, more slowly. Ollama and llama.cpp both
work without a GPU. Or connect a cloud API.

## Can I use a model running on another computer?

Yes. Add its address in **Settings > AI > + Add a cloud provider or another server**. See
[Using a server on another computer](connections.md#using-a-server-on-another-computer).

## I already use Ollama or LM Studio. Will purr mess with it?

No. purr uses a running Ollama or LM Studio server as it is, never stops a program it did not
start, and never updates or removes an Ollama it did not install.

## Can I use several models?

Yes. Every connection's models appear in the model picker (bottom left); switch at any time,
even in the middle of a session. Each model keeps its own settings.

## How do I delete a model?

- llama.cpp and Basalt models: the trash icon on the model's row in **Settings > AI** (purr
  asks first).
- Ollama models: purr does not delete them; run `ollama rm <name>` in a terminal.
- Other engines: delete them in that engine's app.

## How do I uninstall purr?

- Linux deb: `sudo apt remove purr`. AppImage or tar.gz: delete the file or folder.
- Windows installer: **Settings > Apps**, find purr, **Uninstall**. Zip: delete the folder.
- macOS: drag purr from **Applications** to the Trash.

Your data folder (sessions, settings, engines and models purr installed) stays. Delete it too if
you want everything gone (see below). Engines you installed yourself are not affected.

## Where does purr keep my data?

In one folder per user:

| System | Folder |
| --- | --- |
| Linux | `~/.config/purr` |
| Windows | `%APPDATA%\purr` |
| macOS | `~/Library/Application Support/purr` |

It holds `purr-data.json` (sessions, projects, settings, connections and keys), `memory.json`,
`skills/`, `engines/`, `models/` (unless you chose another models folder), `updates/` and
`mcp-audit.log`. Projects also get a `.purr/` folder inside the project. See
[Privacy and security](privacy-and-security.md#where-your-data-is).

## How do I move purr to a new computer?

Copy the data folder above to the same place on the new computer while purr is closed. Engines
and models can be large; you can leave out `engines/` and `models/` and install them again with
the setup wizard.

## Why does the agent ask me before every change?

That is the **Ask** permission mode, the safe default. Switch to **Auto-accept edits** to let it
edit files without asking (commands still ask). See
[Permissions](coding-agent.md#permissions-ask-auto-accept-edits-bypass).

## Can purr see my whole disk?

No. The agent works inside the session's work folder. Only with **Computer access** on does a
session without a work folder reach your home folder, and protected folders (like `~/.ssh`)
are always refused.

## What do I do when something breaks?

See [Troubleshooting](troubleshooting.md).

## Glossary

| Word | Meaning |
| --- | --- |
| **Agent** | A model that can use tools (read files, edit, run commands) to finish a task in several steps |
| **API key** | A secret code from a cloud provider that lets a program use your account |
| **Artifact** | A page, picture, document or program the model made, shown in the canvas |
| **Context window** | How much text the model can look at at once |
| **CPU / GPU** | The processor / the graphics card. Models run much faster on a GPU. |
| **Engine** | The program that runs a model (Ollama, llama.cpp, ...) |
| **GGUF** | A file format for models, used by llama.cpp and Ollama |
| **Hugging Face** | A website that hosts model files |
| **Local model** | A model that runs on your own computer |
| **MCP** | Model Context Protocol: a standard way to give AI apps extra tools |
| **Model** | The file with what the AI learned; it writes the answers |
| **Parameters (B)** | The size of a model in billions of numbers; bigger is usually smarter and slower |
| **Port** | The number after the colon in an address (`localhost:11434`); one program per port |
| **Quantization** | Storing a model with fewer bits per number so it is smaller (for example Q4) |
| **Session** | One conversation in the sidebar |
| **Skill** | Written instructions for a kind of task that the agent can follow |
| **Token** | A piece of a word; models read and write in tokens |
| **tok/s** | Tokens per second: how fast a model writes |
| **TTFT** | Time to first token: how long before the answer starts |
| **VRAM** | The memory on the graphics card |
| **Work folder** | The folder the agent works in for a session |
