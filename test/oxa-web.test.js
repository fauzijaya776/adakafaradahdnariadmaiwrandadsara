const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const attach = require('../oxa_web');
function fixture() {
  const commands = {}, actions = {}, replies = [], queries = [];
  const order = { orderId: 'W-TEST123456', status: 'REFUNDED', keyHash: 'fake-secret', itemsEnc: 'hidden', oxa: { usdt: 2.49, address: 'private' } };
  const query = (q, opt) => {
    queries.push(q);
    assert.equal(q.gateway, 'oxapay');
    assert.equal(opt.projection.itemsEnc, undefined);
    assert.equal(opt.projection['oxa.address'], undefined);
  };
  const db = { collection(name) {
    assert.equal(name, 'web_orders');
    return {
      find(q, opt) { query(q, opt); return this; }, sort() { return this; }, limit(n) { assert.equal(n, 10); return this; },
      toArray: async () => [order], findOne(q, opt) { query(q, opt); return order; },
    };
  } };
  attach({ command: (k, f) => commands[k] = f, action: (k, f) => actions[k instanceof RegExp ? 'track' : k] = f }, db, () => ['123']);
  const ctx = (text, id = 123, type = 'private') => ({
    chat: { type, id }, from: { id }, message: { text }, callbackQuery: { data: text }, reply: (...args) => replies.push(args),
  });
  return { ctx, commands, actions, replies, queries, order };
}
test('private owner menu scopes to FZI OxaPay and limits results', async () => {
  const { ctx, commands, actions, replies, queries } = fixture();
  await commands.oxapay(ctx('/oxapay', 456));
  await actions.oxa_recent(ctx('', 123, 'group'));
  assert.equal(queries.length, 0);
  await commands.oxapay(ctx('/oxapay W-TEST123456'));
  assert.equal(queries[0].orderId, 'W-TEST123456');
  await actions.oxa_review(ctx(''));
  assert.deepEqual(queries[1].handledAt, { $exists: false });
  assert.match(replies[0][0], /Dana dikembalikan/);
  assert.doesNotMatch(JSON.stringify(replies), /fake-secret|private|hidden/);
});
test('tracking links only show status, expire on key rotation and leave normal start alone', async () => {
  const { ctx, commands, actions, replies, queries, order } = fixture();
  let normal = 0;
  await commands.start(ctx('/start'), () => ++normal);
  assert.equal(normal, 1);
  const token = 'oxa_TEST123456_' + crypto.createHash('sha256').update('oxa-status|W-TEST123456|fake-secret').digest('hex').slice(0, 32);
  await commands.start(ctx('/start ' + token, 456, 'group'));
  assert.equal(queries.length, 0);
  await commands.start(ctx('/start ' + token, 456));
  assert.match(replies[0][0], /Dana dikembalikan/);
  assert.ok(replies[0][1].protect_content);
  assert.doesNotMatch(JSON.stringify(replies), /fake-secret|hidden|private/);
  order.keyHash = 'changed';
  await actions.track(ctx(token, 456));
  assert.match(replies[1][0], /tidak berlaku/);
});

test('Telegraf dispatch keeps ordinary /start and forwards only tracking payloads', async () => {
  const { Telegraf } = require('telegraf');
  const bot = new Telegraf('test');
  bot.botInfo = { id: 7, is_bot: true, username: 'testbot', first_name: 'Test' };
  const calls = [];
  bot.use((ctx, next) => {
    ctx.reply = text => calls.push(text);
    return next();
  });
  attach(bot, { collection: () => ({ findOne: async () => null }) }, () => []);
  bot.start(ctx => ctx.reply('home'));
  for (const text of ['/start', '/start oxa_TEST123456_' + 'a'.repeat(32)]) {
    await bot.handleUpdate({ update_id: 1, message: { message_id: 1, text, date: 0,
      from: { id: 100 }, chat: { type: 'private', id: 100 },
      entities: [{ type: 'bot_command', offset: 0, length: 6 }] } });
  }
  assert.equal(calls[0], 'home');
  assert.match(calls[1], /Link pelacakan/);
  assert.equal(calls.length, 2);
});
