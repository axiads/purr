# Memory, skills and MCP

Three ways to make purr more useful over time: it **remembers** facts about you, it learns
**skills** (written instructions for a kind of task), and it can use tools from **MCP servers**.

## Memory

purr can remember short facts ("I prefer answers in British English", "the invoices folder is
`~/Documents/Invoices`") and gives them to the model in later sessions.

How facts get in:

- **You ask for it**: write "remember" or "from now on" in a message. purr saves that message as
  a fact right away.
- **The agent decides**: during a run, the model can save or forget a fact with its memory
  tools.
- **Automatically**: when you leave a session with at least four new messages, purr asks the
  local model for one to three lasting facts from the conversation (at most once a minute). The
  **Remember things automatically** switch in **Settings > Memory** (on by default) turns this
  off; a "remember ..." you write yourself is still saved.

Facts are **Global** (every session) or belong to a **Project** (only sessions in that project).
A fact made inside a project belongs to that project.

**Settings > Memory** lists every fact with filters **All**, **Global** and **Project**. The
trash icon deletes a fact; purr asks first ("Delete this fact?" with **Delete** and **Keep**). Facts are stored in `memory.json` in
purr's data folder, on your computer only.

## Skills

A **skill** is a folder with a `SKILL.md` file: a name, a one-line description and instructions
in plain text (the open Agent Skills format). purr tells the model which skills exist; when a task
matches, the model opens the skill and follows it. Example: a skill "invoice-check" that says
how you want invoices checked and what the report should look like.

**Settings > Skills** lists your skills with an **On/Off** switch, **Open folder**, and for
global skills the trash icon, which asks "Delete its folder?" with **Remove** and **Keep**.
Invalid skills are listed with the reason.

**Add a skill** has three tabs:

- **From a link**: paste an `https://` link to a `SKILL.md`, a `.zip` or a GitHub folder, click
  **Fetch**, read the preview (the text and the list of files), then **Install** or **Cancel**.
  purr downloads only that link, when you click, with a limit of 50 files and 2 MB.
- **From a folder**: pick a skill folder on your computer.
- **Create one**: fill in **Name** (lowercase letters, numbers and hyphens), **When to use it**
  (one sentence) and **Instructions (Markdown)**, then **Create skill**.

Where skills live:

- global skills: the `skills` folder in purr's data folder;
- project skills: `.purr/skills/` inside the project. A project skill with the same name
  replaces the global one in that project.

A skill can contain scripts, but they never run by themselves: only through a shell command,
which asks for your approval in **Ask** and **Auto-accept edits** modes.

## MCP servers

**MCP** (Model Context Protocol) is an open standard for giving AI apps extra tools: a calendar,
a database, a browser, a company system. An MCP server is a small program that offers those
tools. purr can connect to servers you add.

### Add a server

In **Settings > MCP servers**, under **Add a server**:

1. **Name**: a short name (lowercase letters, numbers, hyphens).
2. **Command (runs on this computer) or address (http)**: the whole command line, for example
   `npx -y @modelcontextprotocol/server-filesystem ~/Notes`, or an address such as
   `https://mcp.example.com/mcp`. An address starting with `http://` or `https://` is used as an
   http server; anything else is a program purr starts, and the rest of the line after the
   program is its arguments.
3. **Environment or headers**, one `KEY=value` per line: environment variables for a program,
   or HTTP headers for an address (for example an access token). They are kept like API keys:
   never shown again after saving.
4. **I trust this server** (optional): trusted servers skip the approval for tools they mark as
   read-only.
5. Click **Add server**.

Each server then shows its state, **Tools (n)** (a checkbox per tool; at most 16 MCP tools in
total can be on at once), **Test**, **Edit** (the command or address, on or off, trust,
environment or headers, and the **Log**) and the trash icon, which asks "Delete this server?".

### What to know

- An MCP tool appears to the model as `mcp__<server>__<tool>`.
- In **Ask** and **Auto-accept edits** modes, every MCP tool call asks for your approval, except
  read-only tools of a trusted server. In **Bypass** nothing asks.
- **Undo changes** cannot reverse what an MCP tool did.
- Every MCP call is written to `mcp-audit.log` in purr's data folder (the tool name and which
  arguments were used, not their values).
- Servers you add may use the internet themselves; purr itself sends nothing new on their behalf.
  Only add servers you trust.
