'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createJobs } = require('../broadcast');

function fixture(ids) {
    const accounts = ids.map((id,i)=>({ _id:i+1,id,balance:250 }));
    let job, failWrite = false;
    const User = {
        findOne: () => ({ sort: () => ({ lean: async () => accounts.at(-1) }) }),
        find(filter) {
            assert.equal(filter.broadcastInactive.$ne,true);
            return { sort(){return this;},limit(){return this;},lean:async()=>accounts.filter(u=>
                !u.broadcastInactive && u._id > (filter._id.$gt || 0) && u._id <= filter._id.$lte) };
        },
        async updateOne({id},update) {
            if (id === 'db') throw Error('temporary outage');
            Object.assign(accounts.find(x=>x.id===id),update.$set);
        }
    };
    const collection = () => ({
        replaceOne:async (f,doc) => {
            if (f.done && job && !job.done) throw Object.assign(Error('busy'),{code:11000});
            if (f.worker && f.worker!==job.worker) return {matchedCount:0};
            job=structuredClone(doc); return {matchedCount:1};
        },
        findOneAndUpdate:async (f,u) => {
            if (!job || job.done || job.leaseUntil>f.leaseUntil.$lte) return null;
            Object.assign(job,u.$set); return structuredClone(job);
        },
        updateOne:async (f,u) => {
            if (failWrite) throw Error('offline');
            if (job.worker!==f.worker) return {matchedCount:0};
            Object.assign(job,structuredClone(u.$set)); return {matchedCount:1};
        }
    });
    const waits=[];
    const make = send => createJobs({collection,User,key:'test',send,wait:async ms=>waits.push(ms),report:async()=>{}});
    return {accounts,make,waits,get job(){return job;},set fail(value){failWrite=value;}};
}

test('broadcast continues through marker failure, retries 429 and skips only confirmed inactive users',async()=>{
    const h=fixture(['active','blocked','missing','db','network','format','limited']);
    let limited=false;
    const worker=h.make(async id=>{
        if (id==='network') throw Error('timeout');
        if (['db','blocked'].includes(id)) throw {response:{error_code:403,description:'bot was blocked by the user'}};
        if (id==='missing') throw {response:{error_code:400,description:'chat not found'}};
        if (id==='format') throw {response:{error_code:400,description:'bad markdown'}};
        if (id==='limited' && !limited) {limited=true;throw {response:{error_code:429,parameters:{retry_after:2}}};}
    });
    await worker.start({});
    await assert.rejects(worker.start({}),{code:11000});
    await worker.run();
    assert.ok(h.waits.includes(2000));
    assert.deepEqual(h.job.result,{sent:2,inactive:2,uncertain:1,failed:2});
    const sent=[];
    const next=h.make(async id=>sent.push(id));
    await next.start({}); await next.run();
    assert.deepEqual(sent,['active','db','network','format','limited']);
    assert.equal(h.accounts.length,7);
    assert.ok(h.accounts.every(x=>x.balance===250));
});

test('after interruption only one worker resumes and an ambiguous send is not repeated',async()=>{
    const h=fixture(['a','b','c']);
    const sent=[];
    const send=async id=>{sent.push(id);if(id==='b')h.fail=true;};
    const first=h.make(send);
    await first.start({}); await assert.rejects(first.run(),/offline/);
    h.fail=false; h.job.leaseUntil=new Date(0);
    await Promise.all([h.make(send).run(),h.make(send).run()]);
    assert.deepEqual(sent,['a','b','c']);
    assert.equal(h.job.result.sent,2);
    assert.equal(h.job.result.uncertain,1);
    assert.equal(h.job.done,true);
});
