// The practice line: people dial it and play the staff member in a made-up emergency.
// It has no database and no hospital data. The demo screen at / shows the calls as they happen.
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Board } from './board.ts';
import { configSchema } from './config.ts';
import { GroqBrain } from './voice/brain.ts';
import { attachRelay } from './voice/relay.ts';
import { voiceRouter } from './voice/routes.ts';

// Render tells the server its own address.
const config = configSchema.parse({
  PUBLIC_URL: process.env.RENDER_EXTERNAL_URL,
  ...process.env,
});

const board = new Board();
const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  next();
});
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});
app.use('/voice', voiceRouter(config, board));
app.use(board.router());
app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

const server = createServer(app);
attachRelay(server, config, board, new GroqBrain(config.GROQ_API_KEY));
server.listen(config.PORT, () => console.info(`[practice] listening on :${config.PORT}`));
process.on('SIGTERM', () => process.exit(0));
