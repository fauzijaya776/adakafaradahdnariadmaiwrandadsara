'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const create = require('../render_ping');
const flush = () => new Promise(resolve=>setImmediate(resolve));
function fixture(t, {url='https://shop.onrender.com', request, mode}={}) {
    t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:Date.UTC(2026,11,18,23,59)});
    const calls=[], replies=[], runner={mode:'webhook'};
    const store={ findOne:async()=>({mode}), updateOne:async(_,u)=>{mode=u.$set.mode;} };
    const init = () => create({ db:{collection:()=>store}, owners:()=>['1'], runner,
        env:{RENDER_EXTERNAL_URL:url,BOT_TOKEN:'123:secret'},request:async (address,opts)=>{
            calls.push(address);
            return request ? request(opts) : {status:200};
        }});
    const ping=init();
    t.after(()=>ping.stop());
    const send=(choice,id=1,type='private')=>ping.handle({chat:{type},from:{id},
        message:{text:'/keepalive '+choice},reply:async text=>replies.push(text)});
    return {ping,calls,send,init,replies,runner};
}
test('default pings outside business hours without a saved setting',async t=>{
    const {ping,calls}=fixture(t);
    await ping.start();
    assert.match(ping.status(),/24 jam/);
    assert.deepEqual(calls,['https://shop.onrender.com/live']);
    t.mock.timers.tick(600000);await flush();
    assert.equal(calls.length,2);
});
test('saved hemat starts at 08 WITA, repeats every 10 minutes and stops at 18',async t=>{
    const {ping,calls}=fixture(t,{mode:'hemat'});
    await ping.start();assert.equal(calls.length,0);
    t.mock.timers.tick(60000);await flush();
    assert.deepEqual(calls,['https://shop.onrender.com/live']);
    t.mock.timers.tick(9*60000);await flush();assert.equal(calls.length,1);
    t.mock.timers.tick(60000);await flush();assert.equal(calls.length,2);
    t.mock.timers.setTime(Date.UTC(2026,11,19,10,0));
    t.mock.timers.tick(60000);await flush();assert.equal(calls.length,2);
    assert.match(ping.status(),/HTTP 200/);
});
test('private owner only, mode persists and shutdown cancels future pings',async t=>{
    const {ping,init,calls,send,replies}=fixture(t,{mode:'off'});
    await ping.start();await send('24h',2);await send('24h',1,'group');
    assert.equal(calls.length+replies.length,0);
    await send('24h');assert.equal(calls.length,1);
    await send('off');ping.stop();
    const restarted=init();await restarted.start();
    t.mock.timers.tick(660000);await flush();assert.equal(calls.length,1);
    assert.match(restarted.status(),/nonaktif/);restarted.stop();
});
test('timeouts are bounded and a failed ping retries without blocking the bot',async t=>{
    const {ping,calls}=fixture(t,{mode:'24h',request:({signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error())))});
    const pending=ping.start();await flush();
    t.mock.timers.tick(15000);await pending;assert.match(ping.status(),/gagal/);
    t.mock.timers.tick(105000);await flush();assert.equal(calls.length,2);
    ping.stop();
});
test('reject untrusted URLs',async t=>{
    const {ping,calls}=fixture(t,{mode:'24h',url:'https://shop.onrender.com.evil.test'});
    await ping.start();assert.equal(calls.length,0);
});
test('standby replicas never ping',async t=>{
    const {ping,calls,runner}=fixture(t,{mode:'24h'});runner.mode='standby';await ping.start();
    assert.equal(calls.length,0);
});
