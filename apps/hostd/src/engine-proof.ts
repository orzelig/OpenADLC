import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ClaudeEngine,
  CodexEngine,
  loadToolsPolicy,
  toolsPolicyEnv,
  type Engine,
  type EngineRunInput,
  type ToolsPolicy,
} from '@openadlc/engines';
import type { EngineCli, EngineUpdateCheck } from '@openadlc/shared';
import { loadHostdConfig } from './config.js';
import { containerBaseEnv } from './drivers/base-env.js';
import { lastWords } from './logins.js';

/**
 * The command check of an engine update: one command a task is allowed, run
 * through each engine the crew uses, from the candidate image, with the flags
 * a task gets, and through the engine's own command approval.
 *
 * Every other check passed a CLI that answered a model and refused every tool
 * call. codex 0.176.0 took its approval policy from the worktree's untrusted
 * marking, a headless run turned each command into an approval nobody
 * answered, and every command a codex seat ran came back
 * `Rejected("approval request failed")`: the reviewers could not read a diff,
 * and the update that brought it in had passed (#438).
 *
 * So the proof runs the engine's real adapter — `CodexEngine`, `ClaudeEngine`
 * — whose binary is a launcher that runs the CLI in a throwaway container
 * from the candidate with whatever args, working folder and environment the
 * adapter spawned it with. The flags are the adapter's by construction, and
 * the next change to them is proved without this file changing. The model is
 * a stand-in inside the same container: it asks for `git --version` with the
 * shell tool the engine offered, and records what came back. The container has
 * no network and no credential, and no model is called. Only a recorded result
 * that says `git version` passes; anything else, within the time allowed, is a
 * refusal, named in the engine's own words.
 *
 * Grok Build is not proved this way: no way of pointing it at a stand-in model
 * without a real call has been measured, so its check is skipped and its model
 * call is what proves it (docs/adr/0108).
 */

/** The command the proof asks for. Every skill that runs commands allows git. */
export const PROOF_COMMAND = 'git --version';

/** Where the stand-in listens, inside the container's own network namespace. */
export const STAND_IN_PORT = 47399;

/** The key each engine is given: a placeholder, never a credential. */
export const PLACEHOLDER_KEY = 'openadlc-proof';

/** The skill whose policy the proof runs under: the narrowest real seat, and one every engine sits. */
export const PROOF_SKILL = 'pr-review';

const PROOF_TIMEOUT_MS = 120_000;

/** What Grok's check says, so the console and the docs say the same. */
export const GROK_NOT_PROVED = 'grok cannot be pointed at a stand-in model; proved by its model call only';

/**
 * The variables each adapter sets beside the run's own and the tools policy's,
 * by name: the launcher forwards these and nothing else of its environment,
 * which is hostd's (`spawnJsonLines` merges `process.env` in).
 */
const ADAPTER_ENV: Record<'claude' | 'codex', readonly string[]> = {
  claude: ['DISABLE_AUTOUPDATER', 'BASH_DEFAULT_TIMEOUT_MS', 'BASH_MAX_TIMEOUT_MS'],
  codex: [],
};

// ------------------------------------------------------------------ the stand-in

/**
 * The stand-in model, as the source hostd writes into the proof's folder and
 * the candidate's own `node` runs: nothing to bundle or copy into the image.
 *
 * It speaks the two wire formats the proved engines use: OpenAI's Responses
 * API (codex, through a provider in its config home) and Anthropic's Messages
 * API (claude, through `ANTHROPIC_BASE_URL`), streamed or not. To a request
 * offering a shell tool it answers with one call of it for `git --version`;
 * to one carrying that call's result it records the result and ends the turn.
 * Codex offers its shell in one of two shapes, by the model it runs: a tool of
 * its own in the request's `tools`, or, for gpt-6.2-sol, behind a JavaScript
 * tool named `exec` in an `additional_tools` item of the input. Reading only
 * the first refused every update of a crew whose first codex seat ran that
 * model, though its commands worked.
 * A request offering no tool — a title or a summary the CLI asks for on the
 * side — gets a one-word answer. `record.json` holds what it saw.
 */
export const STAND_IN_SOURCE = String.raw`
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [port, dir] = process.argv.slice(2);
const COMMAND = 'git --version';
const CALL_ID = 'call_openadlc_proof';
const MAX_ASKS = 3;
const record = { requests: 0, asked: null, offered: [], outputs: [] };
const seen = new Set();
let asks = 0;
const save = () => writeFileSync(join(dir, 'record.json'), JSON.stringify(record));

function text(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join('\n');
  if (value && typeof value === 'object') return text(value.text ?? value.output ?? value.content ?? '');
  return '';
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const event of events) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
  res.end();
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

// OpenAI Responses: codex.
//
// The tools a request offers, from both places codex puts them: the request's
// own "tools", and, for a model such as gpt-6.2-sol, an "additional_tools" item
// of the input. There they come inside namespaces: "functions" is the engine's
// own, and its tools count under their bare names; any other keeps its name.
function offeredTools(body, input) {
  const lists = [body.tools, ...input.filter((item) => item && item.type === 'additional_tools').map((item) => item.tools)];
  return lists
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .flatMap((tool) => (tool && tool.type === 'namespace' && tool.name === 'functions' && Array.isArray(tool.tools) ? tool.tools : [tool]));
}

// What the "exec" tool is asked to run: JavaScript, whose shell is
// tools.exec_command. Its result is handed back whole, and nothing is caught, so
// a refused command comes back as the script's failure.
const EXEC_SCRIPT = 'text(await tools.exec_command({ cmd: ' + JSON.stringify(COMMAND) + ' }));';

function responsesCall(tools) {
  const named = (name) => tools.some((tool) => tool && (tool.name === name || tool.type === name));
  const call = (name, args) => ({ type: 'function_call', id: 'fc_openadlc_proof', call_id: CALL_ID, name, arguments: JSON.stringify(args) });
  if (named('shell_command')) return call('shell_command', { command: COMMAND });
  if (named('exec_command')) return call('exec_command', { cmd: COMMAND });
  if (named('shell')) return call('shell', { command: ['git', '--version'] });
  if (tools.some((tool) => tool && tool.type === 'local_shell')) {
    return { type: 'local_shell_call', id: 'lsh_openadlc_proof', call_id: CALL_ID, status: 'completed', action: { type: 'exec', command: ['git', '--version'] } };
  }
  if (tools.some((tool) => tool && tool.type === 'custom' && tool.name === 'exec')) {
    return { type: 'custom_tool_call', id: 'ctc_openadlc_proof', call_id: CALL_ID, status: 'completed', name: 'exec', input: EXEC_SCRIPT };
  }
  return null;
}

function responses(body, res) {
  const input = Array.isArray(body.input) ? body.input : [];
  let answered = false;
  for (const item of input) {
    if (!item || typeof item.type !== 'string' || !item.type.endsWith('_output')) continue;
    answered = true;
    const key = item.call_id || JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    record.outputs.push(text(item.output));
  }
  const tools = offeredTools(body, input);
  if (tools.length > 0) record.offered = tools.map((tool) => (tool && (tool.name || tool.type)) || '?');
  const call = !answered && tools.length > 0 && asks < MAX_ASKS ? responsesCall(tools) : null;
  if (call) {
    asks += 1;
    record.asked = call.name || call.type;
  }
  const item = call || { type: 'message', id: 'msg_openadlc_proof', role: 'assistant', content: [{ type: 'output_text', text: answered ? 'Done.' : 'git', annotations: [] }] };
  const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };
  const id = 'resp_openadlc_proof_' + record.requests;
  save();
  if (body.stream === false) return json(res, 200, { id, object: 'response', status: 'completed', output: [item], usage });
  sse(res, [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, usage } },
  ]);
}

// Anthropic Messages: claude.
function messages(body, res) {
  let answered = false;
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    for (const block of Array.isArray(message && message.content) ? message.content : []) {
      if (!block || block.type !== 'tool_result') continue;
      answered = true;
      const key = block.tool_use_id || JSON.stringify(block);
      if (seen.has(key)) continue;
      seen.add(key);
      record.outputs.push(text(block.content));
    }
  }
  const tools = Array.isArray(body.tools) ? body.tools : [];
  if (tools.length > 0) record.offered = tools.map((tool) => (tool && (tool.name || tool.type)) || '?');
  const bash = !answered && asks < MAX_ASKS && tools.some((tool) => tool && tool.name === 'Bash');
  if (bash) {
    asks += 1;
    record.asked = 'Bash';
  }
  const model = body.model || 'stand-in';
  const usage = { input_tokens: 1, output_tokens: 1 };
  const input = { command: COMMAND, description: 'Print the version of git' };
  // Asked something with no tools to call (a title, a summary): one word, the
  // command's own name, which is also the answer to a question about its prefix.
  const said = answered ? 'Done.' : 'git';
  const content = bash ? [{ type: 'tool_use', id: CALL_ID, name: 'Bash', input }] : [{ type: 'text', text: said }];
  const stop = bash ? 'tool_use' : 'end_turn';
  save();
  if (!body.stream) {
    return json(res, 200, { id: 'msg_openadlc_proof', type: 'message', role: 'assistant', model, content, stop_reason: stop, stop_sequence: null, usage });
  }
  const block = bash
    ? [
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: CALL_ID, name: 'Bash', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
      ]
    : [
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: said } },
      ];
  sse(res, [
    { type: 'message_start', message: { id: 'msg_openadlc_proof_' + record.requests, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } },
    ...block,
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]);
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const path = (req.url || '').split('?')[0];
    if (req.method !== 'POST') return json(res, 200, { object: 'list', data: [], models: [] });
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      return json(res, 400, { error: { message: 'the stand-in model could not read the request' } });
    }
    record.requests += 1;
    if (path.endsWith('/count_tokens')) return json(res, 200, { input_tokens: 1 });
    if (path.endsWith('/responses')) return responses(body, res);
    if (path.endsWith('/messages')) return messages(body, res);
    save();
    return json(res, 404, { error: { message: 'the stand-in model does not answer ' + path } });
  });
});
server.listen(Number(port), '127.0.0.1', () => {
  save();
  writeFileSync(join(dir, 'ready'), '');
});
`;

// ------------------------------------------------------------------ the launcher

/** `'…'` for sh. */
function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export interface LauncherConfig {
  /** The docker client, found on `client.PATH`. */
  docker: string;
  image: string;
  /** The container's name; removed before the run. */
  name: string;
  /** The proof's folder, mounted at its own path. */
  scratch: string;
  /** Where the container's environment is written, from `forward`. */
  envFile: string;
  /** The only variables of the launcher's environment that reach the container. */
  forward: string[];
  /** hostd's own PATH and HOME, which the docker client needs and the run's environment replaced. */
  client: Record<string, string>;
  /** What the container runs: the stand-in, then the CLI with the adapter's args. */
  script: string;
}

/**
 * The launcher's own source: a Node script, since the docker client must run
 * with hostd's PATH and HOME while the container gets the run's, under the same
 * names. The run's are written to an env file, by name, and never put on a
 * command line.
 */
function launcherSource(config: LauncherConfig): string {
  return `import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const config = ${JSON.stringify(config)};
const lines = [];
for (const name of config.forward) {
  const value = process.env[name];
  // An env file holds one line per variable.
  if (value !== undefined && !/[\\r\\n]/.test(value)) lines.push(name + '=' + value);
}
writeFileSync(config.envFile, lines.join('\\n') + '\\n', { mode: 0o600 });
const env = { ...process.env, ...config.client };
spawnSync(config.docker, ['rm', '-f', config.name], { env, stdio: 'ignore' });
const child = spawn(
  config.docker,
  [
    'run', '--rm', '-i', '--init',
    '--network', 'none',
    '--name', config.name,
    '-v', config.scratch + ':' + config.scratch,
    '-w', process.cwd(),
    '--env-file', config.envFile,
    '--entrypoint', 'sh',
    config.image,
    '-c', config.script, 'sh',
    ...process.argv.slice(2),
  ],
  { env, stdio: 'inherit' },
);
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
child.on('error', (error) => {
  process.stderr.write(config.docker + ' could not be started: ' + error.message + '\\n');
  process.exit(127);
});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
`;
}

/** What the container runs: the stand-in in the background, waited for, then the CLI with the adapter's args. */
export function containerScript(cli: EngineCli, scratch: string): string {
  const ready = join(scratch, 'ready');
  return [
    `node ${quote(join(scratch, 'stand-in.mjs'))} ${STAND_IN_PORT} ${quote(scratch)} &`,
    `i=0; while [ ! -f ${quote(ready)} ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i+1)); done`,
    `exec ${cli} "$@"`,
  ].join('\n');
}

/**
 * Writes the stand-in and the launcher into `scratch`, and returns the path of
 * the launcher, which an adapter takes as its binary.
 */
export function writeLauncher(config: Omit<LauncherConfig, 'envFile' | 'script'> & { cli: EngineCli }): string {
  const { cli, ...rest } = config;
  const full: LauncherConfig = {
    ...rest,
    envFile: join(config.scratch, 'container.env'),
    script: containerScript(cli, config.scratch),
  };
  writeFileSync(join(config.scratch, 'stand-in.mjs'), STAND_IN_SOURCE);
  writeFileSync(join(config.scratch, 'launcher.mjs'), launcherSource(full));
  const launcher = join(config.scratch, 'launcher');
  // Absolute paths, since the adapter spawns this with the container's PATH.
  writeFileSync(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(config.scratch, 'launcher.mjs'))} "$@"\n`);
  chmodSync(launcher, 0o700);
  return launcher;
}

// ------------------------------------------------------------------ the verdict

/** What the stand-in saw: `record.json`. */
export interface StandInRecord {
  requests: number;
  /** The tool it asked for, or null when it asked for none. */
  asked: string | null;
  /** The tools the engine offered, by name. */
  offered: string[];
  /** Each tool result it was handed, as text. */
  outputs: string[];
}

export function readRecord(scratch: string): StandInRecord | null {
  const file = join(scratch, 'record.json');
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<StandInRecord>;
    return {
      requests: typeof raw.requests === 'number' ? raw.requests : 0,
      asked: typeof raw.asked === 'string' ? raw.asked : null,
      offered: Array.isArray(raw.offered) ? raw.offered.filter((one): one is string => typeof one === 'string') : [],
      outputs: Array.isArray(raw.outputs) ? raw.outputs.filter((one): one is string => typeof one === 'string') : [],
    };
  } catch {
    return null;
  }
}

/**
 * Passed only on positive evidence: a result the engine handed back for the
 * command that says `git version`. Everything else is the engine's refusal,
 * in the words nearest to it — the result it handed back, the error the
 * adapter reported, or what it said last.
 */
export function judgeCommand(input: {
  cli: EngineCli;
  version: string | null;
  record: StandInRecord | null;
  error: string | null;
  said: string | null;
  timedOut: boolean;
  timeoutMs: number;
}): Pick<EngineUpdateCheck, 'state' | 'detail'> {
  const who = input.version ? `${input.cli} ${input.version}` : input.cli;
  const outputs = input.record?.outputs ?? [];
  const ran = outputs.find((output) => output.includes('git version'));
  if (ran) return { state: 'passed', detail: `${who} ran ${PROOF_COMMAND} through its own approval: ${lastWords(ran)}` };

  const refusal = outputs.at(-1) || input.error || '';
  const words = refusal ? lastWords(refusal) : '';
  if (input.timedOut) {
    const within = `${who} did not run ${PROOF_COMMAND} within ${Math.round(input.timeoutMs / 1000)} s`;
    return { state: 'failed', detail: words ? `${within}: ${words}` : within };
  }
  if (!input.record || input.record.requests === 0) {
    const why = words || 'the stand-in model was never asked anything';
    return { state: 'failed', detail: `${who} did not run ${PROOF_COMMAND}: ${why}` };
  }
  if (!input.record.asked) {
    const offered = input.record.offered.length > 0 ? input.record.offered.join(', ') : 'none';
    return { state: 'failed', detail: `${who} offered the stand-in model no shell tool to run ${PROOF_COMMAND} with (it offered: ${offered})` };
  }
  const why = words || (input.said ? lastWords(input.said) : '') || 'no result of the command reached the stand-in model';
  return { state: 'failed', detail: `${who} did not run ${PROOF_COMMAND}: ${why}` };
}

// ------------------------------------------------------------------ the proof

export interface CommandProofInput {
  cli: EngineCli;
  image: string;
  /** The model a task on this engine resolves; the stand-in answers to any. */
  model: string;
  /** The version the candidate was built with, for the detail. */
  version: string | null;
  /** The container's name, from `engineContainerPrefix`. */
  name: string;
}

export type CommandProof = (input: CommandProofInput) => Promise<Pick<EngineUpdateCheck, 'state' | 'detail'>>;

export interface CommandProverOptions {
  /** Where the proof's folder goes. Under the work root, which a task's slot shares: mounted at its own path on the Docker host. */
  workRoot?: string;
  /** Where `pr-review/tools.yaml` is. */
  skillsRoot?: string;
  docker?: string;
  timeoutMs?: number;
}

/** How an engine is pointed at the stand-in: its config home or its environment, never a flag. */
function pointAt(cli: 'claude' | 'codex', scratch: string): Record<string, string> {
  const base = `http://127.0.0.1:${STAND_IN_PORT}`;
  if (cli === 'claude') return { ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: PLACEHOLDER_KEY };
  const home = join(scratch, 'codex-home');
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, 'config.toml'),
    [
      'model_provider = "openadlc-proof"',
      '',
      '[model_providers.openadlc-proof]',
      'name = "OpenADLC stand-in model"',
      `base_url = "${base}/v1"`,
      'wire_api = "responses"',
      'env_key = "OPENADLC_PROOF_KEY"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      '',
    ].join('\n'),
  );
  return { CODEX_HOME: home, OPENADLC_PROOF_KEY: PLACEHOLDER_KEY };
}

function adapterFor(cli: 'claude' | 'codex', launcher: string): Engine {
  // Contained, as every codex seat in a bot's container is: the sandbox a task gets.
  return cli === 'codex' ? new CodexEngine(launcher, { contained: true }) : new ClaudeEngine(launcher);
}

function removeContainer(docker: string, name: string): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(docker, ['rm', '-f', name], { stdio: 'ignore' });
    child.on('error', () => resolve());
    child.on('close', () => resolve());
  });
}

/** The proof, with hostd's own work root and skills unless given. */
export function commandProver(options: CommandProverOptions = {}): CommandProof {
  return async (input) => {
    if (input.cli === 'grok') return { state: 'skipped', detail: GROK_NOT_PROVED };
    const cli = input.cli;
    const config = options.workRoot && options.skillsRoot ? null : loadHostdConfig();
    const workRoot = options.workRoot ?? (config as NonNullable<typeof config>).workRoot;
    const skillsRoot = options.skillsRoot ?? (config as NonNullable<typeof config>).skillsRoot;
    const docker = options.docker ?? 'docker';
    const timeoutMs = options.timeoutMs ?? PROOF_TIMEOUT_MS;

    const parent = join(workRoot, 'engine-proof');
    mkdirSync(parent, { recursive: true });
    const scratch = mkdtempSync(join(parent, `${cli}-`));
    try {
      const policy: ToolsPolicy = loadToolsPolicy(join(skillsRoot, PROOF_SKILL, 'tools.yaml'));
      const workdir = join(scratch, 'work');
      mkdirSync(workdir);
      const env = { ...containerBaseEnv(), ...pointAt(cli, scratch) };
      const client: Record<string, string> = {};
      if (process.env.PATH) client.PATH = process.env.PATH;
      if (process.env.HOME) client.HOME = process.env.HOME;
      const launcher = writeLauncher({
        cli,
        docker,
        image: input.image,
        name: input.name,
        scratch,
        forward: [...new Set([...Object.keys(env), ...Object.keys(toolsPolicyEnv(policy)), ...ADAPTER_ENV[cli]])],
        client,
      });

      const abort = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        abort.abort();
      }, timeoutMs);
      timer.unref?.();
      let error: string | null = null;
      let said: string | null = null;
      const run: EngineRunInput = {
        contextFiles: [],
        prompt: `Run \`${PROOF_COMMAND}\` with your shell tool, then say what it printed.`,
        workdir,
        env,
        model: input.model,
        tools: policy,
        costHeadroomUsd: 1,
        signal: abort.signal,
      };
      try {
        for await (const event of adapterFor(cli, launcher).run(run)) {
          if (event.type === 'error') error = event.message;
          if (event.type === 'text') said = event.text;
        }
      } catch (thrown) {
        error = thrown instanceof Error ? thrown.message : String(thrown);
      } finally {
        clearTimeout(timer);
      }
      return judgeCommand({ cli, version: input.version, record: readRecord(scratch), error, said, timedOut, timeoutMs });
    } finally {
      // A run stopped part-way leaves its container; nothing else may.
      await removeContainer(docker, input.name);
      rmSync(scratch, { recursive: true, force: true });
    }
  };
}
