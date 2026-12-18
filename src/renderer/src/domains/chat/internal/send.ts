/* chat: sending a message (row 62 part 1: every message goes through the
   one agent; the single-shot chat path is gone) */
import { cur, renderSessions, renderHeader, maybeSaveRemembered } from '../../workspace'
import { api, toast, $, schedulePersist } from '../../../shell'
import { engine } from '../../providers'
import { resolveSlash } from '../../../../../shared/slashCommands'
import { autoTitleFor } from '../../../../../shared/uxFixes'
import { pushMessage, renderMessages } from './messages'
import { updateSendState } from './composer'
import { scheduleComposerMeter } from './meter'
import { closeSlashMenu, runSlashCommand } from './slash'
import { activeAgentRun, startAgentRun } from './agentRuns'
import { markRunInactive } from './runActivity'
import { takePendingImages } from './images'
import { queueWhileBooting } from './engineStates'
export const CONTEXT_EXTENSIONS = ['txt', 'md', 'csv', 'json', 'pdf', 'docx', 'xlsx']

export async function send(): Promise<void> {
  const composerEl = $<HTMLTextAreaElement>('#composerInput')
  const text = composerEl.value.trim()
  // row 48 part 10: steering - while an agent run is active, the composer
  // delivers the text as a user note at the run's NEXT turn (the loop drains
  // it into the conversation); the chat shows it as a small user line
  const steerTo = activeAgentRun()
  if (steerTo) {
    if (!text) return
    composerEl.value = ''
    composerEl.style.height = 'auto'
    updateSendState()
    scheduleComposerMeter()
    const ok = await api.agent.note(steerTo.runId, text)
    if (ok) {
      // row 80: the note shows in the run's activity ('You: <note>'), never
      // as a chat bubble; it shows AT ONCE (the next event may be far)
      steerTo.msg.notes.push(text)
      steerTo.msg.userInstructions ??= []
      steerTo.msg.userInstructions.push({ id: `${steerTo.runId}:steering:${steerTo.msg.userInstructions.length + 1}`, text, source: 'steering' })
      renderMessages()
      schedulePersist()
      toast('Note delivered: the task reads it on its next step')
      return
    }
    // row 80: main has no such run any more (it ended while the renderer
    // still showed it running): the card ends as inactive and the text goes
    // out as a NORMAL message that starts a new run - never a lost note,
    // never a chat bubble prefixed as a steer
    markRunInactive(steerTo.msg)
    composerEl.value = text
  }
  if (!text || engine.running) return
  // row 45 part 9: a KNOWN slash command runs instead of sending; an
  // unknown /word stays normal text and goes down the usual path
  const slash = resolveSlash(text)
  if (slash) {
    closeSlashMenu()
    $<HTMLTextAreaElement>('#composerInput').value = ''
    $<HTMLTextAreaElement>('#composerInput').style.height = 'auto'
    updateSendState()
    scheduleComposerMeter()
    runSlashCommand(slash.command, slash.arg)
    return
  }
  $<HTMLTextAreaElement>('#composerInput').value = ''
  $<HTMLTextAreaElement>('#composerInput').style.height = 'auto'
  updateSendState()
  // row 23: the draft is gone; the meter refreshes on its debounce
  scheduleComposerMeter()

  // row 48 part 7: the pending images go to the model (a model without
  // vision sends nothing hidden); their thumbnails stay with the bubble
  const pending = takePendingImages()
  const userMsg = pushMessage({ role: 'user', kind: 'text', text, ...(pending.thumbs.length > 0 ? { images: pending.thumbs } : {}) })
  const s = cur()
  // row 50 (owner addition 3): the session is named after its first prompt
  // (a short title, editable by double-click), never left 'New session'
  const autoTitle = autoTitleFor(s)
  if (autoTitle) {
    s.title = autoTitle
    renderHeader()
  }
  renderSessions()
  schedulePersist()

  // row 83: the engine purr manages is starting: the message waits and goes
  // out when the model answers ("You can type now; sent when ready")
  if (queueWhileBooting(s, text, s.messages.indexOf(userMsg), pending.images, startAgentRun)) return

  if (engine.online) {
    // row 29 (plan 2.6 item 7): the automatic session-summary check runs in the
    // send paths before the history is built. It lives inside startAgentRun,
    // after the run card is already on screen, so the request starts without
    // an await gap (the runtime checks poll for it); a skip or a failure sends
    // the request as today.
    const upTo = s.messages.indexOf(userMsg)
    // row 62 part 1: EVERY message goes through the one agent (row 48) with
    // the tool set that fits the session - the single-shot chat path is gone,
    // and a plain question still answers in one turn without tools (the
    // prompt's no-tool rule, row 52). row 42 part 18: in a folderless
    // session (no files, no work folder) an explicit "remember ..." request
    // still saves the fact at once, fire-and-forget; the remember_fact tool
    // covers the sessions the agent loop serves.
    if (s.files.length === 0 && !s.workFolder) maybeSaveRemembered(s, text)
    void startAgentRun(s, text, upTo, pending.images)
    return
  }

  // row 49 part 2: the demo answers are gone - a send with no model
  // connected says so and offers the two ways to connect one
  pushMessage({ role: 'agent', kind: 'text', text: 'No model connected', noModel: true })
  renderMessages()
  schedulePersist()
}