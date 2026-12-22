// The three addresses Twilio calls. They answer in Twilio's XML, so they are mounted apart from
// `allRoutes`; every request must carry Twilio's signature.
import express, { Router } from 'express';
import type { Config, VoiceCalls } from '../config.ts';
import { PRACTICE } from './relay.ts';
import { conversationXml, sayXml, validSignature } from './twilio.ts';
import { WORDS, type Language } from './words.ts';

export function voiceRouter(
  config: Pick<Config, 'TWILIO_AUTH_TOKEN' | 'PUBLIC_URL'>,
  calls: VoiceCalls | null,
): Router {
  const router = Router();
  router.use(express.urlencoded({ extended: false, limit: '20kb' }), (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, string>;
    const url = config.PUBLIC_URL + req.originalUrl;
    if (validSignature(config.TWILIO_AUTH_TOKEN, url, body, req.header('X-Twilio-Signature'))) {
      next();
    } else {
      res.sendStatus(403);
    }
  });

  router.post('/answer', async (req, res) => {
    let callId = typeof req.query.call === 'string' ? req.query.call : null;
    if (callId === null && calls?.start) {
      callId = calls.start(String(req.body?.From));
      if (callId === null) {
        const busy = 'This practice line has had many calls. Please try again in an hour. Goodbye.';
        res.type('text/xml').send(sayXml(busy));
        return;
      }
    }
    const ctx = callId === null ? PRACTICE : ((await calls?.context(callId)) ?? null);
    res
      .type('text/xml')
      .send(
        ctx
          ? conversationXml(config.PUBLIC_URL, WORDS.en.greeting(ctx), callId)
          : sayXml('This alert was not found. Please open the Alerts screen. Goodbye.'),
      );
  });

  router.post('/done', (req, res) => {
    let say = 'Sorry, something went wrong. Please open the Alerts screen. Goodbye.';
    let language: Language = 'en';
    try {
      const data = JSON.parse(req.body.HandoffData) as { say?: unknown; language?: unknown };
      const text = data.say;
      if (data.language === 'hi') language = 'hi';
      if (typeof text === 'string') say = text;
    } catch {
      // The conversation broke off, so there is no closing line of our own.
    }
    res.type('text/xml').send(sayXml(say, language));
  });

  router.post('/status', async (req, res) => {
    if (typeof req.query.call === 'string') {
      await calls?.ended(req.query.call, String(req.body.CallStatus));
    }
    res.sendStatus(204);
  });
  return router;
}
