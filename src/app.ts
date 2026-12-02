import { createApp } from './createApp.ts';
import { ensureSchema } from './initSchema.ts';
import { ensureAdmin } from './seedAdmin.ts';

try {
  await ensureSchema();
  await ensureAdmin();
} catch (error) {
  console.error('Error during startup:', error);
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 3000;
createApp().listen(PORT, () => console.log(`API listening on http://localhost:${PORT}`));
