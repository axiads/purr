# Connections

A **connection** tells purr where a model lives: a server on your computer, a server on your
network, or a cloud service. You manage them in **Settings > AI**.

![The Add connection window: local servers on top, cloud services below](../assets/screenshots/connections.png)

## Servers purr finds by itself

Every time purr checks for models, it asks three local addresses:

| Address | Usually |
| --- | --- |
| `http://localhost:11434` | Ollama |
| `http://localhost:1234` | LM Studio |
| `http://localhost:8080` | llama.cpp, Strata or another OpenAI-compatible server |

An address only counts when it answers like a model server, so an unrelated program on one of
these ports is ignored. Servers found this way need no setup. Engines that purr starts itself
(from the setup wizard or **Settings > AI**) are added as connections automatically, named for
example **purr Ollama** or **purr llama.cpp**.

## Add a connection

1. Open **Settings > AI** and click **+ Add a cloud provider or another server** (or click
   **Connect a cloud API** in an empty chat or in the model picker). The **Add a provider** page
   opens.
2. Pick a tile: **OpenAI**, **Claude**, **DeepSeek**, **OpenRouter** or **Other server**.
   **Other server** then asks **What does it run?**; a kind that says **Running on this
   computer** was already found:
   - **Ollama** (`http://localhost:11434`)
   - **LM Studio** (`http://localhost:1234`)
   - **llama.cpp** (`http://localhost:8080`)
   - **vLLM** (`http://localhost:8000`)
   - **Strata** (`http://127.0.0.1:8080`)
   - **Basalt** (`http://127.0.0.1:8091`, asks for an API key)
   - **Other (OpenAI-compatible)** (you type the address)
3. Fill in the fields:
   - **Address**: already filled with the usual address; change it if your server uses another
     port or runs on another computer (for example `http://192.0.2.10:11434`). A `/v1` at the end
     is removed for you.
   - **API key**: only shown when the server needs one (cloud services, Basalt, or a server that
     answered "key rejected"). The eye button shows or hides what you typed.
   - **Name**: how the connection appears in lists. Filled in for you.

   A cloud key is checked as soon as you paste it, for example **Key works · 12 models
   available · recommended: ...**.
4. Click **Save** (for a cloud key the button is **Save and use** with the recommended model,
   which it also selects). purr tests the connection first ("Testing..."):
   - If it works, the connection is saved and the page closes.
   - If not, the reason appears under the fields and the button becomes **Save anyway**. Fix the
     field and the button goes back to **Save**.

The small **Test** link runs the same check without saving. Its answers, in plain words:

| Answer | What to do |
| --- | --- |
| **Connected - 3 models: ...** | All good |
| **Connected - no models listed** | The server runs but has no model. Download or load one in that engine. |
| **Nothing answers at this address** | The server is not running, or the address or port is wrong |
| **This is not an AI server** | Something answers, but not a model server. Check the port. |
| **Key rejected** | The API key is wrong, expired or for another service |

## Cloud APIs

purr supports four cloud providers out of the box: **OpenAI**, **Claude** (Anthropic),
**DeepSeek** and **OpenRouter**. For each one you only need an API key:

1. Create a key on the provider's website (in your account, usually under "API keys"). Most
   providers need a payment method or credit on the account.
2. In purr: **Settings > AI > + Add a cloud provider or another server**, pick the provider's
   tile, paste the key and click **Save and use**. purr selects the recommended model.
3. To use another of its models, pick it in the model picker (bottom left) or in **Change
   model**.

purr sends your conversation to that provider only when you use one of its models, with that
connection's key. If something goes wrong, purr says it in plain words, for example **Key
rejected**, **No credit left on this account**, **Rate limited, try again in 20 s**, **Model not
found** or **OpenAI is unavailable or overloaded, try again**.

## The connection list

**Settings > AI** lists your cloud keys and the servers on other computers under **Cloud and
other computers**, each with its state and **Edit**; servers on this computer appear under **On
this computer**. To remove a connection, click **Edit**, then **Remove connection**: purr asks
first, with **Delete** and **Keep**.

**Settings > AI > Advanced** shows every connection as a card:

- its name and live state: **Online** with its models, or **Offline - reason** with **Retry**;
- **Test**, and for a connection you added **Edit** and **Delete**. Delete asks you to confirm
  first.

**+ Add connection** there adds one too. Click a connection to list its models; **Edit** on a
model opens its own options (context window, answer length, thinking, sampling); see
[Settings](settings.md#per-model-options).

## API keys: where they live

- Keys are kept by purr's background process in its data file, `purr-data.json`, in purr's data
  folder (see [FAQ](faq.md#where-does-purr-keep-my-data)). They are encrypted using your system's
  credential storage. Unlock your keyring before saving keys; purr refuses unprotected storage.
  Older plain text keys are encrypted on the next successful save. See
  [privacy and security](privacy-and-security.md) for account access and backup limitations.
- After you save a key, purr never shows it again: the field says **Key set**, with **Replace**
  and **Remove**.
- A key is only sent to the address of its own connection. Keys never appear in logs, error
  messages or the activity of a run.
- Removing a connection removes its key.

## Using a server on another computer

You can run the engine on a stronger computer and use purr on your laptop:

1. Start the engine on the other computer so it listens on the network, not only on
   `127.0.0.1` (for Ollama, set `OLLAMA_HOST=0.0.0.0` before `ollama serve`; other engines have a
   similar `--host` option).
2. In purr: **+ Add a cloud provider or another server**, pick **Other server** and the
   engine's kind, and change the **Address** to that computer's address, for example `http://192.0.2.10:11434`.

For a remote connection, the telemetry panel (the pulse icon next to the model pill) shows what
the server reports instead of your own hardware.
