/* Electron-free public entry of the extensions domain (skills, skills from URL, the MCP
   prompt line). index.ts adds the MCP manager (electron app paths, live servers). */
export { mcpToolPromptLine } from './internal/mcp/prompt'
export { SKILLS_PROMPT_MAX_CHARS, SKILLS_PROMPT_MAX_SKILLS, discoverSkills, discoverSkillsDetailed, importSkillFolder, isValidSkillName, listSkillFiles, readSkillBody, readSkillFileText, resolveSkillFilePath } from './internal/skills'
export type { InvalidSkill, SkillMeta } from './internal/skills'
export { createSkillLocal, fetchSkillPreview, installSkillPreview, removeSkillDir } from './internal/skillsUrl'
export type { SkillPreview } from './internal/skillsUrl'
// row 80: the loop's backstop deadline for an MCP call
export { MCP_CALL_TIMEOUT_MS } from './internal/mcp/types'
