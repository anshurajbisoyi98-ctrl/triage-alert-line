# Triage Alert Line

**A phone agent that rings the doctor on duty when an urgent patient is waiting, and does not let the alert go quiet.**

Dial **+1 747 836 1542** and play the doctor on duty. The emergency is made up and changes nothing in a hospital.

- **Live board.** Keep the start page of the running server open while you talk. It shows your answer arriving and the alert moving to the next doctor. If you can't call, it can play an example. **Projector view** fills a big screen.
- **Hindi.** Press **3** and the call goes on in Hindi. (No native speaker has checked the Hindi yet.)
- **Both doctors in one call.** Say you can't come, then press **4** to answer as the next doctor on duty.

## Why

In a busy hospital an urgent patient can wait for hours because the one person who was told never saw the message. Nobody knows whether help is coming, so nobody calls the next person.

This agent rings the person on duty, says which token is waiting and where, and asks: _are you coming, and in how many minutes?_ If they can't come or don't pick up, the next person on duty is alerted at once.

## Try saying

- "Yes, I'll be there in ten minutes." (It asks if ten is right, because "fifteen" and "fifty" sound alike on a phone.)
- "Yes." (It asks when.)
- "Sorry, say that again?"
- "I'm in surgery, I can't come." (Then press **4** to be the next doctor.)
- "What medicine should I give?" (It refuses: it never gives medical advice.)
- Talk over it at any time, or press **1** for coming and **2** for can't come.

## How it works

```mermaid
flowchart LR
  H[Hospital system<br/>urgent patient, timer] -- places the call --> T[Twilio Voice]
  D[Doctor's phone] <--> T
  T <-- "Conversation Relay<br/>text over WebSocket" --> A[This server]
  A <-- what to say, or the answer --> G[Groq<br/>gpt-oss-120b, then 20b]
  A -- "coming in 10 min /<br/>can't come" --> H
  H -- "can't come or no answer" --> N[Next person on duty]
```

- **Real-time speech.** Twilio Conversation Relay turns speech into text and back.
- **Interruptions.** When the caller talks over the agent, the reply in progress is dropped, and the agent remembers only what the caller actually heard.
- **A narrow job for the AI.** It can end the call with one of three answers: "coming", "can't come" or "nobody there". The format of its answer is checked before it is used, and it is told to ask again when the answer is unclear. Fixed rules, not the AI, decide who is urgent and who is called next.
- **The keypad always works.** Emergency rooms are loud, so 1 and 2 work at any moment, and the line reminds the caller of them when two turns bring no answer.
- **It still works when the AI doesn't.** If the first model is busy or fails, a second is asked. If no model can be reached, the line still understands very clear answers, such as "I can't come" or "I'll be there in 10 minutes". Anything else is never guessed: the caller is asked to press 1 or 2.
- **Privacy.** The agent knows only a token number and a department, never a name. The demo screen shows events, never the caller's words or number.
- **Safety.** Every request must carry Twilio's signature. Calls end after 3 minutes, and the practice line limits how many calls it takes, in total and from one phone.

## What is in this repository

| Folder           | What it is                                                                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/`           | The phone agent and the practice line. Runs on its own.                                                                                       |
| `public/`        | The website with the live token board. `src/board.ts` feeds it and stands in for the hospital system.                                         |
| `test/`          | Tests with a stand-in for Groq.                                                                                                               |
| `hospital-side/` | For reading only: the code in the hospital system that places real calls and moves to the next person. That system is not in this repository. |

## Next idea

If someone says they are coming and does not arrive in time, ring them again or alert the next person.

This is a draft that uses made-up data. It is not approved for clinical use.

## Run it

You need Node 24 or newer, a paid Twilio account with a voice number (Conversation Relay does not work on a trial account), a free [Groq](https://console.groq.com) key, and an `https` address that reaches your machine.

```bash
npm install
cp .env.example .env   # fill in the three values
npm start
```

In the Twilio Console, open your number and set **A call comes in** to Webhook, `<PUBLIC_URL>/voice/answer`, HTTP POST. Then dial it.

`npm test` runs the tests. `npm run phrases` asks the real AI about a list of tricky answers in English and Hindi, and counts how often it hears "coming" from someone who did not say so. It uses up part of Groq's free daily limit.

`render.yaml` sets it up on Render's free plan.

## Licence

MIT. The website also uses the Anek font (SIL Open Font License, `public/fonts/OFL.txt`) and part of [Motion](https://motion.dev) (MIT, `public/vendor/LICENSE.md`).
