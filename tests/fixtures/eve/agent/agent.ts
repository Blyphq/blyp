import { defineAgent } from 'eve';
import { mockModel } from 'eve/evals';

export default defineAgent({
  build: { externalDependencies: ['@blyp/core'] },
  model: mockModel({
    modelId: 'blyp-fixture',
    respond: ({ toolResults }) => toolResults.length === 0
      ? { toolCalls: [{ name: 'lookup', input: { city: 'Nairobi' } }], usage: { inputTokens: 10, outputTokens: 2 } }
      : { text: 'Sunny in Nairobi.', usage: { inputTokens: 12, outputTokens: 4 } },
  }),
});
