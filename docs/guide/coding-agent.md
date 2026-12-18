# The coding agent

purr is more than a chat: it is an **agent**. When a task needs it, the model uses tools: it
lists and reads files, searches code, edits files, runs commands, makes a plan and checks its
own work. You see every step, you decide what it may do without asking, and you can undo what
it changed.

![The coding agent in a project: the run with its steps and Files changed, the editor and the Explorer](../assets/screenshots/coding-agent.png)

## The work folder

The agent works inside one folder, the **work folder**. It cannot touch files outside it.

- Choose it by clicking the folder path in the title bar (or "Choose a work folder"), or with
  **Choose folder** in the Explorer.
- Sessions in a project always use the project folder.
- A session **without** a work folder can still chat, read attached files, check the computer
  state, search the web and use memory and skills, but it has no file tools and no shell, unless
  you turn on **Computer access** (below).

## Projects

A project is a folder you work in often, for example a website or a folder of reports.

1. Click **New project** in the sidebar and pick the folder.
2. The project appears in the sidebar with its sessions under it. **New session in
   <project>** (or the **+** on the project) starts a session that works in that folder.
3. Optional: put instructions for the agent in `.purr/instructions.md` inside the project
   folder ("We use TypeScript and two-space indents", "Answer in German"). purr adds them to
   every run in that project.

purr keeps its own working files for a project in the `.purr/` folder of that project (undo
copies, project skills). The agent itself cannot read or change that folder.

## Permissions: Ask, Auto-accept edits, Bypass

The shield button in the message box (and **Settings > Agent > Permission mode**) sets what the
agent may do without asking you. The choice applies to every session until you change it.

| Mode | File edits, writes, moves, renames | Commands (shell, background processes) | MCP tools |
| --- | --- | --- | --- |
| **Ask** (default) | Asks you first | Asks you first | Asks you first (except read-only tools of a trusted server) |
| **Auto-accept edits** | Runs without asking | Asks you first | Asks you first (same exception) |
| **Bypass** | Runs without asking | Runs without asking | Runs without asking |

Reading files, searching, planning, web research and memory never ask.

When the agent wants to do something that needs your OK, the run pauses and shows **Approval
needed** with the tool name and a preview of what it will do (the file and the change, or the
exact command). Click **Approve** or **Reject**.

**Bypass** is shown in a warning colour. Use it only for folders where a mistake does not hurt,
for example a copy of a project under version control. Even in Bypass every file change is still
recorded, so **Undo changes** works.

## Computer access and protected folders

**Settings > Agent > Computer access** (on by default): when on, a session **without** a work
folder gets file tools and a shell that start in your home folder. It lets you ask things like
"find the large files in my Downloads folder"; turn it off if you do not want that.

**Protected folders** are refused by built-in file tools and cannot be used as a work folder,
in any mode, Bypass included. These are always protected: `~/.ssh`, `~/.gnupg`, your browser profiles, your
keyrings and purr's own data folder. Add your own under **Settings > Agent > Protected folders**
(click **+ Add folder**, type an absolute path, for example `/home/user/Secrets`, and click
**Add**).

Commands and MCP servers run with their own permissions. A command approved in Ask mode, or
run in Bypass, can access files outside the work folder and protected folders. Choosing a
working folder does not restrict a program's OS access. Review commands before approving them.

## Following a run

A task shows as a **run card** in the chat:

- the plan as a row of steps with a check mark and a time for each;
- the activity: one row per tool call ("Read 3, edited 3"); click to expand;
- the speed and the tokens used;
- the final answer;
- **Stop** at any time ends the run.

A run stops by itself after the maximum number of steps (**Settings > Agent > Advanced > Max agent
steps**, 40 by default).

## Files changed and Undo

When a run changed files, its card ends with **Files changed**: every file with the lines added
and removed (`+26 -0 new`, `+2 -0`).

- Click a file to open its **diff** (the change, line by line) in the editor.
- The arrow icon opens the file itself.
- **Undo changes** puts every file back as it was before the run: edited files get their old
  content, moved files go back, new files are moved to `.purr/undo/` (never deleted). A file you
  changed yourself after the run is skipped, not overwritten. A message tells you how many files
  were restored.

![A file's diff opened from Files changed](../assets/screenshots/coding-agent-diff.png)

What Undo does **not** cover:

- **shell commands**: if a command changed something (installed a package, deleted a file),
  Undo cannot reverse it, and its message says "Shell commands are not reverted.";
- the effects of **MCP tools** (the card says "MCP tools ran: undo does not cover their
  effects.");

The agent does not edit a file larger than 5 MB at all, because it could not keep an undo copy.
purr keeps the undo data of the last 20 runs per work folder.

## The Explorer

The right panel (toggle it with the panel button in the title bar) shows the **Explorer**: the
work folder as a tree.

- Click a file to open it in the editor.
- Files that changed (in a run, or since the last git commit) are coloured and marked, for
  example **A** added and **M** modified; a dot on a folder means something inside it changed.
- Right-click a file and choose **Add to context** to attach it to the session.
- The **...** menu on the folder row: **Change folder**, **Close folder**, **Reveal in file
  manager**. The round arrow refreshes the tree.

## The editor

Files open in tabs next to the chat. Drag the line between them to resize; the expand button
gives the editor the whole area.

- **Ctrl+S** (**Cmd+S**) saves, **Ctrl+F** (**Cmd+F**) finds in the file, **Alt+Z** turns line
  wrapping on or off.
- After you save, **Undo this save** can take it back.
- If the agent changes a file you are editing, a bar says "The file changed on disk." with
  **Reload** and **Keep mine**.
- Closing a tab with unsaved changes asks **Keep editing** or **Discard**.
- The **Add to context** button attaches the open file to the session.
- Build output and minified files show "Generated file - edit the source in src/ instead".
- A file keeps its line endings: a Windows-style (CRLF) file is saved as CRLF again.
- A PDF opens as the real document (the built-in PDF viewer, up to 50 MB). **Text** shows the
  text extracted from it, handy for copying; **Preview** goes back. A PDF the agent exported
  opens the same way from **Files changed**.
- Images open as a preview. Word (.docx) and Excel (.xlsx) files show their text, with **Open in
  the default app** to open them in the program your system uses for them.

## Processes

When the agent starts something that keeps running (for example a development web server), it
appears under **Processes** in the right panel with its output. **Open in browser** opens its
address in your browser, **Preview** shows it inside purr, and the **x** stops it.

## Source control (git)

When the work folder is a git repository and git is installed, the right panel shows the source
control panel:

- the branch, and how many commits you are ahead or behind;
- the changed files, with **+** to stage and **-** to unstage each one, or **Stage all** and
  **Unstage all**;
- a **Commit message** box and **Commit**;
- **Push** and **Pull**, which ask you to confirm first.

purr runs your own `git` with your own settings and credentials; it never stores passwords.
If git is not installed, the panel says **git not found**. On a Mac, git comes with Apple's
Command Line Tools: run `xcode-select --install` in Terminal, then press refresh. purr checks for
them first, so opening a folder never pops up the install dialog by itself.

## Tips for good results with local models

- Smaller local models do better with small, clear tasks: "Add a contact form to
  `contact.html`" works better than "Build me a website".
- Name the files you mean.
- Keep **Ask** on until you trust how a model behaves.
- Larger models (and cloud models) handle longer multi-step tasks better. See
  [Models](models.md).

## Stopping and checking long runs

Stop is available while the initial or manual context summary is being prepared. It cancels
that request and prevents a delayed agent start. During a foreground command, Stop ends
the command process tree before marking the run stopped. Processes explicitly launched
with `start_process` remain background processes.

Long runs progressively compact older observations into bounded notes and a short journal.
The original task and user steering remain protected; files can be read again after their
contents leave context. This keeps orchestration within the configured context estimate,
but model quality still determines whether the task succeeds.

Failed commands and checks appear as failures. A final warning identifies failed checks
or changes that were not verified; listing files alone does not count as verification.

Long runs use structured checkpoints that retain the task, decisions, pending work and
recorded checks. Original results are kept locally for recovery, while the model receives
a smaller view. The agent can recover an earlier result without repeating its command.

User corrections sent during a run are retained for the next run. Checkpoints and recent
results survive Stop or restarting the app; continuing starts a new run from that state,
without automatically replaying earlier commands. An unsuccessful summary keeps the last
valid checkpoint. If protected context cannot fit, purr reports the limit.
