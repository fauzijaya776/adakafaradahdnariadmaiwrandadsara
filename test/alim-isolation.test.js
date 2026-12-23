const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const axios = require('axios');
const stub = (rel, exports) => {
    const filename = require.resolve('../' + rel);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
};
const sales = new Map([['WEBALIM-HISTORY001', { amount: 39000 }]]);
const checks = [];
let detail;
stub('db', { AlimSale: {
    find: q => ({ lean: async () => q.orderId.$in.filter(id => sales.has(id)).map(orderId => ({ orderId })) }),
    updateOne: async ({ orderId }, u) => {
        if (sales.has(orderId)) return { upsertedCount: 0 };
        sales.set(orderId, u.$setOnInsert);
        return { upsertedCount: 1 };
    },
} });
stub('qris_autogopay', { checkPaymentStatus: async id => { checks.push(id); return { status: 'completed' }; } });
stub('qris_pakasir', { checkPaymentStatus: async id => { checks.push(id); return detail; } });
process.env.ALIM_MONGO_URI = 'mongodb://fake';
process.env.ALIM_FEED_SECRET = 'test';
process.env.ALIM_FEED_URL = 'https://example.invalid';
const independent = { orderId: 'WEBALIM-ABCDEFGHIJ', agpKeyId: 'own', gateway: 'autogopay', txnId: 'private', amount: 1000, status: 'PAID' };
const shared = { orderId: 'WEBALIM-LEGACY0001', gateway: 'autogopay', txnId: 'shared', amount: 1000, status: 'PAID' };
const conn = {
    on() {}, asPromise: async () => conn,
    db: { collection: name => ({
        find(q) {
            if (name === 'web_orders') assert.deepEqual(q.agpKeyId, { $exists: false });
            else assert.ok(!q.agpKeyId);
            return {
                project(p) { assert.equal(p.gateway, 1); assert.equal(p.agpKeyId, 1); return this; },
                sort() { return this; }, limit() { return this; },
                toArray: async () => name === 'web_orders' ? [independent, shared] : [],
            };
        },
        async findOne(q) {
            assert.deepEqual(q.agpKeyId, { $exists: false });
            return independent; // simulate stale or unfiltered data
        },
    }) },
};
mongoose.createConnection = () => conn;
const sync = require('../alimsync');
test('DB langsung: sinkron dan lacak hanya menerima transaksi bersama', async () => {
    const result = await sync.syncAlimSales();
    assert.deepEqual(result.recordedIds, [shared.orderId]);
    assert.equal(result.scanned, 1);
    for (const id of ['abcdefghij', independent.orderId]) {
        assert.equal((await sync.syncAlimOrder(id)).found, false);
    }
    assert.equal((await sync.verifyAndRecord({ ...independent, agpKeyId: null })).status, 'rejected');
    assert.deepEqual(checks, ['shared']);
    assert.equal(sales.get('WEBALIM-HISTORY001').amount, 39000);
    assert.ok(!sales.has(independent.orderId));
});
test('feed: tolak key mandiri dan hasil pencarian dengan ID berbeda', async () => {
    delete process.env.ALIM_MONGO_URI;
    axios.get = async () => ({ data: { orders: [independent, shared] } });
    const before = checks.length;
    assert.equal((await sync.syncAlimOrder(independent.orderId)).found, false);
    assert.equal((await sync.syncAlimSales()).scanned, 1);
    assert.equal(checks.length, before);
    assert.ok(!sales.has(independent.orderId));
});
test('webhook web: konfirmasi Pakasir wajib cocok dan dicatat sekali', async () => {
    const body = { order_id: 'WEBALIM-PAKASIR001', txn_id: 'tx', amount: 99999 };
    const record = () => sync.recordWebPakasir(body);
    assert.equal((await record()).retry, true);
    detail = { order_id: body.order_id, status: 'pending', amount: 5000 };
    assert.equal((await record()).retry, true);
    detail.status = 'completed';
    assert.equal((await sync.recordWebPakasir({ ...body, agpKeyId: 'own' })).recorded, false);
    assert.equal((await sync.recordWebPakasir({ ...body, order_id: independent.orderId })).recorded, false);
    assert.equal((await record()).recorded, true);
    assert.equal((await record()).recorded, false);
    assert.equal(sales.get(body.order_id).amount, 5000);
});
