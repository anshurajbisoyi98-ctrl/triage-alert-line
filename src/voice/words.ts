// Everything the line says that the model does not make up. The Hindi was written for the practice
// line and still needs a check by a fluent speaker.
import type { CallContext, SpokenAnswer } from './brain.ts';

export type Language = 'en' | 'hi';

interface Words {
  /** Google voice, as Conversation Relay names it. */
  voice: string;
  alert(c: CallContext): string;
  /** Said first; in Hindi, right after the caller chose it. */
  greeting(c: CallContext): string;
  when: string;
  /** Said before a spoken time is saved: "fifteen" and "fifty" sound alike on a phone. */
  check(minutes: number): string;
  /** Practice only: after "I can't come", the caller may go on as the next doctor. */
  offerNext: string;
  nextGreeting(c: CallContext): string;
  goodbye: string;
  keypad: string;
  /** Added when two turns in a row brought no answer, e.g. in a loud ward. */
  remind: string;
  timeUp: string;
  notSaved: string;
  practiceClosing(a: SpokenAnswer): string;
}

const QUESTION =
  'Are you coming, and in how many minutes? ' +
  'You can also press 1 if you are coming, or 2 if you cannot come.';

const en: Words = {
  voice: 'en-US-Chirp3-HD-Aoede',
  alert: (c) => `${c.what}${c.token === null ? '' : `, token ${c.token}`}, ${c.department}`,
  greeting: (c) =>
    c.practice
      ? 'This is a practice call to the hospital alert line. Nothing here is real. ' +
        `For Hindi, press 3. Imagine you are the doctor on duty. ${en.alert(c)}. ${QUESTION}`
      : `This is an automated call from the hospital alert line. ${en.alert(c)}. ${QUESTION}`,
  when: 'How many minutes until you arrive?',
  check: (m) => `${m} ${m === 1 ? 'minute' : 'minutes'}, is that right?`,
  offerNext:
    'Thank you. I have noted that you cannot come. In a real alert, the next person on duty ' +
    'would be called now. To answer as that next doctor, press 4. Or just hang up.',
  nextGreeting: (c) => `Now you are the next doctor on duty. ${en.alert(c)}. ${QUESTION}`,
  goodbye: 'This was a practice call, so nothing was changed. Goodbye.',
  keypad:
    'Sorry, I could not follow that. Please press 1 if you are coming, or 2 if you cannot come.',
  remind: 'You can also press 1 if you are coming, or 2 if you cannot come.',
  timeUp: 'I have to end this call. Please open the Alerts screen. Goodbye.',
  notSaved: 'Sorry, I could not save your answer. Please open the Alerts screen. Goodbye.',
  practiceClosing: (a) =>
    `${noted(a)} In a real alert, ${
      a.answer === 'COMING'
        ? 'the ward would now see that on its screen'
        : 'the next person on duty would be called now'
    }. This was a practice call, so nothing was changed. Goodbye.`,
};

/** Only the practice line speaks Hindi, so the alert is the made-up one. */
const hi: Words = {
  voice: 'hi-IN-Chirp3-HD-Aoede',
  alert: (c) => `रेड मरीज़ डॉक्टर का इंतज़ार कर रहे हैं, टोकन ${c.token}, इमरजेंसी`,
  greeting: (c) =>
    `ठीक है, अब हिंदी में। यह सिर्फ़ अभ्यास है। ${hi.alert(c)}। ` +
    'क्या आप आ रहे हैं, और कितने मिनट में? ' +
    'आ रहे हैं तो 1 दबाएँ, नहीं आ सकते तो 2 दबाएँ।',
  when: 'आप कितने मिनट में पहुँचेंगे?',
  check: (m) => `${m} मिनट, ठीक है?`,
  offerNext:
    'धन्यवाद। मैंने दर्ज कर लिया है कि आप नहीं आ सकते। असली अलर्ट में अब अगले डॉक्टर को फ़ोन जाता। ' +
    'अगले डॉक्टर बनकर जवाब देने के लिए 4 दबाएँ, या फ़ोन रख दें।',
  nextGreeting: (c) =>
    `अब आप ड्यूटी पर अगले डॉक्टर हैं। ${hi.alert(c)}। क्या आप आ रहे हैं, और कितने मिनट में? ` +
    'आ रहे हैं तो 1 दबाएँ, नहीं आ सकते तो 2 दबाएँ।',
  goodbye: 'यह अभ्यास था, कुछ बदला नहीं गया। नमस्ते।',
  keypad: 'माफ़ कीजिए, मैं समझ नहीं पाई। आ रहे हैं तो 1 दबाएँ, नहीं आ सकते तो 2 दबाएँ।',
  remind: 'आ रहे हैं तो 1 दबाएँ, नहीं आ सकते तो 2 दबाएँ।',
  timeUp: 'अब यह कॉल ख़त्म करनी होगी। नमस्ते।',
  notSaved: 'माफ़ कीजिए, आपका जवाब दर्ज नहीं हो सका। नमस्ते।',
  practiceClosing: (a) => {
    const when = a.minutes === null ? '' : a.minutes === 0 ? 'अभी ' : `लगभग ${a.minutes} मिनट में `;
    const heard = {
      COMING: `धन्यवाद। मैंने दर्ज कर लिया है कि आप ${when}आ रहे हैं। असली अलर्ट में यह वार्ड की स्क्रीन पर दिखता।`,
      CANNOT_COME:
        'धन्यवाद। मैंने दर्ज कर लिया है कि आप नहीं आ सकते। असली अलर्ट में अब अगले डॉक्टर को फ़ोन जाता।',
      NO_ANSWER: 'कोई जवाब नहीं मिला। असली अलर्ट में अब अगले डॉक्टर को फ़ोन जाता।',
    }[a.answer];
    return `${heard} यह अभ्यास था, कुछ बदला नहीं गया। नमस्ते।`;
  },
};

export const WORDS: Record<Language, Words> = { en, hi };

/** The answer read back in English. */
export function noted(a: SpokenAnswer): string {
  const when =
    a.minutes === null
      ? ''
      : a.minutes === 0
        ? ' now'
        : ` in about ${a.minutes} ${a.minutes === 1 ? 'minute' : 'minutes'}`;
  return {
    COMING: `Thank you. I have noted that you are coming${when}.`,
    CANNOT_COME: 'Thank you. I have noted that you cannot come.',
    NO_ANSWER: 'I have noted that nobody answered.',
  }[a.answer];
}
