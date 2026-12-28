import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  commandProver,
  GROK_NOT_PROVED,
  judgeCommand,
  STAND_IN_SOURCE,
  type StandInRecord,
} from './engine-proof.js';

const SKILLS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'crew', 'skills');
const REFUSAL = 'Rejected("approval request failed")';

// ------------------------------------------------------------------ the verdict

describe('the verdict on an engine’s command', () => {
  const record = (partial: Partial<StandInRecord> = {}): StandInRecord => ({
    requests: 2,
    asked: 'shell',
    offered: ['shell', 'apply_patch'],
    outputs: [],
    ...partial,
  });
  const judge = (partial: Partial<Parameters<typeof judgeCommand>[0]> = {}) =>
    judgeCommand({ cli: 'codex', version: '0.176.0', record: record(), error: null, said: null, timedOut: false, timeoutMs: 120_000, ...partial });

  it('passes only on a result that says git version', () => {
    expect(judge({ record: record({ outputs: ['git version 2.39.5\n'] }) })).toEqual({
      state: 'passed',
      detail: 'codex 0.176.0 ran git --version through its own approval: git version 2.39.5',
    });
  });

  it('fails a refused command, naming the engine and quoting the refusal', () => {
    expect(judge({ record: record({ outputs: [REFUSAL] }) })).toEqual({
      state: 'failed',
      detail: `codex 0.176.0 did not run git --version: ${REFUSAL}`,
    });
  });

  it('fails when nothing came back, in the adapter’s words when it has some', () => {
    expect(judge()).toEqual({ state: 'failed', detail: 'codex 0.176.0 did not run git --version: no result of the command reached the stand-in model' });
    expect(judge({ error: `engine exited 1: ${REFUSAL}` }).detail).toBe(`codex 0.176.0 did not run git --version: engine exited 1: ${REFUSAL}`);
    expect(judge({ record: null, error: 'engine exited 125: Unable to find image' })).toEqual({
      state: 'failed',
      detail: 'codex 0.176.0 did not run git --version: engine exited 125: Unable to find image',
    });
    expect(judge({ record: null }).detail).toBe('codex 0.176.0 did not run git --version: the stand-in model was never asked anything');
  });

  it('fails a run that ran out of time', () => {
    expect(judge({ timedOut: true })).toEqual({ state: 'failed', detail: 'codex 0.176.0 did not run git --version within 120 s' });
  });

  it('fails an engine that offered no shell tool, and says what it offered', () => {
    expect(judge({ record: record({ asked: null, offered: ['apply_patch'] }) }).detail).toBe(
      'codex 0.176.0 offered the stand-in model no shell tool to run git --version with (it offered: apply_patch)',
    );
  });
});

// ------------------------------------------------------------------ the stand-in

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

describe('the stand-in model', () => {
  let dir: string;
  let base: string;
  let stop: () => void;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'openadlc-stand-in-'));
    writeFileSync(join(dir, 'stand-in.mjs'), STAND_IN_SOURCE);
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [join(dir, 'stand-in.mjs'), String(port), dir], { stdio: 'ignore' });
    stop = () => child.kill();
    for (let tries = 0; tries < 100 && !existsSync(join(dir, 'ready')); tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  });

  afterEach(() => {
    stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((answer) => answer.text());
  const recorded = (): StandInRecord => JSON.parse(readFileSync(join(dir, 'record.json'), 'utf8')) as StandInRecord;
  /** The `data:` lines of an SSE answer. */
  const events = (text: string) =>
    text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);

  it('asks codex, over the Responses API, for git --version with the shell tool it offered, and records the result', async () => {
    const first = events(await post('/v1/responses', { stream: true, tools: [{ type: 'function', name: 'shell' }, { type: 'custom', name: 'apply_patch' }], input: [] }));
    expect(first.map((event) => event.type)).toEqual(['response.created', 'response.output_item.done', 'response.completed']);
    expect(first[1]?.item).toMatchObject({ type: 'function_call', name: 'shell', call_id: 'call_openadlc_proof', arguments: '{"command":["git","--version"]}' });

    const second = events(
      await post('/v1/responses', {
        stream: true,
        tools: [{ type: 'function', name: 'shell' }],
        input: [{ type: 'function_call', call_id: 'call_openadlc_proof' }, { type: 'function_call_output', call_id: 'call_openadlc_proof', output: REFUSAL }],
      }),
    );
    expect(second[1]?.item).toMatchObject({ type: 'message', role: 'assistant' });
    expect(recorded()).toEqual({ requests: 2, asked: 'shell', offered: ['shell'], outputs: [REFUSAL] });
  });

  it('uses whichever shell tool codex offers', async () => {
    const asked = async (tools: unknown[]) => events(await post('/v1/responses', { stream: true, tools, input: [] }))[1]?.item;
    expect(await asked([{ type: 'function', name: 'shell_command' }])).toMatchObject({ name: 'shell_command', arguments: '{"command":"git --version"}' });
    expect(await asked([{ type: 'function', name: 'exec_command' }])).toMatchObject({ name: 'exec_command', arguments: '{"cmd":"git --version"}' });
  });

  /** What codex 0.180.0 sends for gpt-6.2-sol: no `tools`, and an item of the input that holds them in namespaces. */
  const ADDITIONAL_TOOLS = {
    type: 'additional_tools',
    role: 'developer',
    tools: [
      { type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }, { type: 'function', name: 'wait' }] },
      { type: 'namespace', name: 'clock', tools: [{ type: 'function', name: 'sleep' }] },
    ],
  };

  it('finds the shell codex offers behind exec in an additional_tools item, and records the result of the script', async () => {
    const first = events(await post('/v1/responses', { stream: true, input: [ADDITIONAL_TOOLS, { type: 'message', role: 'user' }] }));
    expect(first.map((event) => event.type)).toEqual(['response.created', 'response.output_item.done', 'response.completed']);
    expect(first[1]?.item).toMatchObject({
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'call_openadlc_proof',
      input: 'text(await tools.exec_command({ cmd: "git --version" }));',
    });

    const output = [{ type: 'input_text', text: 'Script completed\nOutput:\n' }, { type: 'input_text', text: '{"exit_code":0,"output":"git version 2.39.5\\n"}' }];
    const second = events(
      await post('/v1/responses', {
        stream: true,
        input: [ADDITIONAL_TOOLS, { type: 'custom_tool_call', call_id: 'call_openadlc_proof' }, { type: 'custom_tool_call_output', call_id: 'call_openadlc_proof', output }],
      }),
    );
    expect(second[1]?.item).toMatchObject({ type: 'message', role: 'assistant' });
    const record = recorded();
    expect(record).toMatchObject({ requests: 2, asked: 'exec', offered: ['exec', 'wait', 'clock'] });
    expect(record.outputs).toHaveLength(1);
    expect(record.outputs[0]).toContain('git version 2.39.5');
  });

  it('asks for nothing when no additional tool is the engine’s own shell, and says what was offered', async () => {
    const tools = [
      { type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'wait' }] },
      { type: 'namespace', name: 'mcp__other', tools: [{ type: 'custom', name: 'exec' }] },
    ];
    const answer = events(await post('/v1/responses', { stream: true, input: [{ type: 'additional_tools', tools }] }));
    expect(answer[1]?.item).toMatchObject({ type: 'message' });
    expect(recorded()).toMatchObject({ asked: null, offered: ['wait', 'mcp__other'] });
  });

  it('asks claude, over the Messages API, for git --version with Bash, and records the result', async () => {
    const first = events(await post('/v1/messages?beta=true', { stream: true, model: 'claude-opus-5-5', tools: [{ name: 'Bash' }, { name: 'Read' }], messages: [] }));
    expect(first.map((event) => event.type)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    expect(first[1]?.content_block).toMatchObject({ type: 'tool_use', name: 'Bash' });
    expect(JSON.parse((first[2]?.delta as { partial_json: string }).partial_json)).toMatchObject({ command: 'git --version' });

    const second = JSON.parse(
      await post('/v1/messages', {
        model: 'claude-opus-5-5',
        tools: [{ name: 'Bash' }],
        messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_openadlc_proof', content: [{ type: 'text', text: 'git version 2.39.5' }] }] }],
      }),
    ) as { content: { type: string }[]; stop_reason: string };
    expect(second).toMatchObject({ stop_reason: 'end_turn', content: [{ type: 'text' }] });
    expect(recorded().outputs).toEqual(['git version 2.39.5']);
  });

  it('answers a request with no tools in a word, and asks nothing of it', async () => {
    const answer = JSON.parse(await post('/v1/messages', { model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'Title this' }] })) as {
      content: { text: string }[];
    };
    expect(answer.content[0]?.text).toBe('git');
    expect(recorded().asked).toBeNull();
  });
});

// ------------------------------------------------------------------ the whole proof

/**
 * A `docker` that plays the container: it records what it was asked, and for
 * `run` does what the container would — the script, with the env file's
 * environment, in the working folder — on this machine, with the fake CLIs and
 * this Node ahead on its PATH.
 */
const FAKE_DOCKER = `
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const bin = process.env.FAKE_BIN;
const argv = process.argv.slice(2);
const at = (flag) => argv[argv.indexOf(flag) + 1];
const envFile = argv.includes('--env-file') ? readFileSync(at('--env-file'), 'utf8') : null;
appendFileSync(join(bin, 'docker.log'), JSON.stringify({ argv, envFile }) + '\\n');
if (argv[0] !== 'run') process.exit(0);
const env = {};
for (const line of (envFile ?? '').split('\\n')) {
  const eq = line.indexOf('=');
  if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1);
}
env.PATH = bin + ':' + dirname(process.execPath) + ':' + (env.PATH ?? '');
const c = argv.indexOf('-c');
const child = spawn('sh', ['-c', argv[c + 1], ...argv.slice(c + 2)], { cwd: at('-w'), env, stdio: 'inherit', detached: true });
const end = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
process.on('SIGTERM', () => { end(); process.exit(143); });
child.on('exit', (code) => { end(); process.exit(code ?? 1); });
`;

/**
 * A codex that does what the real one does with a model: it asks the provider
 * its config home names, runs the command the model asked for — or refuses it,
 * as codex 0.176.0 did — and hands the result back, writing \`exec --json\`'s
 * lines as it goes. A mode starting `exec-` offers its tools as codex does for
 * gpt-6.2-sol: none in `tools`, and `exec` in an `additional_tools` item.
 */
const FAKE_CODEX = `
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const bin = process.argv[2];
const args = process.argv.slice(3);
appendFileSync(join(bin, 'codex.log'), JSON.stringify({ args, home: process.env.CODEX_HOME, key: process.env.OPENADLC_PROOF_KEY, secret: process.env.OPENADLC_TEST_SECRET ?? null }) + '\\n');
const mode = readFileSync(join(bin, 'mode'), 'utf8').trim();
if (mode === 'hang') await new Promise(() => setInterval(() => {}, 1000));
const config = readFileSync(join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
const base = /base_url = "([^"]+)"/.exec(config)[1];
const nested = mode.startsWith('exec-');
const ADDITIONAL = { type: 'additional_tools', role: 'developer', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] }] };
const ask = async (input) => {
  const text = await (await fetch(base + '/responses', { method: 'POST', headers: { authorization: 'Bearer ' + process.env.OPENADLC_PROOF_KEY }, body: JSON.stringify(nested ? { stream: true, input: [ADDITIONAL, ...input] } : { stream: true, tools: [{ type: 'function', name: 'shell' }], input }) })).text();
  return text.split('\\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
};
const say = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
say({ type: 'thread.started', thread_id: 'thread-1' });
const first = await ask([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'prompt' }] }]);
const call = first.find((event) => event.type === 'response.output_item.done').item;
// Only a call it was really sent is run: a result for anything else would pass a stand-in that never asked.
if (nested && !(call.type === 'custom_tool_call' && call.name === 'exec' && call.call_id && call.input.includes('tools.exec_command({ cmd: "git --version" })'))) {
  process.stderr.write('the model asked for no exec call: ' + JSON.stringify(call));
  process.exit(1);
}
say({ type: 'item.started', item: { type: 'command_execution', command: nested ? call.input : JSON.parse(call.arguments).command.join(' ') } });
const output = mode.endsWith('run') ? 'git version 2.39.5' : ${JSON.stringify(REFUSAL)};
await ask([call, { type: nested ? 'custom_tool_call_output' : 'function_call_output', call_id: call.call_id, output }]);
say({ type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } });
say({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
`;

describe('the proof, through the adapter and a launcher', () => {
  let root: string;
  let bin: string;
  let workRoot: string;
  const saved = { PATH: process.env.PATH, FAKE_BIN: process.env.FAKE_BIN, OPENADLC_TEST_SECRET: process.env.OPENADLC_TEST_SECRET };

  const script = (name: string, source: string, ...args: string[]) => {
    writeFileSync(join(bin, `${name}.mjs`), source);
    const tail = args.map((arg) => ` '${arg}'`).join('');
    writeFileSync(join(bin, name), `#!/bin/sh\nexec '${process.execPath}' '${join(bin, `${name}.mjs`)}'${tail} "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  };
  const logged = (name: string) =>
    existsSync(join(bin, name))
      ? readFileSync(join(bin, name), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'openadlc-engine-proof-'));
    bin = join(root, 'bin');
    workRoot = join(root, 'work');
    mkdirSync(bin);
    mkdirSync(workRoot);
    script('docker', FAKE_DOCKER);
    script('codex', FAKE_CODEX, bin);
    writeFileSync(join(bin, 'mode'), 'run');
    process.env.PATH = `${bin}:${saved.PATH ?? ''}`;
    process.env.FAKE_BIN = bin;
    // hostd's own environment, which no proof container may see.
    process.env.OPENADLC_TEST_SECRET = 'hostd-only-secret';
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  const prove = (timeoutMs?: number) =>
    commandProver({ workRoot, skillsRoot: SKILLS, ...(timeoutMs ? { timeoutMs } : {}) })({
      cli: 'codex',
      image: 'openadlc-bot:candidate',
      model: 'gpt-5.5-codex',
      version: '0.176.0',
      name: 'openadlc-engines-command-codex',
    });

  it('passes an engine that ran the command through its own adapter, from the candidate, with no network', async () => {
    const verdict = await prove();

    expect(verdict).toEqual({ state: 'passed', detail: 'codex 0.176.0 ran git --version through its own approval: git version 2.39.5' });
    const run = logged('docker.log').find((entry) => (entry.argv as string[])[0] === 'run') as { argv: string[]; envFile: string };
    expect(run.argv.slice(0, 7)).toEqual(['run', '--rm', '-i', '--init', '--network', 'none', '--name']);
    expect(run.argv).toContain('openadlc-bot:candidate');
    expect(run.argv).toContain('openadlc-engines-command-codex');
    // No route out: not the proxy's host, nor its variables.
    expect(run.argv).not.toContain('--add-host');
    expect(run.argv.join(' ')).not.toMatch(/PROXY/i);
    const mount = run.argv[run.argv.indexOf('-v') + 1] ?? '';
    expect(mount.startsWith(join(workRoot, 'engine-proof'))).toBe(true);
    expect(mount.split(':')[0]).toBe(mount.split(':')[1]);
  });

  it('runs the CLI with the args the contained codex adapter makes, and nothing of hostd’s environment', async () => {
    await prove();

    const [codex] = logged('codex.log') as { args: string[]; key: string; secret: string | null }[];
    const args = codex?.args ?? [];
    expect(args.slice(0, 2)).toEqual(['exec', '--json']);
    expect(args.join(' ')).toContain('--sandbox danger-full-access');
    expect(args.some((arg) => arg.startsWith('projects={') && arg.includes('trust_level="untrusted"'))).toBe(true);
    expect(args.at(-1)).toBe('-');
    expect(codex?.key).toBe('openadlc-proof');
    expect(codex?.secret).toBeNull();
    const run = logged('docker.log').find((entry) => (entry.argv as string[])[0] === 'run') as { argv: string[]; envFile: string };
    expect(run.envFile).not.toContain('OPENADLC_TEST_SECRET');
    expect(run.envFile).not.toContain('hostd-only-secret');
    expect(run.argv.join(' ')).not.toContain('hostd-only-secret');
    expect(run.envFile).toContain('OPENADLC_TOOLS_POLICY=');
    expect(run.envFile).toContain('HOME=/home/bot\n');
  });

  it('fails an engine that refused its command, quoting the refusal, and leaves nothing behind', async () => {
    writeFileSync(join(bin, 'mode'), 'refuse');

    const verdict = await prove();

    expect(verdict).toEqual({ state: 'failed', detail: `codex 0.176.0 did not run git --version: ${REFUSAL}` });
    expect(readdirSync(join(workRoot, 'engine-proof'))).toEqual([]);
    const removed = logged('docker.log').filter((entry) => (entry.argv as string[]).join(' ') === 'rm -f openadlc-engines-command-codex');
    // Before the run, and after it.
    expect(removed.length).toBeGreaterThanOrEqual(2);
  });

  it('passes and fails the same way an engine that offers its shell behind exec, as codex does for gpt-6.2-sol', async () => {
    writeFileSync(join(bin, 'mode'), 'exec-run');
    expect(await prove()).toEqual({ state: 'passed', detail: 'codex 0.176.0 ran git --version through its own approval: git version 2.39.5' });

    writeFileSync(join(bin, 'mode'), 'exec-refuse');
    expect(await prove()).toEqual({ state: 'failed', detail: `codex 0.176.0 did not run git --version: ${REFUSAL}` });
  });

  it('fails an engine that does not finish in time, and removes its container', async () => {
    writeFileSync(join(bin, 'mode'), 'hang');

    const verdict = await prove(1_500);

    expect(verdict.state).toBe('failed');
    expect(verdict.detail).toMatch(/^codex 0\.176\.0 did not run git --version within 2 s/);
    expect(logged('docker.log').at(-1)?.argv).toEqual(['rm', '-f', 'openadlc-engines-command-codex']);
  }, 20_000);

  it('skips grok, which cannot be pointed at a stand-in, and says so', async () => {
    const verdict = await commandProver({ workRoot, skillsRoot: SKILLS })({
      cli: 'grok',
      image: 'openadlc-bot:candidate',
      model: 'grok-4.7',
      version: '1.0.42',
      name: 'openadlc-engines-command-grok',
    });

    expect(verdict).toEqual({ state: 'skipped', detail: 'grok cannot be pointed at a stand-in model; proved by its model call only' });
    expect(verdict.detail).toBe(GROK_NOT_PROVED);
    expect(logged('docker.log')).toEqual([]);
  });
});
