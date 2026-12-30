import { Format, initLogger, LogLevel, useGlobalLogger } from '@guiiai/logg';

import { loadConfig } from '@cahciua/core';
import { runTelegramLogin } from '@cahciua/platform-telegram';

initLogger(LogLevel.Log, Format.Pretty);
const logger = useGlobalLogger('login');
const { telegram } = loadConfig();
if (!telegram) throw new Error('This script requires a `telegram` section in the config.');

runTelegramLogin({
  apiId: telegram.apiId,
  apiHash: telegram.apiHash,
  sessionPaths: telegram,
  logger,
}).catch(error => {
  logger.withError(error).error('Login failed');
  process.exit(1);
});
