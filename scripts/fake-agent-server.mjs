// Fake OpenAI-compatible agent server (M3 verification) on 127.0.0.1:8080.
// Serves the model "agent-script-model" and emits scripted tool-call replies,
// one scenario per marker in the first user message:
//   agent-ok                     -> fenced list_files call, then an answer echoing the files
//   agent-native-r52             -> (row 52) a preamble + a native delta.tool_calls list_files,
//                                   then an answer echoing the files
//   agent-invalid                -> one invalid JSON call, then a valid one after the
//                                   corrective system message (jsonRepair retry)
//   agent-invalid2               -> invalid call AND invalid retry (fatal JSON exhaustion)
//   agent-repeat                 -> the very same list_files call forever (repetition guard)
//   agent-destructive            -> move_file a.txt -> renamed-a.txt (confirm round-trip)
//   agent-destructive-reject     -> same destructive call; the test rejects it
// Row 05 additions (V13/V14, V13 correction included): agent-shell-v13
//   (run_shell touch out.txt, then run_shell echo hello > out-literal.txt -
//   no shell, so ">" stays literal - then an answer embedding the last
//   observation), agent-shell-v13-reject (same but the test rejects it; the
//   reject marker is checked FIRST because it contains the approve marker),
//   and agent-edit-v14 (edit_file on notes.md: a non-unique oldText refused,
//   then a unique one applied).
// Row 06 additions (V15): agent-fetch-v15 (fetch_url on the tiny fixture
//   server - PURR_FETCH_FIXTURE_URL, row 39: an ephemeral port, then an answer embedding the observation so
//   the run card shows the cleaned text), agent-fetch-v15-disabled (same call;
//   with Settings.fetchUrls off the observation is the disabled refusal - the
//   disabled marker is checked FIRST because it contains the other one).
// Row 11 additions (V23): agent-search-v23 (one web_search call - the loop
//   sends it to the configured searchEndpoint, the fake search server on
//   127.0.0.1:18081 - then an answer embedding the observation so the next
//   request carries the fake titles), agent-search-v23-disabled (same call;
//   with Settings.fetchUrls off the observation is the disabled refusal - the
//   disabled marker is checked FIRST because it contains the other one).
//   No runtime scenario calls web_search with an empty endpoint: that would
//   reach DuckDuckGo, and the tests never touch the real network (§5.3.6).
// Row 63 additions (V63): agent-wiki-v63 (one wikipedia_lookup call against
//   fake-webapis-server through the test-env base overrides, then an answer
//   embedding the observation), agent-wiki-v63-disabled (same call; with
//   Settings.fetchUrls off the observation is the disabled refusal - the
//   disabled marker is checked FIRST because it contains the other one),
//   agent-gh-v63 (one github_search call) and agent-so-v63 (one
//   stackoverflow_search call). No scenario reaches the real Wikipedia,
//   GitHub or Stack Exchange.
//   agent-stop                   -> a slow-streaming answer, long enough to stop mid-step
//   agent-kpi                    -> extract_table on sample.csv, then write_report, then an
//                                   answer (M4: real kpi/table/artifact events); streams
//                                   slower so the step durations render as > 0.0s
// Row 03 additions (V5-V7): agent-remember (one remember_fact call, then an
//   answer), agent-forget (remember, forget by id, remember, forget by orFact
//   text, answer), and the background-extraction branch: any request whose
//   system message is the extraction prompt answers a [[MEMUI:<marker>]]-
//   keyed fixture (empty array without a marker) and counts at GET
//   /extract-count, so verify-runtime can observe the triggers.
// Row 88 addition (V-memory-3): agent-search-vmem3 (one search_sessions call,
//   then an answer echoing the observation, so the check reads from the run
//   card which earlier session the search found).
// Row 08 additions (§2.5 items 3-4): the scenario marker comes from the
//   CURRENT prompt (the last user message that does not start with
//   `OBSERVATION from`) and the turns count as the assistant messages AFTER
//   it, so a run with history keeps every earlier scenario working; every
//   request of the server life is recorded (GET /request-log, cleared by GET
//   /reset-log) so V17 can read the first one. New scenario agent-v18: five
//   read_document calls on the v18 fixture files, then the answer (V18).
// Row 25 addition (V40): agent-skill-v40 (one scripted use_skill call on the
//   fixture skill, then an answer echoing the skill body from the observation).
// Row 26 addition (V41): agent-mcp-v41 (one scripted MCP tool call on the
//   'fix' stdio server seeded into Settings - scripts/fake-mcp-modern.mjs;
//   untrusted, so the loop confirms first - then an answer echoing the MCP
//   result; the argument value doubles as the audit secret).
// Turn detection: number of assistant messages after the current prompt; the corrective retry is
// detected by the trailing system message from jsonRepair.
// Row 02 addition (V4): every chat request is recorded best-effort to
// /tmp/purr-verify-files/last-agent-request.json and served at GET /last-request,
// so verify-runtime can assert what the agent loop actually sent (the project
// instructions block). The recording never changes a scripted reply.
// Usage: node scripts/fake-agent-server.mjs   (listens on an ephemeral
// 127.0.0.1 port, row 39; FAKE_AGENT_PORT overrides it for manual runs)
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';

const MODEL = 'agent-script-model';
const CORRECTIVE_MARKER = 'not a single valid JSON object';
// row 29 (V24c): the run-notes summary call carries SUMMARY_PROMPT as its
// system message; the .mjs fake cannot import the .ts module, so the branch is
// keyed off the prompt's first line. It answers a fixed plain-text summary (the
// request is already recorded in requestLog, so the check can read it).
// the summary prompt became a coding checkpoint with fixed sections
// (src/shared/summary.ts SUMMARY_PROMPT); cleanSummary refuses an answer
// without them, so the fixed answer carries them around the marker text
/** the turn counters of the long scripted runs (scriptedTurn below) */
const scriptedTurns = new Map();
const SUMMARY_PROMPT_MARKER = 'Write a coding checkpoint of the transcript below.';
const FIXED_SUMMARY = ['## GOAL', '- V24-SUMMARY-TEXT the goal, the decisions and the learned facts are kept as bullets.', '## COMPLETED', '- none', '## PENDING', '- none', '## CURRENT_STATE', '- summarized', '## NEXT_STEP', '- continue', '## FILES', '- none', '## CHECKS', '- none', '## DECISIONS', '- none'].join('\n');
// row 39: the harness passes a per-run file (PURR_AGENT_REQUEST_FILE) so two
// concurrent runs never clobber each other's recording; the legacy /tmp path
// stays the default for manual runs.
const LAST_REQUEST_FILE = process.env.PURR_AGENT_REQUEST_FILE || '/tmp/purr-verify-files/last-agent-request.json';
// row 39: the scripted fetch_url target is the harness's fake fetch server,
// which listens on an ephemeral port; PURR_FETCH_FIXTURE_URL carries the
// actual URL. The legacy default keeps a manual run working.
const FETCH_FIXTURE_URL = process.env.PURR_FETCH_FIXTURE_URL || 'http://127.0.0.1:18080/page';
// row 03: how many background extractions this server answered (GET /extract-count)
let extractCount = 0;
// row 08 (§2.5 item 3): every chat request is recorded (capped), so
// verify-runtime can read the FIRST request of a run (V17/V18); GET
// /reset-log clears it before a run. The last-request recording (V4) stays
// exactly as before.
const requestLog = [];
const REQUEST_LOG_MAX = 200;

function fileNameList(text) {
  const found = new Set();
  for (const m of String(text).matchAll(/([A-Za-z0-9._-]+\.(?:txt|md|csv|json|pdf|docx|xlsx|png|jpg))/g)) found.add(m[1]);
  return [...found];
}

function decide(messages) {
  const msgs = messages || [];
  // row 08 (§2.5 item 3): the scenario marker comes from the CURRENT prompt:
  // the last user message that does not start with `OBSERVATION from`; the
  // turns count the assistant messages AFTER it, so a run with history keeps
  // every earlier scenario working (the earlier turns sit before the prompt).
  // Row 48 (R56): a steer note ('User note while the task runs...') is the
  // loop's injection, not a new prompt: it never carries the scenario marker
  // and must not become the current prompt (the turn count stays at the real
  // prompt, so the scripted turns keep their place).
  const isScenarioPrompt = (m) => m.role === 'user'
    && !String(m.content ?? '').startsWith('OBSERVATION from')
    && !String(m.content ?? '').startsWith('User note while the task runs')
    // the continuity note after replayed earlier tool results (loop.ts)
    && !String(m.content ?? '').startsWith('[Continuation request]');
  let promptIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (isScenarioPrompt(msgs[i])) { promptIdx = i; break; }
  }
  // the protected prompt carries, after the request itself, the session's
  // earlier requests (verbatim) and the previous run's checkpoint: the
  // scenario marker is read from the current request only, or an earlier
  // scenario of the same session would answer
  const ownRequest = (text) => {
    let out = text;
    for (const cut of ['\n\nEarlier user requests and corrections', '\n\nPrevious work checkpoint', '\n\nEarlier checkpoint (']) {
      const at = out.indexOf(cut);
      if (at >= 0) out = out.slice(0, at);
    }
    return out;
  };
  let prompt = promptIdx >= 0 ? ownRequest(String(msgs[promptIdx].content ?? '')) : '';
  // row 09 (V20): the loop's VERIFY FIRST nudge is itself a user message that
  // does not start with `OBSERVATION from`, so after a nudge it becomes the
  // "current prompt". When it does, the scenario marker is looked for in the
  // earlier user messages of the same run; the turn count below stays as it is
  // (the nudge must not reset the scripted turns).
  if (prompt.startsWith('VERIFY FIRST:')) {
    for (let i = promptIdx - 1; i >= 0; i--) {
      if (isScenarioPrompt(msgs[i])) {
        // promptIdx moves back WITH the prompt: the turns keep counting from
        // the original prompt, so the scripted turns do not restart at the
        // nudge (they would answer write_report again)
        promptIdx = i;
        prompt = ownRequest(String(msgs[i].content ?? ''));
        break;
      }
    }
  }
  // replayed earlier tool calls sit before the continuation note: the turns
  // of THIS run are the ones after it
  const contIdx = msgs.findIndex((m, i) => i > promptIdx && m.role === 'user' && String(m.content ?? '').startsWith('[Continuation request]'));
  const assistantTurns = msgs.slice((contIdx >= 0 ? contIdx : promptIdx) + 1).filter((m) => m.role === 'assistant').length;
  // Long scripted runs: the run checkpoint folds older call/result pairs away,
  // so assistantTurns shrinks after a compaction. These scenarios count their
  // own turns, reset on the run's first request (no assistant turn yet).
  const scriptedTurn = (key) => {
    if (assistantTurns === 0) scriptedTurns.set(key, 0);
    const turn = scriptedTurns.get(key) ?? assistantTurns;
    scriptedTurns.set(key, turn + 1);
    return turn;
  };
  const last = msgs[msgs.length - 1];
  const corrective = last?.role === 'system' && String(last.content ?? '').includes(CORRECTIVE_MARKER);
  const lastObservation = [...msgs].reverse().find((m) => m.role === 'user' && String(m.content ?? '').startsWith('OBSERVATION'));

  // row 03: the background extraction (src/main/domains/agent-runtime/internal/memoryExtract.ts) sends the
  // extraction prompt as the system message; the marker in the conversation
  // keys the fixture, no marker answers an empty array
  const sysText = msgs.filter((m) => m.role === 'system').map((m) => String(m.content ?? '')).join('\n');
  if (sysText.includes('Reply with a JSON array and nothing else')) {
    extractCount += 1;
    const marker = (prompt.match(/\[\[MEMUI:([A-Za-z0-9]+)\]\]/) ?? [])[1];
    if (!marker) return '```json\n[]\n```';
    // row 88: grounded add-only. A marker that is a conversation line
    // reference (U1, A2) answers with a fact pointing at that line, so the
    // grounding check can tell a valid from (U1) from an invalid one (A1).
    if (/^[UA]\d+$/.test(marker)) {
      const fact = { target: 'notes', fact: `grounded fact for ${marker}`, from: marker };
      return '```json\n' + JSON.stringify([fact]) + '\n```';
    }
    // the labelled markers (V5-V7): two facts, both grounded in the first user
    // line (U1) so they survive regardless of how many user lines there are
    const facts = [
      { target: 'notes', fact: `auto fact for ${marker}`, from: 'U1' },
      { target: 'notes', fact: `second auto fact for ${marker}`, from: 'U1' },
    ];
    return '```json\n' + JSON.stringify(facts) + '\n```';
  }

  // row 29 (V24c): the run-notes summary call carries SUMMARY_PROMPT as its
  // system message; answer it with a fixed plain-text summary (not a tool call
  // or a JSON answer) so the check can observe the notes block in the next run.
  if (sysText.includes(SUMMARY_PROMPT_MARKER)) {
    return FIXED_SUMMARY;
  }

  if (prompt.includes('agent-remember')) {
    // row 03 V5: one remember_fact call, then the answer
    if (assistantTurns === 0) return '```json\n{"tool": "remember_fact", "args": {"fact": "the user prefers terse answers", "scope": "global", "target": "user"}}\n```';
    return JSON.stringify({ answer: 'Done. I remembered your preference.' });
  }
  if (prompt.includes('agent-forget')) {
    // row 03 V6: remember, forget by id (taken from the observation), remember
    // again, forget by orFact text, then the answer
    if (assistantTurns === 0) return '{"tool": "remember_fact", "args": {"fact": "the user works on Tuesdays", "target": "user"}}';
    if (assistantTurns === 1) {
      const m = String(lastObservation?.content ?? '').match(/mem-[0-9a-f]{8}/);
      return JSON.stringify({ tool: 'forget_fact', args: { id: m ? m[0] : 'mem-00000000' } });
    }
    if (assistantTurns === 2) return '{"tool": "remember_fact", "args": {"fact": "the user likes dark mode", "target": "user"}}';
    if (assistantTurns === 3) return JSON.stringify({ tool: 'forget_fact', args: { orFact: 'The user likes dark mode' } });
    return JSON.stringify({ answer: 'Done. I forgot both facts.' });
  }
  if (prompt.includes('agent-search-vmem3')) {
    // row 88 V-memory-3: one search_sessions call, then an answer echoing the
    // observation so the check can see which earlier session the search found
    if (assistantTurns === 0) return '{"tool": "search_sessions", "args": {"query": "laser"}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: 'Done. Observation: ' + obs.slice(0, 400) });
  }

  if (prompt.includes('agent-native-r52')) {
    // row 52 follow-up: the first turn comes as a preamble plus a NATIVE tool
    // call in delta.tool_calls (Basalt's shape, see the NATIVECALL branch);
    // the loop must run it, then this answer echoes the listing
    if (assistantTurns === 0) return 'NATIVECALL';
    const names = lastObservation ? fileNameList(lastObservation.content) : [];
    return JSON.stringify({ answer: `Native call ran. I listed the work folder: ${names.join(', ') || 'nothing'}.` });
  }
  if (prompt.includes('agent-ok')) {
    if (assistantTurns === 0) return '```json\n{"tool": "list_files", "args": {}}\n```';
    const names = lastObservation ? fileNameList(lastObservation.content) : [];
    return JSON.stringify({ answer: `Done. I listed the work folder: ${names.join(', ') || 'nothing'}.` });
  }
  if (prompt.includes('agent-invalid2')) {
    // invalid even after the corrective retry: the loop must end fatal
    return corrective ? 'oops {"tool": "list_files", "args":' : 'Sure thing! {"tool": "list_files", "args":';
  }
  if (prompt.includes('agent-invalid')) {
    if (corrective) return '{"tool": "list_files", "args": {}}';
    if (assistantTurns === 0) return 'Sure thing! {"tool": "list_files", "args":';
    const names = lastObservation ? fileNameList(lastObservation.content) : [];
    return JSON.stringify({ answer: `Recovered. The repair retry produced a valid call; files: ${names.join(', ') || 'nothing'}.` });
  }
  if (prompt.includes('agent-repeat')) {
    return '{"tool": "list_files", "args": {}}';
  }
  if (prompt.includes('agent-destructive-reject') || prompt.includes('agent-destructive')) {
    if (assistantTurns === 0) return '{"tool": "move_file", "args": {"from": "a.txt", "to": "renamed-a.txt"}}';
    const obs = String(lastObservation?.content ?? '');
    if (obs.includes('rejected')) return JSON.stringify({ answer: 'Understood. The action was rejected; nothing was moved.' });
    return JSON.stringify({ answer: 'Done. I moved a.txt to renamed-a.txt.' });
  }
  if (prompt.includes('agent-shell-v13-reject')) {
    // row 05 V13 reject: checked before agent-shell-v13 (substring!)
    if (assistantTurns === 0) return '{"tool": "run_shell", "args": {"command": "touch v13-reject.txt"}}';
    const obs = String(lastObservation?.content ?? '');
    if (obs.includes('rejected')) return JSON.stringify({ answer: 'Understood. The action was rejected; nothing was created.' });
    return JSON.stringify({ answer: 'Done. Observation: ' + obs });
  }
  if (prompt.includes('agent-shell-v13')) {
    // row 05 V13 (correction): touch creates the file; the echo payload must
    // stay literal (no shell), and the answer embeds the observation so the
    // test can assert the literal 'hello > out-literal.txt' in the run card
    if (assistantTurns === 0) return '{"tool": "run_shell", "args": {"command": "touch out.txt"}}';
    if (assistantTurns === 1) return '{"tool": "run_shell", "args": {"command": "echo hello > out-literal.txt"}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: `Done. The echo observation was: ${obs}` });
  }
  if (prompt.includes('agent-edit-v14')) {
    // row 05 V14: the non-unique edit is refused, the unique one applied
    if (assistantTurns === 0) return '{"tool": "edit_file", "args": {"path": "notes.md", "oldText": "dup", "newText": "DONE"}}';
    if (assistantTurns === 1) {
      const obs = String(lastObservation?.content ?? '');
      if (!obs.includes('not unique')) return JSON.stringify({ answer: 'ERROR: the non-unique edit was not refused: ' + obs.slice(0, 200) });
      return '{"tool": "edit_file", "args": {"path": "notes.md", "oldText": "unique-alpha marker", "newText": "UNIQUE-EDITED"}}';
    }
    return JSON.stringify({ answer: 'Done. The non-unique edit was refused and the unique one applied.' });
  }
  if (prompt.includes('agent-fetch-v15-disabled')) {
    // row 06 V15c: checked before agent-fetch-v15 (substring!); with
    // fetchUrls off the loop refuses the call and the answer embeds the
    // disabled observation
    if (assistantTurns === 0) return '{"tool": "fetch_url", "args": {"url": "' + FETCH_FIXTURE_URL + '"}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: 'Done. Observation: ' + obs });
  }
  if (prompt.includes('agent-fetch-v15')) {
    // row 06 V15a: one fetch_url call against the tiny fixture server, then
    // the answer embeds the observation so the run card shows the cleaned text
    if (assistantTurns === 0) return '{"tool": "fetch_url", "args": {"url": "' + FETCH_FIXTURE_URL + '"}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: 'Done. Observation: ' + obs });
  }
  if (prompt.includes('agent-search-v23-disabled')) {
    // row 11 V23b: checked before agent-search-v23 (substring!); with
    // fetchUrls off the loop refuses the call and the answer embeds the
    // disabled observation ('TOOL ERROR: web_search is disabled in Settings
    // (Allow web access)'), without touching the fake search server
    if (assistantTurns === 0) return '{"tool": "web_search", "args": {"query": "purr v23 disabled"}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: 'Done. Observation: ' + obs });
  }
  if (prompt.includes('agent-search-v23')) {
    // row 11 V23a: one web_search call against the configured endpoint (the
    // fake search server on 18081), then the answer embeds the observation
    // so the run card and the next request carry the fake titles
    if (assistantTurns === 0) return '{"tool": "web_search", "args": {"query": "purr v23 search"}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: 'Done. Observation: ' + obs });
  }
  if (prompt.includes('agent-wiki-v63-disabled')) {
    // row 63 V63b: checked before agent-wiki-v63 (substring!); with
    // fetchUrls off the loop refuses the call and the answer embeds the
    // disabled observation ('TOOL ERROR: wikipedia_lookup is disabled in
    // Settings (Allow web access)'), without touching the fake web APIs
    if (assistantTurns === 0) return '{"tool": "wikipedia_lookup", "args": {"query": "purr v63 disabled"}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: 'Done. Observation: ' + obs });
  }
  if (prompt.includes('agent-wiki-v63')) {
    // row 63 V63a: one wikipedia_lookup call (the test-env base override
    // points it at fake-webapis-server on an ephemeral port), then the
    // answer embeds the observation so the next request and the run card
    // carry the fake article
    if (assistantTurns === 0) return '{"tool": "wikipedia_lookup", "args": {"query": "purr v63 topic"}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: 'Done. Observation: ' + obs });
  }
  if (prompt.includes('agent-gh-v63')) {
    // row 63 V63c: one github_search call (repositories) against the fake,
    // then the answer embeds the observation
    if (assistantTurns === 0) return '{"tool": "github_search", "args": {"query": "purr v63 repos"}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: 'Done. Observation: ' + obs });
  }
  if (prompt.includes('agent-so-v63')) {
    // row 63 V63d: one stackoverflow_search call against the fake, then the
    // answer embeds the observation (results + cleaned excerpt)
    if (assistantTurns === 0) return '{"tool": "stackoverflow_search", "args": {"query": "purr v63 so"}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: 'Done. Observation: ' + obs });
  }
  if (prompt.includes('agent-stop')) {
    return 'SLOWSTREAM'; // handled specially: many deltas with long gaps
  }
  if (prompt.includes('agent-v18')) {
    // row 08 V18: five read_document calls on the v18 fixture files (about
    // 3000 chars each), one per turn, then the answer. The check reads the
    // sixth request: the fake server records every request now.
    // The run checkpoint folds older call/result pairs away, so the turn is
    // counted here (per run, reset with /reset-log), not from the messages.
    const files = ['v18-1.txt', 'v18-2.txt', 'v18-3.txt', 'v18-4.txt', 'v18-5.txt'];
    const turn = scriptedTurn('v18');
    if (turn < files.length) return JSON.stringify({ tool: 'read_document', args: { path: files[turn] } });
    return JSON.stringify({ answer: 'Done. I read all five v18 files; each one is filler of about 3000 characters.' });
  }
  if (prompt.includes('agent-plan-v19')) {
    // row 09 V19: the dynamic plan in the card. Turn 0: update_plan with
    // three steps (the card replaces the static plan); turn 1: a second
    // update_plan marking the first step done; the final answer streams
    // slowly (SLOWSTREAM) so the check can read the card mid-run, while the
    // run is still going, and then wait for the end.
    if (assistantTurns === 0) return JSON.stringify({ tool: 'update_plan', args: { steps: [
      { id: 'p1', label: 'Read the inputs', status: 'running' },
      { id: 'p2', label: 'Do the work', status: 'pending' },
      { id: 'p3', label: 'Report the result', status: 'pending' },
    ] } });
    if (assistantTurns === 1) return JSON.stringify({ tool: 'update_plan', args: { steps: [
      { id: 'p1', label: 'Read the inputs', status: 'done' },
      { id: 'p2', label: 'Do the work', status: 'running' },
      { id: 'p3', label: 'Report the result', status: 'pending' },
    ] } });
    return 'SLOWSTREAM';
  }
  if (prompt.includes('agent-verify-v20-read')) {
    // row 09 V20 negative control: a read-only run (read_document, then the
    // answer) never changes anything, so the loop never sends VERIFY FIRST.
    // Checked before agent-verify-v20 (substring!)
    if (assistantTurns === 0) return '{"tool": "read_document", "args": {"path": "v20-input.txt"}}';
    return JSON.stringify({ answer: 'Done. I read the input file; nothing was changed.' });
  }
  if (prompt.includes('agent-verify-v20')) {
    // row 09 V20: write_report, then the answer right away - the loop must
    // nudge once with VERIFY FIRST before accepting. After the nudge the
    // scripted read_document verifies the change (the fake server finds this
    // scenario through the marker fallback) and the final answer goes through.
    if (assistantTurns === 0) return JSON.stringify({ tool: 'write_report', args: { path: 'v20-report.md', content: '# v20 report\nwritten by the scripted run\n' } });
    if (assistantTurns === 1) return JSON.stringify({ answer: 'Done, the report is written.' });
    if (assistantTurns === 2) return '{"tool": "read_document", "args": {"path": "v20-report.md"}}';
    return JSON.stringify({ answer: 'Done. The check showed the report content; the run verified its own change.' });
  }
  if (prompt.includes('agent-undo-v21')) {
    // row 10 V21/V22: the three tracked mutations (edit_file, move_file,
    // write_report), then a read_document verification so the final answer
    // is accepted without a VERIFY FIRST nudge (plan 3.1), then the answer.
    // edit_file and move_file are destructive: the test approves both
    // confirms. The V22 session reuses this same scenario on its own work
    // folder; the marker is the same on purpose.
    if (assistantTurns === 0) return '{"tool": "edit_file", "args": {"path": "notes.md", "oldText": "V21-MARK", "newText": "V21-EDITED"}}';
    if (assistantTurns === 1) return '{"tool": "move_file", "args": {"from": "a.txt", "to": "moved-v21.txt"}}';
    if (assistantTurns === 2) return JSON.stringify({ tool: 'write_report', args: { path: 'v21-report.md', content: '# v21 report\ncreated by the undo test\n' } });
    if (assistantTurns === 3) return '{"tool": "read_document", "args": {"path": "moved-v21.txt"}}';
    return JSON.stringify({ answer: 'Done. I edited notes.md, moved a.txt to moved-v21.txt and wrote v21-report.md.' });
  }
  if (prompt.includes('agent-kpi')) {
    // M4: docs-mode run producing real kpi, table and artifact events
    if (assistantTurns === 0) return '{"tool": "extract_table", "args": {"path": "sample.csv"}}';
    if (assistantTurns === 1) {
      return JSON.stringify({ tool: 'write_report', args: { path: 'report.md', content: '# Sales report\n\nExtracted 2 rows from sample.csv. Total qty: 4.\n' } });
    }
    return JSON.stringify({ answer: 'Done. Extracted the table from sample.csv and wrote report.md.' });
  }
  if (prompt.includes('agent-skill-v40')) {
    // row 25 (V40): one scripted use_skill call, then an answer echoing the
    // observation so the check sees the skill body reach the model. The
    // marker does not collide with an earlier one (no existing scenario is
    // a substring of 'agent-skill-v40' and vice versa).
    if (assistantTurns === 0) return '{"tool": "use_skill", "args": {"name": "v40-demo"}}';
    const obs = String(lastObservation?.content ?? '');
    const echoed = (obs.match(/V40-SKILL-BODY[^\n]*/) ?? ['V40-SKILL-BODY (not seen)'])[0];
    return JSON.stringify({ answer: `Done. The skill says: ${echoed}` });
  }
  if (prompt.includes('agent-mcp-v41-badargs')) {
    // row 26 (V41-badargs, R11): the call carries text as a NUMBER, but the
    // echo tool's inputSchema says string: the structural check must refuse
    // it BEFORE the server is called (the observation is the validation
    // error, never 'echo: 123'). Checked BEFORE agent-mcp-v41 (substring!)
    if (assistantTurns === 0) return '{"tool": "mcp__fix__echo", "args": {"text": 123}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: 'Done. Observation: ' + obs });
  }
  if (prompt.includes('agent-mcp-v41-down')) {
    // row 26 (V41-down, R08): the 'fix' server runs in 'dies-after-list'
    // mode: the run lists the tools while the server lives, the server exits,
    // and the approved call finds it dead - the observation must be the exact
    // §6 'TOOL ERROR: MCP server <name> is not running'. Checked BEFORE
    // agent-mcp-v41 (substring!)
    if (assistantTurns === 0) return '{"tool": "mcp__fix__echo", "args": {"text": "down"}}';
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: 'Done. Observation: ' + obs });
  }
  if (prompt.includes('agent-mcp-v41')) {
    // row 26 (V41): one scripted MCP tool call. 'fix' is the stdio MCP server
    // seeded into Settings (scripts/fake-mcp-modern.mjs, spawned by the app
    // itself); the server is NOT trusted, so the loop must ask for
    // confirmation before the call - the test approves it and the answer
    // echoes the observation. The argument value doubles as the audit
    // secret: it must reach the model but NEVER the audit log. The marker
    // collides with no earlier scenario (no substring either way).
    if (assistantTurns === 0) return '{"tool": "mcp__fix__echo", "args": {"text": "v41-secret-value"}}';
    const obs = String(lastObservation?.content ?? '');
    // the result line is the one AFTER the observation header (the header
    // itself ends with the tool name 'mcp__fix__echo:', so match on the
    // newline before 'echo:')
    const echoed = (obs.match(/\necho:[^\n]*/) ?? ['\necho: (not seen)'])[0].replace(/^\n/, '');
    return JSON.stringify({ answer: `Done. The MCP server said: ${echoed}` });
  }
  if (prompt.includes('agent-mcp-v47')) {
    // row 28 (V47, extensions design §4.6/§7.2): one scripted MCP tool call
    // over the Streamable HTTP transport. 'httpfix' is the node:http fake
    // (scripts/fake-mcp-http.mjs, modern era) configured in Settings as an
    // http server on an ephemeral port; the server is NOT trusted, so the
    // loop must ask for confirmation before the call - the test approves
    // it and the answer echoes the observation. The argument value doubles
    // as the audit secret: it must reach the model but NEVER the audit log.
    // The marker collides with no earlier scenario (no substring either way).
    if (assistantTurns === 0) return '{"tool": "mcp__httpfix__echo", "args": {"text": "v47-secret-value"}}';
    const obs = String(lastObservation?.content ?? '');
    // the result line is the one AFTER the observation header (the header
    // itself ends with the tool name 'mcp__httpfix__echo:'), same shape as
    // the agent-mcp-v41 answer
    const echoed = (obs.match(/\necho:[^\n]*/) ?? ['\necho: (not seen)'])[0].replace(/^\n/, '');
    return JSON.stringify({ answer: `Done. The HTTP MCP server said: ${echoed}` });
  }
  if (prompt.includes('agent-code-v45')) {
    // row 40 (V45): the code-mode run. Turn 0 list_files depth 2; turn 1
    // checks the listing (src/layouts/Layout.astro listed, the symlink as
    // link@, node_modules never) and calls read_file; turn 2 checks the
    // numbered read and calls edit_file (destructive: the test approves the
    // confirm); turn 3 answers to draw the VERIFY FIRST nudge; turn 4
    // read_file verifies; turn 5 checks the new title and answers. Every
    // failure path answers with its tag so the check sees WHERE it broke.
    if (assistantTurns === 0) return '{"tool": "list_files", "args": {"depth": 2}}';
    if (assistantTurns === 1) {
      const obs = String(lastObservation?.content ?? '');
      if (!obs.includes('src/layouts/Layout.astro') || !obs.includes('link@') || obs.includes('node_modules') || !obs.includes('src/')) {
        return JSON.stringify({ answer: 'LISTING-FAIL: ' + obs.slice(0, 240) });
      }
      return '{"tool": "read_file", "args": {"path": "src/layouts/Layout.astro"}}';
    }
    if (assistantTurns === 2) {
      const obs = String(lastObservation?.content ?? '');
      if (!obs.includes('V45-OLD-TITLE') || !obs.includes('1: ')) {
        return JSON.stringify({ answer: 'READ-FAIL: ' + obs.slice(0, 240) });
      }
      return '{"tool": "edit_file", "args": {"path": "src/layouts/Layout.astro", "oldText": "<title>V45-OLD-TITLE</title>", "newText": "<title>V45-NEW-TITLE</title>"}}';
    }
    if (assistantTurns === 3) {
      const obs = String(lastObservation?.content ?? '');
      if (!obs.includes('Edited')) return JSON.stringify({ answer: 'EDIT-FAIL: ' + obs.slice(0, 240) });
      // the answer right after a mutating tool: the loop must nudge
      return JSON.stringify({ answer: 'Done, but not verified yet.' });
    }
    if (assistantTurns === 4) {
      // after the VERIFY FIRST nudge: read_file verifies the change
      return '{"tool": "read_file", "args": {"path": "src/layouts/Layout.astro"}}';
    }
    const obs = String(lastObservation?.content ?? '');
    if (!obs.includes('V45-NEW-TITLE')) return JSON.stringify({ answer: 'VERIFY-FAIL: ' + obs.slice(0, 240) });
    return JSON.stringify({ answer: 'Done. V45 code run: tree listed, title edited, verified.' });
  }
  if (prompt.includes('agent-docs-v46')) {
    // row 40 (V46): read the ATTACHED pdf once, then the answer. The fake
    // finds the attached path in the system prompt's 'Attached files:' line.
    const pdf = ((sysText.match(/Attached files: ([^\n]+)/) ?? [])[1] ?? '').split(',')[0].trim();
    if (assistantTurns === 0) {
      if (!pdf) return JSON.stringify({ answer: 'ATTACH-FAIL: the system prompt names no attached file' });
      return JSON.stringify({ tool: 'read_document', args: { path: pdf } });
    }
    const obs = String(lastObservation?.content ?? '');
    if (!obs.includes('Content of simple.pdf')) return JSON.stringify({ answer: 'READ-FAIL: ' + obs.slice(0, 240) });
    return JSON.stringify({ answer: 'Done. I read the PDF fixture.' });
  }
  if (prompt.includes('agent-followup-v46')) {
    // row 40 (V46): the follow-up turn answers DIRECTLY (no tool call at
    // all): the run must show a single `Answer` plan step
    return JSON.stringify({ answer: 'Follow-up answered from the conversation; no tools called.' });
  }
  if (prompt.includes('agent-cache-v46')) {
    // row 40 (V46): read the SAME unchanged pdf again - the parse cache must
    // serve it (the check reads the test-only counter around the run)
    const pdf = ((sysText.match(/Attached files: ([^\n]+)/) ?? [])[1] ?? '').split(',')[0].trim();
    if (assistantTurns === 0) return JSON.stringify({ tool: 'read_document', args: { path: pdf || 'missing.pdf' } });
    const obs = String(lastObservation?.content ?? '');
    if (!obs.includes('Content of simple.pdf')) return JSON.stringify({ answer: 'READ-FAIL: ' + obs.slice(0, 240) });
    return JSON.stringify({ answer: 'Done. I read the PDF again; the cache served it.' });
  }
  if (prompt.includes('agent-edit-r43')) {
    // row 43: edit the three files the internal editor's tabs have open (the
    // part-3 check: the clean tab reloads by itself, one dirty tab takes
    // Keep mine, the other takes Reload). edit_file is destructive: the test
    // approves all three confirms; after the mutations the file is read back
    // (the VERIFY FIRST pattern of agent-undo-v21), then the answer closes
    // the run. The marker collides with no earlier scenario (no substring
    // either way: 'agent-edit-v14' is not contained in it and vice versa).
    if (assistantTurns === 0) return '{"tool": "edit_file", "args": {"path": "conflict.txt", "oldText": "R43-AGENT-OLD", "newText": "R43-AGENT-NEW"}}';
    if (assistantTurns === 1) return '{"tool": "edit_file", "args": {"path": "conflict2.txt", "oldText": "R43-AGENT-OLD2", "newText": "R43-AGENT-NEW2"}}';
    if (assistantTurns === 2) return '{"tool": "edit_file", "args": {"path": "conflict3.txt", "oldText": "R43-AGENT-OLD3", "newText": "R43-AGENT-NEW3"}}';
    if (assistantTurns === 3) return '{"tool": "read_document", "args": {"path": "conflict.txt"}}';
    const obs = String(lastObservation?.content ?? '');
    if (/reject|declined|cancel/i.test(obs)) return JSON.stringify({ answer: 'Done. The edit was declined.' });
    return JSON.stringify({ answer: 'Done. R43 agent edit applied.' });
  }
  // Row 42 (ux-batch): the five new scenarios. No earlier marker is a
  // substring of 'agent-r42-*' and vice versa (checked against the list
  // above); each ends with its answer like every other scenario.
  if (prompt.includes('agent-r42-notlisted')) {
    // part 1C: a docs-mode listing of a folder that also holds filtered-out
    // files - the list_files observation carries the not-listed line, the
    // loop then sets codeModeHint on the done event
    if (assistantTurns === 0) return '{"tool": "list_files", "args": {}}';
    return JSON.stringify({ answer: 'Done. The docs listing is complete.' });
  }
  if (prompt.includes('agent-r42-unlabel')) {
    // part 1D: five tool calls and no update_plan anywhere - the static code
    // plan has four steps, so the fifth turn is attributed to an id the plan
    // does not know; that row must show the tool name it ran, not Step N
    // (the depths differ so the repetition guard never trips)
    if (assistantTurns < 5) return JSON.stringify({ tool: 'list_files', args: { depth: assistantTurns + 1 } });
    return JSON.stringify({ answer: 'Done. Five listings.' });
  }
  if (prompt.includes('agent-r42-many')) {
    // part 2: the model plans nine steps (update_plan), then makes nine tool
    // calls with distinct arguments (the repetition guard stops identical
    // ones in a row), then answers - the stepper must wrap instead of
    // pushing the chat column sideways. Without update_plan the static four
    // -step code plan would cap the rows at four.
    if (assistantTurns === 0) {
      const steps = [];
      for (let i = 1; i <= 9; i++) steps.push({ id: 'p' + i, label: 'Inspection ' + i, status: i === 1 ? 'running' : 'pending' });
      return JSON.stringify({ tool: 'update_plan', args: { steps } });
    }
    if (assistantTurns < 10) return JSON.stringify({ tool: 'list_files', args: { depth: assistantTurns } });
    return JSON.stringify({ answer: 'Done. Nine listings complete.' });
  }
  if (prompt.includes('agent-r42-bypass')) {
    // part 3: edit + shell + MCP in one run under permission mode Bypass -
    // no confirmation card may appear at any turn; the answer closes the run
    if (assistantTurns === 0) return '{"tool": "edit_file", "args": {"path": "notes.md", "oldText": "R42-BYPASS-OLD", "newText": "R42-BYPASS-NEW"}}';
    if (assistantTurns === 1) return '{"tool": "run_shell", "args": {"command": "touch shell-out.txt"}}';
    if (assistantTurns === 2) return '{"tool": "mcp__r42mcp__echo", "args": {"text": "bypass"}}';
    return JSON.stringify({ answer: 'Done. Bypass run complete.' });
  }
  if (prompt.includes('agent-r42-confirm')) {
    // part 7: one edit_file confirm whose preview the diff colouring must
    // mark (- lines --bad on --bad-soft, + lines --ok on --accent-soft); the
    // test rejects it, so no later turn normally runs
    if (assistantTurns === 0) return '{"tool": "edit_file", "args": {"path": "notes.md", "oldText": "R42-CONF-OLD", "newText": "R42-CONF-NEW"}}';
    const obs = String(lastObservation?.content ?? '');
    if (/reject|declined|cancel/i.test(obs)) return JSON.stringify({ answer: 'Done. The edit was declined.' });
    return JSON.stringify({ answer: 'Done. The edit was applied.' });
  }
  if (prompt.includes('agent-r42-multi')) {
    // part 21: ONE multi-edit call over three files -> exactly one approval
    // card; after Approve all three files change and one Undo restores all
    // three; the answer closes the run
    if (assistantTurns === 0) {
      return JSON.stringify({
        tool: 'edit_file',
        args: {
          edits: [
            { path: 'a.md', oldText: 'R42-M-A-OLD', newText: 'R42-M-A-NEW' },
            { path: 'b.md', oldText: 'R42-M-B-OLD', newText: 'R42-M-B-NEW' },
            { path: 'c.md', oldText: 'R42-M-C-OLD', newText: 'R42-M-C-NEW' },
          ],
        },
      });
    }
    const obs = String(lastObservation?.content ?? '');
    if (/reject|declined|cancel/i.test(obs)) return JSON.stringify({ answer: 'Done. The multi-edit was declined.' });
    return JSON.stringify({ answer: 'Done. Multi-edit complete.' });
  }
  if (prompt.includes('agent-r42-rich')) {
    // part 24: a Markdown answer (list + inline code + fenced block) - the
    // run card must render it like a chat answer (ul/code/pre, no literal
    // backticks); one turn closes the run
    return JSON.stringify({
      answer: 'Done. The overview:\n- entry point `src/index.ts`\n- layouts in `src/layouts/`\n\n```text\nsrc/\n  index.ts\n  layouts/Layout.astro\n```\nRun `npm run build` to verify.',
    });
  }
  /* Row 48 (agent-core): the four new scenarios. No earlier marker is a
     substring of 'agent-*-v48' and vice versa; each ends with its answer. */
  if (prompt.includes('agent-many-v48')) {
    const turn = scriptedTurn('many-v48');
    // part 8 (R47): a plan of three steps (update_plan), then TWENTY
    // distinct read_file calls (the paths differ so the repetition guard
    // never trips), then the answer. The card must show ONE collapsed
    // summary line and, expanded, twenty rows; the stepper carries the
    // plan steps only (tool calls are not stepper items).
    if (turn === 0) {
      return JSON.stringify({ tool: 'update_plan', args: { steps: [
        { id: 'p1', label: 'Read the twenty files', status: 'running' },
        { id: 'p2', label: 'Summarise', status: 'pending' },
        { id: 'p3', label: 'Answer', status: 'pending' },
      ] } });
    }
    if (turn <= 20) {
      const n = String(turn).padStart(2, '0');
      return JSON.stringify({ tool: 'read_file', args: { path: `f${n}.txt` } });
    }
    return JSON.stringify({ answer: 'Done. I read the twenty files.' });
  }
  if (prompt.includes('agent-files-v48')) {
    // part 9 (R51): a FAILED edit (the oldText does not exist in the file),
    // then the corrected edit of the SAME file, then an edit of a second
    // file, then a read-back verification and the answer. edit_file is
    // destructive: the test approves all three confirms (the failed one
    // asks too - the gate runs before the tool). The Files changed block
    // must show the TWO files with their +/- counts and NO warning banner:
    // the failed edit was recovered, its error lives on the activity row.
    if (assistantTurns === 0) return '{"tool": "edit_file", "args": {"path": "notes.md", "oldText": "R48-ABSENT-MARK", "newText": "R48-NOPE"}}';
    if (assistantTurns === 1) {
      const obs = String(lastObservation?.content ?? '');
      if (!obs.includes('oldText not found')) {
        return JSON.stringify({ answer: 'FAIL-0: the absent-mark edit was not refused: ' + obs.slice(0, 200) });
      }
      return '{"tool": "edit_file", "args": {"path": "notes.md", "oldText": "R48-EDIT-OLD", "newText": "R48-EDIT-NEW"}}';
    }
    if (assistantTurns === 2) return '{"tool": "edit_file", "args": {"path": "other.md", "oldText": "R48-OTHER-OLD", "newText": "R48-OTHER-NEW"}}';
    if (assistantTurns === 3) return '{"tool": "read_document", "args": {"path": "notes.md"}}';
    const obs = String(lastObservation?.content ?? '');
    if (!obs.includes('R48-EDIT-NEW')) return JSON.stringify({ answer: 'VERIFY-FAIL: ' + obs.slice(0, 200) });
    return JSON.stringify({ answer: 'Done. The first edit was refused, the corrected one and the second file applied.' });
  }
  if (prompt.includes('agent-proc-v48')) {
    // part 6 (R29-R34): start_process on a node script that serves a tiny
    // HTTP page and prints its loopback URL, then process_output on the id
    // the start observation carries, then the answer. start_process carries
    // the run_shell gate: the test approves the confirm. The process KEEPS
    // RUNNING after the run: the Processes strip shows it, the expanded row
    // offers Open in browser / Preview (the URL is loopback) and the log
    // tail; Stop kills it.
    const obs = String(lastObservation?.content ?? '');
    const pid = obs.match(/proc-\d+/);
    if (assistantTurns === 0) return '{"tool": "start_process", "args": {"command": "node r48-server.cjs"}}';
    if (assistantTurns <= 3 && !/127\.0\.0\.1/.test(obs)) {
      // the child may not have printed its URL yet: read the log again. The
      // tail grows per turn so the loop's identical-call guard never trips.
      return JSON.stringify({ tool: 'process_output', args: { id: pid ? pid[0] : 'proc-1', tail: 10 + assistantTurns } });
    }
    if (!/127\.0\.0\.1/.test(obs)) return JSON.stringify({ answer: 'LOG-FAIL: ' + obs.slice(0, 200) });
    return JSON.stringify({ answer: 'Done. The dev server keeps running; its log is ready.' });
  }
  if (prompt.includes('agent-steer-v48')) {
    // part 10 (R53/R56): turn 0 streams a tool call SLOWLY (SLOWTOOL, the
    // server special-cases it) so the test can type the steer note while
    // the run is active; turn 1 answers slowly too (SLOWSTEER) and its text
    // says whether the note arrived: the loop drains pendingNotes into the
    // conversation before building the next request, so a note typed during
    // turn 0 reaches turn 1.
    if (assistantTurns === 0) return 'SLOWTOOL';
    return 'SLOWSTEER';
  }
  if (prompt.includes('agent-v48-create')) {
    // review row 48 (R6): part 1's test - an EMPTY work folder, a request to
    // create a file, no mode anywhere: the model calls write_file, then answers
    if (assistantTurns === 0) return JSON.stringify({ tool: 'write_file', args: { path: 'hello-r48.md', content: '# hello from row 48\n' } });
    return JSON.stringify({ answer: 'Created hello-r48.md.' });
  }
  if (prompt.includes('agent-v48-prose')) {
    // row 48 part 5 (R22/R28): a reply with no JSON object at all, reading as
    // a natural-language answer, is accepted as the final answer - the run ends
    // answered, not failed with 'not a single valid JSON object'. No '{"tool"'
    // attempt anywhere, so the repair retry never fires.
    return 'Plain words with no JSON anywhere: the quick brown fox jumps over the lazy dog.';
  }
  if (prompt.includes('agent-v48-ctx')) {
    // part 2 (R15): the long scripted run. The test seeds a 262144 context
    // window - the row's first-priority source, the per-model config override
    // the loop reads fresh at run start - and sends a conversation that would
    // overflow the 8192 fallback budget (5120 usable tokens). The run must
    // reach its answer instead of dying on 'Context budget exhausted'. Three
    // listings, then the answer.
    if (assistantTurns < 3) return JSON.stringify({ tool: 'list_files', args: { depth: assistantTurns } });
    return JSON.stringify({ answer: 'Done. The long run fit the large context window.' });
  }
  // Row 62 (part 1a + part 2): the folderless system_info run and the
  // home-rooted session tools. The answers echo what the tools really
  // returned (the observation), so the check reads the evidence from the
  // run card: the Memory numbers, the shell echo, the refusal text.
  if (prompt.includes('agent-sysinfo')) {
    // turn 0 calls the read-only tool (no approval needed anywhere); the
    // answer echoes the Memory line of the real observation
    if (assistantTurns === 0) return '{"tool": "system_info", "args": {}}';
    const obs = String(lastObservation?.content ?? '');
    const memLine = (obs.match(/^Memory:.*$/m) ?? [])[0];
    return JSON.stringify({ answer: memLine ? `Checked the computer state. ${memLine}` : 'Checked the computer state. NO-MEMORY-LINE' });
  }
  if (prompt.includes('agent-home-shell')) {
    // turn 0 creates a marker file in the session root (the home folder with
    // Computer access on): run_shell tokenizes WITHOUT a shell and spawns with
    // cwd = the work folder, so the marker lands under the root, which the
    // check reads from disk. turn 1 echoes a token; the answer keys on the
    // echo observation. One command per call: ; | && have no special meaning
    if (assistantTurns === 0) return JSON.stringify({ tool: 'run_shell', args: { command: 'touch v62-shell-marker.txt' } });
    if (assistantTurns === 1) return JSON.stringify({ tool: 'run_shell', args: { command: 'echo V62-HOME-OK' } });
    const obs = String(lastObservation?.content ?? '');
    return JSON.stringify({ answer: obs.includes('V62-HOME-OK') ? 'Shell ran. V62-HOME-OK' : 'Shell ran. NO-ECHO' });
  }
  if (prompt.includes('agent-home-edit')) {
    // turn 0 writes a file under the session root (the home folder); the
    // check asserts the file on disk and then undoes the run
    if (assistantTurns === 0) return JSON.stringify({ tool: 'write_file', args: { path: 'v62-home-note.txt', content: 'V62-EDIT-OK' } });
    return JSON.stringify({ answer: 'Wrote the note.' });
  }
  if (prompt.includes('agent-protected')) {
    // turn 0 tries to write into a protected folder (~/.ssh): the guard
    // refuses in every permission mode, so under Bypass the run reaches the
    // answer with the refusal from the observation
    if (assistantTurns === 0) return JSON.stringify({ tool: 'write_file', args: { path: '.ssh/id_rsa', content: 'V62-PROTECTED' } });
    const obs = String(lastObservation?.content ?? '');
    const refusal = (obs.match(/Path rejected[^\n]*/) ?? [])[0] ?? 'no-refusal-line';
    return JSON.stringify({ answer: `The write was refused: ${refusal}` });
  }
  return JSON.stringify({ answer: 'Scenario not recognised. Reply with a marker like agent-ok.' });
}

let visionOn = false;
const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/v1/models') {
    res.setHeader('content-type', 'application/json');
    // review row 48 (R6): /set-vision?on=1 makes the model report image input
    // (Basalt's architecture.input_modalities) for the vision send check
    const entry = { id: MODEL, object: 'model', owned_by: 'local' };
    if (visionOn) entry.architecture = { input_modalities: ['text', 'image'] };
    res.end(JSON.stringify({ object: 'list', data: [entry] }));
    return;
  }
  if (req.method === 'GET' && (req.url === '/set-vision?on=1' || req.url === '/set-vision?on=0')) {
    visionOn = req.url.endsWith('=1');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ vision: visionOn }));
    return;
  }
  if (req.method === 'GET' && req.url === '/extract-count') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ count: extractCount }));
    return;
  }
  if (req.method === 'GET' && req.url === '/last-request') {
    res.setHeader('content-type', 'application/json');
    try {
      res.end(readFileSync(LAST_REQUEST_FILE, 'utf8'));
    } catch {
      res.statusCode = 404;
      res.end('{}');
    }
    return;
  }
  // row 08: the recorded requests of the server life (V17 reads the first one
  // of a run after /reset-log); the extraction requests are in there too, the
  // checks filter them by the extraction system prompt.
  if (req.method === 'GET' && req.url === '/request-log') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(requestLog));
    return;
  }
  if (req.method === 'GET' && req.url === '/reset-log') {
    requestLog.length = 0;
    res.setHeader('content-type', 'application/json');
    res.end('{}');
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const chatReq = JSON.parse(body || '{}');
      // best-effort recording for verify-runtime V4; a failure here never
      // affects the scripted reply below
      try {
        mkdirSync('/tmp/purr-verify-files', { recursive: true });
        writeFileSync(LAST_REQUEST_FILE, JSON.stringify({ at: Date.now(), model: chatReq.model, messages: chatReq.messages }, null, 2));
      } catch { /* recording is optional */ }
      // row 08: every request of a run is recorded, not only the last one
      requestLog.push({ at: Date.now(), model: chatReq.model, messages: chatReq.messages || [] });
      if (requestLog.length > REQUEST_LOG_MAX) requestLog.splice(0, requestLog.length - REQUEST_LOG_MAX);
      res.setHeader('content-type', 'text/event-stream');
      const reply = decide(chatReq.messages || []);
      const chunk = (delta) =>
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fake-agent', object: 'chat.completion.chunk', model: chatReq.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      const done = () => {
        chunk({});
        res.write('data: [DONE]\n\n');
        res.end();
      };
      if (reply === 'NATIVECALL') {
        // row 52 follow-up: a preamble in the content, then list_files as a
        // native call whose arguments arrive in fragments, finish tool_calls
        chunk({ role: 'assistant', content: "I'll start by listing the work folder." });
        chunk({ tool_calls: [{ index: 0, id: 'call_r52', type: 'function', function: { name: 'list_files', arguments: '' } }] });
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"dep' } }] });
        chunk({ tool_calls: [{ index: 0, function: { arguments: 'th": 1}' } }] });
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fake-agent', object: 'chat.completion.chunk', model: chatReq.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (reply === 'SLOWSTREAM') {
        // long answer, one token every 250ms: the stop test cancels mid-step
        const words = 'This answer streams slowly so the run can be stopped mid-step. '.repeat(12).split(' ');
        let i = 0;
        const timer = setInterval(() => {
          if (i < words.length) {
            chunk({ content: (i === 0 ? '{"answer": "' : '') + words[i] + (i === words.length - 1 ? '"}' : ' ') });
            i++;
          } else {
            clearInterval(timer);
            done();
          }
        }, 250);
        res.on('close', () => clearInterval(timer));
        return;
      }
      if (reply === 'SLOWTOOL' || reply === 'SLOWSTEER') {
        // row 48 (R56): the steer check streams slowly. SLOWTOOL streams a
        // tool call (the test types the note while it runs); SLOWSTEER
        // streams an answer whose text says whether a user message
        // containing STEER-NOTE-48 reached the request. Both split on
        // spaces and rejoin with single spaces, so the JSON stays valid.
        const hasNote = (chatReq.messages || []).some((m) => m.role === 'user' && String(m.content ?? '').includes('STEER-NOTE-48'));
        const words = reply === 'SLOWTOOL'
          ? '{"tool": "list_files", "args": {}}'.split(' ')
          : ('{"answer": "Steer check: ' + (hasNote ? 'STEER-RECEIVED-48' : 'STEER-MISSED') + '"}').split(' ');
        let i = 0;
        const timer = setInterval(() => {
          if (i < words.length) {
            chunk({ content: (i === 0 ? '' : ' ') + words[i] });
            i++;
          } else {
            clearInterval(timer);
            done();
          }
        }, 400);
        res.on('close', () => clearInterval(timer));
        return;
      }
      // JSON replies stream as a few deltas; agent-kpi streams slower (~120ms) so
      // each step lasts long enough for a real duration > 0.0s in the run card
      // row 08: the current prompt (the last user message that is not an
      // observation), the same detection decide() uses
      const promptUsers = (chatReq.messages || []).filter((m) => m.role === 'user' && !String(m.content ?? '').startsWith('OBSERVATION from'));
      const promptText = promptUsers.length ? String(promptUsers[promptUsers.length - 1].content ?? '') : '';
      const tickMs = promptText.includes('agent-kpi') ? 120 : 15;
      const parts = reply.match(/.{1,24}/gs) ?? [reply];
      let i = 0;
      const timer = setInterval(() => {
        if (i < parts.length) {
          chunk({ content: parts[i] });
          i++;
        } else {
          clearInterval(timer);
          done();
        }
      }, tickMs);
      res.on('close', () => clearInterval(timer));
    });
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});
// row 39: ephemeral port by default (FAKE_AGENT_PORT overrides it for manual
// runs); the actual port is reported on stdout for the harness.
const FAKE_AGENT_PORT = Number(process.env.FAKE_AGENT_PORT || 0);
server.listen(FAKE_AGENT_PORT, '127.0.0.1', () => {
  const port = server.address().port;
  console.log(`fake agent server on 127.0.0.1:${port}`);
  console.log(`PURR_FAKE_READY fake-agent-server ${port}`);
});