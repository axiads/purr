/**
 * Row 64 part 4: the theme the served artifact document follows. Pure
 * module (no electron, no DOM): the unit scripts import it directly
 * through the registerHooks pattern, and the artifacts module validates
 * and injects with it.
 *
 * The bug: an html artifact preview showed a white native scrollbar in
 * the dark theme. purr injects a small style block into the served
 * document BEFORE the page's own CSS: color-scheme following the app
 * theme and the same thin themed scrollbar the app uses (~8px,
 * transparent track, rounded thumb, no arrow buttons). Nothing carries
 * !important, so a page that defines its own scrollbar rules still
 * wins (the injected block is earlier in the cascade, same selectors).
 */

export interface ArtifactThemeStyle {
  colorScheme: 'dark' | 'light'
  /** the thumb colour, resolved by the renderer from the app's CSS variables */
  thumb: string
  /** the hover colour (darker in the light theme, the app's own step) */
  thumbHover: string
}

/** A colour the injected CSS may carry: a hex or rgb/rgba literal, short
    enough that it cannot smuggle rules; no ';', braces or markup can
    survive this shape. */
const COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.,\s%]+\s*\))$/

/** Validates the theme part of an artifacts:serve payload; anything
    else is null and the caller refuses the call (the plan 1.4 pattern:
    validation lives next to the data). */
export function validateArtifactThemeStyle(v: unknown): ArtifactThemeStyle | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const r = v as Record<string, unknown>
  if (r.colorScheme !== 'dark' && r.colorScheme !== 'light') return null
  if (typeof r.thumb !== 'string' || r.thumb.length > 64 || !COLOR_RE.test(r.thumb.trim())) return null
  if (typeof r.thumbHover !== 'string' || r.thumbHover.length > 64 || !COLOR_RE.test(r.thumbHover.trim())) return null
  return { colorScheme: r.colorScheme, thumb: r.thumb.trim(), thumbHover: r.thumbHover.trim() }
}

/** The injected CSS text (one line, no !important: the page's own rules
    win). The app's scrollbar shape (src/renderer/index.html): 8px,
    transparent track, rounded thumb, corner transparent. Only the
    ::-webkit-scrollbar rules (Chromium): the standard scrollbar-width /
    scrollbar-color properties are deliberately NOT set, because in
    Chromium 121+ setting them on an element switches its
    ::-webkit-scrollbar styling off - an injected '*{scrollbar-color}'
    would silently cancel the page's own webkit scrollbar rules, and the
    page's own rules must win. A page that sets the standard properties
    itself still wins the same way. */
export function buildArtifactThemeCss(s: ArtifactThemeStyle): string {
  return [
    `:root{color-scheme:${s.colorScheme};}`,
    '*::-webkit-scrollbar{width:8px;height:8px;}',
    '*::-webkit-scrollbar-track{background:transparent;}',
    `*::-webkit-scrollbar-thumb{background:${s.thumb};border-radius:4px;}`,
    `*::-webkit-scrollbar-thumb:hover{background:${s.thumbHover};}`,
    '*::-webkit-scrollbar-button{display:none;width:0;height:0;}',
    '*::-webkit-scrollbar-corner{background:transparent;}',
  ].join('')
}

/**
 * Injects the theme style block into the served document BEFORE the
 * page's own CSS: right after the opening <head...> tag when there is
 * one (every style/link of the page follows it), otherwise before the
 * first <style>/<link> of the body-less markup, otherwise after a
 * leading doctype, otherwise at the very front. The page's own
 * scrollbar rules still win if it defines them: the injected block is
 * earlier in the cascade and carries no !important.
 */
export function injectArtifactThemeStyle(html: string, s: ArtifactThemeStyle): string {
  const tag = `<style id="purr-artifact-theme">${buildArtifactThemeCss(s)}</style>`
  const head = /<head(?:\s[^>]*)?>/i.exec(html)
  if (head) {
    const at = head.index + head[0].length
    return html.slice(0, at) + tag + html.slice(at)
  }
  const firstCss = /<style[\s>]|<link\s/i.exec(html)
  if (firstCss) {
    return html.slice(0, firstCss.index) + tag + html.slice(firstCss.index)
  }
  const doctype = /^<!DOCTYPE[^>]*>/i.exec(html)
  if (doctype) {
    const at = doctype.index + doctype[0].length
    return html.slice(0, at) + tag + html.slice(at)
  }
  return tag + html
}