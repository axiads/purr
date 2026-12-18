# Chat and documents

![A chat answer with a comparison table and highlighted code](../assets/screenshots/chat.png)

## The window

- **Left sidebar**: your sessions (conversations), grouped by project. **New session** starts an
  empty one (**Ctrl+N**, or **Cmd+N** on a Mac). The **x** on a session deletes it.
- **Bottom of the sidebar**: the **model pill** (the selected model and a dot: green when it
  answers, red when it does not), the **reasoning level** (brain icon) and the **telemetry**
  button (speed and memory of the local engine).
- **Middle**: the chat, with the message box at the bottom.
- **Title bar**: the session title (double-click to rename it), the work folder, the theme
  toggle (dark or light), and the button that shows or hides the right panel.

![The same answer in the light theme](../assets/screenshots/chat-light.png)

## Sending messages

- Type in the box and press **Enter**. **Shift+Enter** starts a new line.
- The answer appears as the model writes it. **Stop** ends it early.
- Under each answer, a short line shows the speed (tokens per second), the number of tokens and
  how long the first word took.
- purr reads answers as rich text: headings, lists, tables, code with highlighting and a **Copy**
  button, math, pictures (SVG) and charts. See [Canvas and files](canvas-and-files.md).

## Choosing a model

Click the model pill at the bottom left. The list shows every model of every connection that
answers. purr remembers your choice. You can also type `/model <name>` in the message box.

## Thinking (reasoning)

Some models can "think" before they answer: they reason step by step, which helps with harder
questions but takes longer. The brain button at the bottom of the sidebar sets the level:

| Level | Meaning |
| --- | --- |
| **Auto** | Server default (or the default you set for this model) |
| **Off** | No reasoning output |
| **Low** | Short reasoning |
| **Medium** | Balanced reasoning |
| **High** | Deep reasoning |

The thinking appears in a folded **Thinking** block above the answer; click it to read it. It is
never sent back to the model. For a model that cannot think, the control is greyed out ("This
model does not support thinking"). You can also type `/think high` (or `off`, `low`, `medium`,
`auto`).

## Commands

Type `/` at the start of the message box to see them:

| Command | What it does |
| --- | --- |
| `/compact` | Summarize the older messages of this conversation |
| `/clear` | Start a new empty session in this project |
| `/model <name>` | Select a model by name |
| `/think <off, low, medium, high or auto>` | Set the reasoning level |

## The context meter

The small ring next to the send button shows how much of the model's context window (what it
can look at at once) the conversation uses. Click it to see the numbers: **Used**, **Context
window**, where that number comes from (**Window source**) and when purr starts compacting
(**Compacts at**).

When a conversation gets long:

- **Compact now** (in the ring's panel) or `/compact` asks the model to summarize the older
  messages. The last four messages always stay as they are.
- Past half of the window, purr does this by itself.
- A marker "Conversation compacted · N messages summarized" appears in the chat. **Clear
  summary** puts the full history back.

## Attaching documents

Click the paperclip (**Attach files**) and pick one or more files. Each file shows as a chip
above the message box; click a chip to preview the file, click its **x** to remove it.

purr reads these formats itself, on your computer, without sending them anywhere:

| Format | What purr reads |
| --- | --- |
| PDF | The text of each page |
| Word (`.docx`) | The text |
| Excel (`.xlsx`) | The worksheets, as tables |
| CSV | The rows and columns |
| Text, Markdown, JSON (`.txt`, `.md`, `.json`) | The text |

- PDF, Word and Excel files can be up to 10 MB.
- A scanned PDF (pictures of pages) has no text layer, and purr does not do text recognition
  (OCR). The model is told the file is scanned and says so instead of guessing.
- When a document is too long for the context window, purr gives the model the parts that fit
  and says what was left out.

Then just ask: "Summarize this report in five points", "Make a table of the amounts in this
invoice", "Compare these two contracts".

## Images

Paste an image into the message box or drop it there (PNG, JPEG, WebP or GIF, up to five per
message). Only models that can see images ("vision" models) receive them. With another model
the image chip says "this model cannot see images" and the picture is not sent.

## Results you can keep

When the agent extracts tables, its card offers **Export CSV**, **Export PDF** and **Save to
folder**. To create a file in another format (Word, Excel, HTML and more), ask for it in a session
with a work folder; see [Canvas and files](canvas-and-files.md#export-formats).

## Memory in chat

Write "remember" or "from now on" in a message and purr saves that message as a fact it will
remember in later sessions ("don't remember" or "do you remember" do not count). See [Memory, skills and MCP](memory-skills-mcp.md).

## Sessions and projects

- Every conversation is a **session**. Sessions are saved automatically.
- A **project** is a folder on your computer. Sessions in a project work in that folder and
  appear under its name in the sidebar; the others are under **General**. See
  [Coding agent](coding-agent.md#projects).

## Long conversations

A long conversation opens with its latest 40 messages. Scroll toward the top to load earlier
messages, or click **Show earlier messages**. Earlier messages appear in batches while your
reading position stays in place. All messages remain saved; this changes only what is displayed.
A conversation summary stays accessible above the loaded messages, and moves to its original
position as earlier history loads. To search older text with a browser-style page search,
load those earlier batches first.
