'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../all'), 'utf8');

test('Telegram startup does not wait on an unresolved database initialization', () => {
    let launched = false;
    const context = { databaseReady: new Promise(() => {}), botRunner: { start: () => { launched = true; return Promise.resolve(); } }, console };
    const start = source.indexOf('// Jalankan Telegram Bot');
    vm.runInNewContext(source.slice(start, source.indexOf('// Pembersihan storage:', start)), context);
    assert.equal(launched, true);
});

test('database outage gives a recovery response before any user/database handler executes', async () => {
    let handler; let passed = 0; let replies = 0; let callbacks = 0;
    const context = { agpReady: false, mongoose: { connection: { readyState: 0 } }, bot: { use: fn => { handler = fn; } } };
    const start = source.indexOf('bot.use(async (ctx, next) => {');
    vm.runInNewContext(source.slice(start, source.indexOf('\n});', start) + 4), context);
    await handler({ message: {}, chat: { type: 'private' }, reply: async text => { assert.match(text, /jangan membuat pembayaran ulang/); replies++; } }, () => { passed++; });
    await handler({ callbackQuery: {}, answerCbQuery: async () => { callbacks++; } }, () => { passed++; });
    assert.equal(replies, 1); assert.equal(callbacks, 1); assert.equal(passed, 0);
    context.agpReady = true; context.mongoose.connection.readyState = 1;
    await handler({}, () => { passed++; }); assert.equal(passed, 1);
});

test('only owners can request diagnostic data, including during a database outage', async () => {
    let handler; const replies = [];
    const context = {
        bot: { command: (name, fn) => { assert.equal(name, 'botstatus'); handler = fn; } },
        ownerIdList: () => ['1'], updateGuard: { stats: () => ({ active: 1, queued: 0, dropped: 5 }) },
        panelStatus: 'aktif', botRunner: { isHealthy: () => false, lastFailure: () => ({ code: '409', at: 1000 }) },
        agpReady: false, mongoose: { connection: { readyState: 0 } },
        process: { env: { RENDER_GIT_COMMIT: 'abcdef0123456' }, memoryUsage: () => ({ rss: 104857600 }), uptime: () => 42 },
    };
    const start = source.indexOf("bot.command('botstatus'");
    vm.runInNewContext(source.slice(start, source.indexOf('\n});', start) + 4), context);
    await handler({ chat: {type:'group'}, from: {id:1}, reply: async text => replies.push(text) });
    await handler({ chat: {type:'private'}, from: { id: 2 }, reply: async text => replies.push(text) }); assert.equal(replies.length, 0);
    await handler({ chat: {type:'private'}, from: { id: 1 }, reply: async text => replies.push(text) });
    assert.match(replies[0], /abcdef0/); assert.match(replies[0], /409/); assert.match(replies[0], /belum terhubung/);
    assert.match(replies[0], /100 MB/); assert.match(replies[0], /restart: 5/);
});

test('public product menus request stock counts instead of full credential arrays', async () => {
    const pipelines = [];
    const product = { id: 'p', name: 'Demo', description: '-', variants: [{ name: 'v', slug: 'v', price: 1000, stockCount: 3 }] };
    const button = (...args) => args;
    const context = {
        Product: { countDocuments: async () => 1, aggregate: async p => { pipelines.push(p); return [product]; } },
        escapeMd: text => text, PO_WA_URL: 'https://example.com',
        Markup: { button: { callback: button, url: button }, inlineKeyboard: rows => rows }, console,
    };
    const start = source.indexOf('const PRODUCT_MENU_FIELDS =');
    const end = source.indexOf('async function generateQuantityMessageAndKeyboard', start);
    vm.runInNewContext(source.slice(start, end), context);
    const list = await context.generateProductListMessageAndKeyboard(1);
    const stock = await context.generateStockMessageAndKeyboard();
    const details = await context.generateProductDetailsMessageAndKeyboard('p', 1);
    assert.match(list.message, /x3/); assert.match(stock.message, /x3/); assert.match(details.message, /Stok: 3/);
    assert.equal(pipelines.length, 3);
    for (const pipeline of pipelines) {
        const fields = pipeline.find(stage => stage.$project).$project;
        const variant = fields.variants.$map.in;
        assert.equal(variant.stock, undefined); assert.equal(variant.reserved_stock, undefined);
        assert.equal(variant.stockCount.$size.$ifNull[0], '$$v.stock');
    }
});

test('concurrent menu opens share one statistics refresh and recover after a database error', async () => {
    let calls = 0, now = 0;
    const context = { Date: { now: () => now },
        User: { countDocuments: () => ({ hint: () => 4 }) },
        Order: { aggregate: async () => {
            if (++calls === 1) throw Error('offline');
            return [{ total: 8 }];
        } } };
    vm.runInNewContext(source.slice(source.indexOf('let statsRequest;'), source.indexOf('async function generateStartMessage')), context);
    await assert.rejects(context.getMenuStats(), /offline/);
    const [a, b] = await Promise.all([context.getMenuStats(), context.getMenuStats()]);
    assert.equal(a, b); assert.equal(a.totalUsers, 4); assert.equal(a.productsSoldCount, 8);
    await context.getMenuStats(); assert.equal(calls, 2);
    now = 30000; await context.getMenuStats(); assert.equal(calls, 3);
});

test('panel diagnostics distinguish missing settings and never log secret values', () => {
    const config = source.slice(source.indexOf('const ADMIN_USERNAME ='), source.indexOf('function safeEqual'));
    for (const [username, password, expected] of [
        ['me', 'test-pass-long', 'aktif'], ['  ', 'test-pass-long', 'ADMIN_USERNAME kosong'],
        ['me', '', 'ADMIN_PASSWORD kosong'], ['me', 'short', 'kurang dari 12'],
    ]) {
        const logs = [];
        const status = vm.runInNewContext(config + 'panelStatus', {
            process: { env: { ADMIN_USERNAME: username, ADMIN_PASSWORD: password } },
            console: { warn: msg => logs.push(msg) },
        });
        assert.ok(status.includes(expected));
        if (password) assert.ok(!logs.join('').includes(password));
    }
});

test('a returning private user re-enters broadcast without replacing their account', async () => {
    const writes = [];
    const context = { User: { findOneAndUpdate: (filter, update) => {
        writes.push({ filter, update });
        return { lean: async () => ({ id: '42', balance: 3500 }) };
    } } };
    const start = source.indexOf('async function ensureUser(');
    vm.runInNewContext(source.slice(start, source.indexOf('bot.use(', start)), context);
    const from = { id: 42, username: 'buyer' };
    assert.equal((await context.ensureUser(from, true)).balance, 3500);
    await context.ensureUser(from, false);
    assert.equal(writes[0].filter.id, '42');
    assert.equal(writes[0].update.$unset.broadcastInactive, 1);
    assert.equal(writes[0].update.$set.balance, undefined);
    assert.equal(writes[1].update.$unset, undefined);
});

test('concurrent stock opens share a query and keep long catalogues within the Telegram message limit', async () => {
    let calls = 0;
    const context = { Product: { aggregate: async () => {
        calls++;
        return Array.from({ length: 51 }, (_, id) => ({ id, name: 'p'.repeat(120), variants: [] }));
    } }, escapeMd: text => text, Markup: { inlineKeyboard: rows => rows, button: { callback: () => ({}) } } };
    const start = source.indexOf('const PRODUCT_MENU_FIELDS =');
    vm.runInNewContext(source.slice(start, source.indexOf('async function generateStockTextMessage', start)), context);
    const [a,b] = await Promise.all([context.generateStockMessageAndKeyboard(), context.generateStockMessageAndKeyboard()]);
    assert.equal(a,b); assert.equal(calls,1);
    assert.ok(a.message.length < 4096);
    assert.match(a.message, /Produk lainnya/);
});

test('legacy stock restoration rolls back expiry on failure and restores only once on retry', async () => {
    let state = { status: 'PENDING', stock: [] };
    let fail = true;
    const context = {
        mongoose: { connection: { transaction: async work => {
            const session = structuredClone(state);
            const order = await work(session);
            state = session;
            return order;
        } } },
        Order: { findOneAndUpdate: async (filter, update, { session }) => {
            if (session.status !== filter.status) return null;
            session.status = update.$set.status;
            return { productId: 'p', variantSlug: 'v', reservedItems: ['item'] };
        } },
        Product: { updateOne: async (filter, update, { session }) => {
            if (fail) return { modifiedCount: 0 };
            session.stock.push(...update.$addToSet['variants.$.stock'].$each);
            return { modifiedCount: 1 };
        } },
    };
    vm.runInNewContext(source.slice(source.indexOf('async function expireLegacyReservation'), source.indexOf('async function expirePakasirOrder')), context);
    await assert.rejects(context.expireLegacyReservation('order','pakasir'));
    assert.equal(state.status, 'PENDING');
    fail = false;
    await context.expireLegacyReservation('order','pakasir');
    assert.equal(await context.expireLegacyReservation('order','pakasir'), null);
    assert.deepEqual(state, { status: 'EXPIRED', stock: ['item'] });
});
