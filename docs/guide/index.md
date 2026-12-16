# The purr user guide

purr is a desktop app that lets you chat with an AI model, hand it your documents and let it
work on files and code, all on your own computer. It runs on Linux, Windows and macOS.

The AI model is the "brain" that writes the answers. purr does not ship one inside the app.
You either:

- **run a model on your own computer** (a "local model"). purr can install the program that
  runs it (an "engine") and download a model for you. Nothing you type leaves your machine.
- **connect a cloud service** (OpenAI, Claude, DeepSeek or OpenRouter) with your own API key.
  Your messages then go to that service.

You can do both and switch between them at any time.

![The purr window: the chat with a finished task, an open file in the editor and the Explorer on the right](../assets/screenshots/coding-agent.png)

## Start here

New to local AI? Read these three pages in order. They cover everything you need for the first
answer.

1. [Getting started](getting-started.md): install purr, run the setup, send your first message.
2. [Engines](engines.md): the programs that run a model, and which one fits your computer.
3. [Models](models.md): how to pick a model that fits your graphics card or memory.

If something does not work, go straight to [Troubleshooting](troubleshooting.md).

## All pages

| Page | What it covers |
| --- | --- |
| [Getting started](getting-started.md) | Install per system, first start, the setup wizard, local or cloud |
| [Engines](engines.md) | Ollama, llama.cpp, LM Studio, vLLM, Strata and Basalt: what each is for, ports, install, start and stop |
| [Models](models.md) | Model size, memory (VRAM and RAM), context window and quantization in plain words |
| [Connections](connections.md) | Local servers, cloud API keys, testing a connection, where keys are kept |
| [Chat and documents](chat-and-documents.md) | Sessions, attaching files and images, thinking levels, commands, the context meter |
| [Coding agent](coding-agent.md) | Projects, the work folder, permissions, approvals, Undo, Explorer, editor, source control |
| [Canvas and files](canvas-and-files.md) | Pages, pictures and documents the model makes, charts, export formats |
| [Web research](web-research.md) | Letting the agent search the web and read pages |
| [Memory, skills and MCP](memory-skills-mcp.md) | Facts purr remembers, Agent Skills, MCP servers |
| [Settings](settings.md) | Every section of the Settings window, per-model options |
| [Updates](updates.md) | How purr checks for and installs new versions |
| [Privacy and security](privacy-and-security.md) | What leaves your computer, and when |
| [Troubleshooting](troubleshooting.md) | Engine will not start, out of memory, slow answers, ports, install warnings, logs |
| [FAQ](faq.md) | Short answers to common questions |

## How to read this guide

- Button and menu names are written in **bold**, exactly as they appear in the app.
- A path like **Settings > Agent** means: open Settings (the gear icon next to the purr logo,
  top left), then pick **Agent** in the list on the left.
- `Code style` marks something you type, a file name or an address.
- New words are explained the first time they appear. The [FAQ](faq.md) has a short glossary.
