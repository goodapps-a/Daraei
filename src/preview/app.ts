// Express Preview application factory — wires middleware, routes, static assets, and error handling in exact order
import express from 'express';
import { createPreviewContext, type CreatePreviewContextOptions } from './state.ts';
import {
  securityHeadersMiddleware,
  apiCsrfMiddleware,
  globalErrorHandler
} from './middleware/security.ts';
import { registerPublicRoutes } from './routes/public.ts';
import { registerAuthAndUserRoutes } from './routes/auth.ts';
import { registerAdminRoutes } from './routes/admin.ts';
import { registerStaticRoutes } from './routes/static.ts';
import { startPriceRefreshScheduler, type SchedulerHandle } from './scheduler.ts';
import type { PreviewContext } from './types.ts';

export interface PreviewAppInstance {
  app: express.Express;
  ctx: PreviewContext;
  startScheduler: () => SchedulerHandle;
}

export async function createPreviewApp(opts: CreatePreviewContextOptions): Promise<PreviewAppInstance> {
  const ctx = await createPreviewContext(opts);
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));
  app.use(securityHeadersMiddleware);
  app.use('/api', apiCsrfMiddleware);

  // Register API route groups in exact precedence order
  registerPublicRoutes(app, ctx);
  registerAuthAndUserRoutes(app, ctx);
  registerAdminRoutes(app, ctx);

  // Register PWA manifest, service worker, HTML shell, and public static mounts
  registerStaticRoutes(app, ctx);

  // Global error handler — never expose internal stack traces
  app.use(globalErrorHandler);

  return {
    app,
    ctx,
    startScheduler: () => startPriceRefreshScheduler(ctx)
  };
}
