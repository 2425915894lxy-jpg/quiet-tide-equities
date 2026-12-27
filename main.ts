// Sandbox entrypoint (Node 22, standard library only, no network).
// The live bot runs on the entrant's own machine (bot/bot.mjs); this
// program only copies the bind-by-receipt file to /output, byte for byte,
// so repeated runs produce identical output.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
