// The live side of a call: Twilio turns speech into text and back, we exchange JSON messages
// with it over a WebSocket (Conversation Relay).
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type { Config, VoiceCalls } from '../config.ts';
import type { Brain, CallContext, SpokenAnswer, Turn } from './brain.ts';
import { MAX_CALL_SECONDS, validSignature } from './twilio.ts';

const PATH = '/voice/relay';
const REPLY_MS = 10_000;

export const PRACTICE: CallContext = {
  what: 'RED patient waiting for a doctor',
  token: 42,
  department: 'Emergency',
  practice: true,
};

const messageSchema = z.object({
  type: z.string(),
  customParameters: z.object({ call: z.string().optional() }).optional(),
  voicePrompt: z.string().max(5000).optional(),
  last: z.boolean().optional(),
  utteranceUntilInterrupt: z.string().optional(),
  digit: z.string().optional(),
});

const KEYPAD =
  'Sorry, I could not follow that. Please press 1 if you are coming, or 2 if you cannot come.';
const SCREEN = 'Please open the Alerts screen.';

function closing(a: SpokenAnswer, practice: boolean, passedOn: boolean): string {
  const when =
    a.minutes === null
      ? ''
      : a.minutes === 0
        ? ' now'
        : ` in about ${a.minutes} ${a.minutes === 1 ? 'minute' : 'minutes'}`;
  const noted = {
    COMING: `Thank you. I have noted that you are coming${when}.`,
    CANNOT_COME: 'Thank you. I have noted that you cannot come.',
    NO_ANSWER: 'I have noted that nobody answered.',
  }[a.answer];
  if (practice) {
    const real =
      a.answer === 'COMING'
        ? 'the ward would now see that on its screen'
        : 'the next person on duty would be called now';
    return `${noted} In a real alert, ${real}. This was a practice call, so nothing was changed. Goodbye.`;
  }
  if (a.answer === 'COMING') return `${noted} Goodbye.`;
  return passedOn
    ? `${noted} The next person on duty is being alerted now. Goodbye.`
    : `${noted} The alert stays open on the Alerts screen. Goodbye.`;
}

export function attachRelay(
  server: Server,
  config: Pick<Config, 'TWILIO_AUTH_TOKEN' | 'PUBLIC_URL'>,
  /** Null on the stand-alone practice line, which knows no real alerts. */
  calls: VoiceCalls | null,
  brain: Brain,
): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const url = `${config.PUBLIC_URL.replace(/^https/, 'wss')}${PATH}`;
  // Socket.IO listens on the same server; every path but ours is left to it.
  server.on('upgrade', (req, socket, head) => {
    if (req.url?.replace(/\/$/, '') !== PATH) return;
    const signature = req.headers['x-twilio-signature'];
    const signed = [url, `${url}/`].some((u) =>
      validSignature(config.TWILIO_AUTH_TOKEN, u, {}, String(signature)),
    );
    if (!signed) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => converse(ws, calls, brain));
  });
}

function converse(ws: WebSocket, calls: VoiceCalls | null, brain: Brain): void {
  const history: Turn[] = [];
  let callId: string | null = null;
  let ready: Promise<CallContext | null> = Promise.resolve(null);
  let done = false;
  /** Raised whenever the person speaks or interrupts: work for an older turn is dropped. */
  let turn = 0;
  let current: AbortController | null = null;

  const send = (m: object) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  };
  const drop = () => {
    turn++;
    current?.abort();
    current = null;
  };
  /** The last line is read out by /voice/done, so that ending the session cannot cut it off. */
  const end = (say: string) => {
    done = true;
    drop();
    clearTimeout(limit);
    send({ type: 'end', handoffData: JSON.stringify({ say }) });
  };
  const limit = setTimeout(
    () => end(`I have to end this call. ${SCREEN} Goodbye.`),
    (MAX_CALL_SECONDS - 15) * 1000,
  );

  const finish = async (a: SpokenAnswer) => {
    done = true;
    drop();
    try {
      const passedOn = callId !== null && calls !== null && (await calls.answered(callId, a));
      end(closing(a, callId === null, passedOn));
    } catch (e) {
      console.error(`[voice] answer not saved: ${(e as Error).name}`);
      end(`Sorry, I could not save your answer. ${SCREEN} Goodbye.`);
    }
  };

  const onSpeech = async (text: string) => {
    drop();
    const mine = turn;
    const ctx = await ready;
    if (done || mine !== turn) return;
    if (!ctx) return end(`This alert was not found. ${SCREEN} Goodbye.`);
    history.push({ role: 'user', content: text });
    const abort = (current = new AbortController());
    let spoken = '';
    let answer: SpokenAnswer | null = null;
    try {
      answer = await brain.reply(
        ctx,
        [...history],
        (token) => {
          if (done || mine !== turn) return;
          spoken += token;
          send({ type: 'text', token, last: false });
        },
        AbortSignal.any([abort.signal, AbortSignal.timeout(REPLY_MS)]),
      );
    } catch (e) {
      if (done || mine !== turn) return;
      console.error(`[voice] reply failed: ${(e as Error).name}`);
      spoken += spoken ? ` ${KEYPAD}` : KEYPAD;
      send({ type: 'text', token: KEYPAD, last: false });
    }
    if (done || mine !== turn) return;
    if (answer) return finish(answer);
    current = null;
    if (spoken) history.push({ role: 'assistant', content: spoken });
    send({ type: 'text', token: '', last: true });
  };

  const onInterrupt = (heard: string) => {
    if (current) drop();
    else if (history.at(-1)?.role === 'assistant') history.pop();
    else return;
    if (heard.trim()) history.push({ role: 'assistant', content: heard });
  };

  const onMessage = async (raw: string) => {
    if (done) return;
    const m = messageSchema.parse(JSON.parse(raw));
    if (m.type === 'setup') {
      callId = m.customParameters?.call ?? null;
      ready = callId === null ? Promise.resolve(PRACTICE) : (calls?.context(callId) ?? ready);
    } else if (m.type === 'prompt' && m.last !== false && m.voicePrompt?.trim()) {
      await onSpeech(m.voicePrompt);
    } else if (m.type === 'interrupt') {
      onInterrupt(m.utteranceUntilInterrupt ?? '');
    } else if (m.type === 'dtmf' && (m.digit === '1' || m.digit === '2')) {
      if (!(await ready) || done) return;
      await finish({ answer: m.digit === '1' ? 'COMING' : 'CANNOT_COME', minutes: null });
    }
  };

  // Errors are logged by name only: a message can hold what the person said.
  const log = (e: Error) => console.error(`[voice] ${e.name}`);
  ws.on('message', (raw) => void onMessage(String(raw)).catch(log));
  ws.on('error', log);
  // A reply in progress may still hold the answer of someone who spoke and hung up.
  ws.on('close', () => clearTimeout(limit));
}
