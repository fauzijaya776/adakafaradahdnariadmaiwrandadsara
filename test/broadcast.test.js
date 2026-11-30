'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const sendBroadcast = require('../broadcast');

test('broadcast preserves all accounts and skips only unreachable recipients on subsequent sends', async () => {
    const accounts = ['active', 'blocked', 'missing', 'network', 'format', 'limited'].map(id => ({ id, balance: 250 }));
    const User = {
        find(filter) {
            assert.deepEqual(filter, { broadcastInactive: { $ne: true } });
            return { sort() { return this; }, lean() { return this; }, cursor: () => accounts.filter(x => !x.broadcastInactive) };
        },
        async updateOne({ id }, update) {
            Object.assign(accounts.find(x => x.id === id), update.$set);
        },
    };
    let limited = false;
    const waits = [];
    const result = await sendBroadcast(User, async id => {
        if (id === 'network') throw Error('timeout');
        if (id === 'blocked') throw { response: { error_code: 403, description: 'Forbidden: bot was blocked by the user' } };
        if (id === 'missing') throw { response: { error_code: 400, description: 'Bad Request: chat not found' } };
        if (id === 'format') throw { response: { error_code: 400, description: "Bad Request: can't parse entities" } };
        if (id === 'limited' && !limited) {
            limited = true;
            throw { response: { error_code: 429, parameters: { retry_after: 2 } } };
        }
    }, async ms => waits.push(ms));
    assert.deepEqual(waits, [2000]);
    assert.deepEqual(result, { successCount: 2, failCount: 4, inactiveCount: 2 });
    const sent = [];
    await sendBroadcast(User, async id => sent.push(id));
    assert.deepEqual(sent, ['active', 'network', 'format', 'limited']);
    assert.equal(accounts.length, 6);
    assert.ok(accounts.every(x => x.balance === 250));
});
