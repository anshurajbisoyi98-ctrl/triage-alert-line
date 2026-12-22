// The made-up hospital behind the practice line. It stands where hospital-side/calls.ts stands in
// the real system, keeps the last few calls in memory and shows them on the public demo screen.
// It never holds a phone number or anything the caller said.
import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { Router, type Response } from 'express';
import type { VoiceCalls } from './config.ts';
import type { CallContext, SpokenAnswer } from './voice/brain.ts';
import { PRACTICE } from './voice/relay.ts';
import { MAX_CALL_SECONDS } from './voice/twilio.ts';

const KEEP = 6;
const KEEP_MS = 30 * 60_000;
const MAX_STEPS = 30;
const MAX_VIEWERS = 200;
/** Every call costs money, and anyone can dial the number. */
const HOUR = 60 * 60_000;
const MAX_PER_HOUR = 60;
const MAX_PER_DAY = 80;
const MAX_PER_CALLER = 20; // an hour

type Step = 'phone' | 'spoke' | 'interrupted' | 'hindi' | 'next' | SpokenAnswer['answer'];

/** What one doctor said. */
interface Part {
  answer: SpokenAnswer['answer'] | null;
  minutes: number | null;
}

interface PracticeCall extends Part {
  id: string;
  token: number;
  startedAt: number;
  /** The same caller, going on as the next doctor. */
  next: Part | null;
  steps: { step: Step; at: number }[];
}

export class Board implements VoiceCalls {
  #calls: PracticeCall[] = [];
  #starts: { at: number; caller: string }[] = [];
  /** Callers are told apart by a hash that means nothing after a restart, never by number. */
  readonly #salt = randomBytes(32);
  readonly #viewers = new Set<Response>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  start(from = ''): string | null {
    const at = this.#now();
    const caller = createHmac('sha256', this.#salt).update(from).digest('base64');
    this.#starts = this.#starts.filter((s) => at - s.at < 24 * HOUR);
    const lastHour = this.#starts.filter((s) => at - s.at < HOUR);
    if (
      this.#starts.length >= MAX_PER_DAY ||
      lastHour.length >= MAX_PER_HOUR ||
      lastHour.filter((s) => s.caller === caller).length >= MAX_PER_CALLER
    ) {
      return null;
    }
    this.#starts.push({ at, caller });
    const used = this.#calls.map((c) => c.token);
    let token = randomInt(10, 100);
    while (used.includes(token)) token = randomInt(10, 100);
    const call: PracticeCall = {
      id: randomUUID(),
      token,
      startedAt: at,
      answer: null,
      minutes: null,
      next: null,
      steps: [{ step: 'phone', at }],
    };
    this.#calls = [call, ...this.#calls].slice(0, KEEP);
    // Someone may hang up before the conversation connects, and then nothing else ends the call.
    setTimeout(() => void this.ended(call.id), (MAX_CALL_SECONDS + 15) * 1000).unref();
    this.#publish();
    return call.id;
  }

  async context(callId: string): Promise<CallContext | null> {
    const call = this.#find(callId);
    return call ? { ...PRACTICE, token: call.token } : null;
  }

  /** As in the hospital: an answer that arrives just after they hung up replaces "no answer". */
  async answered(callId: string, a: SpokenAnswer): Promise<boolean> {
    const call = this.#find(callId);
    if (!call) return false;
    const part = call.next ?? call;
    if (part.answer !== null && part.answer !== 'NO_ANSWER') return false;
    call.steps = call.steps.filter((s) => s.step !== 'NO_ANSWER');
    part.answer = a.answer;
    part.minutes = a.minutes;
    this.#add(call, a.answer);
    return a.answer !== 'COMING';
  }

  async ended(callId: string): Promise<void> {
    const call = this.#find(callId);
    if (call && (call.next ?? call).answer === null) {
      await this.answered(callId, { answer: 'NO_ANSWER', minutes: null });
    }
  }

  next(callId: string): void {
    const call = this.#find(callId);
    if (call?.answer !== 'CANNOT_COME' || call.next) return;
    call.next = { answer: null, minutes: null };
    this.#add(call, 'next');
  }

  noticed(callId: string, step: 'spoke' | 'interrupted' | 'hindi'): void {
    const call = this.#find(callId);
    if (call && (call.next ?? call).answer === null && call.steps.length < MAX_STEPS) {
      this.#add(call, step);
    }
  }

  /** What the screen shows. Times are ages, so that the viewer's clock does not matter. */
  snapshot() {
    const now = this.#now();
    this.#calls = this.#calls.filter((c) => now - c.startedAt < KEEP_MS);
    return this.#calls.map((c) => ({
      id: c.id,
      token: c.token,
      age: now - c.startedAt,
      answer: c.answer,
      minutes: c.minutes,
      next: c.next,
      steps: c.steps.map((s) => ({ step: s.step, after: s.at - c.startedAt })),
    }));
  }

  /** The screen's live feed (server-sent events). */
  router(): Router {
    const router = Router();
    router.get('/events', (_req, res) => {
      // The longest-open one makes room and reconnects by itself, so nobody can fill every place.
      if (this.#viewers.size >= MAX_VIEWERS) this.#viewers.values().next().value?.end();
      res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      });
      res.write(`data: ${JSON.stringify(this.snapshot())}\n\n`);
      this.#viewers.add(res);
      const beat = setInterval(() => res.write(': still here\n\n'), 25_000);
      res.on('close', () => {
        clearInterval(beat);
        this.#viewers.delete(res);
      });
    });
    return router;
  }

  #find(id: string) {
    return this.#calls.find((c) => c.id === id);
  }

  #add(call: PracticeCall, step: Step): void {
    call.steps.push({ step, at: this.#now() });
    this.#publish();
  }

  #publish(): void {
    const data = JSON.stringify(this.snapshot());
    for (const res of this.#viewers) res.write(`data: ${data}\n\n`);
  }
}
