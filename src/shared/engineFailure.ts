/**
 * Row 69 (server controls, part 2): why a local engine did not start, in
 * plain words, with the action to take. Read from the start error and the
 * engine's last output lines; the first matching rule wins, in the order
 * below (a blocked or missing program explains everything after it). Pure: main puts the
 * result on the failed setup:progress event (`reason`), the renderer shows
 * it, scripts/test-setup-progress.mjs checks every rule with a fake engine's
 * messages.
 *
 * The patterns are the operating system's own error texts (Node's spawn
 * errors ENOENT / EACCES / EADDRINUSE, the POSIX "Permission denied" and
 * "Address already in use", macOS "Operation not permitted" and the
 * Gatekeeper sentence "cannot be opened because the developer cannot be
 * verified" / "is damaged and can't be opened") and the common out-of-memory
 * texts of GPU runtimes ("out of memory", "CUDA error: out of memory",
 * "failed to allocate"); purr's own refusals ("is not installed", "is not
 * downloaded yet") are matched too.
 */

export type EngineFailureCode = 'binary-missing' | 'permission' | 'port-in-use' | 'gpu-memory' | 'model-missing' | 'exited' | 'timeout'

export interface EngineFailure {
  code: EngineFailureCode
  /** what happened, in plain words */
  reason: string
  /** what to do next */
  action: string
}

const RULES: Array<{ code: EngineFailureCode; re: RegExp; reason: string; action: string }> = [
  {
    code: 'permission',
    re: /cannot be opened because the developer cannot be verified|is damaged and can.t be opened|quarantine|Operation not permitted|\bEACCES\b|Permission denied/i,
    reason: 'The system did not allow the engine program to run (on a Mac, Gatekeeper blocks a program it has not verified).',
    action: 'On a Mac, open System Settings > Privacy & Security and choose Open Anyway for the engine, or install it again from setup; then Retry.',
  },
  {
    code: 'binary-missing',
    re: /\bENOENT\b.*\b(spawn|exec)|spawn .*ENOENT|is not installed|command not found|No such file or directory.*(bin|strata|ollama|llama|basalt|vllm)/i,
    reason: 'The engine program is missing: it is not installed, or it was moved or deleted.',
    action: 'Open setup and install the engine again.',
  },
  {
    code: 'port-in-use',
    re: /\bEADDRINUSE\b|address already in use|port .{0,40}(already )?in use|couldn.t bind|failed to bind|bind\(\) failed|is already used by another server/i,
    reason: 'The port the engine needs is already used by another program.',
    action: 'Quit the other program that uses the port (or stop the other engine), then Retry.',
  },
  {
    code: 'gpu-memory',
    re: /out of memory|\bOOM\b|cudaMalloc failed|failed to allocate|not enough (video |graphics |GPU )?memory|insufficient memory|does not fit/i,
    reason: 'The model does not fit in the graphics memory left on this computer.',
    action: 'Close other programs that use the graphics card, or choose a smaller model in setup; then Retry.',
  },
  {
    code: 'model-missing',
    re: /not downloaded yet|model file not found|failed to load model|unable to load model|no such file.*\.(gguf|basalt|safetensors)|model .{0,60}not found/i,
    reason: 'The model file is missing or could not be read.',
    action: 'Open setup and download the model again, then Retry.',
  },
  {
    code: 'timeout',
    re: /timed out|timeout|did not answer|did not become ready/i,
    reason: 'The engine started but did not answer in time.',
    action: 'A large model can take long to load: Retry, or choose a smaller model in setup.',
  },
  {
    code: 'exited',
    re: /exited with code|exited with SIG|was killed|crashed|exited/i,
    reason: 'The engine stopped on its own while starting.',
    action: 'Look at the log for the engine\'s last words, then Retry or open setup.',
  },
]

export function explainEngineFailure(message: string, lastLines: string[] = []): EngineFailure | null {
  // the engine's own last lines first (they name the real cause), then the
  // start error purr raised
  const texts = [...lastLines.slice(-40), message]
  for (const rule of RULES) {
    if (texts.some((t) => rule.re.test(t))) return { code: rule.code, reason: rule.reason, action: rule.action }
  }
  return null
}

/** The one line the UI shows: reason + action. */
export function failureText(f: EngineFailure): string {
  return `${f.reason} ${f.action}`
}
