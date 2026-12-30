/**
 * Import contacts from a contacts.json (gramjs getContacts export) into the
 * current userbot account via contacts.AddContact, one at a time with delays.
 *
 * Usage: npx tsx scripts/import-contacts.ts [contacts.json path]
 * Default path: ./contacts.json or $CONTACTS_PATH
 */
import { Format, initLogger, LogLevel, useGlobalLogger } from '@guiiai/logg';

import { loadConfig } from '@cahciua/core';
import { resolveContactsPath, runTelegramImportContacts } from '@cahciua/platform-telegram';

initLogger(LogLevel.Log, Format.Pretty);
const logger = useGlobalLogger('import-contacts');
const { telegram } = loadConfig();
if (!telegram) throw new Error('This script requires a `telegram` section in the config.');
const contactsPath = resolveContactsPath(process.argv[2] ?? telegram.contactsPath);

runTelegramImportContacts({
  contactsPath,
  apiId: telegram.apiId,
  apiHash: telegram.apiHash,
  sessionPaths: telegram,
  logger,
}).catch(err => {
  logger.withError(err).error('Fatal error');
  process.exit(1);
});
