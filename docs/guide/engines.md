# Engines

An **engine** (also called an inference server) is the program that loads a model into memory
and writes the answers. purr talks to the engine over a local network address such as
`http://127.0.0.1:11434`. The engine runs in the background; purr is the window you use.

purr can **install, start and stop** five engines for you: Ollama, llama.cpp, Strata, Basalt and
vLLM. It can also **connect** to LM Studio and to any other server that speaks the same language
as the OpenAI API ("OpenAI-compatible"), but you install and start those yourself.

## Which engine should I use?

Short answer: let the setup wizard choose. It reads your hardware and recommends engines that
support it, in this order: Strata, Basalt, Ollama, llama.cpp. On an NVIDIA RTX 50 series card
(Blackwell) the order is Basalt first, then Strata, Ollama and llama.cpp. On an RTX 30 series card
(for example an RTX 3060 or 3090) Strata comes first with a Qwen model sized to the card when one
fits. An engine that is already running comes first. vLLM is never recommended automatically.

| Engine | Good for | Runs on | Installed by purr from |
| --- | --- | --- | --- |
| **Ollama** | The easiest start. Any computer, with or without a graphics card. Large library of ready models. | Linux, Windows, macOS (on macOS install it yourself, see below) | The official Ollama releases on GitHub |
| **llama.cpp** | Small and fast. Runs single GGUF model files you choose, including ones from Hugging Face. | Linux, Windows, macOS; NVIDIA (CUDA), AMD (ROCm), other GPUs (Vulkan) or CPU only | The official llama.cpp builds on GitHub, matched to your graphics card |
| **Strata** | Fast on supported GPUs; can run large models by keeping part of them in system memory. | NVIDIA RTX 20 series or newer, the AMD cards listed below, Apple silicon | Strata's own installer from its GitHub releases |
| **Basalt** | High speed on the newest NVIDIA cards. | NVIDIA Blackwell (RTX 50 series, compute capability 12.x) with driver 580 or newer, on Linux (glibc 2.38 or newer) or Windows | Basalt's releases on GitHub |
| **vLLM** | Advanced users and servers. | Linux with an NVIDIA GPU, compute capability 7.5 or newer | `uv` (a Python installer) sets up Python and vLLM |
| **LM Studio** | A desktop app with its own model browser. | Linux, Windows, macOS | Not installed by purr: get it from its website and turn on its local server |

"Compute capability" is NVIDIA's version number for a card generation: 7.5 means RTX 20 series
or newer, 12.x means the Blackwell generation (RTX 50 series).

Strata supports these AMD cards: Radeon RX 7700, 7800 and 7900 (including XT, XTX and GRE),
RX 9060 and 9070 (including XT), AI PRO R9700 and Ryzen AI Max (Strix Halo). The RX 6800 and
6900 count as unsupported, because Strata marks them experimental.

### Expected speed

**tok/s** means tokens per second: the small pieces of text the model writes. One token is a
bit less than a word, so 60 tok/s is roughly 45 words per second. The setup wizard shows the
same figure next to each recommendation, with its source.

The table is for the 7-8B class models purr recommends (Qwen3 8B, Llama 3.1 8B) on llama.cpp
or Ollama (Ollama runs the same backend). "estimated" marks a figure derived from a measured
one; the rest are published benchmarks. The full table, with every source and date, ships in
`src/shared/benchmarks.json`.

| Your card | About tok/s (7-8B models) |
| --- | --- |
| RTX 3060 12 GB | 54-59 (estimated) |
| RTX 3070 8 GB | 67-74 (estimated) |
| RTX 3080 10 GB | 98-108 (estimated) |
| RTX 3090 24 GB | 113-125 (estimated) |
| RTX 4060 8 GB | 42-46 (estimated) |
| RTX 4070 12 GB | 70-77 (estimated) |
| RTX 4090 24 GB | 119-131 (measured) |
| RTX 5070 12 GB | 90-99 (estimated) |
| RTX 5080 16 GB | 129-142 (estimated) |
| RTX 5090 32 GB | 210-231 (estimated) |
| RX 7900 XTX 24 GB | 119-147 (estimated) |

On an Apple silicon Mac (llama.cpp Metal): M1 10-11, M1 Pro 25-28, M1 Max 38-47, M2 15-17,
M2 Pro 27-30, M2 Max 43-51, M3 15-16, M3 Pro 21-24, M3 Max 40-51, M4 17-19, M4 Pro 35-39,
M4 Max 49-64 (all estimated). On a computer without a graphics card (dual-channel DDR5):
8-14 (estimated).

These are short-context figures: very long conversations run slower, and the bigger the
model, the slower it runs. The [Models](models.md) page lists the figures for purr's larger
packs.

## Ports

A **port** is the number after the colon in an address. Each engine listens on one port. Two
programs cannot use the same port at the same time.

| Engine | Port when purr starts it | Usual port when you run it yourself |
| --- | --- | --- |
| Ollama | 11434 | 11434 |
| LM Studio | (purr does not start it) | 1234 |
| llama.cpp | the first free port from 8090 up | 8080 |
| Strata | 8080 | 8080 |
| Basalt | the first free port from 8090 up | 8091 |
| vLLM | the first free port from 8090 up | 8000 |

- Engines purr starts listen on `127.0.0.1` only, so other computers on your network cannot
  reach them.
- purr looks for running servers on 11434, 1234 and 8080 every time it checks for models. A
  server on 8080 counts as Strata only when it says so itself; otherwise purr lists it as an
  "OpenAI-compatible" server.
- purr never stops a program it did not start. If a port it needs is taken, it tells you and
  leaves the other program alone (see
  [Troubleshooting](troubleshooting.md#port-already-in-use)).

## What purr does for each engine

### Ollama

- **Install**: downloads the official release for your system into purr's engines folder.
  On Linux with an AMD graphics card it picks the ROCm build.
- **On macOS** purr cannot install Ollama. The install step shows **Open ollama.com** and waits:
  install the Ollama app from [ollama.com](https://ollama.com) and open it once. purr checks every
  few seconds and moves on by itself as soon as it finds Ollama (**Retry** checks again too).
- **Start**: runs `ollama serve` on `127.0.0.1:11434`. If an Ollama server already answers
  there (for example the Ollama app), purr uses it as it is.
- **Models**: purr downloads ("pulls") Ollama models through the running Ollama server, into
  Ollama's own model store. A model purr pulled can be removed with the trash icon on its row in
  **Settings > AI** (purr asks Ollama to delete it); a model you pulled yourself stays, use `ollama rm <name>` for that.
- An Ollama installed outside purr is used as it is; purr never updates or removes it.

### llama.cpp

- **Install**: downloads the newest official build that matches your graphics card: CUDA for
  NVIDIA (with the matching CUDA runtime), ROCm for AMD on supported systems, Vulkan for other
  GPUs, or the CPU build when there is no GPU.
- **Models**: single `.gguf` files. purr downloads them from Hugging Face into the models folder.
- **Start**: llama.cpp needs a model to start, so its **On/Off** switch stays grey ("Get a model
  for it first") until it has one. Click **Use** on a downloaded model in its card. purr runs `llama-server` on a
  free local port with a private access key it creates.

- **Tuned start**: when the model fits in the graphics card (or in an Apple silicon Mac's
  memory), purr puts all of it there (`-ngl all`) and turns flash attention on (`-fa on`); the
  context (`-c`) comes from the memory left after the model. The CPU threads are left to
  llama.cpp unless you set them in the engine's **Settings**. See [Tuned launch settings](#tuned-launch-settings).

### Strata

- **Install**: runs Strata's own installer as your user (no administrator rights).
- **Models**: Strata models come as "packs" (for example "Inkling-2-Mini SQ-10"). Clicking
  **Download** on a Strata model makes Strata download it and start serving it in one go. The
  row shows Strata's own progress: the engine download in percent, then the model files as
  "5.8 GB / 11.1 GB".
- **On a Mac** Strata needs Apple silicon (M1 or newer), as its installer says.
- **Start**: Strata serves on `127.0.0.1:8080`.
- Some packs need a lot of system memory next to the graphics card: they keep part of the model
  in RAM. The wizard only recommends a pack when both your GPU and your RAM are big enough.

- **Tuned start**: Strata's own settings stand. Inkling-2-Mini and Hy4-Flash keep the drafter
  their documentation names (DFlash 2, DFly2). For Qwen3.8-Flash-Next on a 32 GB card purr adds
  MTP 5 (`--set spec=5`); elsewhere Strata keeps its default depth.

### Basalt

- **Install**: downloads Basalt from its GitHub releases. Only offered on supported hardware.
- **Models**: Basalt packs from Hugging Face, downloaded into the models folder.
- **Start**: like llama.cpp, start it with **Use** on a downloaded model. purr writes Basalt's config,
  creates a private access key and waits until the model is loaded.
- If you run Basalt yourself, it needs an API key; the **Basalt** kind under **Other server** in
  [Add a provider](connections.md#add-a-connection) asks for it.

- **Tuned start**: the KV cache format Basalt's documentation gives for the model (`int8` for
  Qwen4-35B-A3B and Qwen3.8-27B, `fp16` otherwise; Gemma 4 accepts only `fp16` or `fp8`) and a
  context from the memory left after the model.

### Tuned launch settings

When purr starts an engine, it chooses the settings from your hardware (graphics card and its
memory, RAM, platform) and the model. The wizard shows them in one line before you install, and
the engine's **Settings** page in **Settings > AI** shows the same line.

- **Simple** lists the main settings (context length, MTP, port) and **More settings** the rest,
  with the engine's own name for each. **Edit as text** shows the whole command purr starts the
  engine with; it is checked before it is saved. Change a value and click **Save and restart**
  (**Save** while the engine is off): purr remembers it for that engine and model. **Reset to
  purr's values** goes back to the automatic values.
- **Optimize** on the engine's card: **Auto-tune for my hardware** restarts the engine with
  settings picked for your machine and shows the speed before and after; the findings below have
  **Apply**, or for an engine purr does not manage the exact setting with a copy button.
- **Ollama**: purr sets the context, turns flash attention on and stores the conversation memory
  in 8 bits (`q8_0`) when there is a graphics card. These are server settings, so they apply when
  purr starts `ollama serve`, not to an Ollama that was already running.
- **vLLM** is never tuned: it runs the repository you give it.
- If a tuned start fails (for example the card runs out of memory), purr tries once more with
  the plain settings and says so in the step's row and in the Ready window.
- The values are kept in `tuning.json` in the engines folder, not in your settings file.

### vLLM

- **Install**: purr downloads `uv`, which sets up a private Python and installs vLLM from PyPI
  (the Python package index). This download is large and can take a while.
- vLLM downloads the model weights itself the first time it serves a model.
- **Start**: vLLM serves a Hugging Face model you name. Once vLLM is installed, its card in
  **Settings > AI** shows a field: type the model as `owner/name` (for example
  `Qwen/Qwen3-8B`) and click **Start vLLM**. The grey **On/Off** switch on the vLLM card points
  to that field.

### LM Studio and other servers

purr does not install these. Start the server in the other app (in LM Studio: turn on the local
server), then purr finds it on its usual port, or you add its address in
**Settings > AI > + Add a cloud provider or another server**. See [Connections](connections.md).

## Engines in the AI settings

Open **Settings > AI**. Each engine installed on this computer has a card under **On this
computer**. A task in progress (install, download) shows as a card with its progress bar, the
live log under **Details** and **Cancel**. Tasks keep running when you close Settings.

### The engine card

| You see | Meaning |
| --- | --- |
| **On/Off** switch | Starts or stops the engine. It is grey when purr cannot do it; hover it for the reason (for example an engine started outside purr, which purr does not stop). |
| **Optimize** | Auto-tune and findings; see [Tuned launch settings](#tuned-launch-settings) |
| **Settings** | The engine's launch settings (**Simple**, **Edit as text**), **Start ... when purr opens** (with the engine's name), **Keep running after purr quits** and **Advanced** |
| **Log** | The engine's output |
| **system** | Found on your computer: installed outside purr, or (Strata) by purr with Strata's own installer into its standard folder. Hover it to see which. |

Under it, the models of that engine that are on disk. **In use** marks the one the chat uses
(**Selected** while the engine is off); **Use** switches to another (the row shows a loading bar
while it loads). The trash icon deletes a model from disk: it asks first, naming the model and
its size, and a running model's engine is stopped (Ollama: the model is unloaded) before the
delete. It is offered only for what purr put there: a file purr downloaded, an Ollama model purr
pulled. Strata keeps its packs in its own folder and has no delete command, so remove those with
Strata.

**+ Get more models for** (the engine's name) opens **Change model**: one list with the models
on this computer, the ones purr can download for your engines, your AI servers and cloud models.
**Looking for a specific model?** searches purr's list, the Strata model list and Hugging Face
(GGUF files); each result says if it fits your computer, and fitting results have
**Download**.

### Starting an engine

While purr starts the engine it manages (when purr opens, or after **Use**), a banner above the
chat says "Starting Strata...", then "Loading Inkling-2-Mini SQ-10 into memory... 40%". You can
type meanwhile: the message is sent when the model is ready. Then a green line says
"Inkling-2-Mini SQ-10 is ready on Strata. Ask anything." If the engine is off, the chat shows a
card ("Strata is off") with **Start Strata** and **Or use a model that is ready now**. The
message box shows the model and its state (ready, loading N% or off).

### Add an engine

**+ Add an engine on this computer** opens **Add an engine**. The first line names your hardware.
**Recommended for your PC** (or Mac) is purr's pick, with **Install**. **Other options** lists
the other engines and models with **Fits your PC**, **Installed** (Connect), **Too large** or
**Not for this PC**.
**Use an existing install...** lets you choose the engine program you already have; purr runs its
version check before it uses it.

The install shows **Step N of 3** with the progress, the time left, a live log under **Details**
and **Cancel**. It ends with, for example, "Ready: Inkling-2-Mini SQ-10 on Strata" and **Done**.

### Update or remove an engine

In the engine's **Settings** page, **Advanced** has **Update** (installed by purr: fetch the
newest version), **Remove** (installed by purr: delete purr's copy, after asking) and **Use an
existing install...**. An engine installed outside purr is used as it is; purr never updates or
removes it.

### Models folder and downloads

In **Settings > AI > Advanced**, under **Models folder and downloads**:

- **Models folder**: where model files are saved. **Choose...** picks another folder. purr only
  uses a folder you picked in its folder picker; otherwise it keeps the default and says so.
- **Hugging Face token**: optional. Some models on Hugging Face are "gated" (you accept their
  terms on the website first); a token from your Hugging Face account lets purr download them.
  After you save it, the field shows **Token set** with **Replace** and **Remove**.
- **Download a model by name**: pick **Ollama tag** or **Hugging Face file**:
  - **Ollama tag**: type a name from the Ollama library, for example `qwen3:4b`, and click
    **Download**. Ollama must be running.
  - **Hugging Face file**: type the repository (`owner/name`) and the file inside it (for
    example `Qwen2.5-3B-Instruct-Q4_K_M.gguf`), then **Download**. The file lands in the models
    folder and can be started with llama.cpp.

**Keep running after purr quits** is in each engine's **Settings** page: off by default, so purr
stops the engines it started when you quit. It applies to every engine purr starts. Turn it on if
other apps use the same engine.

## Where engines and models are stored

All inside purr's data folder (see [FAQ](faq.md#where-does-purr-keep-my-data)):

- `engines/<engine>/<version>/`: the engines purr installed.
- `engines/logs/`: the output of the engines purr started (`ollama.log`, `llamacpp.log`,
  `basalt.log`, `vllm.log`).
- `models/`: downloaded GGUF and Basalt model files, unless you chose another models folder.

Ollama models stay in Ollama's own store. Strata keeps its packs in its own folders.
