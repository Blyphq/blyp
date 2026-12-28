import { createApp } from './app.ts';

createApp().listen({
  hostname: '127.0.0.1',
  port: Number(process.env.PORT ?? 3141),
  development: false,
});
