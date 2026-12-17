# Troubleshooting

Find your problem in the list, then follow the steps in order. Most problems come from one of
three things: the engine is not running, the model does not fit in memory, or a port is taken.

- [No model is connected](#no-model-is-connected)
- [The setup wizard does not open](#the-setup-wizard-does-not-open)
- [An engine install fails](#an-engine-install-fails)
- [The engine does not start](#the-engine-does-not-start)
- [Port already in use](#port-already-in-use)
- [A model download is stuck or slow](#a-model-download-is-stuck-or-slow)
- [Out of memory](#out-of-memory)
- [Answers are very slow](#answers-are-very-slow)
- [Answers stop in the middle, or the conversation no longer fits](#answers-stop-in-the-middle-or-the-conversation-no-longer-fits)
- [The agent does not do what I asked](#the-agent-does-not-do-what-i-asked)
- [A cloud connection fails](#a-cloud-connection-fails)
- [Windows: "Windows protected your PC"](#windows-windows-protected-your-pc)
- [macOS: "purr cannot be opened" or "is damaged"](#macos-purr-cannot-be-opened-or-is-damaged)
- [Ubuntu: the AppImage stops with a sandbox error](#ubuntu-the-appimage-stops-with-a-sandbox-error)
- [Where are the logs?](#where-are-the-logs)

## No model is connected

The chat says "No model is connected yet", or a message ends with "No model connected", and the
dot on the model pill (bottom left) is red.

1. Click the model pill. Under **No model connected.** you see the connections that do not answer
   and their reason, with **Retry**.
2. If you used the setup wizard before: open **Settings > AI** and look at the engine's card
   under **On this computer**. If its switch is **Off**, turn it on (for llama.cpp and Basalt,
   click **Use** on one of its models). Engines stop when purr quits, unless **Keep running after
   purr quits** is on in the engine's **Settings**.
3. If you run the engine yourself (Ollama app, LM Studio, a terminal): make sure it is running.
   In LM Studio, the local server must be turned on.
4. Click the telemetry button (next to the model pill) and **Retry connection**.
5. Still nothing? Click **Set up a local model** to let the wizard check again, or add the server
   by hand in **Settings > AI > + Add a cloud provider or another server** and press **Test**.

## The setup wizard does not open

The wizard opens by itself only when no model server answers and you have not pressed **Skip**
before. To open it anyway: click **Set up a local model** in an empty chat or in the model picker.
If a server already answers, you do not need the wizard: pick a model in the model picker.

## An engine install fails

The step shows **error** and a reason. Common reasons:

| Message | What to do |
| --- | --- |
| "Install Ollama from ollama.com, then press Retry" (macOS) | purr cannot install Ollama on macOS. Click **Open ollama.com** on the step, install the Ollama app and open it. The step finds it by itself and goes on; **Retry** also checks again. |
| "Strata needs ...", "Basalt needs ...", "vLLM needs ..." | Your hardware does not fit that engine. Choose another recommendation, usually Ollama or llama.cpp. |
| "No suitable ... build for ..." | There is no ready-made build for your system and graphics card. Try another engine. |
| A network error or a timeout | Check your internet connection and click **Retry**. Downloads continue where they stopped. |
| A checksum error | The file did not arrive intact. Click **Retry**; purr deleted the bad file. |

Open **Log** under the step to read the full output.

## The engine does not start

1. Open **Log** under the failed step (in the wizard), or **Log** on the engine's card in
   **Settings > AI**. The last lines usually say
   why.
2. Read the engine's own log in purr's data folder: `engines/logs/ollama.log`, `llamacpp.log`,
   `basalt.log` or `vllm.log` (see [Where are the logs?](#where-are-the-logs)).
3. Common messages:

| Message | Meaning and fix |
| --- | --- |
| "... needs a model to start" | llama.cpp, Basalt, Strata and vLLM start with a model. Use **Use** on a downloaded model in **Settings > AI** (Strata: **Download** on a pack; vLLM: type the model in the vLLM field and click **Start vLLM**, see [Engines](engines.md#vllm)). |
| "The model ... is not downloaded yet" | Download it first (**+ Get more models** on the engine's card, then **Download**). |
| "... is not installed; install it first" | Install the engine first (**Settings > AI > + Add an engine on this computer**). |
| "Port ... is already used by another server" | See [Port already in use](#port-already-in-use). |
| "... exited before becoming ready" | The engine crashed while loading. Most often the model does not fit in memory: see [Out of memory](#out-of-memory). |
| "The server at ... did not become ready within ..." | Loading a big model can be slow on a slow disk. Start it again; if it keeps failing, try a smaller model. |
| "... restarting it once" | The engine crashed while running and purr restarted it once. If it crashes again, check the log and the memory. |

4. On Linux with an NVIDIA card, make sure the NVIDIA driver is installed and `nvidia-smi` works
   in a terminal. For AMD on Linux, `rocm-smi` should work.

5. If a tuned start failed, purr already tried once more with plain settings and said "retried once
   with safe defaults". To change a tuned value for good, click **Settings** on the engine's card
   in **Settings > AI**, lower the context or set the GPU layers to `auto` (under **More
   settings**), and click **Save and restart**; **Reset to purr's values** goes back to the
   automatic values (see
   [Tuned launch settings](engines.md#tuned-launch-settings)).

## Port already in use

Each engine needs a free port (see [Ports](engines.md#ports)). purr never stops a program it did
not start, so it reports the conflict instead:

- **Ollama (11434)**: if an Ollama server already runs there (for example the Ollama app), purr
  simply uses it. If another program holds 11434, close that program.
- **Strata (8080)**: if something else answers on 8080 (often a llama.cpp server or a development
  web server), purr says "The server at http://127.0.0.1:8080 does not prove it is Strata" and
  does not touch it. Stop the other program or choose another engine.
- **llama.cpp, Basalt and vLLM** started by purr pick the first free port from 8090 up, so they
  rarely conflict.

To find which program uses a port:

- Linux and macOS: `lsof -i :8080` in a terminal.
- Windows: `netstat -ano | findstr :8080` in a command prompt; the last number is the process id,
  which you can look up in Task Manager (Details tab).

## A model download is stuck or slow

- Large models take a long time: a 10 GB model at 10 MB/s takes about 17 minutes. The row shows
  the speed and the time left.
- **Cancel** and **Retry** are safe: a stopped Hugging Face download continues from where it was.
- The row always says what the step is doing ("Downloading the model files", "Loading the model
  into memory"), how long it has run and, for downloads, the amount, the speed and the time left.
  When an engine prints no figure for a while, the bar keeps moving softly instead of standing
  still.
- After 45 seconds without any output the row says "Still working: no output for 45 s". After
  5 minutes it offers **Retry**, **Cancel** and **Show log**.
- **Gated models** (Hugging Face models that ask you to accept terms): accept the terms on the
  model's Hugging Face page, then set your Hugging Face token in **Settings > AI > Advanced**.
- Check that the disk has enough free space (the wizard shows **Disk**).

## Out of memory

Signs: the engine stops while loading, the log mentions "out of memory", "CUDA error" or "failed
to allocate", or the whole computer becomes very slow.

1. Pick a **smaller model** (fewer parameters, for example 4B instead of 8B). See
   [Models](models.md#how-much-memory-does-a-model-need).
2. Use a **smaller context window**: **Settings > AI > Advanced**, click the connection, **Edit**
   on the model, lower **context window** (for example 8192). A large window needs a lot of memory.
3. **Close other programs** that use the graphics card (games, video editors, other AI apps,
   browsers with many tabs) or a lot of RAM.
4. Make sure only **one engine** runs with a big model. Turn the others off in **Settings > AI**.
5. On a computer without a supported graphics card, the model runs from RAM: keep it well below
   your total RAM.

## Answers are very slow

The telemetry button (next to the model pill) shows the speed in **tok/s** (tokens per second)
and **TTFT** (how long until the first token).

Typical speeds for the 7-8B models in short conversations, so you can tell normal from slow:
RTX 4090 about 119-131 tok/s, RTX 3090 about 113-125, RTX 5090 about 210-231, RTX 3060 about
54-59, Apple M4 Pro about 35-39, M1 about 10-11, no graphics card about 8-14. Much below the
range for your card means one of the causes below applies. The full table, with every source,
is on the [Engines](engines.md) page.

1. **The first answer is always slower**: the engine loads the model into memory first.
2. **The model does not fit in VRAM**: part of it then runs on the CPU, which is much slower.
   Pick a smaller model, or a lower context window. The **VRAM** bar in the telemetry panel shows
   how full the graphics memory is.
3. **No GPU in use**: check the **GPU** line in the setup wizard. If it says "No GPU detected"
   although you have one, install or update the graphics driver. On Windows purr only reads
   NVIDIA cards.
4. **Thinking is on**: a model that reasons first takes longer before the answer starts. Set the
   reasoning level to **Off** or **Low** (brain button at the bottom of the sidebar).
5. **Long conversations** are slower: start a new session, or use `/compact`.

When purr starts llama.cpp itself, it already puts a model that fits fully on the graphics card
and turns flash attention on; an Ollama it starts gets flash attention too. The Ready window shows
the measured speed. See [Tuned launch settings](engines.md#tuned-launch-settings).

## Answers stop in the middle, or the conversation no longer fits

| Message | Fix |
| --- | --- |
| "The answer was cut by the token limit" | Raise **agent turn tokens** for this model (**Settings > AI > Advanced**, **Edit** on the model) or lower the reasoning level. |
| "The reply was cut off ... while writing a file" | Ask for smaller edits, or raise **agent turn tokens**. |
| "Context budget exhausted ... the conversation no longer fits" | Start a new session or attach fewer files. If it says the server did not report a context window, set **context window** for the model. |
| "Step limit reached" | The task needed more steps than allowed. Raise **Max agent steps** in **Settings > Agent > Advanced**, or split the task. |
| "The model reply was not a single valid JSON object" | The model did not follow the tool format. Try again, or use a larger model. Small models make this mistake more often. |

## The agent does not do what I asked

- **"I have no file tools"**: the session has no work folder. Choose one (folder path in the
  title bar) or turn on **Computer access** in **Settings > Agent**.
- **The run waits**: look for **Approval needed** in the run card and click **Approve** or
  **Reject**.
- **It cannot open a folder**: the folder may be protected (see
  [Protected folders](coding-agent.md#computer-access-and-protected-folders)).
- **It does not search the web**: check **Web access** in **Settings > Agent**.
- **It changed the wrong thing**: click **Undo changes** on the run card.

## A cloud connection fails

purr shows the provider's problem in plain words:

| Message | Fix |
| --- | --- |
| **Key rejected** | Copy the key again from the provider's website; check it is for the right provider. |
| **This key is not allowed to use this model** | Pick another model, or enable it in your provider account. |
| **No credit left on this account** | Add credit or a payment method at the provider. |
| **Rate limited, try again** | Wait the time it says and send again. |
| **Model not found** | Pick a model from the list; the name may have changed. |
| **... is unavailable or overloaded, try again** | A problem at the provider; try again later. |
| **The provider timed out** | Check your internet connection. |

## Windows: "Windows protected your PC"

Windows shows this for apps that are not code-signed. Click **More info**, then **Run anyway**.
It only appears the first time.

## macOS: "purr cannot be opened" or "is damaged"

macOS Gatekeeper blocks apps that are not signed and notarized by a registered developer.

1. Open **Applications**, right-click purr and choose **Open**, then **Open** again.
2. Or open **System Settings > Privacy & Security** and click **Open Anyway** next to the purr
   message.
3. If it says "damaged", run this in Terminal, then open purr again:

   ```sh
   xattr -dr com.apple.quarantine /Applications/purr.app
   ```

## Ubuntu: the AppImage stops with a sandbox error

Ubuntu 24.04 and newer restrict the sandbox that Electron apps (like purr) use, so the AppImage
or the tar.gz build can stop right after start with a message about the sandbox.

- **Fix**: install the `.deb` package instead: `sudo apt install ./purr_<version>_amd64.deb`.
- If the AppImage does not start at all on Ubuntu 22.04 or newer, install FUSE 2 first:
  `sudo apt install libfuse2`.

## A file name is refused on Windows

Windows does not allow some names: `CON`, `PRN`, `AUX`, `NUL`, `COM1` to `COM9` and `LPT1` to
`LPT9` (also with an extension, like `nul.txt`), names with `< > : " | ? *`, and names that end
with a space or a period. When the agent or a skill you download picks such a name, purr says so
and writes nothing; ask for another name.

## macOS: a tool installed with Homebrew is not found

An app opened from the Finder or the Dock does not read your shell settings. purr adds Homebrew's
folders (`/opt/homebrew/bin` and `/usr/local/bin`) itself, so `node`, `npm`, `git` or `python`
installed with Homebrew work in the agent's commands. A tool installed somewhere else still needs
its full path.

## Where are the logs?

purr's data folder:

| System | Folder |
| --- | --- |
| Linux | `~/.config/purr` |
| Windows | `%APPDATA%\purr` (paste it in the File Explorer address bar) |
| macOS | `~/Library/Application Support/purr` (in Finder: **Go > Go to Folder**) |

Inside it:

| Log | What is in it |
| --- | --- |
| `engines/logs/ollama.log`, `llamacpp.log`, `basalt.log`, `vllm.log` | The output of the engines purr started, rewritten at each start |
| `updates/update.log` | Each step of an update |
| `mcp-audit.log` | Every MCP tool call (tool name and argument names) |

The install and download steps keep their output in the **Log** section of their row while purr
is open. An engine you run yourself writes its own logs (for example the Ollama app has its own
log folder).

When you ask for help, include: your system, your graphics card, the engine and model, the exact
message, and the last lines of the log. Remove anything private first.
