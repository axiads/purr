/* ============================================================
    Row 42 part 18: memory on request in plain chat. Pure module:
    no electron, no I/O, no timers; importable from the unit
    scripts through the registerHooks pattern and from the
    renderer. The detection is deterministic (a phrase table, no
    model call): an explicit request saves the fact at once, also
    where no agent loop runs.

    The fact is the user's own message, trimmed; the save itself
    goes through the existing memory module (main's addFact, which
    caps at 300 chars and dedupes as today) and the scope follows
    remember_fact's rule, resolved by the caller: the session's
    project when it has one, else global. Stripping the request
    phrase from the message would lose the negation several of the
    row's phrases carry ("nu mai fi verbos" is a request to REMEMBER
    not being verbose), so the whole message is the fact.
    ============================================================ */

/** The positive trigger phrases of row 42 part 18, matched case- and
    diacritic-insensitively against the message (normalizeIntentText
    folds 'ține minte' to 'tine minte', so the folded form is the one
    listed). */
export const MEMORY_INTENT_PHRASES: readonly string[] = [
  'remember', 'tine min', 'de acum', 'from now on', 'nu mai',
]

/** The phrases that cancel an intent, checked FIRST: "don't remember ..."
    and friends are not a save request. 'nu mai tine minte' contains the
    positive 'nu mai', so a negation always wins over a phrase. */
export const MEMORY_INTENT_NEGATIONS: readonly string[] = [
  "don't remember", 'do not remember', 'do you remember', 'never mind',
  'nevermind', 'nu mai tine minte', 'nu memora', 'nu mai memora',
]

/** Lower-case, fold the Romanian diacritics (ă/â->a, î->i, ș/ş->s,
    ț/ţ->t) and collapse whitespace, so 'Ține Minte!' hits 'tine minte'.
    Review 1 F3: î folds to i (it was folded to s). */
export function normalizeIntentText(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[ăâ]/g, 'a')
    .replace(/î/g, 'i')
    .replace(/[șş]/g, 's')
    .replace(/[țţ]/g, 't')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * The deterministic intent detection of row 42 part 18: null when the
 * message is not an explicit save request, otherwise the fact to save -
 * the user's own message, trimmed. A negation always wins over a
 * positive phrase; an empty message is never an intent.
 */
export function detectMemoryIntent(text: string): string | null {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!raw) return null
  const norm = normalizeIntentText(raw)
  if (!norm) return null
  for (const neg of MEMORY_INTENT_NEGATIONS) {
    if (norm.includes(neg)) return null
  }
  // a phrase must start a word: the stem 'tine min' would otherwise fire
  // inside 'contine minim' (conține minim) and save an ordinary message
  for (const phrase of MEMORY_INTENT_PHRASES) {
    let at = norm.indexOf(phrase)
    while (at !== -1) {
      if (at === 0 || !/[a-z0-9]/.test(norm[at - 1])) return raw
      at = norm.indexOf(phrase, at + 1)
    }
  }
  return null
}