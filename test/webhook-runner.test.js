'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { Telegraf } = require('telegraf');
const create = require('../webhook_runner');
const guardFactory = require('../update_guard');
const origin = 'https://adakafaradahdnariadmaiwrandadsara-1-bkyv.onrender.com';
const secret = 'a'.repeat(64);
const flush = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, { execute = async () => {}, seen = new Map(), failReceipt = false,
    configuredSecret = secret, renderOrigin = origin, text = '/start', onInterrupted, webhookError = {}, primary = origin, dataReady = () => true, onIncident, onStall, setHook = () => true } = {}) {
    const app = express();
    const bot = new Telegraf('123:test'); const calls = [];
    bot.telegram.callApi = async (method, payload) => {
        calls.push({ method, payload });
        if (method === 'getMe') return { id: 123, first_name: 'Test', username: 'test_bot', is_bot: true };
        if (method === 'setWebhook') return setHook();
        if (method === 'getWebhookInfo') return { url: origin + '/telegram/update', ...webhookError };
        assert.fail('unexpected Telegram method ' + method);
    };
    const db = { readyState: 1, collection: name => name === 'telegram_webhook_config'
        ? { findOneAndUpdate: async (key, update, options) => {
            assert.equal(key._id, '123@' + origin); assert.equal(options.upsert, true);
            assert.match(update.$setOnInsert.secret, /^[a-f0-9]{64}$/); return { secret };
        } } : { createIndex: async () => {}, insertOne: async doc => {
            if (typeof failReceipt === 'function' ? failReceipt() : failReceipt) throw Error('offline');
            if (seen.has(doc._id)) throw Object.assign(Error('duplicate'), { code: 11000 });
            seen.set(doc._id, doc);
        }, findOne: async f => seen.get(f._id),
        deleteOne: async f => seen.delete(f._id),
        updateOne: async (f,u) => {
            const prior = seen.get(f._id);
            if (prior?.token !== f.token) return {matchedCount:0};
            Object.assign(prior,u.$set);
            return {matchedCount:1};
        } } };
    const runner = create({ bot, app, origin: renderOrigin, token: '123:test', configuredSecret, db, onInterrupted, dataReady, primary, onIncident, onStall });
    const guard = guardFactory({ isOwner: () => false, onError: e => { throw e; } });
    bot.use((ctx, next) => runner.track(ctx.update, guard.dispatch(ctx, () => runner.once(ctx.update, next))));
    bot.use(execute);
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const task = runner.start(); await flush();
    t.after(async () => { guard.stop(); runner.stop(); await task; server.closeAllConnections(); await new Promise(r => server.close(r)); });
    const post = (id, header = secret, data) => fetch('http://127.0.0.1:' + server.address().port + '/telegram/update', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': header },
        body: JSON.stringify(data ? { update_id:id, callback_query:{id:String(id), data,
            from:{id:2,is_bot:false,first_name:'Buyer'},message:{message_id:id,chat:{id:2,type:'private'}}} }
            : { update_id: id, message: { message_id: id, date: 1, text,
            from: { id: 2, is_bot: false, first_name: 'Buyer' }, chat: { id: 2, type: 'private' } } }),
    });
    return { runner, guard, post, calls };
}

test('Render registers the verified production URL, preserves the Telegram backlog and authenticates updates', async t => {
    let handled = 0;
    const h = await fixture(t, { configuredSecret: '', execute: () => { handled++; } });
    const registration = h.calls.find(x => x.method === 'setWebhook').payload;
    assert.equal(registration.url, origin + '/telegram/update');
    assert.match(registration.secret_token, /^[a-f0-9]{64}$/); assert.equal(registration.drop_pending_updates, false);
    assert.equal(h.runner.isHealthy(), true);
    assert.equal((await h.post(10, 'wrong')).status, 403); assert.equal(handled, 0);
    assert.equal((await h.post(-1, registration.secret_token)).status, 400);
    assert.equal((await h.post(10, registration.secret_token)).status, 200); assert.equal(handled, 1);
});

test('duplicate deliveries wait for the same handler, with replay protection across restart', async t => {
    const seen = new Map(); let handled = 0; let release, start;
    const started = new Promise(r => { start = r; });
    const h = await fixture(t, { seen, execute: () => { handled++; start(); return new Promise(r => { release = r; }); } });
    const p = h.post(20); await started; const duplicate = h.post(20); release();
    assert.equal((await p).status, 200); assert.equal((await duplicate).status, 200); assert.equal(handled, 1);
    const restarted = await fixture(t, { seen, execute: () => { handled++; } });
    assert.equal((await restarted.post(20)).status, 200); assert.equal(handled, 1);
});

test('receipt storage failure, stopped admission and shutdown request redelivery', async t => {
    let handled = 0; const h = await fixture(t, { failReceipt: true, execute: () => { handled++; } });
    assert.equal((await h.post(30)).status, 503); assert.equal(h.runner.isHealthy(),false); assert.equal(handled, 0);
    h.guard.stop(); assert.equal((await h.post(31)).status, 503);
    h.runner.stop(); assert.equal((await h.post(32)).status, 503);
    assert.ok(!h.calls.some(x => x.method === 'deleteWebhook'));
});

test('a different Render service stays on standby without claiming the production token', async t => {
    const h = await fixture(t, { renderOrigin: 'https://old.onrender.com' });
    assert.equal(h.runner.mode, 'standby'); assert.equal(h.calls.length, 0);
    assert.equal((await h.post(40)).status, 503);
});

test('replays interrupted menu once, waits for live claims and never repeats financial actions', async t => {
    const seen = new Map();
    for (const id of [60,61,62]) seen.set('123:'+id, {token:'old',state:'running',leaseUntil:new Date(id===61?Date.now()+60000:0)});
    let calls = 0, warnings = 0;
    const h = await fixture(t, {seen, execute:()=>{calls++;}});
    assert.equal((await h.post(60)).status,200);
    assert.equal((await h.post(60)).status,200);
    assert.equal((await h.post(61)).status,503);
    assert.equal(calls,1);
    const admin = await fixture(t,{seen,text:'/resend ABC',execute:()=>{calls++;},onInterrupted:async()=>{warnings++;}});
    assert.equal((await admin.post(62)).status,200);
    assert.equal((await admin.post(62)).status,200);
    assert.equal(warnings,1);
    assert.equal(calls,1);
});

test('the supervisor repairs rejected webhook credentials without dropping updates or looping', async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const webhookError = {};
    const h = await fixture(t, {webhookError});
    Object.assign(webhookError,{last_error_date:123,last_error_message:'Wrong response: 403 Forbidden'});
    const registrations = () => h.calls.filter(c => c.method === 'setWebhook');
    assert.equal(registrations().length,1);
    t.mock.timers.tick(60000); await flush();
    assert.equal(registrations().length,2);
    assert.equal(registrations()[1].payload.drop_pending_updates,false);
    t.mock.timers.tick(60000); await flush();
    assert.equal(registrations().length,2);
});

test('automatic secret survives cold starts without MongoDB, menu retries until initialization', async t => {
    let ready=false, handled=0;
    const args={configuredSecret:'', dataReady:()=>ready,execute:()=>{handled++;}};
    const a=await fixture(t,args), b=await fixture(t,args);
    const key=h=>h.calls.find(x=>x.method==='setWebhook').payload.secret_token;
    assert.equal(key(a),key(b));
    assert.equal(a.runner.isHealthy(),false);
    assert.equal((await a.post(80,key(a))).status,503);
    assert.equal(handled,0);
    ready=true;
    assert.equal((await a.post(80,key(a))).status,200);
    assert.equal(handled,1);
    assert.equal(a.runner.isHealthy(),true);
});

test('automatic origin follows Render but does not steal an existing webhook', async t => {
    const foreign=await fixture(t,{primary:null,renderOrigin:'https://other.onrender.com'});
    assert.equal(foreign.runner.mode,'standby');
    assert.equal(foreign.calls.some(x=>x.method==='setWebhook'),false);
    const fresh=await fixture(t,{primary:null,renderOrigin:'https://fresh.onrender.com', webhookError:{url:''}});
    assert.equal(fresh.calls.find(x=>x.method==='setWebhook').payload.url,'https://fresh.onrender.com/telegram/update');
});

test('a slow handler times out its HTTP connection, retries join without executing twice',async t=>{
    t.mock.timers.enable({apis:['setTimeout','Date'],now:1000000});
    let release, enter, handled=0;
    const started=new Promise(r=>{enter=r;});
    const h=await fixture(t,{execute:()=>{handled++;enter();return new Promise(r=>{release=r;});}});
    const one=h.post(81);
    await started;
    t.mock.timers.tick(31000);
    assert.equal(h.runner.isHealthy(),false);
    assert.equal((await one).status,503);
    const retry=h.post(81);
    release();
    assert.equal((await retry).status,200);
    assert.equal(handled,1);
    assert.equal(h.runner.isHealthy(),true);
});

test('sustained stuck work alerts once and requests a single controlled restart',async t=>{
    t.mock.timers.enable({apis:['setTimeout','Date'],now:1000000});
    let check;
    const native = global.setInterval;
    t.mock.method(global,'setInterval',(fn,ms,...args)=>{
        if (ms===10000) check=fn;
        return native(fn,ms,...args);
    });
    let release,enter,restarts=0,alerts=0;
    const started=new Promise(r=>{enter=r;});
    const h=await fixture(t,{onStall:()=>{restarts++;},onIncident:()=>{alerts++;},
        execute:()=>{enter();return new Promise(r=>{release=r;});}});
    const p=h.post(82);await started;
    for(let i=0;i<32;i++){t.mock.timers.tick(10000);check();await flush();}
    release();await flush();
    assert.equal((await p).status,503);
    assert.equal(restarts,1);
    assert.equal(alerts,1);
});

test('a sustained backlog is visible in readiness and clears after Telegram drains it',async t=>{
    t.mock.timers.enable({apis:['setTimeout','Date'],now:1000000});
    const info={pending_update_count:30};
    const h=await fixture(t,{webhookError:info});
    for(let i=0;i<2;i++){t.mock.timers.tick(60000);await flush();}
    assert.equal(h.runner.isHealthy(),false);
    info.pending_update_count=0;
    t.mock.timers.tick(60000);await flush();
    assert.equal(h.runner.isHealthy(),true);
});

test('failed write makes readiness fail until a real write succeeds, never executes during failure',async t=>{
    let fail=true,handled=0;
    const h=await fixture(t,{failReceipt:()=>fail,execute:()=>{handled++;}});
    assert.equal((await h.post(99)).status,503);
    assert.equal(h.runner.isHealthy(),false);
    assert.equal(h.runner.stats().writeFailed,true);
    assert.equal(handled,0);
    fail=false;
    assert.equal((await h.post(99)).status,200);
    assert.equal(h.runner.isHealthy(),true);
    assert.equal(handled,1);
});

test('a failed maintenance response does not acknowledge the request',async t=>{
    t.mock.timers.enable({apis:['Date'],now:1000000});
    let executed=false;
    const h=await fixture(t,{text:'customer message',dataReady:()=>false,execute:()=>{executed=true;}});
    t.mock.timers.tick(20000);
    assert.equal((await h.post(101)).status,503);
    assert.equal(executed,false);
});

test('matching webhook accepts authenticated updates during registration backoff', async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    let processed = 0;
    const h = await fixture(t, {execute: () => { processed++; }, setHook: () => {
        throw Object.assign(Error('limited'), {code:429, response:{parameters:{retry_after:30}}});
    }});
    const attempts = () => h.calls.filter(x => x.method === 'setWebhook').length;
    assert.equal((await h.post(130, 'wrong')).status, 403);
    assert.equal(h.runner.stats().rejected, 1);
    assert.equal((await h.post(130)).status, 200);
    assert.equal(processed, 1);
    t.mock.timers.tick(29999); await flush();
    assert.equal(attempts(), 1);
    t.mock.timers.tick(1); await flush();
    assert.equal(attempts(), 2);
});

test('monitor stays private and reports outages without exposing URL parameters', async () => {
    const replies = [];
    let command;
    const monitor = require('../service_monitor')({
        runner:{isHealthy:()=>false, lastFailure:()=>null},
        queue:{stats:()=>({active:1,queued:3})}, owners:()=>['1'], databaseReady:()=>false,
        env:{RENDER_EXTERNAL_URL:'https://example.org/path?secret=hidden'},
    });
    monitor.attach({command:(names,fn)=>{assert.deepEqual(names,['monitor','ping']); command=fn;}});
    monitor.loginFailure(); monitor.loginFailure(true);
    const send = (id,type) => command({chat:{type}, from:{id}, reply:async text=>replies.push(text)});
    await send(2,'private'); await send(1,'group');
    assert.equal(replies.length,0);
    await send(1,'private'); await send(1,'private');
    assert.equal(replies.length,1);
    assert.match(replies[0],/example.org\/ready/);
    assert.doesNotMatch(replies[0],/hidden/);
    assert.match(replies[0],/Database • pemulihan/);
    assert.match(replies[0],/Login gagal 1 • dibatasi 1/);
});

test('private catalog bypasses receipt storage but checkout and cancellation still fail closed', async t => {
    const events = [];
    const h = await fixture(t, {failReceipt:true,execute:ctx=>events.push(ctx.callbackQuery.data)});
    for (const id of [800,800]) assert.equal((await h.post(id,secret,'list_products_1')).status,200);
    for (const [i,data] of ['tokopay_p_v_1','autogopay_p_v_1','cancel_payment_42','admin_menu'].entries()) {
        assert.equal((await h.post(810+i,secret,data)).status,503);
    }
    assert.deepEqual(events,['list_products_1']);
});
