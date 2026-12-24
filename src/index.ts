import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { createApp } from './http/app.js';
import { createLogger } from './util/logger.js';
import { SERVER_VERSION } from './version.js';

// Local runs keep their settings in .env; variables already set win. A deployed server has no .env.
if (existsSync('.env')) process.loadEnvFile('.env');

const config = loadConfig();
const logger = createLogger({ level: config.logLevel });
const app = createApp(config, { logger, keepGuideFresh: true });

const server = app.listen(config.port, config.host, () => {
  logger.info('tv-mcp listening', {
    host: config.host,
    port: config.port,
    version: SERVER_VERSION,
    revision: process.env.GIT_SHA,
    hostCheck: config.allowedHosts.length > 0,
    allowedUsers: config.allowedUsers.length,
  });
});

server.on('error', (error) => {
  logger.error('server error', { error });
  process.exit(1);
});

function shutdown(signal: NodeJS.Signals) {
  logger.info('shutting down', { signal });
  server.close(() => process.exit(0));
  // Don't hang on open keep-alive connections.
  setTimeout(() => process.exit(0), 5_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
