/* ============================================================
   Mode spec (M4): one definition per UI mode - label, short
   description and the "Current mode capabilities" list shown
   in the right panel. Pure data: importable from main and
   renderer alike; the renderer must keep rendering it with the
   frozen component classes (cap-list, cap-dot).
   ============================================================ */
import type { ModeId } from './contracts/agent'

export interface ModeSpec {
  id: ModeId
  name: string
  desc: string
  /** the capabilities list: [name, description] pairs, rendered as-is */
  caps: [string, string][]
}

export const MODE_SPECS: Record<ModeId, ModeSpec> = {
  chat: {
    id: 'chat',
    name: 'Chat & analysis',
    desc: 'Free answers with context from files',
    caps: [
      ['Free conversation', 'text answers with context from attached files'],
      ['Analysis', 'comparison, idea extraction, answers to questions'],
      ['Session memory', 'each conversation keeps its context'],
    ],
  },
  docs: {
    id: 'docs',
    name: 'Document processing',
    desc: 'Read, extract and summarize PDF/DOCX',
    caps: [
      ['PDF / DOCX / XLSX reading', 'local parsing: text and tables extracted on your machine'],
      ['Table extraction', 'structured data, CSV export and PDF report'],
      ['Structured summaries', 'key points, decisions, actions'],
    ],
  },
  files: {
    id: 'files',
    name: 'File automations',
    desc: 'Scan, classify and batch moves',
    caps: [
      ['Folder scanning', 'local inventory, nothing sent to the cloud'],
      ['Rename and move', 'every change needs your approval first'],
      ['Batch reports', 'a before/after report written to the work folder'],
    ],
  },
  media: {
    id: 'media',
    name: 'Media generation',
    desc: 'Local images and media organization',
    caps: [
      ['Media inspection', 'list and read media files, all local'],
      ['Artifact reports', 'written reports saved in the work folder'],
      ['Artifact preview', 'see the result before saving'],
    ],
  },
  // row 40: the fifth mode, the code tools of the work folder's source tree
  code: {
    id: 'code',
    name: 'Code',
    desc: 'Read, search and edit a source tree',
    caps: [
      ['Source tree tools', 'list, read, search and edit the code files of the work folder'],
      ['Confirmed changes', 'every edit or write needs your approval first'],
      ['Undo', 'changes are checkpointed and can be undone'],
    ],
  },
  // row 42 part 4: the sixth entry, the automatic mode. It resolves once per
  // run (loop.ts, shared/autoMode.ts) to code, docs or chat only; the card
  // names what Auto picked ("Auto: Code"). A manual choice sticks.
  auto: {
    id: 'auto',
    name: 'Auto',
    desc: 'Picks Code, Documents or Chat per request',
    caps: [
      ['Deterministic pick', 'the mode is chosen per request from the work folder and the request; no extra model call'],
      ['Code, Documents or Chat', 'Files and Media stay manual choices'],
      ['Named on the card', 'the run card shows the mode Auto picked (Auto: Code)'],
    ],
  },
}