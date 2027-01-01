import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { inspect } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const promptMarker = 'FICTIONAL_PRIVATE_PROMPT_12345';
const titleMarker = 'FICTIONAL_PRIVATE_TITLE_12345';
const errorMarker = 'FICTIONAL_PROVIDER_ERROR_12345';
const markers = [promptMarker, titleMarker, errorMarker];

function assertNoContent(s: string) {
  for (const marker of markers) assert.equal(s.includes(marker), false, 'Private content in diagnostics');
}

function assertTiming(status: number, payload: any, suffix: string, duration: number) {
  if (suffix === 'impossible-timing') {
    assert.equal(status, 500);
    assertNoContent(JSON.stringify(payload));
    return;
  }
  assert.equal(status, 200);
  assert.equal(payload.journey.duration_minutes, duration);
  const durations: number[] = payload.journey.phases.map((phase: any) => phase.duration);
  assert.ok(durations.every(d => d >= 1 && d <= 60));
  assert.ok(Math.abs(durations.reduce((sum, d) => sum + d, 0) - duration) < 1e-8);
  if (suffix === 'transition-timing') {
    const [a, b] = payload.journey.phases;
    assert.deepEqual(a.frequency, { start: 30, end: 60 });
    assert.deepEqual(b.frequency, { start: 60, end: 60 });
    assert.deepEqual(a.amplitude, { start: 0, end: 0.1 });
    assert.deepEqual(b.amplitude, { start: 0.1, end: 0 });
    assert.deepEqual(durations, [2, 3]);
  }
}

test('journey generation keeps prompts, titles and provider errors out of logs', async () => {
  // A local HTTP stub stands in for OpenAI. Never use a real key or production API.
  let providerCalls = 0;
  const stub = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    assert.equal(request.model, 'gpt-6-luna');
    assert.equal(request.reasoning_effort, 'none');
    assert.equal(request.max_completion_tokens, 2000);
    assert.equal(request.max_tokens, undefined);
    assert.equal(request.temperature, undefined);
    assert.deepEqual(request.response_format, { type: 'json_object' });
    const messages = request.messages;
    const prompt = messages.at(-1).content;
    assert.ok(prompt.includes(promptMarker));
    assert.equal(req.url, '/v1/chat/completions');
    providerCalls += 1;
    res.setHeader('Content-Type', 'application/json');
    if (prompt.includes('provider-failure')) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: errorMarker + ' ' + promptMarker, type: 'invalid_request_error' } }));
      return;
    }
    const phaseDurations = prompt.includes('fractional-timing') ? [0.75, 1.5, 1.5, 1.25] :
      prompt.includes('long-timing') ? [10, 45, 60] :
      prompt.includes('impossible-timing') ? [1, 1, 1, 1, 1, 1] :
      prompt.includes('transition-timing') ? [2, 3] : [5];
    const content = prompt.includes('invalid-response')
      ? 'bad JSON with ' + errorMarker
      : JSON.stringify({ name: titleMarker, phases: phaseDurations.map((duration, i) =>
          ({ name: 'Settle', duration,
            frequency: prompt.includes('transition-timing') ? (i ? { start: 80, end: 60 } : { start: 30, end: 40 }) : { start: 30, end: 40 },
            amplitude: prompt.includes('transition-timing') ? (i ? { start: 0.1, end: 0 } : { start: 0, end: 0.6 }) : { start: 0.1, end: 0.2 } })
        ) });
    res.end(JSON.stringify({ choices: [{ finish_reason: prompt.includes('truncated-response') ? 'length' : 'stop', message: { content } }] }));
  });
  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  const stubPort = (stub.address() as { port: number }).port;
  const env = {
    ...process.env,
    OPENAI_API_KEY: 'not-a-real-key',
    OPENAI_BASE_URL: 'http://127.0.0.1:' + stubPort + '/v1',
    OPENAI_LOG: 'debug',
  };
  process.env.OPENAI_API_KEY = env.OPENAI_API_KEY;
  process.env.OPENAI_BASE_URL = env.OPENAI_BASE_URL;
  process.env.OPENAI_LOG = env.OPENAI_LOG;
  const log: string[] = [];
  const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  for (const level of Object.keys(originals) as (keyof typeof originals)[]) {
    console[level] = (...args: unknown[]) => log.push(args.map(arg => typeof arg === 'string' ? arg : inspect(arg, { depth: null })).join(' '));
  }
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const { default: handler } = await import('../api/generate-journey.ts');
    async function vercel(body: unknown) {
      let status = 200;
      let payload: any;
      const res = {
        setHeader() {},
        status(code: number) { status = code; return this; },
        json(value: unknown) { payload = value; return this; },
      };
      await handler({ method: 'POST', body } as any, res as any);
      return { status, payload };
    }
    const validation = await vercel(null);
    assert.equal(validation.status, 400);
    for (const suffix of ['', ' provider-failure', ' invalid-response', ' truncated-response']) {
      const r = await vercel({ prompt: promptMarker + suffix, duration: 5 });
      if (!suffix) {
        assert.equal(r.status, 200);
        assert.equal(r.payload.success, true);
        assert.equal(r.payload.journey.name, titleMarker);
        assert.equal(r.payload.journey.duration_minutes, 5);
      } else {
        assert.equal(r.status, 500);
        assertNoContent(JSON.stringify(r.payload));
        assert.equal(r.payload.message, 'Unable to generate a journey right now. Please try again.');
      }
    }
    for (const [suffix, duration] of [['fractional-timing', 5], ['long-timing', 179.5], ['impossible-timing', 5], ['transition-timing', 5]] as const) {
      const r = await vercel({ prompt: promptMarker + ' ' + suffix, duration });
      assertTiming(r.status, r.payload, suffix, duration);
    }
    assertNoContent(log.join('\n'));
    assert.ok(log.some(line => line.includes('Journey generated with 1 phases')));

    // Exercise the actual Express route in a separate process.
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = (reservation.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => reservation.close(err => err ? reject(err) : resolve()));
    child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
      env: { ...env, PORT: String(port), NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let serverLogs = '';
    child.stdout?.on('data', c => { serverLogs += c.toString(); });
    child.stderr?.on('data', c => { serverLogs += c.toString(); });
    const base = 'http://127.0.0.1:' + port;
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { ready = (await fetch(base + '/api/health')).ok; if (ready) break; } catch {}
      await delay(50);
    }
    assert.ok(ready, 'Express test server did not start');
    for (const suffix of ['', ' provider-failure', ' invalid-response', ' truncated-response']) {
      const r = await fetch(base + '/api/generate-journey', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: promptMarker + suffix, duration: 5 }),
      });
      const payload = await r.json();
      if (!suffix) {
        assert.equal(r.status, 200);
        assert.equal(payload.success, true);
        assert.equal(payload.journey.name, titleMarker);
        assert.equal(payload.journey.duration_minutes, 5);
      } else {
        assert.equal(r.status, 500);
        assertNoContent(JSON.stringify(payload));
        assert.equal(payload.message, 'Unable to generate a journey right now. Please try again.');
      }
    }
    for (const [suffix, duration] of [['fractional-timing', 5], ['long-timing', 179.5], ['impossible-timing', 5], ['transition-timing', 5]] as const) {
      const r = await fetch(base + '/api/generate-journey', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: promptMarker + ' ' + suffix, duration }),
      });
      assertTiming(r.status, await r.json(), suffix, duration);
    }
    for (const route of ['/api/generate-journey', '/API/Generate-Journey/']) {
      const r = await fetch(base + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: '{"prompt":' + promptMarker,
      });
      assert.equal(r.status, 400);
      assertNoContent(await r.text());
    }
    const tooLarge = await fetch(base + '/api/generate-journey', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: promptMarker.repeat(10000), duration: 5 }),
    });
    assert.equal(tooLarge.status, 413);
    assertNoContent(await tooLarge.text());
    await delay(100);
    assertNoContent(serverLogs);
    assert.ok(serverLogs.includes('Journey generated with 1 phases'));
    assert.equal(providerCalls, 16);
  } finally {
    Object.assign(console, originals);
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    await new Promise<void>((resolve, reject) => stub.close(err => err ? reject(err) : resolve()));
  }
});
