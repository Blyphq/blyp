import type { ClientLogEvent } from '@blyp/core/client';

export function browserEvent(): ClientLogEvent {
  return {
    type: 'client_log', source: 'client', id: crypto.randomUUID(), level: 'info',
    message: 'Cart opened', data: { items: 2, pickupCode: 'demo-1902' },
    clientTimestamp: new Date().toISOString(), page: { pathname: '/cart' }, browser: {},
    session: { pageId: 'demo-page', sessionId: 'demo-browser' },
  };
}

export interface Scenario {
  name: string;
  note: string;
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  status: number;
  count: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export function scenarios(): Scenario[] {
  return [
    {
      name: 'Order lookup', method: 'GET', path: '/orders/1042', status: 200, count: 2,
      note: 'One handler message and one automatic HTTP record share a trace ID.',
    },
    {
      name: 'Structured checkout', method: 'POST', path: '/checkout', status: 201, count: 1,
      body: { items: 2 }, note: 'Two checkout events are grouped into one record. The automatic request log is skipped.',
    },
    {
      name: 'Secret redaction', method: 'GET', path: '/pickup', status: 200, count: 2,
      note: 'Blyp masks a password and the custom pickupCode field before writing to disk.',
    },
    {
      name: 'Signed-in customer', method: 'GET', path: '/orders/1086', status: 200, count: 2,
      headers: { 'x-demo-customer': 'ada' },
      note: 'A simulated Better Auth session adds the customer ID to both records.',
    },
    {
      name: 'Ignored health check', method: 'GET', path: '/health', status: 200, count: 0,
      note: 'The health route returns a trace header but is excluded from automatic logs.',
    },
    {
      name: 'Invalid checkout', method: 'POST', path: '/checkout', status: 400, count: 1,
      body: { items: 0 }, note: 'Hyper rejects the order before the checkout handler runs. Blyp records the final status.',
    },
    {
      name: 'Order conflict', method: 'POST', path: '/orders/1042/cancel', status: 409, count: 1,
      note: 'A typed Hyper error carries a code and a recovery hint into the log.',
    },
    {
      name: 'Access denied', method: 'GET', path: '/staff', status: 403, count: 1,
      note: 'A returned error response is logged even when the handler never throws.',
    },
    {
      name: 'Unexpected error', method: 'GET', path: '/outage', status: 500, count: 1,
      note: 'Hyper returns a generic error. The local log retains the original failure.',
    },
    {
      name: 'Missing route', method: 'GET', path: '/missing', status: 404, count: 1,
      note: 'Blyp records the router response even though no handler ran.',
    },
    {
      name: 'Wrong method', method: 'DELETE', path: '/orders/1042', status: 405, count: 1,
      note: 'A method mismatch keeps the original Allow header and generates one error record.',
    },
    {
      name: 'Browser event', method: 'POST', path: '/inngest', status: 204, count: 1,
      headers: { 'x-demo-client': 'cart' }, body: browserEvent(),
      note: 'A validated browser event receives server-side context and is logged once.',
    },
    {
      name: 'Rejected event', method: 'POST', path: '/inngest', status: 403, count: 0,
      body: browserEvent(), note: 'The demo validator rejects events without the cart header.',
    },
    {
      name: 'Malformed event', method: 'POST', path: '/inngest', status: 400, count: 0,
      body: { incomplete: true }, note: 'An incomplete event is rejected before it can enter the log.',
    },
  ];
}
