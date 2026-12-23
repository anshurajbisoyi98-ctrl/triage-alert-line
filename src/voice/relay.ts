// The live side of a call: Twilio turns speech into text and back, we exchange JSON messages
// with it over a WebSocket (Conversation Relay).
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type { Config, VoiceCalls } from '../config.ts';
import type { Brain, CallContext, SpokenAnswer, Turn } from './brain.ts';
import { plainAnswer, yesOrNo } from './plain.ts';
import { MAX_CALL_SECONDS, validSignature } from './twilio.ts';
import { noted, WORDS, type Language } from './words.ts';

const PATH = '/voice/relay';
const REPLY_MS = 10_000;
/** How long the offer to go on as the next doctor stands, reading it out included. */
const OFFER_MS = 30_000;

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

const SCREEN = 'Please open the Alerts screen.';

function closing(a: SpokenAnswer, ctx: CallContext, passedOn: boolean): string {
  if (ctx.practice) return WORDS[ctx.language ?? 'en'].practiceClosing(a);
  if (a.answer === 'COMING') return `${noted(a)} Goodbye.`;
  return passedOn
    ? `${noted(a)} The next person on duty is being alerted now. Goodbye.`
    : `${noted(a)} The alert stays open on the Alerts screen. Goodbye.`;
}

export function attachRelay(
  server: Server,
  config: Pick<Config, 'TWILIO_AUTH_TOKEN' | 'PUBLIC_URL'>,
  calls: VoiceCalls | null,
  brain: Brain,
): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const url = `${config.PUBLIC_URL.replace(/^https/, 'wss')}${PATH}`;
  server.on('upgrade', (req, socket, head) => {
    // Node leaves the socket without a listener here: a dropped connection would stop the process.
    socket.on('error', () => socket.destroy());
    if (req.url?.replace(/\/$/, '') !== PATH) {
      socket.destroy();
      return;
    }
    const signature = req.headers['x-twilio-signature'];
    const signed = [url, `${url}/`].some((u) =>
      validSignature(config.TWILIO_AUTH_TOKEN, u, {}, String(signature)),
    );
    if (!signed) {
      socket.once('finish', () => socket.destroy()); // do not wait for the other side to close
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
  let language: Language = 'en';
  let done = false;
  /** Raised whenever the person speaks or interrupts: work for an older turn is dropped. */
  let turn = 0;
  let current: AbortController | null = null;
  /** A spoken time that was read back and not confirmed yet. */
  let check: { answer: SpokenAnswer; heard: boolean } | null = null;
  /** Practice: from the first doctor, to the offer, to the next doctor. */
  let part: 'first' | 'offer' | 'next' = 'first';
  let offer: NodeJS.Timeout | undefined;
  /** Turns in a row that brought no answer. */
  let unclear = 0;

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
    clearTimeout(offer);
    send({ type: 'end', handoffData: JSON.stringify({ say, language }) });
  };
  const limit = setTimeout(() => end(WORDS[language].timeUp), (MAX_CALL_SECONDS - 15) * 1000);

  const finish = async (a: SpokenAnswer, ctx: CallContext) => {
    done = true;
    drop();
    check = null;
    try {
      const passedOn = callId !== null && calls !== null && (await calls.answered(callId, a));
      const open = ws.readyState === WebSocket.OPEN;
      if (open && ctx.practice && a.answer === 'CANNOT_COME' && part === 'first') {
        done = false;
        part = 'offer';
        offer = setTimeout(() => end(WORDS[language].goodbye), OFFER_MS);
        send({ type: 'text', token: WORDS[language].offerNext, last: true });
        return;
      }
      end(closing(a, ctx, passedOn));
    } catch (e) {
      console.error(`[voice] answer not saved: ${(e as Error).name}`);
      end(WORDS[language].notSaved);
    }
  };

  const asNext = async () => {
    const ctx = await ready;
    if (!ctx || done || part !== 'offer') return;
    part = 'next';
    unclear = 0;
    clearTimeout(offer);
    history.length = 0;
    if (callId !== null) calls?.next?.(callId);
    send({ type: 'text', token: WORDS[language].nextGreeting(ctx), last: true });
  };

  const ask = (question: string) => {
    history.push({ role: 'assistant', content: question });
    send({ type: 'text', token: question, last: true });
  };

  const onSpeech = async (text: string) => {
    // Only the key goes on: a late "sorry" must neither start the next part nor end the call.
    if (part === 'offer') return;
    drop();
    const checked = check;
    check = null;
    if (callId !== null) calls?.noticed?.(callId, 'spoke');
    const mine = turn;
    const ctx = await ready;
    if (done || mine !== turn) return;
    if (!ctx) return end(`This alert was not found. ${SCREEN} Goodbye.`);
    history.push({ role: 'user', content: text });
    if (checked?.heard) {
      const meant = yesOrNo(text, language);
      if (meant === 'yes') return finish(checked.answer, ctx);
      if (meant === 'no') return ask(WORDS[language].when);
    }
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
      const { keypad, when } = WORDS[language];
      const before = history.at(-2);
      const askedWhen =
        checked !== null || (before?.role === 'assistant' && before.content.includes(when));
      // Without the AI, only an answer that is clear by itself counts.
      answer = spoken ? null : plainAnswer(text, language, askedWhen);
      if (answer?.answer === 'COMING' && answer.minutes === null && !askedWhen) {
        answer = null;
        spoken = when;
        send({ type: 'text', token: when, last: false });
      } else if (!answer) {
        spoken += spoken ? ` ${keypad}` : keypad;
        send({ type: 'text', token: keypad, last: false });
      }
    }
    if (done || mine !== turn) return;
    current = null;
    if (answer) {
      unclear = 0;
      const { minutes } = answer;
      const sure = !minutes || minutes === checked?.answer.minutes;
      // Someone who hung up can no longer be asked.
      if (sure || ws.readyState !== WebSocket.OPEN) return finish(answer, ctx);
      check = { answer, heard: true };
      return ask(WORDS[language].check(minutes));
    }
    if (++unclear === 2 && !spoken.includes(WORDS[language].keypad)) {
      const remind = ` ${WORDS[language].remind}`;
      spoken += remind;
      send({ type: 'text', token: remind, last: false });
    }
    if (spoken) history.push({ role: 'assistant', content: spoken });
    send({ type: 'text', token: '', last: true });
  };

  const onInterrupt = (heard: string) => {
    // A "yeah" that began before the time was read out does not confirm it.
    if (check && !heard.includes(String(check.answer.minutes))) check.heard = false;
    if (callId !== null) calls?.noticed?.(callId, 'interrupted');
    if (current) drop();
    else if (history.at(-1)?.role === 'assistant') history.pop();
    else return;
    if (heard.trim()) history.push({ role: 'assistant', content: heard });
  };

  const toHindi = async () => {
    const ctx = await ready;
    if (!ctx?.practice || language === 'hi' || done) return;
    drop();
    language = 'hi';
    const hindi: CallContext = { ...ctx, language };
    ready = Promise.resolve(hindi);
    history.length = 0;
    check = null;
    if (callId !== null) calls?.noticed?.(callId, 'hindi');
    send({
      type: 'language',
      ttsLanguage: 'hi-IN',
      ttsProvider: 'Google',
      voice: WORDS.hi.voice,
      transcriptionLanguage: 'hi-IN',
      transcriptionProvider: 'Deepgram',
      speechModel: 'nova-3-general',
    });
    const token = {
      first: WORDS.hi.greeting(hindi),
      offer: WORDS.hi.offerNext,
      next: WORDS.hi.nextGreeting(hindi),
    }[part];
    send({ type: 'text', token, last: true });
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
      const ctx = await ready;
      if (!ctx || done || part === 'offer') return;
      const coming = check?.answer ?? { answer: 'COMING', minutes: null };
      await finish(m.digit === '1' ? coming : { answer: 'CANNOT_COME', minutes: null }, ctx);
    } else if (m.type === 'dtmf' && m.digit === '4') {
      await asNext();
    } else if (m.type === 'dtmf' && m.digit === '3') {
      await toHindi();
    }
  };

  // Errors are logged by name only: a message can hold what the person said.
  const log = (e: Error) => console.error(`[voice] ${e.name}`);
  ws.on('message', (raw) => void onMessage(String(raw)).catch(log));
  ws.on('error', log);
  // A reply in progress may still hold the answer of someone who spoke and hung up.
  ws.on('close', () => {
    clearTimeout(limit);
    clearTimeout(offer);
    const id = callId;
    if (id === null || calls === null) return;
    // They said when they are coming and hung up on the check: that still counts.
    const kept = check ? calls.answered(id, check.answer) : Promise.resolve();
    void kept
      .catch(log)
      .then(() => calls.ended(id, 'completed'))
      .catch(log);
  });
}
