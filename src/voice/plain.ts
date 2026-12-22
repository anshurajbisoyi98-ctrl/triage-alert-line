// The backup for when the AI cannot be reached: a few answers so clear that no AI is needed.
// The whole sentence has to match. Anything else is left to the keypad, never guessed.
import type { SpokenAnswer } from './brain.ts';
import type { Language } from './words.ts';

const NUMBERS: Record<Language, readonly (readonly [string, number])[]> = {
  en: [
    ['one', 1],
    ['two', 2],
    ['three', 3],
    ['four', 4],
    ['five', 5],
    ['six', 6],
    ['seven', 7],
    ['eight', 8],
    ['nine', 9],
    ['ten', 10],
    ['fifteen', 15],
    ['twenty', 20],
    ['thirty', 30],
  ],
  hi: [
    ['एक', 1],
    ['दो', 2],
    ['पांच', 5],
    ['दस', 10],
    ['पंद्रह', 15],
    ['बीस', 20],
    ['तीस', 30],
  ],
};

interface Patterns {
  coming: RegExp;
  cannot: RegExp;
  time: RegExp;
  /** The question was whether they are coming and when, so a yes with a time answers both. */
  yesAndTime: RegExp;
}

const PATTERNS: Record<Language, Patterns> = {
  en: {
    coming:
      /^(?:(?:ok|okay|yes|yeah|sure) )*(?:(?:i'm|i am) (?:coming|on my way)|(?:i'll|i will) (?:come|be there))(?: in (?:about |around )?(\S+) minutes?)?$/,
    cannot:
      /^(?:(?:no|sorry|i'm sorry) )*(?:(?:i'm|i am) (?:busy|in surgery) (?:and |so )?)?i (?:can't|cannot|can not) come$/,
    time: /^(?:in )?(?:about |around )?(\S+) minutes?$/,
    yesAndTime: /^(?:(?:ok|okay|yes|yeah|sure) )+(?:in )?(?:about |around )?(\S+) minutes?$/,
  },
  hi: {
    coming: /^(?:हां )?(?:मैं )?(?:(\S+) मिनट में )?आ (?:रहा|रही) हूं$/,
    cannot: /^(?:नहीं )?(?:मैं )?नहीं आ (?:सकता|सकती)(?: हूं)?$/,
    time: /^(\S+) मिनट(?: में)?$/,
    yesAndTime: /^(?:हां|जी|जी हां|हां जी) (\S+) मिनट(?: में)?$/,
  },
};

const YES_NO: Record<Language, { yes: RegExp; no: RegExp }> = {
  en: {
    yes: /^(?:yes|yeah|yep|ok|okay|sure|correct|right|that's right|that's correct)(?: (?:yes|yeah|correct|right|that's right|that's correct))*$/,
    no: /^(?:no|nope|wrong|that's wrong)(?: (?:no|wrong|that's wrong))*$/,
  },
  hi: {
    yes: /^(?:हां|जी|जी हां|हां जी|सही|सही है|ठीक है)(?: (?:सही है|ठीक है))?$/,
    no: /^(?:जी )?(?:नहीं|गलत|गलत है)$/,
  },
};

const plain = (said: string) =>
  said
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/ँ/g, 'ं')
    .replace(/[.,!।]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** A yes or no with nothing else in it, or null. */
export function yesOrNo(said: string, language: Language): 'yes' | 'no' | null {
  const text = plain(said);
  const { yes, no } = YES_NO[language];
  return yes.test(text) ? 'yes' : no.test(text) ? 'no' : null;
}

/** `askedWhen`: the line just asked how many minutes, or whether a time is right. */
export function plainAnswer(
  said: string,
  language: Language,
  askedWhen: boolean,
): SpokenAnswer | null {
  const text = plain(said);
  const p = PATTERNS[language];
  if (p.cannot.test(text)) return { answer: 'CANNOT_COME', minutes: null };
  const m =
    p.coming.exec(text) ?? p.yesAndTime.exec(text) ?? (askedWhen ? p.time.exec(text) : null);
  if (!m) return null;
  const time = m[1];
  if (time === undefined) return { answer: 'COMING', minutes: null };
  const minutes = /^\d{1,3}$/.test(time)
    ? Number(time)
    : NUMBERS[language].find(([word]) => word === time)?.[1];
  return minutes === undefined || minutes > 240 ? null : { answer: 'COMING', minutes };
}
