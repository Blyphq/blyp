import { defineTool } from 'eve/tools';
import { z } from 'zod';
export default defineTool({
  description: 'Return deterministic weather',
  inputSchema: z.object({ city: z.string() }),
  execute: async ({ city }) => ({ city, weather: 'Sunny' }),
});
