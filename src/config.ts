import { z } from 'zod';
import type { CallContext, SpokenAnswer } from './voice/brain.ts';

export const configSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  /** Twilio signs its requests with this; anything unsigned is refused. */
  TWILIO_AUTH_TOKEN: z.string().min(1),
  /** Where Twilio reaches this server, without a slash at the end. */
  PUBLIC_URL: z.string().regex(/^https:\/\/[^/\s]+$/),
  GROQ_API_KEY: z.string().min(1),
  /** Only the hospital system places calls, so the practice line leaves these blank. */
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_API_KEY: z.string().default(''),
  TWILIO_API_SECRET: z.string().default(''),
  VOICE_FROM: z.string().default(''),
});

export type Config = z.infer<typeof configSchema>;

/** The hospital's side of an alert call. On the practice line, board.ts plays this part. */
export interface VoiceCalls {
  /** Someone dialled in without a real alert. Returns the id of a made-up one, or null when there were too many. */
  start?(from?: string): string | null;
  context(callId: string): Promise<CallContext | null>;
  /** True when the next person was alerted because of the answer. */
  answered(callId: string, answer: SpokenAnswer): Promise<boolean>;
  ended(callId: string, status: string): Promise<void>;
  /** Practice only: the caller goes on as the next doctor on duty. */
  next?(callId: string): void;
  /** For the demo screen only. */
  noticed?(callId: string, step: 'spoke' | 'interrupted' | 'hindi'): void;
}
