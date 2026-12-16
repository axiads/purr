/* Row 79 (O2): the editor keeps a file's line endings.

   A <textarea> normalises every line break of its value to LF (HTML Living
   Standard, "The textarea element": the API value, the one the value IDL
   attribute returns, is the raw value "with newlines normalized", "so that
   line breaks use U+000A LINE FEED (LF) characters"). A CRLF file
   loaded into it therefore read as edited at once (value !== baseline) and
   was saved back with LF. The editor now keeps the baseline in the same LF
   form the textarea gives back, remembers the file's ending and puts it
   back on save. Pure: shared by the renderer and the unit tests. */

export type LineEnding = '\n' | '\r\n'

/** The ending of a text: CRLF when the first line break is CRLF (the rule
    of most editors: a file is "a CRLF file" by its first line break),
    otherwise LF (also for text without any line break). */
export function detectLineEnding(text: string): LineEnding {
  const lf = text.indexOf('\n')
  if (lf < 0) return '\n'
  return lf > 0 && text[lf - 1] === '\r' ? '\r\n' : '\n'
}

/** The text as a textarea holds it: every CRLF (and a lone CR) becomes LF. */
export function toLf(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/** LF text back in the file's ending (LF text stays as is). */
export function withLineEnding(lfText: string, ending: LineEnding): string {
  const lf = toLf(lfText)
  return ending === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf
}
