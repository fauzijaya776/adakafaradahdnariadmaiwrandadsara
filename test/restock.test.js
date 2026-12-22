'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { attachSettings, createRestocks, menuLabel } = require('../restock');
const { Product } = require('../db');
const { addStock } = require('../admin');
const variant = 'abcdef123456abcdef123456';

test('private settings persist only the buyer restock preference, with expiry and opt-in', async () => {
    const now = Date.now();
    const profile = { balance: 300, broadcastInactive: true };
    let handle, pattern, output;
    attachSettings({
        action(re, fn) { handle = fn; pattern = re; },
        hears(label) { assert.equal(label, menuLabel); },
        command(name) { assert.equal(name, 'notifikasi'); },
    }, {
        findOne: () => ({ lean: async () => profile }),
        updateOne: async (filter, update) => {
            assert.deepEqual(filter, { id: '13' });
            assert.deepEqual(Object.keys(update.$set), ['restockMuteUntil']);
            Object.assign(profile, update.$set);
        },
    }, () => now);
    const reply = async (text, options) => { output = { text, options }; };
    const click = (data, type = 'private') => handle({ match: pattern.exec('rst:' + data), callbackQuery: {},
        from: { id: 13 }, chat: { type }, answerCbQuery: async () => {}, reply, editMessageText: reply });
    await click('settings');
    assert.match(output.text,/Aktif/);
    assert.equal(output.options.reply_markup.inline_keyboard.flat().length,5);
    for (const [mode,h] of [['1h',1],['24h',24],['7d',168]]) {
        await click(mode);
        assert.equal(+profile.restockMuteUntil, now + h * 3600000);
        assert.match(output.text,/WITA/);
    }
    await click('off');
    await click('on','group');
    assert.equal(profile.restockMuteUntil.getUTCFullYear(),9999);
    await click('on');
    assert.deepEqual(profile, { balance: 300, broadcastInactive: true, restockMuteUntil: null });
});

test('normal stock saves only unique available items, using the same transaction for the notice', async t => {
    const session = {};
    const notices = [], replies = [];
    const v = { _id: variant, stock: ['existing'], reserved_stock: ['held'], name: 'Basic' };
    t.mock.method(mongoose.connection,'transaction', async fn => fn(session));
    t.mock.method(Product,'findOne', () => ({ session(s) {
        assert.equal(s,session);
        return { lean: async () => ({ _id:'pid', name:'Store', variants:[v] }) };
    } }));
    t.mock.method(Product,'updateOne', async (filter, u, opts) => {
        assert.equal(opts.session,session);
        assert.deepEqual(u.$push['variants.$.stock'].$each,['secret']);
        return { modifiedCount: 1 };
    });
    const save = lines => addStock('id','basic',lines,{ reply: async text => replies.push(text) },
        async (...args) => notices.push(args));
    await save(['existing','held']);
    assert.equal(notices.length,0);
    await save(['secret','secret','held']);
    assert.deepEqual(notices,[[variant,1,session]]);
    assert.doesNotMatch(replies.join(''),/secret/);
    assert.match(replies.at(-1),/sekarang: 2/);
});

function fixture() {
    let time = 1000000, count = 7, pending, active;
    const session = {}, sent = [];
    const users = [{id:'11'}, {id:'12',broadcastInactive:true}, {id:'13',restockMuteUntil:new Date(time+3600000)},
        {id:'14',restockMuteUntil:new Date(time)}, {id:'web-email'}, {id:'15'}].map((u,i)=>({...u,_id:i+1}));
    const db = {
        async updateOne(f,u,opts) {
            if (u.$inc) {
                assert.equal(opts.session, session);
                pending = { _id:f._id, added:(pending?.added || 0)+u.$inc.added, ...u.$set };
            } else {
                assert.equal(active.worker,f.worker);
                Object.assign(active, structuredClone(u.$set));
            }
            return { matchedCount:1 };
        },
        async findOne(f) {
            if (f.bot) return pending?.due <= f.due.$lte ? pending : null;
            return active?.done === false ? active : null;
        },
        async findOneAndDelete(f,opts) {
            assert.equal(opts.session,session);
            assert.equal(f._id,pending._id);
            const batch = pending;
            pending = null;
            return batch;
        },
        async replaceOne(f,doc,options) {
            if (f.done) assert.equal(options.session,session);
            active = structuredClone(doc);
            return { matchedCount:1 };
        },
        async findOneAndUpdate(f,u) {
            if (!active || active.done || active.leaseUntil > f.leaseUntil.$lte) return null;
            Object.assign(active,u.$set);
            return structuredClone(active);
        },
    };
    const User = {
        exists: async f => {
            const u = users.find(row => row.id === f.id);
            return !u.broadcastInactive && (!u.restockMuteUntil || u.restockMuteUntil <= f.$or[1].restockMuteUntil.$lte);
        },
        findOne: () => ({sort:()=>({lean:async()=>users.at(-1)})}),
        find(f) {
            assert.equal(f.broadcastInactive.$ne,true);
            assert.equal(f.$or[0].restockMuteUntil,null);
            return { sort(){return this;},limit(){return this;},lean:async()=>users.filter(u=>
                u._id > (f._id.$gt || 0) && u._id <= f._id.$lte && f.id.test(u.id) && !u.broadcastInactive &&
                (!u.restockMuteUntil || u.restockMuteUntil <= f.$or[1].restockMuteUntil.$lte)) };
        },
    };
    const make = (afterSend = () => {}) => createRestocks({
        key:'bot:123', now:()=>time, wait:async()=>{}, User,
        connection:{collection:()=>db,transaction:async fn=>fn(session)},
        Product:{aggregate:async pipeline=>{
            assert.equal(String(pipeline[0].$match['variants._id']),variant);
            return [{ name:'Store', variant:'Premium', price:25000, count, stock:['private-data'] }];
        }},
        telegram:{sendMessage:async (...args)=>{sent.push(args);afterSend(users);}},
    });
    return { make,sent,advance:ms=>{time+=ms;},soldOut:()=>{count=0;},session };
}

test('durable debounce, recipient filters, public payload and working button targets', async () => {
    const h = fixture();
    const worker = h.make();
    await worker.enqueue(variant,2,h.session);
    h.advance(59000);
    await worker.enqueue(variant,3,h.session);
    h.advance(59000);
    await worker.run();
    assert.deepEqual(h.sent,[]);
    h.advance(1000);
    await h.make().run();
    await worker.run();
    assert.deepEqual(h.sent.map(row=>row[0]),['11','14','15']);
    const [,text,options] = h.sent[0];
    assert.match(text,/Ditambah 5/);
    assert.match(text,/Stok saat ini 7/);
    assert.match(text,/Rp25.000/);
    assert.doesNotMatch(JSON.stringify(h.sent),/private-data/);
    assert.equal(options.disable_notification,false);
    const [buy,web,mute] = options.reply_markup.inline_keyboard.flat();
    assert.equal(buy.callback_data,'rst:buy:'+variant);
    assert.equal(web.url,'https://fzistore.my.id');
    assert.equal(mute.callback_data,'rst:settings');
});

test('no alerts when stock runs out during the delay', async () => {
    const h = fixture(), worker = h.make();
    await worker.enqueue(variant,1,h.session);
    h.advance(60000);
    h.soldOut();
    await worker.run();
    assert.deepEqual(h.sent,[]);
});

test('Telegram buy opens quantity selection with live price, no checkout, and handles stale notices', async () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const { Markup, Telegraf } = require('telegraf');
    const source = fs.readFileSync(require.resolve('../all'), 'utf8');
    const part = (from,to) => source.slice(source.indexOf(from),source.indexOf(to,source.indexOf(from)));
    const bot = new Telegraf('123:offline');
    const messages = [];
    const item = { id:'p',slug:'v',name:'Store',variant:'Premium',count:2,price:32000 };
    bot.use(async (ctx,next) => {
        ctx.telegram.callApi = async (method,body) => {
            if (method === 'sendMessage') messages.push(body);
            else assert.equal(method,'answerCallbackQuery');
        };
        return next();
    });
    bot.botInfo = {id:123,username:'test_bot',is_bot:true};
    vm.runInNewContext([
        part('function escapeMd(text)', '\n}'+ '\n')+'\n}',
        part('async function generateQuantityMessageAndKeyboard','async function generatePaymentMessage'),
        part('bot.action(/^rst:buy:', 'bot.action(/^buy_qty_'),
    ].join('\n'), { bot:{ action:(re,fn)=>bot.action(new RegExp(re.source),fn) }, Markup, Buffer, restock:require('../restock'), Product:{ aggregate:async()=>[item] } });
    const click = () => bot.handleUpdate({update_id:1,callback_query:{id:'1',data:'rst:buy:'+variant,
        from:{id:11},message:{message_id:1,chat:{type:'private',id:11}}}});
    await click();
    assert.match(messages[0].text,/32.000/);
    assert.equal(messages[0].reply_markup.inline_keyboard[0].length,2);
    assert.equal(messages[0].reply_markup.inline_keyboard[1][0].callback_data,'proceed_payment:p:v:1:1');
    item.slug = 'x'.repeat(70);
    await click();
    assert.match(messages[1].text,/fzistore/);
    item.count = 0;
    await click();
    assert.match(messages[2].text,/habis/);
});

test('a buyer silencing alerts while a page is being sent is skipped immediately', async () => {
    const h = fixture();
    const worker = h.make(users => { users[3].restockMuteUntil = new Date(9999999); });
    await worker.enqueue(variant,1,h.session);
    h.advance(60000);
    await worker.run();
    assert.deepEqual(h.sent.map(row => row[0]),['11','15']);
});
