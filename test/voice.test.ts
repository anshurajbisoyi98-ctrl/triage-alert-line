// The practice line against a stand-in for Groq: nothing leaves the machine.
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GroqBrain, type Brain, type SpokenAnswer, type Turn } from '../src/voice/brain.ts';
import { attachRelay } from '../src/voice/relay.ts';
import { voiceRouter } from '../src/voice/routes.ts';

const HOST = 'https://voice.example.test';
const config = { TWILIO_AUTH_TOKEN: 'not-a-real-auth-token', PUBLIC_URL: HOST };
const sign = (url: string) =>
  createHmac('sha1', config.TWILIO_AUTH_TOKEN).update(url).digest('base64');

describe('the practice line', () => {
  let server: Server;
  let port = 0;
  type Step = (say: (t: string) => void) => Promise<SpokenAnswer | null>;
  let script: Step[] = [];
  const heard: string[][] = [];
  const open: WebSocket[] = [];
  const brain: Brain = {
    reply: async (_ctx, history, say) => {
      heard.push(history.map((h) => `${h.role}: ${h.content}`));
      return script.shift()!(say);
    },
  };
  beforeAll(async () => {
    const app = express();
    app.use('/voice', voiceRouter(config, null));
    server = createServer(app);
    attachRelay(server, config, null, brain);
    await new Promise<void>((r) => server.listen(0, r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(() => {
    heard.length = 0;
    for (const ws of open.splice(0)) ws.terminate();
  });
  afterAll(() => new Promise((r) => server.close(r)));

  const connect = async (signature = sign('wss://voice.example.test/voice/relay')) => {
    const ws = new WebSocket(`ws://localhost:${port}/voice/relay`, {
      headers: { 'X-Twilio-Signature': signature },
    });
    open.push(ws);
    const messages: { type: string; token?: string; last?: boolean; handoffData?: string }[] = [];
    ws.on('message', (m) => messages.push(JSON.parse(String(m))));
    await new Promise((ok, no) => ws.once('open', ok).once('error', no));
    const send = (m: object) => ws.send(JSON.stringify(m));
    const until = async (test: () => boolean) => {
      for (let i = 0; i < 100 && !test(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(test()).toBe(true);
    };
    const end = async () => {
      await until(() => messages.some((m) => m.type === 'end'));
      return JSON.parse(messages.find((m) => m.type === 'end')!.handoffData!).say as string;
    };
    send({ type: 'setup', customParameters: {} });
    return { messages, send, until, end };
  };
  const speech = (voicePrompt: string) => ({ type: 'prompt', voicePrompt, last: true });

  it('answers only calls that Twilio signed', async () => {
    const answer = (headers: Record<string, string>) =>
      fetch(`http://localhost:${port}/voice/answer`, { method: 'POST', headers });
    expect((await answer({})).status).toBe(403);
    const ok = await answer({ 'X-Twilio-Signature': sign(`${HOST}/voice/answer`) });
    expect(await ok.text()).toContain('practice call');
    await expect(connect('wrong')).rejects.toThrow(/403/);
  });

  it('asks when, then repeats the answer back', async () => {
    script = [
      async (say) => {
        say('When can you be there?');
        return null;
      },
      async () => ({ answer: 'COMING', minutes: 5 }),
    ];
    const c = await connect();
    c.send(speech('yes'));
    await c.until(() => c.messages.some((m) => m.last));
    c.send(speech('five minutes'));
    expect(await c.end()).toContain('coming in about 5 minutes');
  });

  it('remembers only what the person heard before interrupting', async () => {
    script = [
      async (say) => {
        say('One two three four');
        return null;
      },
      async () => ({ answer: 'CANNOT_COME', minutes: null }),
    ];
    const c = await connect();
    c.send(speech('hello'));
    await c.until(() => c.messages.some((m) => m.last));
    c.send({ type: 'interrupt', utteranceUntilInterrupt: 'One two' });
    c.send(speech('no'));
    expect(await c.end()).toContain('next person on duty would be called');
    expect(heard[1]).toEqual(['user: hello', 'assistant: One two', 'user: no']);
  });

  it('still works by keypad when the AI fails', async () => {
    script = [() => Promise.reject(new Error('down'))];
    const c = await connect();
    c.send(speech('hello'));
    await c.until(() => c.messages.some((m) => m.token?.includes('press 1')));
    c.send({ type: 'dtmf', digit: '2' });
    expect(await c.end()).toContain('cannot come');
  });
});

describe('Groq', () => {
  const ctx = { what: 'RED patient arrived', token: 7, department: 'Emergency', practice: false };
  const hello: Turn[] = [{ role: 'user', content: 'hello' }];
  const reply = (r: object | string, finish_reason = 'tool_calls') => {
    const args = typeof r === 'string' ? r : JSON.stringify(r);
    const call = { function: { name: 'reply', arguments: args } };
    return { choices: [{ finish_reason, message: { tool_calls: [call] } }] };
  };
  /** Each reply is a status that fails, or the body of a good response. */
  const brainWith = (...replies: (number | object)[]) => {
    const bodies: { model: string; messages: { content: string }[] }[] = [];
    const brain = new GroqBrain('test', async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const next = replies.shift()!;
      return typeof next === 'number' ? new Response('{}', { status: next }) : Response.json(next);
    });
    const said: string[] = [];
    const ask = () => brain.reply(ctx, hello, (t) => said.push(t), new AbortController().signal);
    return { ask, bodies, said };
  };

  it('goes on talking until there is an answer', async () => {
    const { ask, bodies, said } = brainWith(
      reply({ answer: 'not_yet', minutes: null, say: 'Are you coming?' }),
    );
    expect(await ask()).toBeNull();
    expect(said).toEqual(['Are you coming?']);
    expect(bodies[0]!.messages[0]!.content).toContain('token 7');
  });

  it('returns a recorded answer', async () => {
    const { ask, said } = brainWith(reply({ answer: 'coming', minutes: 10, say: 'Thanks' }));
    expect(await ask()).toEqual({ answer: 'COMING', minutes: 10 });
    expect(said).toEqual([]);
  });

  it('asks once for the time when they only say yes', async () => {
    const yes = reply({ answer: 'coming', minutes: null, say: '' });
    const { ask, said } = brainWith(yes, yes);
    expect(await ask()).toBeNull();
    expect(said).toEqual(['How many minutes until you arrive?']);
    hello.push({ role: 'assistant', content: said[0]! }, { role: 'user', content: 'not sure' });
    expect(await ask()).toEqual({ answer: 'COMING', minutes: null });
    hello.splice(1);
  });

  it('asks the second model when the first has reached its limit', async () => {
    const { ask, bodies } = brainWith(
      429,
      reply({ answer: 'cannot_come', minutes: null, say: '' }),
    );
    expect(await ask()).toEqual({ answer: 'CANNOT_COME', minutes: null });
    expect(bodies.map((b) => b.model)).toEqual(['openai/gpt-oss-120b', 'openai/gpt-oss-20b']);
  });

  it('asks the second model once more when its reply is refused', async () => {
    const { ask } = brainWith(429, 400, reply({ answer: 'coming', minutes: 5, say: '' }));
    expect(await ask()).toEqual({ answer: 'COMING', minutes: 5 });
  });

  it.each([
    ['an answer cut short', reply({ answer: 'coming', minutes: 1, say: '' }, 'length')],
    ['an answer that is not in the list', reply({ answer: 'maybe', minutes: null, say: '' })],
    ['a broken answer', reply('{"answer":"coming",')],
    ['silence', reply({ answer: 'not_yet', minutes: null, say: ' ' })],
  ])('never records %s', async (_n, bad) => {
    const { ask } = brainWith(bad, bad, bad);
    await expect(ask()).rejects.toThrow('Groq');
  });
});
