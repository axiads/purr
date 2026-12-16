/* chat: the persisted message shapes */
import type { RunWaitState } from '../../../../../shared/runWait'
import type { RunKpiView, RunTableView, RunArtifactView, RunCallView, RunFilesChangedView } from '../../../agentView'
/* row 14: the reasoning text cap; the cap is marked with the shared marker */
export const REASONING_MAX_CHARS = 20000

/* ---------------- state ---------------- */

export interface RunStep { label: string; detail: string; state: 'pending' | 'active' | 'done' | 'stopped'; durS?: string; sid?: string; startTs?: number }
export interface RunMsg { id: string; role: 'agent'; kind: 'run'; title: string; status: 'running' | 'done' | 'stopped'; steps: RunStep[]; notes: string[]; tokens: number; speed: number; agentRunId?: string | null; answer?: string; error?: string | null; confirm?: { preview: string; callName: string } | null; kpis?: RunKpiView[]; tables?: RunTableView[]; artifacts?: RunArtifactView[]; /** row 10 (§4.4): the undo state, set from done/error and persisted with the session, so the Undo changes button survives a restart */ canUndo?: boolean; undone?: boolean; shellRan?: boolean; /** row 26 (§4.3): an MCP tool ran in the run; the card then notes that undo does not cover MCP effects, persisted with the session like the undo state */ mcpRan?: boolean; /** row 11 review: the web_search queries the run sent, shown under the run detail */ searches?: string[]; /** row 40 (doc follow-ups): the digests of the documents the run read, persisted with the session like the artifacts; buildHistory turns them into the history line */ docsRead?: { path: string; digest: string }[]; /** row 48 part 8: the activity rows (one per tool call), folded from the tool_call/step_end events */ calls?: RunCallView[]; /** row 48 part 9: the files the run changed, built by main from the checkpoints (not model text) */ filesChanged?: RunFilesChangedView[]; /** row 48 part 9: the run ended with an error (budget/timeout/cut/limit): the banner shows it */ endedWithError?: boolean; /** row 48 part 5: the raw failing reply (first 2000 chars) of a fatal parse error, kept on the card's activity */ rawError?: string; /** row 48 part 4: the confirm answer state, set at click time; 'inactive' ends the card as stopped with a Retry */ confirmAnswer?: 'approved' | 'rejected' | 'inactive'; /** row 48 part 4: the request text the Retry button resends */ retryText?: string; /** row 48 part 4: the run was interrupted (app restart, or the confirm was not applied): the card shows Retry */ interrupted?: boolean; /** row 80: what the run waits for now (never persisted as meaningful: a reload ends the run) */ wait?: RunWaitState | null; /** row 80: the connection of a run that ended because the model did not answer */ engine?: { providerId: string; label: string; managed: boolean } | null }
/** row 14: reasoning is display-only metadata (decision 6): kept on the
 *  message, capped, and never sent back to the model */
/** row 23 (§2.1): the per-answer stats line under an agent text bubble; the
    exact values from the server stats when they arrive, the wallclock
    estimate while the answer streams. Persisted with the message. */
export interface MsgStats { tokPerSec: number; tokens: number; ttftMs: number; promptTokens?: number }
/** row 24: `id` is what artifact versions point at (msgId); assigned at the
    finalize sync when absent (persisted sessions from before the feature) */
export interface TextMsg { role: 'user' | 'agent'; kind: 'text'; text: string; reasoning?: string; reasoningMs?: number; stats?: MsgStats; id?: string; /** row 48 part 7: the user's image thumbnails (small data URLs), kept with the session; a click enlarges them */ images?: string[]; /** row 49 part 2: the failed send's message ('No model connected') carries the two connect actions under it */ noModel?: boolean }
export interface ResultMsg { role: 'agent'; kind: 'result'; block: string; note: string; runKey?: string }
export type Msg = TextMsg | RunMsg | ResultMsg
