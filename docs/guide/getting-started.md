# Getting started

This page takes you from download to your first answer. It takes about ten minutes plus the
time to download a model (one to several gigabytes).

## 1. What you need

- A 64-bit computer with Linux (x86_64), Windows 10 or 11 (x64), or macOS (Apple silicon or
  Intel).
- For a **local model**: free disk space for the model (from about 1.5 GB for a small model to
  60 GB and more for the largest ones) and enough memory to hold it. A graphics card (GPU)
  with its own memory makes answers much faster, but a small model also runs on the processor
  (CPU) alone. [Models](models.md) explains how much memory each size needs.
- For a **cloud model**: an internet connection and an API key from the provider (a password
  for programs, created on the provider's website).

## 2. Install purr

Download the file for your system from the
[Releases page](https://github.com/axiads/purr/releases).

### Linux

| Your system | Pick |
| --- | --- |
| Ubuntu, Linux Mint, Pop!_OS, Zorin OS, elementary OS, Debian | the `.deb` file |
| Fedora, RHEL, Rocky, Alma, openSUSE, Arch, Manjaro | the `.AppImage` or the `.tar.gz` |

- **deb**: open a terminal in your Downloads folder and run
  `sudo apt install ./purr_<version>_amd64.deb`. purr then appears in your applications menu.
- **AppImage**: make the file executable (`chmod +x purr-*.AppImage`, or right-click >
  Properties > allow executing) and double-click it. On Ubuntu 22.04 and newer, AppImages need
  FUSE 2 first: `sudo apt install libfuse2`.
- **tar.gz**: extract it anywhere and run `./purr` inside the folder.

On Ubuntu 24.04 and newer, the AppImage and the tar.gz can stop at start with a "sandbox"
error. Install the `.deb` instead (see [Troubleshooting](troubleshooting.md#ubuntu-the-appimage-stops-with-a-sandbox-error)).

### Windows

- **Installer** (`purr-<version>-win-x64-setup.exe`): double-click it. This is the version that
  can update itself.
- **Portable zip** (`purr-<version>-win-x64.zip`): extract it and run `purr.exe`.

If Windows shows "Windows protected your PC", click **More info**, then **Run anyway**. This
appears for apps that are not code-signed; see
[Troubleshooting](troubleshooting.md#windows-windows-protected-your-pc).

### macOS

- Open the `.dmg` (`-mac-arm64` for Apple silicon, `-mac-x64` for Intel Macs) and drag purr to
  **Applications**.

If macOS says "purr cannot be opened" or "purr is damaged", right-click purr in Applications and
choose **Open**; see [Troubleshooting](troubleshooting.md#macos-purr-cannot-be-opened-or-is-damaged).

## 3. The first start

When purr starts, it looks for a model server already running on your computer, on the usual
addresses: `localhost:11434` (Ollama), `localhost:1234` (LM Studio) and `localhost:8080`
(llama.cpp and similar servers). This check stays on your computer.

- **Found one?** purr lists its models and you can start chatting right away. Skip to
  [step 5](#5-send-your-first-message).
- **Nothing found?** The **Get started** window opens (unless you pressed **Skip** in it
  before). Go on with step 4.

## 4. The setup wizard

The setup wizard installs an engine (the program that runs a model), downloads a model and
starts both, without administrator rights. Everything goes into purr's own folders.

### Step one: Get started

purr first shows **Checking this machine...** for a few seconds, then three blocks:

1. **Your hardware**: one line such as "NVIDIA GeForce RTX 3090 - 24 GB VRAM - 64 GB RAM", and
   under it the platform, CPU, cores and free disk space.
2. **recommended for your PC**: one large card with the engine's logo and name, the
   **Recommended** badge, the model, its download size, the memory it needs (for example
   "needs 12 GB VRAM and 32 GB RAM") and one line on why, such as "Strata is the fastest engine
   for RTX 30 cards". It is selected.
3. **other options**: the other engines and models that fit (badge **Fits your GPU**, **Fits
   your memory** or **Fits**, with the size and a line such as "Fits in 12 GiB VRAM with 6.1 GiB
   to spare"), the closest model that does not fit (badge **Too large**, dimmed, with the
   reason), then **I already have a server** and **Use a cloud API**. Click an option that fits
   to choose it instead of the recommended card.

On an RTX 30 series card the recommendation is Strata with a Qwen model sized to the card; on an
RTX 50 series card it is Basalt first and Strata second. Other cards, Apple silicon and computers
without a graphics card get the engine order described in [Engines](engines.md#which-engine-should-i-use).
The wizard also shows an expected speed under the recommendation and under each option that
fits ("about X-Y tok/s on your GPU (about N-M words per second)"); point at the small (i) to see
where the figure comes from and whether it was measured or estimated. It comes from the same
sourced table as the [Engines](engines.md) page, and when that table has no figure for your
card, engine and model, the wizard shows none rather than a guess. For the 7-8B models purr
recommends: RTX 3060 about 54-59, RTX 3090 about 113-125, RTX 4090 about 119-131, RTX 5090
about 210-231, Apple M4 Pro about 35-39, no graphics card about 8-14 tok/s. Most of these are
estimates derived from measured benchmarks; the Engines page carries the full table and says
which figures are measured.
After the engine starts, purr sends one short warm-up request and the Ready screen shows the
speed it measured next to the estimate, for example "Measured on your PC: 61 tok/s (estimate:
about 58-64 tok/s)". The measured figure is your real speed for that model; when the table had
no estimate, only the measured figure is shown.

Under the cards one line says how purr will start the engine for the selected card, for example
"Tuned for RTX 5090, 32 GB: full GPU, 8k context, flash attention". **Advanced** opens the
settings behind it; see [Engines](engines.md#tuned-launch-settings).

The buttons at the bottom:

- **Install**: installs what the selected card needs. This is the normal choice.
- **Skip**: closes the wizard and does not open it again on the next start. You can still open
  it later (see [Open the wizard again](#open-the-wizard-again)).

In the **other options** list:

- **I already have a server**: closes the wizard and opens **Settings > AI**, where you add the
  address of a server you run yourself (see [Connections](connections.md)).
- **Use a cloud API**: closes the wizard and opens **Add a provider** in **Settings > AI**, for
  a cloud provider and its key (see [Connections](connections.md)).

If no card fits your computer, the wizard says so. Install an engine yourself from
**Settings > AI** ([Engines](engines.md#engines-in-the-ai-settings)) or connect a cloud API.

### Step two: Installing

purr works through a short list of steps. Each step has a row with a state (**queued**,
**download**, **verify**, **extract**, **install**, **start**, **done**), a progress bar, the
amount downloaded, the speed and the time left. **Log** under a row shows what the engine prints.

A typical list:

1. **Install** the engine (skipped when it is already installed).
2. **Download** the model.
3. **Start** the engine with that model.

With Ollama the order is install, start, then download, because Ollama downloads models through
its own running server.

Every row says what it is doing in plain words ("Downloading the engine", "Downloading the model
files", "Loading the model into memory", "Connecting purr") and how long it has been running.
When the engine prints sizes, the bar and the label follow them (for example "5.8 GB / 11.1 GB");
when it prints nothing measurable, the bar moves softly so you can see the step is alive. A
finished step shows a full bar.

You can press **Cancel** at any time. If a step fails, its row shows **error** with the reason
and a **Retry** button. A model download that stopped half way continues from where it was.
Every downloaded engine and model file is checked against its published SHA-256 checksum (a
fingerprint of the file) before it is used.

### Step three: Ready

When every step is done, purr checks that the engine answers, connects to it and selects the
model. The window says, for example, "Ready: Inkling-2-Mini SQ-10 on Strata". After the start purr
sends one short request and shows the measured **Speed** (tokens per second); if the engine did
not answer it, the line is left out. Click **Start chatting**. If purr cannot reach the engine, the window says why and offers **Retry**, **Choose
another model** and **Show log**.

The engine now runs in the background on your computer. When you quit purr, purr stops the
engines it started, unless you turn on **Keep running after purr quits** in the engine's
**Settings** page (**Settings > AI**). The next time you open purr, it starts that engine again
by itself (the model pill shows "Starting..." and "Loading model...", and a banner above the
chat shows the progress, see [Starting an engine](engines.md#starting-an-engine)); the wizard
does not come back.

### The server controls

Click the model pill at the bottom of the left sidebar: the top of the list shows the local
server purr started, its state (**Running**, **Starting...**, **Loading model...**,
**Stopped**, **Failed**) and the model it serves, with **Start**, **Stop**, **Restart** and
**Show log** (the engine's last lines, with **Copy log**). When a start fails, it says why in plain
words (for example the port is used by another program, the model does not fit in the graphics
memory, the model file is missing) and what to do, with **Retry** and **Open setup**.

### Open the wizard again

- In an empty chat with no model connected, click **Set up a local model**.
- Click the model pill at the bottom of the left sidebar: when no model is connected it offers
  **Set up a local model** and **Connect a cloud API**.
- For full control (several engines, several models), use **Settings > AI**; see
  [Engines](engines.md#engines-in-the-ai-settings).

## Local or cloud?

| | Local model | Cloud API |
| --- | --- | --- |
| Privacy | Your messages and files stay on your computer | Your messages go to the provider |
| Cost | Free after the download | The provider bills your account per use |
| Needs | Disk space and memory; a GPU helps a lot | An account and an API key, internet |
| Quality | Depends on the model size your computer can hold | Large, strong models |
| Offline | Works offline | Needs internet |

You can add a cloud connection next to a local one and switch in the model picker. To add a
cloud API: click **Connect a cloud API** (or **Settings > AI > + Add a cloud provider or another
server**), pick the provider, paste your key and click **Save and use**. Details in
[Connections](connections.md#cloud-apis).

## 5. Send your first message

1. Check the model pill at the bottom left of the window: it shows the selected model and a
   green dot when the model answers. Click it to pick another model.
2. Type in the box at the bottom ("Write a request...") and press **Enter**. **Shift+Enter**
   starts a new line. On a fresh install, the link **Try an example prompt** fills in a first
   question for you.
3. The answer appears as it is written. The first answer of a local model can take a little
   longer: the engine loads the model into memory first.

Next steps:

- Give purr a file to read: [Chat and documents](chat-and-documents.md).
- Let it work in a folder or a code project: [Coding agent](coding-agent.md).
- Make it faster or smarter on your hardware: [Models](models.md).
