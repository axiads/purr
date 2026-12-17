# Models

A **model** is the file that holds what the AI has learned. Bigger models usually give better
answers but need more memory and are slower. This page helps you pick one that fits your
computer.

## The words you will see

| Word | What it means |
| --- | --- |
| **Parameters** (`7B`, `8B`, `27B`) | The size of the model, in billions of numbers it learned. `7B` = 7 billion. More is usually smarter and slower. |
| **VRAM** | The memory on your graphics card. A model that fits completely in VRAM runs fast. |
| **RAM** | Your computer's main memory. Models also run from RAM on the CPU, only more slowly. |
| **Unified memory** | On Apple silicon Macs, the CPU and GPU share one memory. |
| **Quantization** (`Q4_K_M`, `F8`, `NVFP4`) | A way to store the model with fewer bits per number, so it takes less space. `Q4` is about 4 bits per number: roughly a quarter of the original size with a small loss in quality. |
| **GGUF** | A common file format for quantized models, used by llama.cpp and Ollama. |
| **Context window** | How much text the model can look at at once: your messages, its answers and attached files. Measured in tokens. |
| **Token** | A piece of a word. In English, one token is about four characters. |
| **KV cache** | Memory the engine uses for the context window. A longer context window uses more of it. |

## How much memory does a model need?

A rule of thumb for 4-bit quantized models: the file size, plus about 1 GB for the context
window and the engine. The models in purr's catalog, with the memory purr budgets for each:

| Model | Engine | Download size | Memory purr budgets |
| --- | --- | --- | --- |
| Llama 3.2 1B | Ollama | 1.2 GiB | 2.2 GiB |
| Qwen3 4B | Ollama | 2.3 GiB | 3.3 GiB |
| Gemma 3 4B | Ollama | 3.1 GiB | 4.1 GiB |
| Qwen2.5 7B | Ollama | 4.4 GiB | 5.4 GiB |
| Llama 3.1 8B | Ollama | 4.6 GiB | 5.6 GiB |
| Qwen3 8B | Ollama | 4.9 GiB | 5.9 GiB |
| Qwen2.5 3B Instruct Q4_K_M | llama.cpp | 1.8 GiB | 2.8 GiB |
| Llama 3.2 3B Instruct Q4_K_M | llama.cpp | 1.9 GiB | 2.9 GiB |
| Gemma 3 4B IT Q4_K_M | llama.cpp | 2.3 GiB | 3.3 GiB |
| Qwen3 4B Instruct 2507 Q4_K_M | llama.cpp | 2.3 GiB | 3.3 GiB |
| Llama 3.1 8B Instruct Q4_K_M | llama.cpp | 4.6 GiB | 5.6 GiB |
| Inkling-2-Mini SQ-10 | Strata | 9.8 GiB | 12 GiB VRAM and 16 GiB RAM |
| Inkling-2-Mini SQ-15 | Strata | 13.4 GiB | 16 GiB VRAM and 24 GiB RAM |
| Inkling-2-Mini SQ-20 | Strata | 18.0 GiB | 24 GiB VRAM and 32 GiB RAM |
| Qwen3.6-35B-A3B UD-Q4_K_XL | Strata | 21.3 GiB | 12 GiB VRAM and 32 GiB RAM |
| Tencent Hy4-Flash SQ-64 | Strata | 57.8 GiB | 8 GiB VRAM and 64 GiB RAM |
| Tencent Hy4-Flash SQ-96 | Strata | 83.4 GiB | 96 GiB VRAM and 96 GiB RAM |
| Tencent Hy4-Flash SQ-128 | Strata | 105.8 GiB | 122 GiB VRAM and 128 GiB RAM |
| Gemma 4 12B IT F8 | Basalt | 13.4 GiB | 15.4 GiB |
| Gemma 4 26B A4B IT NVFP4 F8 | Basalt | 17.2 GiB | 19.7 GiB |
| Qwen3.8 27B QUASAR NVFP4 | Basalt | 19.7 GiB | 22.7 GiB |
| Gemma 4 31B IT NVFP4 F8 | Basalt | 24.3 GiB | 28.0 GiB |
| Qwen4 35B A3B NVFP4 | Basalt | 32.0 GiB | 36.8 GiB |

1 GiB is about 1.07 GB. Strata packs list two numbers because they keep part of the model in
system memory (RAM) next to the graphics card. Strata runs Qwen3.6-35B-A3B on NVIDIA and AMD
cards only, so purr does not offer it on a Mac.

### Expected speed

The figures below are for purr's larger packs, on the cards where a published benchmark or a
documented measurement exists ("estimated" marks a derived figure). The 7-8B models and the
full card table are on the [Engines](engines.md) page.

| Pack | Card | About tok/s |
| --- | --- | --- |
| Qwen3.6-35B-A3B (Strata) | RTX 3060 12 GB | 58-64 (measured, Strata) |
| Qwen3.6-35B-A3B (Strata) | Radeon AI PRO R9700 32 GB | 118-184 (measured; 118 plain, 184 with drafting) |
| Qwen3.8 27B QUASAR NVFP4 (Basalt) | RTX 5090 32 GB | 90-262 (measured; 90 plain, 262 with drafting) |
| Qwen4 35B A3B NVFP4 (Basalt) | RTX 5090 32 GB | 313-445 (measured) |
| Gemma 4 26B A4B IT NVFP4 F8 (Basalt) | RTX 5060 Ti 16 GB | 128-218 (measured) |
| Gemma 4 26B A4B IT NVFP4 F8 (Basalt) | RTX 5090 32 GB | 380-705 (measured) |

Strata has no published Qwen3.6 figure on other cards (an RTX 3090 included), so the wizard
shows no speed for that pack there; for comparison only, llama.cpp runs the same model on an
RTX 3090 at about 167-173 tok/s (measured), and on the cards where both were measured Strata
was the faster of the two. The Inkling-2-Mini, Hy4-Flash, Gemma 4 12B and Gemma 4 31B packs
have no published speed figures, so purr shows no estimate for them. Basalt runs on NVIDIA RTX 50 cards only, which is why its figures name
those cards.

## How the setup wizard picks a model

purr works out a **memory budget** for your computer:

- **With a graphics card** (NVIDIA, or AMD on Linux): the memory of your largest card.
- **On an Apple silicon Mac**: 70% of the unified memory.
- **Otherwise** (no graphics card found, or a card purr cannot measure): 60% of your RAM.

Then, for each engine your computer supports, it takes the catalog model that fits in that
budget: with a graphics card, the one made for the most graphics memory that still fits (so a
12 GB card gets a model made for 12 GB, not a larger download that keeps most of itself in RAM);
otherwise the largest that fits. A Strata model also needs the RAM shown in the table above. On
an NVIDIA RTX 30 or RTX 50 series card, Strata and Basalt pick a Qwen model whenever one fits:
for example Qwen3.6-35B-A3B on Strata for an RTX 3060 or 3090 with 32 GB of RAM, and Qwen3.8 27B
QUASAR on Basalt for an RTX 5090. purr shows up to three engines; the line under each says how
much memory is left to spare.

purr reads graphics memory with `nvidia-smi` (NVIDIA, Linux and Windows) and `rocm-smi` (AMD,
Linux). On Windows it cannot read the memory of AMD or Intel cards, and on Intel Macs it does not
read the graphics memory; in those cases it uses the RAM budget.

## Choosing a size by hand

A simple guide, for the memory you have free for the model:

| Free memory (VRAM, or RAM without a GPU) | Try |
| --- | --- |
| 4 GB or less | a 1B to 3B model |
| 6 to 8 GB | a 4B to 8B model at Q4 |
| 12 GB | an 8B model with a larger context window, or a model made for 12 GB cards |
| 16 to 24 GB | a 12B to 27B model |
| 32 GB and more | 30B class models |

Leave some room: the context window, your desktop and other apps use memory too. If answers are
very slow or the engine stops with an out-of-memory error, pick the next smaller model (see
[Troubleshooting](troubleshooting.md#out-of-memory)).

## The context window in purr

- purr uses the context window the server reports for the model. When the server does not say,
  purr assumes 8192 tokens.
- For **Ollama**, purr asks for the window you set for the model; without one it uses the
  model's maximum, capped at 32768 tokens.
- You can set your own value per model: **Settings > AI > Advanced**, click the connection to
  list its models, **Edit** on the model, field **context window** (512 to 1048576). A bigger window lets the model
  see more but uses more memory and can be slower. It cannot go beyond what the model supports.
- The ring next to the send button shows how full the window is; see
  [Chat and documents](chat-and-documents.md#the-context-meter).

- When purr **starts the engine itself**, it picks the window from the memory left after the
  model's weights (graphics memory, or RAM without a graphics card), capped at the model's
  window: up to 8192 for the llama.cpp and Basalt models of the catalog, up to 32768 for Ollama.
  For Ollama, when memory is the limit, purr saves that value as the model's **context window**
  (shown as set in **Settings > AI > Advanced**); a value you set yourself there is never replaced. You can
  change it before starting, see [Engines](engines.md#tuned-launch-settings).

## Models that see images

Some models can read pictures ("vision" models). When the selected model cannot, an attached
image shows "this model cannot see images" and is not sent. See
[Chat and documents](chat-and-documents.md#images).

## Getting more models

- **From purr's list**: **+ Get more models** on an engine's card in **Settings > AI** (or
  **Change model**) lists what purr can download for your engines. **Looking for a specific
  model?** also searches the Strata model list and Hugging Face (GGUF files).
- **Ollama**: **Settings > AI > Advanced**, under **Models folder and downloads**, choose
  **Ollama tag** and type a name from the Ollama library (for example `qwen3:8b`).
- **llama.cpp**: in the same place choose **Hugging Face file**, type the repository and the
  `.gguf` file name. Then click **Use** on its row in the llama.cpp card.
- **LM Studio and other servers**: download models in that app; purr lists what the server
  offers.
