// فقط پیش‌نمایش AI Studio — پروداکشن = src/worker.js
// Thin Express Preview entrypoint; modular implementation lives under ./src/preview/*
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPreviewApp, type PreviewAppInstance } from './src/preview/app.ts';

export type { SystemFeed, StoredUser, PreviewContext } from './src/preview/types.ts';
export { createPreviewApp };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = 3000;

export async function startPreviewServer(port = PORT): Promise<PreviewAppInstance & { server: any }> {
  const instance = await createPreviewApp({ rootDir: __dirname });
  const server = instance.app.listen(port, '0.0.0.0', () => {
    console.log(`[Darayi Server] Running on http://0.0.0.0:${port}`);
    instance.startScheduler();
  });
  return { ...instance, server };
}

const isDirectRun = Boolean(process.argv[1] && path.resolve(process.argv[1]) === __filename);
if (isDirectRun) {
  await startPreviewServer(PORT);
}
