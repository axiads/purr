/**
 * Row 20 (setup design §0.8, §5): resolving the uv program and the
 * vLLM binary. uv is needed by Basalt (`uv sync`) and vLLM (`uv venv`,
 * `uv pip install vllm`): the one already on PATH (pathEnv, injected in tests,
 * never the real PATH) is used as is, otherwise the official standalone
 * release is unpacked by purr into <enginesDir>/uv/<tag>/ (installUv in
 * installers.ts). Asset names and the GitHub `digest` shape were verified
 * against astral-sh/uv release metadata (row decision 2026-12-15), with
 * fixtures in the tests.
 *
 * vLLM is installed by purr in a uv venv at <enginesDir>/vllm/.venv (§5:
 * `uv venv` in engines/vllm/), so its binary is the venv one, which is not
 * where findPurrInstall (engines/<id>/<version>/) looks.
 *
 * Nothing here imports electron and nothing does network I/O: pure resolution
 * over injected PATH/folders, so tests never resolve uv from the real PATH.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { findInPath, isExecutableFile } from './engines'

/** §0.8: the official standalone release comes from astral-sh/uv. */
export const UV_OWNER = 'astral-sh'
export const UV_REPO = 'uv'

/** The uv executable name per platform (uv.exe on Windows). */
export function uvBinaryName(platform: string): string {
  return platform === 'win32' ? 'uv.exe' : 'uv'
}

/**
 * uv: first the one on PATH (pathEnv), then <enginesDir>/uv/<version>/<uv>
 * where installUv unpacked the standalone release. null when neither has it,
 * so the caller installs it (ensureUv in installers.ts).
 */
export function resolveUv(opts: { enginesDir: string; pathEnv?: string; platform?: string }): string | null {
  const platform = opts.platform ?? process.platform
  const name = uvBinaryName(platform)
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? ''
  const onPath = findInPath(name, pathEnv, platform)
  if (onPath) return onPath
  const root = join(opts.enginesDir, 'uv')
  if (!existsSync(root)) return null
  let versions: string[] = []
  try {
    versions = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      // cea mai noua versiune intai (installUv pune mereu ultimul tag)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  } catch {
    return null
  }
  for (const version of versions) {
    const bin = join(root, version, name)
    if (isExecutableFile(bin, platform)) return bin
  }
  return null
}

/**
 * The vLLM binary purr installed in its own venv (§5). vllm serve is run from
 * here; the path is a parameter (deps.vllmBinary) with this production default.
 */
export function resolveVllmBinary(enginesDir: string, platform: string): string {
  const venv = join(enginesDir, 'vllm', '.venv')
  return platform === 'win32' ? join(venv, 'Scripts', 'vllm.exe') : join(venv, 'bin', 'vllm')
}