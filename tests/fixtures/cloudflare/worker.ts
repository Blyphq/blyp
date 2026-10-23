import { Agent, getAgentByName, type AgentNamespace } from 'agents';
import { subscribe } from 'agents/observability';
import { blypObservability } from '@blyp/core/ai/cloudflare';
import { createWorkersLogger } from '@blyp/core/workers';

type Env = { TestAgent: AgentNamespace<TestAgent> };

export class TestAgent extends Agent<Env, { count: number }> {
  override initialState = { count: 0 };
  override observability = blypObservability();

  override async onRequest(request: Request): Promise<Response> {
    // The SDK lazily initializes state and emits its own initial update.
    // Observe the request's explicit operations after that initialization.
    const count = this.state.count;
    const records: Record<string, any>[] = [];
    const forwarded: string[] = [];
    const log = createWorkersLogger(request);
    const unsub = subscribe('state', (event) => forwarded.push(event.type));
    this.observability = blypObservability({
      metadata: { fixture: 'packed' },
      logger: {
        createStructuredLog(groupId, fields) {
          const structured = log.createStructuredLog(groupId, fields);
          const emit = structured.emit.bind(structured);
          structured.emit = (options) => {
            const result = emit(options);
            records.push(result);
            return result;
          };
          return structured;
        },
      },
    });
    try {
      this.setState({ count: count + 1 });
      const task = await this.schedule(3600, 'tick');
      await this.cancelSchedule(task.id);
      return Response.json({ records, forwarded, count: this.state.count });
    } finally { unsub(); }
  }

  async tick(): Promise<void> {}
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const name = new URL(request.url).searchParams.get('name') ?? 'packed-one';
    const agent = await getAgentByName(env.TestAgent, name);
    return agent.fetch(request);
  },
};
