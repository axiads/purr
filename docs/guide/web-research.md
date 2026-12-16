# Web research

A local model only knows what it learned before it was made. With web access on, the agent can
look things up: search the web, read a page, check Wikipedia, GitHub or Stack Overflow.

## Turn it on or off

**Settings > Agent > Allow web access (fetch_url, web_search)**. It is **on** by default. When it
is off, the agent cannot open any web page or search, and nothing goes to the internet from these
tools.

The **Careful** preset in **Settings > Agent** turns web access off; **Recommended** and **Fast
and autonomous** turn it on.

## What the agent can use

| Tool | What it does | Where it connects |
| --- | --- | --- |
| `web_search` | Searches the web and gets up to 5 results (title, address, short text) | DuckDuckGo Lite, or your own search server (below) |
| `fetch_url` | Reads one web page as clean text | Only the address the model asked for |
| `wikipedia_lookup` | Reads a Wikipedia article, in your system language when possible | `wikipedia.org` |
| `github_search` | Searches GitHub repositories, code and issues | `api.github.com` |
| `stackoverflow_search` | Searches Stack Overflow questions and answers | `api.stackexchange.com` |

The tools only run when the model decides it needs them for your request. They never ask for
approval, because they only read. Every call has a limit: at most 15 seconds, and at most 8 KB of
text goes back to the model. Cookies and passwords are never sent.

The searches a run made are listed under the run, so you can see what was looked up.

## Your own search server

**Settings > Agent > search endpoint**: leave it empty to use DuckDuckGo, or enter the address of
your own [SearXNG](https://docs.searxng.org/) server, for example `http://localhost:8888/search`.
Then searches go only to your server.

## GitHub token (optional)

**Settings > Agent > GitHub token (optional)**. Without a token, GitHub allows 10 searches per
minute and code search stays off. A personal access token from your GitHub account raises the
limit and turns on code search. purr sends the token only to `api.github.com`. After you save it,
purr shows that a token is set and never shows the token again; **Remove** deletes it.

## Tips

- Say when you want fresh information: "search the web for the latest version of ...".
- Give the address when you have it: "read https://example.com/page and summarize it".
- Smaller local models sometimes skip the search and answer from memory. Ask again and say
  "search first".
