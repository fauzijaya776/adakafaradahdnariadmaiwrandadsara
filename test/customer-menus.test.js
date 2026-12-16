'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const menuFactory = require('../menu_media');
const historyHandler = require('../purchase_history');
const keyboard = { reply_markup: { inline_keyboard: [] } };

test('welcome file id is reused and replaced assets invalidate in-flight cache entries', async () => {
    const media = menuFactory('welcome.png');
    const inputs = [];
    let release;
    const ctx = { replyWithPhoto: async input => {
        inputs.push(input);
        if (inputs.length === 1) await new Promise(resolve => { release = resolve; });
        return { photo: [{ file_id: 'small' }, { file_id: 'large' }] };
    } };
    const first = media.send(ctx, 'menu', keyboard);
    media.invalidate();
    release();
    await first;
    await media.send(ctx, 'menu', keyboard);
    await media.send(ctx, 'menu', keyboard);
    assert.deepEqual(inputs, [{ source: 'welcome.png' }, { source: 'welcome.png' }, 'large']);
});

test('old menu survives failed replacement and is deleted only after successful fallback', async () => {
    const calls = [];
    const ctx = { callbackQuery: { message: {} },
        replyWithPhoto: async () => { calls.push('photo'); throw Error('upload failed'); },
        reply: async () => { calls.push('text'); throw Error('offline'); },
        deleteMessage: async () => calls.push('delete') };
    const media = menuFactory('welcome.png');
    await assert.rejects(media.replace(ctx, 'menu', keyboard));
    assert.deepEqual(calls, ['photo','text']);
    ctx.reply = async (_,opts) => { calls.push('text'); assert.deepEqual(opts.reply_markup, keyboard.reply_markup); };
    await media.replace(ctx, 'menu', keyboard);
    assert.deepEqual(calls.slice(2), ['photo','text','delete']);
});

test('history paginates grouped paid orders for the requesting user and bounds message size', async () => {
    let pipeline, output;
    const handler = historyHandler({ aggregate: async p => {
        pipeline = p;
        return [{ totals: [{ orders: 99, groups: 23 }], items: Array.from({length:10}, () =>
            ({ _id: { product: '📦'.repeat(200), variant: '_*' }, quantity: 3 })) }];
    } }, { button: {callback: (text,data) => data}, inlineKeyboard: rows => rows });
    await handler({ from: { id: 42 }, match: ['history_page_2','2'],
        callbackQuery: { data: 'history_page_2' }, answerCbQuery: async () => {},
        editMessageText: async (msg, buttons) => { output = { msg, buttons }; } });
    assert.deepEqual(pipeline[0].$match, { 'customerInfo.telegramUserId':'42', status:'PAID' });
    assert.equal(pipeline.at(-1).$facet.items[1].$skip, 10);
    assert.match(output.msg, /Halaman 2\/3/);
    assert.match(output.msg, /Total transaksi berhasil: 99/);
    assert.ok(output.msg.length < 4096);
    assert.deepEqual(output.buttons, [['history_page_1','history_page_3']]);
});
