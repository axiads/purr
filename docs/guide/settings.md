# Settings

Open Settings with the gear icon next to the purr logo (top left). The sections are listed on the
left: **AI**, **Agent**, **Memory**, **Skills**, **MCP servers** and **About**. Changes are saved
as soon as you make them. The **X** button in the top-right corner, **Esc** or a click outside the
window closes it.

## AI

Where your AI runs, everything purr can use in one place.

- **Now using**: the model in use, where it runs, its context and the speed purr measured, with
  **Ready**, **Off** or **Loading N%**. **Change model** opens the full list. When the engine of
  the selected model is off, the card says **Selected model (not running)** and offers
  **Turn on [engine]**. When purr sees an easy improvement (for example a larger context that fits
  your memory), a tip with **Apply** shows under it.
- **On this computer**: one card per engine installed on this computer, with an **On/Off**
  switch, **Optimize**, **Settings** and **Log**, and the models of that engine that are on disk:
  **In use** marks the one the chat uses (**Selected** while its engine is off), **Use** switches
  to another (the row shows the loading bar, the percent and the seconds; the chat stays usable)
  and the trash icon deletes a model from disk after asking. **+ Get more models** opens Change
  model; **+ Add an engine on this computer** opens Add an engine.
- **Cloud and other computers**: your cloud keys and the servers on other computers, each with
  its state and **Edit** (switching models happens in Change model or the chat's model picker).
  **+ Add a cloud provider or another server** opens Add a provider.

### Change model

One list of everything you can use: the models on this computer first, then the ones purr can
download for your engines, then your AI servers and cloud models. **Looking for a specific
model?** searches purr's list, the Strata model list and Hugging Face (GGUF files); each result
says if it fits your computer, and fitting results have **Download**.

### Add an engine

The first line names your hardware, read from this computer. **Recommended for your PC** (or
Mac) is purr's pick with its download size, the fit and a sourced speed estimate; **Install** runs
the steps (**Step N of 3**) with the progress, the time left and a live log under **Details**.
**Other options** lists the other engines and models with **Fits**, **Installed** (Connect),
**Too large** or **Not for this PC**. **Use an existing install...** points purr at an engine you
already have. See [Engines](engines.md).

### Add a provider

Pick **OpenAI**, **Claude**, **DeepSeek**, **OpenRouter** or **Other server** and paste the key
(or the address). purr checks it at once (**Key works · N models**) and **Save and use** selects
its recommended model. **Edit** on a connection opens the same page, with **Remove connection**.
See [Connections](connections.md).

### Engine Settings

**Simple** shows the context length, speculative decoding (MTP) and the port, with **Start
[engine] when purr opens** and **Keep running after purr quits**; **More settings** has the rest.
**Edit as text** shows the command purr starts the engine with; it is checked before it is saved
(an unknown option or a value the engine does not take is refused). **Save and restart** applies
it; **Reset to purr's values** goes back to the tuned values. **Advanced** has Update, Remove and
Use an existing install.

### Optimize

**Auto-tune for my hardware** restarts the engine with settings picked for your machine and shows
the speed measured before and after. The findings below say what could be better and why, with
**Apply** where purr can do it; for an engine you started yourself it shows the exact setting
with a copy button and never edits its files.

### Advanced (AI)

Every connection with its status, **Test**, **Edit** and **Delete**, and the per-model options
below; the models folder, the Hugging Face token and a download by Ollama tag or Hugging Face
file.

### Per-model options

In AI > Advanced, click a connection to list its models, then **Edit** on a model to open its
options. Every field accepts only valid values; an invalid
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

- **Presets**: **Recommended** (Ask, 40 steps, web on), **Careful** (Ask, 20 steps, web off),
  **Fast and autonomous** (Auto-accept edits, 60 steps, web on). The active preset is
  highlighted; Custom when your settings match none.
- **Permissions**: the **Permission mode** (**Ask**, **Auto-accept edits** or **Bypass**, the
  same choice as the shield button in the message box, see
  [Permissions](coding-agent.md#permissions-ask-auto-accept-edits-bypass)); **Computer access**
  (on by default: chats without a project folder get file tools and a terminal in your home
  folder); **Protected folders** (never read or changed, even in Bypass; **+ Add folder**).
- **Instructions for every chat**: the system prompt, up to 2000 characters, with the presets
  **Default**, **Concise** and **Strict analyst**. purr's fixed rules for tools stay in place.
- **Web**: **Web access**, **Search engine** and **GitHub token (optional)**. See
  [Web research](web-research.md).
- **Advanced**: **Max agent steps** (1 to 100), **Context reserve** (room kept free for the
  answer, default 1024) and **Token estimate divisor** (default 4; 2 for languages with many
  non-Latin characters).

## Memory

**Remember things automatically** (on by default) lets purr keep lasting facts from longer chats.
The facts are listed with **All**, **Global** and **Project** filters; the trash icon asks
"Delete this fact?" before deleting. See [Memory](memory-skills-mcp.md#memory).

## Skills

Your skills with an On/Off switch, **Open folder** and the trash icon ("Delete its folder?"), and
**Add a skill**: **From a link**, **From a folder** or **Create one**. See
[Skills](memory-skills-mcp.md#skills).

## MCP servers

Your MCP servers with their state, **Tools**, **Test**, **Edit** (command, trust, environment or
headers, log) and the trash icon, and **Add a server**. See
[MCP servers](memory-skills-mcp.md#mcp-servers).

## About

- The version, **Check now** and **Check for updates automatically**. See [Updates](updates.md).
- **Open purr when you log in** (off by default).
- **Theme**: **Dark**, **Light** or **Match system** (also the moon button in the title bar).
- **Where purr keeps your data** with **Open folder**.
- **Restore defaults...** asks "Reset all settings?" and then puts every setting back to how it
  was after installing, connections and MCP servers included. Your chats, projects and memory
  stay.
- The user guide, the website and source, and **Star on GitHub**.

## Other controls outside Settings

- **Reasoning level**: the brain button at the bottom of the sidebar. See
  [Chat and documents](chat-and-documents.md#thinking-reasoning).
- **Theme**: the moon or sun button in the title bar switches between dark and light (Settings >
  About also offers Match system).
- **Telemetry**: the pulse button next to the model pill shows the engine state, the active
  model, VRAM and KV cache use, the speed (tok/s) and TTFT (time to the first token), and
  **Retry connection**.
