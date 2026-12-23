// The practice line against a stand-in for Groq: nothing leaves the machine.
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { connect as tcp, type AddressInfo } from 'node:net';
import express from 'express';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Board } from '../src/board.ts';
import { GroqBrain, type Brain, type SpokenAnswer, type Turn } from '../src/voice/brain.ts';
import { plainAnswer, yesOrNo } from '../src/voice/plain.ts';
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
    const xml = await ok.text();
    expect(xml).toContain('practice call');
    expect(xml).toContain('hints="I can&apos;t come,');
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
    await c.until(() => c.messages.some((m) => m.token === '5 minutes, is that right?'));
    c.send(speech('Yes.'));
    expect(await c.end()).toContain('coming in about 5 minutes');
    expect(heard).toHaveLength(2); // a plain yes needs no AI
  });

  it('checks a corrected time again', async () => {
    script = [
      async () => ({ answer: 'COMING', minutes: 50 }),
      async () => ({ answer: 'COMING', minutes: 15 }),
      async () => ({ answer: 'COMING', minutes: 15 }),
    ];
    const c = await connect();
    c.send(speech('fifteen minutes'));
    await c.until(() => c.messages.some((m) => m.token?.startsWith('50 minutes')));
    c.send(speech('no, fifteen'));
    await c.until(() => c.messages.some((m) => m.token?.startsWith('15 minutes')));
    expect(heard[1]!.at(-2)).toBe('assistant: 50 minutes, is that right?');
    c.send(speech('yes, fifteen'));
    expect(await c.end()).toContain('coming in about 15 minutes');
  });

  it('does not take a "yeah" from before the time was read out as a yes', async () => {
    script = [
      async () => ({ answer: 'COMING', minutes: 50 }),
      async () => ({ answer: 'COMING', minutes: 15 }),
    ];
    const c = await connect();
    c.send(speech('fifteen minutes'));
    await c.until(() => c.messages.some((m) => m.token?.startsWith('50 minutes')));
    c.send({ type: 'interrupt', utteranceUntilInterrupt: '' });
    c.send(speech('yeah'));
    await c.until(() => c.messages.some((m) => m.token?.startsWith('15 minutes')));
  });

  it('asks for the time again after a plain no', async () => {
    script = [async () => ({ answer: 'COMING', minutes: 50 })];
    const c = await connect();
    c.send(speech('fifteen minutes'));
    await c.until(() => c.messages.some((m) => m.token?.startsWith('50 minutes')));
    c.send(speech('No.'));
    await c.until(() => c.messages.some((m) => m.token === 'How many minutes until you arrive?'));
    expect(heard).toHaveLength(1);
  });

  it('reminds the caller of the keypad when a second turn brings no answer', async () => {
    const again = async (say: (t: string) => void) => {
      say('Are you coming?');
      return null;
    };
    script = [again, again];
    const c = await connect();
    c.send(speech('hmm'));
    await c.until(() => c.messages.filter((m) => m.last).length === 1);
    expect(c.messages.some((m) => m.token?.includes('press 1'))).toBe(false);
    c.send(speech('hmm'));
    await c.until(() => c.messages.some((m) => m.token?.includes('press 1')));
  });

  it('does not check "now", or a time confirmed on the keypad', async () => {
    script = [async () => ({ answer: 'COMING', minutes: 0 })];
    const now = await connect();
    now.send(speech("I'm here"));
    expect(await now.end()).toContain('coming now');
    script = [async () => ({ answer: 'COMING', minutes: 20 })];
    const keypad = await connect();
    keypad.send(speech('twenty minutes'));
    await keypad.until(() => keypad.messages.some((m) => m.token?.startsWith('20 minutes')));
    keypad.send({ type: 'dtmf', digit: '1' });
    expect(await keypad.end()).toContain('coming in about 20 minutes');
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
    await c.until(() => c.messages.some((m) => m.token?.includes('press 4')));
    expect(heard[1]).toEqual(['user: hello', 'assistant: One two', 'user: no']);
  });

  it('still works by keypad when the AI fails', async () => {
    script = [() => Promise.reject(new Error('down'))];
    const c = await connect();
    c.send(speech('hello'));
    await c.until(() => c.messages.some((m) => m.token?.includes('press 1')));
    c.send({ type: 'dtmf', digit: '2' });
    await c.until(() => c.messages.some((m) => m.token?.includes('noted that you cannot come')));
  });

  it('understands a clear answer by itself when the AI fails', async () => {
    const down = () => Promise.reject(new Error('down'));
    script = [down, down];
    const c = await connect();
    c.send(speech("Okay, I'm coming."));
    await c.until(() => c.messages.some((m) => m.token?.includes('How many minutes')));
    c.send(speech('Ten minutes.'));
    await c.until(() => c.messages.some((m) => m.token?.startsWith('10 minutes')));
    c.send(speech('Yes'));
    expect(await c.end()).toContain('coming in about 10 minutes');
  });
});

describe('clear answers without the AI', () => {
  const coming = (minutes: number | null) => ({ answer: 'COMING', minutes });
  const cannot = { answer: 'CANNOT_COME', minutes: null };

  it.each([
    ["I'll be there in 10 minutes.", coming(10)],
    ['Yes, I’m coming in about fifteen minutes', coming(15)],
    ["I'm on my way", coming(null)],
    ['Yeah, ten minutes.', coming(10)],
    ['Yes, in about 15 minutes', coming(15)],
    ["Sorry, I can't come.", cannot],
    ["I'm in surgery, I can't come.", cannot],
  ])('%s', (text, answer) => {
    expect(plainAnswer(text, 'en', false)).toEqual(answer);
  });

  it.each([
    ['दस मिनट में आ रहा हूँ।', coming(10)],
    ['मैं 5 मिनट में आ रही हूं', coming(5)],
    ['मैं नहीं आ सकता', cannot],
  ])('%s', (text, answer) => {
    expect(plainAnswer(text, 'hi', false)).toEqual(answer);
  });

  it.each([
    "I'm not coming in 10 minutes",
    "I'm coming in 10 minutes if I can",
    "Maybe I'm coming",
    "I can't come in 10 minutes, but I'm coming in 20",
    "I can't come now",
    'Is he coming in 10 minutes?',
    "I'm coming in 900 minutes",
    'yes',
    'no',
    'ten minutes',
    'no, ten minutes',
    'yes, not ten minutes',
    'constructor minutes',
  ])('leaves "%s" to the keypad', (text) => {
    expect(plainAnswer(text, 'en', false)).toBeNull();
  });

  it('takes a time alone only as the answer to "how many minutes?"', () => {
    expect(plainAnswer('about 10 minutes', 'en', true)).toEqual(coming(10));
    expect(plainAnswer('not 10 minutes', 'en', true)).toBeNull();
    expect(plainAnswer('दस मिनट', 'hi', true)).toEqual(coming(10));
  });
});

describe('a plain yes or no', () => {
  it.each([
    ['Yes.', 'en', 'yes'],
    ["Yes, that's right.", 'en', 'yes'],
    ['No', 'en', 'no'],
    ['yes but maybe later', 'en', null],
    ['not right', 'en', null],
    ['हाँ जी', 'hi', 'yes'],
    ['ठीक है।', 'hi', 'yes'],
    ['जी नहीं', 'hi', 'no'],
    ['ठीक नहीं है', 'hi', null],
  ] as const)('%s', (text, language, meant) => {
    expect(yesOrNo(text, language)).toBe(meant);
  });
});

describe('the demo screen', () => {
  const setup = async (brain: Brain = { reply: async () => null }) => {
    let now = 0;
    const board = new Board(() => now);
    const app = express();
    app.use('/voice', voiceRouter(config, board));
    app.use(board.router());
    const server = createServer(app);
    attachRelay(server, config, board, brain);
    await new Promise<void>((r) => server.listen(0, r));
    const at = `localhost:${(server.address() as AddressInfo).port}`;
    const signed = (url: string) => ({ headers: { 'X-Twilio-Signature': sign(url) } });
    const dial = async () => {
      const res = await fetch(`http://${at}/voice/answer`, {
        method: 'POST',
        ...signed(`${HOST}/voice/answer`),
      });
      const xml = await res.text();
      const call = /name="call" value="([^"]+)"/.exec(xml)![1]!;
      const ws = new WebSocket(
        `ws://${at}/voice/relay`,
        signed('wss://voice.example.test/voice/relay'),
      );
      const messages: string[] = [];
      ws.on('message', (m) => messages.push(String(m)));
      await new Promise((ok, no) => ws.once('open', ok).once('error', no));
      const send = (m: object) => ws.send(JSON.stringify(m));
      send({ type: 'setup', customParameters: { call } });
      return { xml, ws, send, messages };
    };
    const until = (test: () => void) => vi.waitFor(test, { timeout: 2000 });
    const close = () => {
      server.closeAllConnections();
      server.close();
    };
    return { at, board, dial, until, close, tick: (ms: number) => (now += ms) };
  };

  it('shows the token the caller hears, and the alert moving on when they cannot come', async () => {
    const t = await setup();
    const c = await t.dial();
    const [shown] = t.board.snapshot();
    expect(c.xml).toContain(`token ${shown!.token},`);
    t.tick(7000);
    c.send({ type: 'interrupt', utteranceUntilInterrupt: 'This is' });
    c.send({ type: 'dtmf', digit: '2' });
    await t.until(() =>
      expect(t.board.snapshot()[0]).toMatchObject({
        answer: 'CANNOT_COME',
        steps: [
          { step: 'phone', after: 0 },
          { step: 'interrupted', after: 7000 },
          { step: 'CANNOT_COME', after: 7000 },
        ],
      }),
    );
    await t.until(() => expect(c.messages.join()).toContain('press 4'));
    t.close();
  });

  it('lets the caller go on as the next doctor', async () => {
    const t = await setup();
    const c = await t.dial();
    c.send({ type: 'dtmf', digit: '4' }); // nothing to pass on yet
    c.send({ type: 'dtmf', digit: '2' });
    await t.until(() => expect(c.messages.join()).toContain('press 4'));
    expect(t.board.snapshot()[0]).toMatchObject({ answer: 'CANNOT_COME', next: null });
    c.send({ type: 'dtmf', digit: '4' });
    await t.until(() => expect(c.messages.join()).toContain('you are the next doctor'));
    expect(t.board.snapshot()[0]!.next).toEqual({ answer: null, minutes: null });
    c.send({ type: 'dtmf', digit: '1' });
    await t.until(() => expect(c.messages.join()).toContain('This was a practice call'));
    expect(t.board.snapshot()[0]).toMatchObject({
      answer: 'CANNOT_COME',
      next: { answer: 'COMING', minutes: null },
    });
    expect(t.board.snapshot()[0]!.steps.map((s) => s.step)).toEqual([
      'phone',
      'CANNOT_COME',
      'next',
      'COMING',
    ]);
    t.close();
  });

  it('offers the next doctor only once', async () => {
    const t = await setup();
    const c = await t.dial();
    c.send({ type: 'dtmf', digit: '2' });
    await t.until(() => expect(c.messages.join()).toContain('press 4'));
    c.send({ type: 'dtmf', digit: '4' });
    await t.until(() => expect(c.messages.join()).toContain('you are the next doctor'));
    c.send({ type: 'dtmf', digit: '2' });
    await t.until(() => expect(c.messages.join()).toContain('"type":"end"'));
    expect(t.board.snapshot()[0]!.next!.answer).toBe('CANNOT_COME');
    t.close();
  });

  it('counts hanging up as the next doctor as no answer', async () => {
    const t = await setup();
    const c = await t.dial();
    c.send({ type: 'dtmf', digit: '2' });
    await t.until(() => expect(c.messages.join()).toContain('press 4'));
    c.send({ type: 'dtmf', digit: '4' });
    await t.until(() => expect(t.board.snapshot()[0]!.next).not.toBeNull());
    c.ws.close();
    await t.until(() => expect(t.board.snapshot()[0]!.next!.answer).toBe('NO_ANSWER'));
    expect(t.board.snapshot()[0]!.answer).toBe('CANNOT_COME');
    t.close();
  });

  it('keeps a time that was read back when the caller hangs up', async () => {
    const t = await setup({ reply: async () => ({ answer: 'COMING', minutes: 10 }) });
    const c = await t.dial();
    c.send({ type: 'prompt', voicePrompt: 'ten minutes', last: true });
    await t.until(() => expect(c.messages.join()).toContain('is that right'));
    expect(t.board.snapshot()[0]!.answer).toBeNull();
    c.ws.close();
    await t.until(() =>
      expect(t.board.snapshot()[0]).toMatchObject({ answer: 'COMING', minutes: 10 }),
    );
    t.close();
  });

  it('moves on when the caller hangs up without an answer', async () => {
    const t = await setup();
    const c = await t.dial();
    c.send({ type: 'prompt', voicePrompt: 'my secret words', last: true });
    await t.until(() => expect(c.messages.length).toBeGreaterThan(0));
    c.ws.close();
    await t.until(() => expect(t.board.snapshot()[0]!.answer).toBe('NO_ANSWER'));
    expect(JSON.stringify(t.board.snapshot())).not.toContain('secret');
    t.close();
  });

  it('keeps an answer that arrives just after they hung up, and never changes a given one', async () => {
    const board = new Board();
    const id = board.start()!;
    await board.ended(id);
    await board.answered(id, { answer: 'COMING', minutes: 5 });
    await board.answered(id, { answer: 'CANNOT_COME', minutes: null });
    await board.ended(id);
    expect(board.snapshot()[0]).toMatchObject({ answer: 'COMING', minutes: 5 });
    expect(board.snapshot()[0]!.steps.map((s) => s.step)).toEqual(['phone', 'COMING']);
  });

  it('goes on in Hindi when the caller presses 3', async () => {
    const t = await setup();
    const c = await t.dial();
    expect(c.xml).toContain('For Hindi, press 3');
    expect(c.xml).toContain('reportInputDuringAgentSpeech="dtmf"');
    c.send({ type: 'dtmf', digit: '3' });
    await t.until(() => expect(c.messages).toHaveLength(2));
    expect(JSON.parse(c.messages[0]!)).toMatchObject({ type: 'language', ttsLanguage: 'hi-IN' });
    expect(c.messages[1]).toContain(`टोकन ${t.board.snapshot()[0]!.token}`);
    c.send({ type: 'dtmf', digit: '2' });
    await t.until(() => expect(c.messages).toHaveLength(3));
    expect(c.messages[2]).toContain('4 दबाएँ');
    c.send({ type: 'dtmf', digit: '4' });
    await t.until(() => expect(c.messages).toHaveLength(4));
    c.send({ type: 'dtmf', digit: '2' });
    await t.until(() => expect(c.messages).toHaveLength(5));
    const { handoffData } = JSON.parse(c.messages[4]!) as { handoffData: string };
    expect(JSON.parse(handoffData)).toMatchObject({ language: 'hi' });
    const HandoffData = handoffData;
    const url = `${HOST}/voice/done`;
    const done = await fetch(`http://${t.at}/voice/done`, {
      method: 'POST',
      headers: { 'X-Twilio-Signature': sign(`${url}HandoffData${HandoffData}`) },
      body: new URLSearchParams({ HandoffData }),
    });
    expect(await done.text()).toMatch(/Google\.hi-IN.*नहीं आ सकते/);
    t.close();
  });

  it('stops taking calls when there are too many in an hour', async () => {
    const t = await setup();
    for (let i = 0; i < 60; i++) t.board.start(`caller ${i}`);
    await expect(t.dial()).rejects.toThrow();
    t.tick(61 * 60_000);
    expect((await t.dial()).xml).toContain('practice call');
    t.close();
  });

  it('does not let one caller use up the line', () => {
    const board = new Board();
    for (let i = 0; i < 20; i++) expect(board.start('+15550001')).not.toBeNull();
    expect(board.start('+15550001')).toBeNull();
    expect(board.start('+15550002')).not.toBeNull();
  });

  it('ends a call that never reached the conversation', () => {
    vi.useFakeTimers();
    const board = new Board();
    board.start();
    vi.advanceTimersByTime(4 * 60_000);
    expect(board.snapshot()[0]!.answer).toBe('NO_ANSWER');
    vi.useRealTimers();
  });

  it('makes room for a new viewer when every place is taken', async () => {
    const t = await setup();
    const feeds = [];
    for (let i = 0; i < 201; i++)
      feeds.push((await fetch(`http://${t.at}/events`)).body!.getReader());
    await feeds[0]!.read();
    expect((await feeds[0]!.read()).done).toBe(true);
    expect(new TextDecoder().decode((await feeds[200]!.read()).value)).toContain('data:');
    t.close();
  });

  it('sends changes to people watching, and forgets old calls', async () => {
    const t = await setup();
    const feed = (await fetch(`http://${t.at}/events`)).body!.getReader();
    const next = async () => new TextDecoder().decode((await feed.read()).value);
    expect(await next()).toBe('data: []\n\n');
    t.board.start();
    expect(await next()).toContain('"answer":null');
    for (let i = 0; i < 9; i++) t.board.start(`caller ${i}`);
    expect(new Set(t.board.snapshot().map((c) => c.token)).size).toBe(6);
    t.tick(31 * 60_000);
    expect(t.board.snapshot()).toEqual([]);
    await feed.cancel();
    t.close();
  });
});

describe('connections that are not a call', () => {
  it('are closed, and a dropped one cannot stop the server', async () => {
    const server = createServer();
    const config = { TWILIO_AUTH_TOKEN: 'test', PUBLIC_URL: 'https://voice.example.test' };
    attachRelay(server, config, null, { reply: async () => null });
    const guarded: boolean[] = [];
    server.on('upgrade', (_req, socket) => guarded.push(socket.listenerCount('error') > 0));
    await new Promise<void>((r) => server.listen(0, r));
    const { port } = server.address() as AddressInfo;
    const closed = (path: string) => {
      const c = tcp(port, '127.0.0.1')
        .on('error', () => {})
        .resume();
      c.write(
        `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
      );
      return new Promise((r) => c.once('close', r));
    };
    await closed('/voice/relay');
    await closed('/other');
    // Without a listener, an error on the socket would stop the whole process.
    expect(guarded).toEqual([true, true]);
    await new Promise((r) => server.close(r));
  }, 3000);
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

  it('does not make the caller wait for a model that is over its limit', async () => {
    const no = reply({ answer: 'cannot_come', minutes: null, say: '' });
    const { ask, bodies } = brainWith(429, no, no);
    await ask();
    await ask();
    expect(bodies.map((b) => b.model.slice(-4))).toEqual(['120b', '-20b', '-20b']);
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
