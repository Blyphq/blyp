import { join } from 'node:path';
import { createStructuredLog } from '@blyp/core';
import { createLogger, type HyperLoggerConfig, type HyperLoggerContext } from '@blyp/core/hyperjs';
import { Hyper, createError, created, forbidden, ok, redirect } from '@hyper/core';
import { z } from 'zod';
import { addInspector } from './inspector.ts';

declare module '@hyper/core' {
  interface AppContext extends HyperLoggerContext {}
}

const cart = z.object({ items: z.number().int().min(1).max(20) });

export function createApp(options: HyperLoggerConfig = {}) {
  const logDir = options.logDir ?? join(import.meta.dir, '../logs');
  const app = new Hyper()
    .use(createLogger({
      logDir,
      redact: { keys: ['pickupCode'] },
      ignorePaths: ['/', '/demo/**', '/health', '/favicon.ico'],
      customProps: ({ route }) => ({ service: 'store', route: route?.path }),
      clientLogging: {
        validate: ({ req }) => req.headers.get('x-demo-client') === 'cart',
        enrich: () => ({ storefront: 'demo' }),
      },
      // Fake session data for the local demo only. The header grants no privileges.
      auth: {
        betterAuth: {
          api: {
            async getSession({ headers }) {
              if (!(headers instanceof Headers) || headers.get('x-demo-customer') !== 'ada') return null;
              return { user: { id: 'customer_42' }, session: { id: 'session_demo' } };
            },
          },
        },
        enrich: ({ source }) => ({ claims: { source } }),
      },
      ...options,
    }))
    .get('/health', () => ok({ healthy: true }))
    .get('/orders/:id', async ({ ctx, params }) => {
      await Bun.sleep(4);
      ctx.blypLog.child({ orderId: params.id }).info('Order loaded', { items: 2 });
      return ok({ orderId: params.id, status: 'shipped', items: 2, traceId: ctx.blypTraceId });
    })
    .post('/checkout', { body: cart }, ({ body }) => {
      const log = createStructuredLog('checkout', { items: body.items });
      log.info('Cart validated');
      log.set({ totalCents: body.items * 1250 });
      log.success('Order created');
      const response = created({ orderId: '1043', items: body.items });
      log.emit({ response, message: 'Checkout complete' });
      return response;
    })
    .get('/pickup', ({ ctx }) => {
      ctx.blypLog.info('Pickup confirmed', { pickupCode: 'demo-1902', password: 'demo-only', locker: 7 });
      return ok({ locker: 7 });
    })
    .post('/orders/:id/cancel', () => {
      throw createError({
        status: 409, code: 'already_shipped', message: 'Order already shipped',
        fix: 'Request a return after delivery.',
      });
    })
    .get('/staff', () => forbidden({ code: 'staff_only' }))
    .get('/outage', async () => {
      await Promise.resolve();
      throw new Error('Inventory service offline');
    })
    .get('/latest', () => redirect('/orders/1042'))
    .post('/receipt', { rawBody: true }, async ({ req, ctx }) => {
      const bytes = (await req.arrayBuffer()).byteLength;
      ctx.blypLog.createStructuredLog('receipt', { bytes }).emit({ status: 200 });
      return ok({ bytes });
    });

  addInspector(app, options.file?.dir || logDir);
  return app;
}
