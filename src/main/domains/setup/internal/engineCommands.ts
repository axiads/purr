/* Refactor C2: the default launch command per engine (section 5), moved verbatim from runner.ts. */
import { relative } from 'node:path'

/* ================= comanda implicita per motor (§5) ================= */

/**
 * §5 + row clarification: copilul Ollama primeste OLLAMA_HOST=127.0.0.1:<port>;
 * 11434 e doar default-ul de productie (docs.ollama.com/faq.md: "Ollama binds
 * 127.0.0.1 port 11434 by default. Change the bind address with the OLLAMA_HOST
 * environment variable"). Testele injectioneaza portul + binarul.
 */
export function ollamaServeCommand(binary: string, port: number): { binary: string; args: string[]; env: Record<string, string> } {
  return {
    binary,
    args: ['serve'],
    env: { OLLAMA_HOST: `127.0.0.1:${port}` },
  }
}

/**
 * §5: llama-server -m <gguf> --host 127.0.0.1 --port <free> -c <context>
 * --api-key <key>; flag-urile din tools/server/README.md (-m/--model, --host
 * default 127.0.0.1, --port, -c/--ctx-size, --api-key), citite in row 19.
 */
export function llamacppServerCommand(
  binary: string,
  opts: { modelPath: string; port: number; context: number; apiKey: string; alias?: string },
): { binary: string; args: string[]; env: Record<string, string> } {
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
 */
export function strataLaunchCommand(
  binary: string,
  opts: { family: string; model: string },
): { binary: string; args: string[]; env: Record<string, string> } {
  return { binary, args: ['launch', '--family', opts.family, '--model', opts.model, '--yes', '--no-tui'], env: {} }
}

/** §5 (row 20): stop = `strata launch --stop`, doar pentru un Strata pornit de purr. */
export function strataStopCommand(binary: string): { binary: string; args: string[]; env: Record<string, string> } {
  return { binary, args: ['launch', '--stop'], env: {} }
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
        kv: opts.kv ?? 'int8',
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
