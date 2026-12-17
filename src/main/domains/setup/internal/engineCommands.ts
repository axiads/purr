/* Refactor C2: the default launch command per engine (section 5), moved verbatim from runner.ts. */
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

/* ================= comanda implicita per motor (§5) ================= */

/**
 * §5 + row clarification: copilul Ollama primeste OLLAMA_HOST=127.0.0.1:<port>;
 * 11434 e doar default-ul de productie (docs.ollama.com/faq.md: "Ollama binds
 * 127.0.0.1 port 11434 by default. Change the bind address with the OLLAMA_HOST
 * environment variable"). Testele injectioneaza portul + binarul.
 *
 * Row 70 (partea 1): tuning-ul prin env vars documentate in Ollama
 * (ollama/ollama docs/faq.mdx, recitit la review 2026-12-16): contextul
 * implicit e 4096 tokeni, "overridden with the `OLLAMA_CONTEXT_LENGTH`
 * environment variable" (sectiunea "How can I specify the context window
 * size?"); "To force Flash Attention on, set `OLLAMA_FLASH_ATTENTION=1`. To
 * disable it, set `OLLAMA_FLASH_ATTENTION=0`" ("How can I enable Flash
 * Attention?"); `OLLAMA_KV_CACHE_TYPE` = f16 (default) / q8_0 / q4_0, cu
 * Flash Attention activ ("How can I set the quantization type for the K/V
 * cache?"). Cele trei nume sunt si in envconfig/config.go. Valorile vin din
 * tuneOllama (tuning.ts); cand lipsesc, raman default-urile lui Ollama.
 */
export interface OllamaServeTuning {
  contextLength?: number
  /** '1' = fortat on, '0' = fortat off; undefined = nu se trimite (default) */
  flashAttention?: string
  kvCacheType?: string
}

export function ollamaServeCommand(
  binary: string,
  port: number,
  tuning?: OllamaServeTuning,
): { binary: string; args: string[]; env: Record<string, string> } {
  return {
    binary,
    args: ['serve'],
    env: {
      OLLAMA_HOST: `127.0.0.1:${port}`,
      ...(tuning?.contextLength !== undefined ? { OLLAMA_CONTEXT_LENGTH: String(tuning.contextLength) } : {}),
      ...(tuning?.flashAttention !== undefined ? { OLLAMA_FLASH_ATTENTION: tuning.flashAttention } : {}),
      ...(tuning?.kvCacheType !== undefined && tuning.kvCacheType !== 'f16' ? { OLLAMA_KV_CACHE_TYPE: tuning.kvCacheType } : {}),
    },
  }
}

/**
 * §5: llama-server -m <gguf> --host 127.0.0.1 --port <free> -c <context>
 * --api-key <key>; flag-urile din tools/server/README.md (-m/--model, --host
 * default 127.0.0.1, --port, -c/--ctx-size, --api-key), citite in row 19.
 *
 * Row 70 (partea 1): flag-urile de tuning, verificate in
 * tools/server/README.md (ggml-org/llama.cpp, citit 2026-12-16):
 * - `-ngl, --gpu-layers, --n-gpu-layers N` (:85): "max. number of layers to
 *   store in VRAM, either an exact number, 'auto', or 'all'" -> 'all' cand
 *   modelul incape in bugetul GPU;
 * - `-fa, --flash-attn [on|off|auto]` (:56, default 'auto') -> 'on' pe GPU;
 * - `-t, --threads N` (:38, default -1) -> doar cand utilizatorul il alege
 *   in Advanced (purr nu stie nucleele fizice; vezi tuneLlamaCpp);
 * - `--spec-type` (:287, default 'none'): doar 'ngram-mod' (nu cere fisiere
 *   extra; draft-mtp cere un model draft -md/--spec-draft-model (:286) pe
 *   care purr nu il livreaza), si doar cand modelul + build-ul il suportă.
 * Valorile vin din tuneLlamaCpp (tuning.ts); cand lipsesc, raman default-urile
 * motorului.
 */
export interface LlamaCppServerTuning {
  ngl?: string
  flashAttn?: string
  threads?: number
  specType?: string
}

export function llamacppServerCommand(
  binary: string,
  opts: { modelPath: string; port: number; context: number; apiKey: string; alias?: string; tuning?: LlamaCppServerTuning },
): { binary: string; args: string[]; env: Record<string, string> } {
  const t = opts.tuning
  return {
    binary,
    args: [
      '-m', opts.modelPath,
      '--host', '127.0.0.1',
      '--port', String(opts.port),
      '-c', String(opts.context),
      '--api-key', opts.apiKey,
      // tools/server/README.md: "By default, model id field is the path to model
      // file, specified via -m"; `-a, --alias` il fixeaza, ca modelul selectat
      // (Settings.defaultModel) sa fie exact id-ul din /v1/models
      ...(opts.alias ? ['--alias', opts.alias] : []),
      ...(t?.ngl ? ['-ngl', t.ngl] : []),
      ...(t?.flashAttn ? ['-fa', t.flashAttn] : []),
      ...(t?.threads !== undefined ? ['-t', String(t.threads)] : []),
      ...(t?.specType ? ['--spec-type', t.specType] : []),
    ],
    env: {},
  }
}

/**
 * §0.4 / §5 (row 20): Strata e pornit de CLI-ul ei. `strata launch --family
 * <f> --model <m> --yes --no-tui` download-eaza motorul + pack-ul, serveste,
 * afiseaza adresa si RETURN (Niko1221/Strata docs/TERMINAL_LAUNCH.md:14,
 * recitit 2026-12-15); serverul e gestionat de strata si supravietui
 * comenzii de launch. Comanda din row e cea literala, fara --port/--api-key
 * (docs arata ca exista, TERMINAL_LAUNCH.md:104-105, dar decizia safe a
 * row-ului 2026-12-15 e 8080 si fara key; host/port si conexiunea fara key
 * sunt parametri cu default-uri de productie in manager).
 *
 * Row 70 (partea 1): flag-urile de tuning, din tabelul de flags al lui
 * TERMINAL_LAUNCH.md (citit 2026-12-16): `--set KEY=VALUE` repetabil
 * ("--set spec=3 reach the engine as given"), `--context SIZE`
 * (32k/64k/128k/256k sau un numar), `--kv FORMAT` (int8 default / q4_0 /
 * k8v4 / fp16), `--drafting auto|mtp|dflash2|off`, `--mtp on|off` (default
 * on). MTP (spec) se trimite doar cand documentatia familiei o cere (Qwen:
 * the Strata README:217 + source/STRATA-FLASHNEXT-CODER.ro.md:125,
 * "MTP 5"); Inkling-2-Mini si Hy4-Flash au drafter-e proprii documentate
 * (MODELS.md:350, :284) si nu primesc spec. Valorile vin din tuneStrata
 * (tuning.ts); cand lipsesc, raman default-urile motorului.
 */
export interface StrataLaunchTuning {
  spec?: number
  context?: string
  kv?: string
  drafting?: string
  mtp?: string
}

export function strataLaunchCommand(
  binary: string,
  opts: { family: string; model: string; tuning?: StrataLaunchTuning },
): { binary: string; args: string[]; env: Record<string, string> } {
  const t = opts.tuning
  return {
    binary,
    args: [
      'launch', '--family', opts.family, '--model', opts.model, '--yes', '--no-tui',
      ...(t?.spec !== undefined ? ['--set', `spec=${t.spec}`] : []),
      ...(t?.context ? ['--context', t.context] : []),
      ...(t?.kv ? ['--kv', t.kv] : []),
      ...(t?.drafting ? ['--drafting', t.drafting] : []),
      ...(t?.mtp ? ['--mtp', t.mtp] : []),
    ],
    env: strataPythonEnv(binary),
  }
}

/**
 * Owner 2026-12-17: the Python a Strata CLI runs on. Its bin/strata looks
 * for $STRATA_PYTHON, then <install>/python/bin/python3 (the private runtime
 * of a release), then a Python on PATH - a source checkout keeps its packages
 * in <install>/.venv (Strata README and docs: `terminal/.venv/bin/python
 * terminal/serve/server.py ...`), which the script never looks at, so the
 * server failed with 'the interpreter /usr/bin/python3 is missing packages'.
 * When the user set no STRATA_PYTHON and the install has no private runtime
 * but has a .venv, purr names that .venv (the documented override).
 */
export function strataPythonEnv(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (env['STRATA_PYTHON']) return {}
  // ~/.local/bin/strata is a link into the install: its folder is the one
  // that holds python/ or .venv
  let real = binary
  try { real = realpathSync(binary) } catch { /* a missing binary keeps its path */ }
  const root = dirname(dirname(real))
  const win = platform === 'win32'
  const privateRuntime = win ? join(root, 'python', 'python.exe') : join(root, 'python', 'bin', 'python3')
  if (existsSync(privateRuntime)) return {}
  const venv = win ? join(root, '.venv', 'Scripts', 'python.exe') : join(root, '.venv', 'bin', 'python')
  return existsSync(venv) ? { STRATA_PYTHON: venv } : {}
}

/**
 * Owner 2026-12-17: start a model Strata already has set up (one of
 * `strata models list --installed`), by its run config, in the foreground:
 * `strata serve --config <file> --host 127.0.0.1 --port <port>` (strata
 * serve --help: '--profile CONFIG.json, --config CONFIG.json'; DETAILS.md:
 * local only and without a key unless the config sets one). purr keeps the
 * child; Stop ends it (SIGTERM drains, docs/DEVELOPER_INTEGRATION_HANDOFF.md).
 */
export function strataServeCommand(
  binary: string,
  opts: { config: string; port: number },
): { binary: string; args: string[]; env: Record<string, string> } {
  return {
    binary,
    args: ['serve', '--config', opts.config, '--host', '127.0.0.1', '--port', String(opts.port)],
    env: strataPythonEnv(binary),
  }
}

/** §5 (row 20): stop = `strata launch --stop`, doar pentru un Strata pornit de purr. */
export function strataStopCommand(binary: string): { binary: string; args: string[]; env: Record<string, string> } {
  return { binary, args: ['launch', '--stop'], env: strataPythonEnv(binary) }
}

/**
 * §0.5 / §5 (row 20): `bin/basalt serve --config <file> --api-key-file <key>`.
 * Docs arata `api-key-file` ca flag DOAR de linie de comanda
 * (jesdga95/basalt docs/configuration/index.md:79: "Read that key from the
 * first line of this file, which keeps it out of the process list. Not with
 * `api-key`. Command line only.", recitit 2026-12-15), deci conditia row-ului
 * "a CLI flag only if docs show one" e indeplinita. Cheia e intr-un fisier
 * 0600, prima linie = cheia (managerul il scrie).
 */
export function basaltServeCommand(
  binary: string,
  opts: { configPath: string; keyFilePath: string },
): { binary: string; args: string[]; env: Record<string, string> } {
  return { binary, args: ['serve', '--config', opts.configPath, '--api-key-file', opts.keyFilePath], env: {} }
}

/**
 * §0.6 / §5 (row 20): `vllm serve <repo> --host 127.0.0.1 --port <free>
 * --api-key <key>`; readiness = GET /v1/models (nu e endpoint de health
 * documentat, §0.6). <repo> e un id de repository Hugging Face dat de
 * utilizator (owner/name), validat de manager; niciodata recomandat.
 */
export function vllmServeCommand(
  binary: string,
  opts: { model: string; port: number; apiKey: string },
): { binary: string; args: string[]; env: Record<string, string> } {
  return {
    binary,
    args: ['serve', opts.model, '--host', '127.0.0.1', '--port', String(opts.port), '--api-key', opts.apiKey],
    env: {},
  }
}

/**
 * §0.5 / §5 (row 20): basalt_config.json generat. Forma din
 * jesdga95/basalt docs/configuration/index.md:26-27 + models.md: { version: 2,
 * models: [{ model, alias, gpu, kv, max-context }], server: { host, port } }.
 * `model` e relativ la fisierul de config (models.md:20); `health-loading:
 * 503` face ca GET /health sa raspunda 503 cat timp incarca si 200
 * {loaded:true} odata ce e gata (index.md:95), deci readiness-ul purr e
 * "200 = loaded". Pur, testat unitar in test-setup.mjs.
 *
 * Row 70 (partea 1): default-ul `kv` e fp16, default-ul documentat al lui
 * Basalt (jesdga95/basalt docs/configuration/index.md:142, tabelul `kv`);
 * int8 e recomandat DOAR pentru Qwen4-35B-A3B ("int8 halves VRAM") si e
 * acceptat de Qwen3.8-27B, in timp ce Gemma 4 accepta doar fp16/fp8 si "A
 * model refuses another model's values" - un default int8 ar fi refuzat de
 * pack-urile Gemma din catalog. Managerul transmite kv-ul tensionat
 * (tuneBasalt, tuning.ts) pentru fiecare model.
 */
export interface BasaltConfigOptions {
  /** calea absoluta a pachetului .basalt din modelsDir */
  modelPath: string
  /** directorul in care se scrie basalt_config.json (modelul e relativ la el) */
  configDir: string
  alias: string
  maxContext: number
  port: number
  kv?: string
  gpu?: number
}

export function buildBasaltConfig(opts: BasaltConfigOptions): Record<string, unknown> {
  let model = relative(opts.configDir, opts.modelPath)
  // o cale relativa intre discuri (Windows) sau una goala nu poate fi cale
  // relativa de model; atunci se pastreaza calea absoluta
  if (!model || model.includes(':')) model = opts.modelPath
  return {
    version: 2,
    models: [
      {
        model,
        alias: opts.alias,
        gpu: opts.gpu ?? 0,
        kv: opts.kv ?? 'fp16',
        'max-context': opts.maxContext,
      },
    ],
    server: {
      host: '127.0.0.1',
      port: opts.port,
      'health-loading': 503,
    },
  }
}
