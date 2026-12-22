// Twilio's phone calls: placing one, checking that a request really came from Twilio, and the
// XML that Twilio reads.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Config } from '../config.ts';
import { WORDS, type Language } from './words.ts';

export type CallResult = { ok: true; sid: string } | { ok: false; code: string };

export interface Caller {
  place(to: string, callId: string): Promise<CallResult>;
}

type VoiceConfig = Pick<
  Config,
  'TWILIO_ACCOUNT_SID' | 'TWILIO_API_KEY' | 'TWILIO_API_SECRET' | 'VOICE_FROM' | 'PUBLIC_URL'
>;

export const RING_SECONDS = 25;
export const MAX_CALL_SECONDS = 180;
const TIMEOUT_MS = 8000;

export const voiceConfigured = (c: Pick<Config, 'VOICE_FROM'>) => c.VOICE_FROM !== '';

export class TwilioCaller implements Caller {
  readonly #c: VoiceConfig;
  readonly #fetch: typeof fetch;

  constructor(c: VoiceConfig, fetchFn: typeof fetch = fetch) {
    this.#c = c;
    this.#fetch = fetchFn;
  }

  /** Not retried: a request that only seemed to fail would ring the same person twice. */
  async place(to: string, callId: string): Promise<CallResult> {
    const c = this.#c;
    const auth = Buffer.from(`${c.TWILIO_API_KEY}:${c.TWILIO_API_SECRET}`).toString('base64');
    try {
      const res = await this.#fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${c.TWILIO_ACCOUNT_SID}/Calls.json`,
        {
          method: 'POST',
          headers: { Authorization: `Basic ${auth}` },
          body: new URLSearchParams({
            To: to,
            From: c.VOICE_FROM,
            Url: `${c.PUBLIC_URL}/voice/answer?call=${callId}`,
            StatusCallback: `${c.PUBLIC_URL}/voice/status?call=${callId}`,
            Timeout: String(RING_SECONDS),
            TimeLimit: String(MAX_CALL_SECONDS),
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      const reply = (await res.json().catch(() => ({}))) as { sid?: string; code?: number };
      if (res.ok && reply.sid) return { ok: true, sid: reply.sid };
      // Only Twilio's error number: its message text can repeat the phone number.
      return { ok: false, code: `TWILIO_${reply.code ?? res.status}` };
    } catch {
      return { ok: false, code: 'NETWORK' };
    }
  }
}

/** Twilio signs the full address plus the form fields in name order with the Auth Token. */
export function validSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
  signature: string | undefined,
): boolean {
  const signed = Object.keys(params)
    .sort()
    .reduce((s, k) => s + k + params[k], url);
  const expected = createHmac('sha1', authToken).update(signed).digest();
  const given = Buffer.from(signature ?? '', 'base64');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const xml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!,
  );

/** Only words for "no": a hint must never make "can't come" sound like "coming". */
const HINTS = "I can't come,I cannot come,I'm in surgery";

/** Connect the call to our conversation. Without a call id it is the practice line. */
export function conversationXml(publicUrl: string, greeting: string, callId: string | null) {
  const relay = `${publicUrl.replace(/^https/, 'wss')}/voice/relay`;
  const call = callId ? `<Parameter name="call" value="${xml(callId)}"/>` : '';
  return (
    `<?xml version="1.0" encoding="UTF-8"?><Response>` +
    `<Connect action="${xml(publicUrl)}/voice/done">` +
    `<ConversationRelay url="${xml(relay)}" ttsProvider="Google" voice="${WORDS.en.voice}" ` +
    `dtmfDetection="true" hints="${xml(HINTS)}" reportInputDuringAgentSpeech="dtmf" welcomeGreeting="${xml(greeting)}">${call}</ConversationRelay>` +
    `</Connect></Response>`
  );
}

export const sayXml = (text: string, language: Language = 'en') =>
  `<?xml version="1.0" encoding="UTF-8"?><Response>` +
  `<Say voice="Google.${WORDS[language].voice}">${xml(text)}</Say><Hangup/></Response>`;
