# Canvas, charts and files

Models do not only write text. purr shows web pages, pictures, documents and code the model
makes as **artifacts**, draws **charts** from data, and the agent can **export** files in common
formats.

## Artifacts and the canvas

An **artifact** is a piece of work you will probably keep: a full web page, an SVG picture, a
long document or a program. purr asks the model to put such things in an artifact, even when you
did not ask, while short answers stay in the chat.

![A web page the model wrote, previewed live in the canvas next to the chat](../assets/screenshots/canvas.png)

In the chat, an artifact shows as a card with its name, kind and version, and buttons such as
**Preview** / **Code**, **Copy**, **Download** and **Open in canvas** (an SVG picture has
**Download SVG** and **Download PNG**).

**Open in canvas** opens it in the right panel:

- **Preview** shows the page or picture; **Code** shows the source.
- **Copy**, **Download** and **Save to folder** (saves into the work folder, or asks where).
- The arrows **<** and **>** switch between versions. Ask the model to change the artifact
  ("make the header blue") and it writes a new version with the same name: v1, v2 and so on. purr
  keeps up to 20 versions.
- The expand button makes the canvas wide; **Esc** or the button again brings it back. **x**
  closes it.
- **Artifacts** in the right panel lists every artifact of the session; **Canvas** opens the
  canvas view.

Web page previews run in a closed box: scripts on the page can run, but the page cannot load
anything from the internet or reach your files. One artifact version can be up to 512 KB.

## Charts

Ask for a chart ("show the monthly totals as a bar chart") or give data that reads better as a
picture. purr draws the chart itself from the numbers in the answer, nothing is sent anywhere.

![A bar chart drawn by purr from the data in the answer](../assets/screenshots/chart.png)

- Chart types: bar, line, area, pie, donut, scatter and stacked bar.
- Each chart has **Download SVG** and **Download PNG**.
- If the model invents example numbers, it is told to say so in the title or next to the chart.
- A chart with data that does not make sense is shown as plain text instead.

## Tables, code and pictures in answers

- **Tables** appear as tables. When the agent extracts a table from a document, its card offers
  **Export CSV**, **Export PDF** and **Save to folder**.
- **Code blocks** have a **Copy** button and a **Download** button, with syntax highlighting.
- **SVG pictures** in an answer are shown as pictures, after purr removes anything unsafe
  (scripts, links to outside files). Anything unsafe makes purr show the code instead.
- **Math** written as `$$...$$` is shown as a formula.

## Export formats

In a session with a work folder, ask the agent to save results as a file ("export this table as
an Excel file", "save the summary as a Word document"). The agent writes the file into the work
folder.

| Format | Extension |
| --- | --- |
| PDF | `.pdf` |
| Word | `.docx` |
| Excel | `.xlsx` |
| CSV (spreadsheet text) | `.csv` |
| Markdown | `.md` |
| Plain text | `.txt` |
| Web page | `.html` |
| JSON | `.json` |

Writing a file counts as a file edit, so in **Ask** mode purr asks you first; see
[Permissions](coding-agent.md#permissions-ask-auto-accept-edits-bypass). An export never
overwrites an existing file: if the name is taken, the agent asks you for another name.
