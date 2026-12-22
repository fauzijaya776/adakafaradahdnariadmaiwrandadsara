'use strict';
const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');

async function sendOne(User, id, send, wait = delay) {
    try {
        try {
            if (await send(id) === false) return 'skipped';
        } catch (error) {
            const retry = error.response?.parameters?.retry_after;
            if (error.response?.error_code !== 429 || !Number.isSafeInteger(retry) || retry < 1) throw error;
            await wait(retry * 1000);
            if (await send(id) === false) return 'skipped';
        }
        return 'sent';
    } catch (error) {
        const { error_code, description } = error.response || {};
        const blocked = error_code === 403 && /bot was blocked by the user|user is deactivated/i.test(description);
        const missing = error_code === 400 && /chat not found/i.test(description);
        if (blocked || missing) {
            try {
                await User.updateOne({ id }, { $set: { broadcastInactive: true } });
                return 'inactive';
            } catch (err) { console.warn('[Broadcast] Penanda penerima gagal disimpan', err.name); }
        }
        return error_code ? 'failed' : 'uncertain';
    }
}

// One durable job per bot. The high-water mark excludes new accounts. Read users
// in pages so no long-lived Mongo cursor or large recipient array is required.
function createJobs({ collection, User, key, send, report, wait = delay,
    recipients = () => ({}), prepare, interval = 45, pageSize = 100 }) {
    let stopped = false, busy = false;
    const lease = () => new Date(Date.now() + 180000);
    async function start(payload, session) {
        const last = await User.findOne({}, '_id', { session }).sort({ _id: -1 }).lean();
        if (!last && session) return;
        if (!last) throw Error('Tidak ada pengguna.');
        const job = { ...payload, _id:key, done:false, end:last._id, leaseUntil:new Date(0),
            result:{ sent:0, failed:0, inactive:0, uncertain:0 } };
        // Replacing only completed jobs preserves the prior progress on double submit.
        await collection().replaceOne({ _id:key, done:true }, job, { upsert:true, session });
    }
    async function run() {
        if (busy || stopped) return;
        busy = true;
        const worker = randomUUID();
        const filter = { _id:key, worker };
        let timer;
        async function save(fields) {
            const result = await collection().updateOne(filter, { $set:{ leaseUntil:lease(), ...fields } });
            if (!result.matchedCount) throw Error('Broadcast berpindah ke worker lain.');
        }
        try {
            const job = await collection().findOneAndUpdate({ _id:key, done:{ $ne:true }, leaseUntil:{ $lte:new Date() } },
                { $set:{ worker, leaseUntil:lease() } }, { returnDocument:'after', includeResultMetadata:false });
            if (!job) return;
            timer = setInterval(() => save({}).catch(() => {}), 60000);
            timer.unref();
            const result = job.result;
            if (job.sending) result.uncertain++;
            let photo = job.image ? { source:Buffer.isBuffer(job.image) ? job.image : Buffer.from(job.image.buffer),
                filename:'promo.jpg' } : job.photo;
            let last = job.last;
            while (!stopped) {
                const page = await User.find({ ...recipients(), broadcastInactive:{ $ne:true },
                    _id:{ $lte:job.end, ...(last ? { $gt:last } : {}) } }, 'id').sort({ _id:1 }).limit(pageSize).lean();
                if (!page.length || (prepare && !await prepare(job))) {
                    const done = await collection().replaceOne(filter, { _id:key, done:true, result, finishedAt:new Date() });
                    if (done.matchedCount) await report(job,result);
                    return;
                }
                for (const user of page) {
                    if (stopped) break;
                    // Persist before Telegram I/O. Interrupted sends are never blindly repeated.
                    last = user._id;
                    await save({ last, sending:true, result });
                    const outcome = await sendOne(User,user.id,async id => {
                        const receipt = await send(id,job,photo);
                        if (receipt === false) return false;
                        if (receipt?.photo?.length) photo = receipt.photo.at(-1).file_id;
                    },wait);
                    result[outcome] = (result[outcome] || 0) + 1;
                    await wait(interval);
                }
            }
            await save({ result, sending:false, worker:null, leaseUntil:new Date(0) });
        } finally {
            clearInterval(timer);
            busy = false;
        }
    }
    return { start, run, stop() { stopped = true; } };
}

module.exports = { createJobs, sendOne };
