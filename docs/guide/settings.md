# Settings

Open Settings with the gear icon next to the purr logo (top left). The sections are listed on the
left. Changes are saved as soon as you make them. **Esc** or the close button closes the window.

## Connections

- **connections**: your model servers and cloud services, each with its state, address, **Edit**
  and **Remove**, and its models underneath. **+ Add connection** adds one. Details in
  [Connections](connections.md).
- **not detected**: models that have your own settings but are not offered by any connection
  right now. Their settings are kept until you reset them.
- **system prompt**: the standing instruction for how purr replies, up to 2000 characters, with
  the presets **Default**, **Concise** and **Strict Analyst**. purr's fixed rules for tools stay
  in place whatever you write here.

### Per-model options

Click **Edit** on a model to open its options. Every field accepts only valid values; an invalid
number is not saved and a message names the allowed range. Empty means "use the server's
default".

| Option | What it does | Range |
| --- | --- | --- |
| **context window** | How much text the model can look at at once (see [Models](models.md#the-context-window-in-purr)) | 512 to 1048576 tokens |
| **max answer tokens** | The longest answer the model may write | 64 to 131072 |
| **agent turn tokens** | The longest single step of an agent run | 512 to 65536 |
| **default thinking** | The reasoning level used when the session is on **Auto** | Auto, Off, Low, Medium, High |

**Sampling** controls how the model picks words. The presets set them for you:

| Preset | Effect |
| --- | --- |
| **Server default** | Sends nothing; the engine decides |
| **Precise** | Focused and repeatable (temperature 0.2) |
| **Balanced** | A middle ground (temperature 0.7) |
| **Creative** | More varied wording (temperature 1.0) |

**Custom** lights up when your values match no preset. **Advanced** shows the individual fields:
temperature (0 to 2: higher is more random), top_p, top_k, min_p, repeat penalty, presence
penalty and seed (the same seed with the same input gives the same answer on most engines).
Claude models do not use sampling settings, so those fields say "not used by Claude".

**Reset to server defaults** removes all your settings for that model.

When purr starts Ollama itself and memory limits the context, it fills in **context window** for
that model with the value it chose (see [Tuned launch settings](engines.md#tuned-launch-settings)).
A value you set here is never replaced by the automatic one. purr does not set the other fields.

## Agent

- **presets**: **Recommended** (Ask, 40 steps, web on), **Careful** (Ask, 20 steps, web off),
  **Fast and autonomous** (Auto-accept edits, 60 steps, web on). The active preset is
  highlighted; it shows as custom when your settings match none.
- **max agent steps**: how many actions the agent may take in one task before it stops (1 to
  100).
- **permission mode**: **Ask**, **Auto-accept edits** or **Bypass**; the same choice as the
  shield button in the message box. See
  [Permissions](coding-agent.md#permissions-ask-auto-accept-edits-bypass).
- **Computer access**: file tools and a shell rooted at your home folder for sessions without a
  work folder.
- **protected folders**: folders purr never reads, writes or works in, even in Bypass.
- **Allow web access (fetch_url, web_search)**, **search endpoint** and **GitHub token
  (optional)**: see [Web research](web-research.md).
- **Advanced**:
  - **context reserve (tokens)**: room kept free for the model's answer (default 1024). Raise it
    if answers get cut off.
  - **token estimate divisor**: how purr guesses tokens from characters (default 4). Use 2 for
    languages with many non-Latin characters.

## Memory

The facts purr remembers, with **All**, **Global** and **Project** filters. See
[Memory](memory-skills-mcp.md#memory).

## Skills

Your Agent Skills and **Add skill**. See [Skills](memory-skills-mcp.md#skills).

## MCP

Your MCP servers and the form to add one. See [MCP servers](memory-skills-mcp.md#mcp-servers).

## Engines

**Engines & models** opens the manager where you install, start, stop and remove engines and
models. See [Engines](engines.md#the-engines-and-models-manager).

## About

- The version and the trademark notice.
- **Check for updates** (on by default) and **Check now**. See [Updates](updates.md).

## Restore defaults

**Restore defaults** at the bottom puts every setting back to how it was after installing. This
also empties the connection list and the MCP server list. Your sessions, memory and skills stay.

## Other controls outside Settings

- **Reasoning level**: the brain button at the bottom of the sidebar. See
  [Chat and documents](chat-and-documents.md#thinking-reasoning).
- **Theme**: the moon or sun button in the title bar switches between dark and light.
- **Telemetry**: the pulse button next to the model pill shows the engine state, the active
  model, VRAM and KV cache use, the speed (tok/s) and TTFT (time to the first token), and
  **Retry connection**.
