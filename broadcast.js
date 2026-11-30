'use strict';

const { setTimeout: delay } = require('node:timers/promises');

async function sendBroadcast(User, send, wait = delay) {
    const counts = { successCount: 0, failCount: 0, inactiveCount: 0 };
    const recipients = User.find({ broadcastInactive: { $ne: true } }, 'id').sort({ _id: 1 }).lean().cursor();
    for await (const { id } of recipients) {
        try {
            try {
                await send(id);
            } catch (error) {
                const retry = error.response?.parameters?.retry_after;
                if (error.response?.error_code !== 429 || !Number.isSafeInteger(retry) || retry < 1) throw error;
                await wait(retry * 1000);
                await send(id);
            }
            counts.successCount++;
        } catch (error) {
            counts.failCount++;
            const { error_code, description } = error.response || {};
            const blocked = error_code === 403 && /bot was blocked by the user|user is deactivated/i.test(description);
            const missing = error_code === 400 && /chat not found/i.test(description);
            if (blocked || missing) {
                await User.updateOne({ id }, { $set: { broadcastInactive: true } });
                counts.inactiveCount++;
            }
        }
    }
    return counts;
}

module.exports = sendBroadcast;
