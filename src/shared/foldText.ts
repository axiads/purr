/* ============================================================
   Shared text folding (row 90): lower-case and strip the combining
   diacritic marks (NFD), so "vara" finds "vară". Pure, no I/O:
   importable from main (the search_sessions tool) and from the
   renderer (the Settings > Memory search) alike. It moved out of
   settingsView.ts so the fold rule lives in exactly one place and
   the agent's session search and the Settings search agree.
   ============================================================ */

/** Lower-case, NFD-decompose and drop the combining marks: 'vară' and
    'VARA' both fold to 'vara'. */
export function foldText(s: string): string {
  return String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}