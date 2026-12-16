/* ============================================================
   Row 25 (extensions design §3): the skill contracts, pure types
   only, in shared like the rest (no node, no electron imports;
   safe for main, preload and renderer alike). The implementation
   and the constants live in src/main/skills.ts, which re-exports
   these two interfaces.
   ============================================================ */

export interface SkillMeta {
  /** validated per the agentskills.io rule, equals the folder name */
  name: string
  /** 1..1024 chars */
  description: string
  scope: 'global' | 'project'
  /** absolute path of the skill folder */
  dir: string
  enabled: boolean
  license?: string
  compatibility?: string
  /** row 46 part 3: how the skill arrived (the .purr-source.json marker);
      a skill without the marker (added before row 46) reads as 'folder',
      which is what every pre-existing skill was */
  source?: SkillSource
}

/** row 46 part 3: the three ways a skill enters purr (QUESTIONS.md 4). */
export type SkillSource = 'folder' | 'url' | 'created'

/** One invalid skill found while discovering: reported with the
    reason, never listed in the prompt (§6 edge case). */
export interface InvalidSkill {
  /** the folder name, or null when it is not a usable name */
  folder: string | null
  dir: string
  error: string
}