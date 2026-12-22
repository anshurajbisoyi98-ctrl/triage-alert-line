// The practice line: people dial it and play the staff member in a made-up emergency.
// It has no database and no hospital data.
import { createServer } from 'node:http';
import express from 'express';
import { configSchema } from './config.ts';
import { GroqBrain } from './voice/brain.ts';
import { attachRelay } from './voice/relay.ts';
import { voiceRouter } from './voice/routes.ts';

const config = configSchema.parse(process.env);

const app = express();
app.disable('x-powered-by');
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});
app.use('/voice', voiceRouter(config, null));

const server = createServer(app);
attachRelay(server, config, null, new GroqBrain(config.GROQ_API_KEY));
server.listen(config.PORT, () => console.info(`[practice] listening on :${config.PORT}`));
process.on('SIGTERM', () => process.exit(0));
