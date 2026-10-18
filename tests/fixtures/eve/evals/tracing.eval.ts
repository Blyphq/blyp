import { defineEval } from 'eve/evals';
import { includes } from 'eve/evals/expect';
export default defineEval({
  async test(t) {
    const first = await t.send('Weather in Nairobi?');
    first.expectOk();
    t.calledTool('lookup');
    t.check(first.message, includes('Sunny'));
    const second = await first.session.send('Repeat the weather.');
    second.expectOk();
    t.check(second.message, includes('Sunny'));
    t.succeeded();
  },
});
