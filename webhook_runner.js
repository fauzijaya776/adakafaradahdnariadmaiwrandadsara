'use strict';
const crypto = require('node:crypto');
const express = require('express');

const PATH = '/telegram/update';

module.exports = function createWebhookRunner({ bot, app, origin, db, token, dataReady,
    primary, configuredSecret, onInterrupted, onIncident, onStall }) {
    const url = new URL(PATH, origin);
    if (url.protocol !== 'https:') throw Error('Webhook Telegram memerlukan HTTPS.');
    const enabled = !primary || url.origin === new URL(primary).origin;
    let conflict = false, rejected = 0, timeouts = 0, configured = false;
    let retryAfter = 0;
    const botId = String(token).split(':')[0];
    const pending = new Map();
    // These exact private menu buttons cannot create invoices or mutate inventory.
    // HTTP duplicates already join pending. After a restart a repeat only redraws the menu.
    const menus = new Map();
    const menuButton = /^(?:show_stock|refresh_stock|list_products_\d+|show_product_[^_]+_page_\d+|back_to_details_[^_]+_page_\d+)$/;
    const admissions = new WeakMap();
    let secret, stopped = false, registered = false, failure = null, task, timer, wake;
    let indexed = false, lastDeliveryError = 0, lastChecked = 0;
    const receipts = () => db.collection('telegram_update_receipts');

    // Deterministic across cold starts, independent of MongoDB. Never send the bot token.
    function loadSecret() {
        if (!configuredSecret) return crypto.createHmac('sha256', token)
            .update('telegram-webhook-v1:' + url.origin).digest('hex');
        if (!/^[A-Za-z0-9_-]{32,256}$/.test(configuredSecret)) throw Error('Invalid TELEGRAM_WEBHOOK_SECRET');
        return configuredSecret;
    }

    const started = Date.now();
    let writeFailed = false, lastProgress = started, incidentAt = 0, lastAlert = 0;
    let backlog = 0, backlogSince = 0, deliveryFailedAt = 0, watchdog, restarting = false;
    function oldestAge() {
        let oldest = Date.now();
        for (const entry of pending.values()) oldest = Math.min(oldest, entry.started);
        return Date.now() - oldest;
    }
    function healthy() {
        return !stopped && !conflict && registered && dataReady() && !writeFailed &&
            Date.now() - lastChecked < 150000 && oldestAge() < 30000 &&
            (!backlogSince || Date.now() - backlogSince < 120000) &&
            (!deliveryFailedAt || Date.now() - deliveryFailedAt > 60000);
    }
    function monitor() {
        if (stopped || !enabled) return;
        const now = Date.now();
        if (healthy()) { incidentAt = 0; return; }
        incidentAt ||= now;
        if (now - incidentAt >= 120000 && (!lastAlert || now - lastAlert >= 1800000)) {
            lastAlert = now;
            Promise.resolve().then(() => onIncident?.(failure?.code || 'processing', backlog))
                .catch(() => console.warn('[BOT] Notifikasi gangguan gagal'));
        }
        // Do not start a second worker on a live payment. Drain and restart only on
        // sustained lack of progress. Remote outages alone cannot trigger this.
        if (!restarting && dataReady() && oldestAge() >= 300000 && now - lastProgress >= 300000) {
            restarting = true;
            console.error('[BOT] Antrean macet selama 5 menit');
            onStall?.();
        }
    }

    async function supervise() {
        if (!enabled) {
            console.warn('[BOT] Standby: URL service berbeda dari URL production Telegram.');
            return;
        }
        watchdog = setInterval(monitor, 10000);
        watchdog.unref();
        let delay = 5000;
        while (!stopped) {
            try {
                secret ||= loadSecret();
                bot.botInfo ||= await bot.telegram.callApi('getMe', {}, { signal: AbortSignal.timeout(20000) });
                if (stopped) return;
                const info = await bot.telegram.getWebhookInfo();
                // Without an explicit production URL never take a bot from another deployment.
                conflict = Boolean(!primary && info.url && info.url !== url.href);
                if (conflict) throw Object.assign(Error('Webhook owned by another service'), { code:'WEBHOOK_CONFLICT' });
                backlog = Number(info.pending_update_count) || 0;
                if (!backlog || lastProgress > backlogSince && backlogSince > 0) backlogSince = 0;
                else backlogSince ||= Date.now();
                if (info.last_error_date > lastDeliveryError) {
                    deliveryFailedAt = info.last_error_date * 1000;
                    if (Date.now() - deliveryFailedAt < 60000) failure = { code:'DELIVERY', at:deliveryFailedAt };
                }
                if (stopped) return;
                // Telegram can still point to this URL with an obsolete secret after a deploy.
                // Re-register once per new authorization failure, preserving pending updates.
                const denied = info && info.last_error_date > lastDeliveryError &&
                    /\b(401|403|404)\b/.test(info.last_error_message || '');
                // A matching registration can still receive authenticated requests
                // during a transient setWebhook failure on cold start.
                if (info.url === url.href) lastChecked = Date.now();
                if (!configured || info.url !== url.href || denied) {
                    configured = false;
                    await bot.telegram.setWebhook(url.href, {
                        secret_token: secret, max_connections: 8, drop_pending_updates: false,
                    });
                    configured = true;
                    console.log('[BOT] Webhook Telegram terdaftar di ' + url.origin);
                }
                lastDeliveryError = Math.max(lastDeliveryError, info.last_error_date || 0);
                lastChecked = Date.now();
                registered = true;
                if (writeFailed && dataReady()) {
                    // Only a successful write can clear a storage incident after an idle period.
                    try {
                        await receipts().updateOne({ _id:'probe:' + botId },
                            { $set:{ expiresAt:new Date(Date.now() + 3600000) } }, { upsert:true, timeoutMS:5000 });
                        writeFailed = false;
                    } catch { failure = { code:'RECEIPT_WRITE', at:Date.now() }; }
                }
                delay = 5000;
            } catch (err) {
                registered = false;
                const seconds = Number(err.response?.parameters?.retry_after || err.parameters?.retry_after);
                if (Number.isSafeInteger(seconds) && seconds > 0) retryAfter = Math.min(seconds, 86400) * 1000;
                failure = { code: String(err.code || err.name || 'Error'), at: Date.now() };
                // TelegramError can contain the setWebhook payload, including the secret.
                console.warn('[BOT] Webhook belum siap; mencoba kembali.', failure.code);
            }
            if (stopped) return;
            await new Promise(resolve => {
                wake = resolve;
                timer = setTimeout(resolve, registered ? 60000 : Math.max(delay, retryAfter));
                retryAfter = 0;
            });
            if (!registered) delay = Math.min(delay * 2, 60000);
        }
    }

    async function processUpdate(update) {
        const admission = { work: null, retry: false };
        admissions.set(update, admission);
        try {
            await bot.handleUpdate(update);
            return Boolean(await admission.work) && !admission.retry;
        } finally {
            admissions.delete(update);
        }
    }
    app.post(PATH, (req, res, next) => {
        if (stopped || !enabled || conflict || !secret || !bot.botInfo || !lastChecked) return res.sendStatus(503);
        const supplied = Buffer.from(req.get('X-Telegram-Bot-Api-Secret-Token') || '');
        const expected = Buffer.from(secret);
        if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
            rejected++;
            if (rejected === 1 || rejected % 1000 === 0) console.warn('[BOT] Webhook ditolak sejak startup', rejected);
            return res.sendStatus(403);
        }
        next();
    }, express.json({ limit: '1mb' }), async (req, res) => {
        const update = req.body;
        if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) return res.sendStatus(400);
        const id = update.update_id;
        if (!pending.has(id)) {
            if (pending.size >= 48) return res.sendStatus(503);
            const entry = { started:Date.now() };
            entry.task = processUpdate(update).then(ok => {
                if (ok) { lastProgress = Date.now(); deliveryFailedAt = 0; }
                else deliveryFailedAt = Date.now();
                return ok;
            }).catch(() => false).finally(() => pending.delete(id));
            pending.set(id, entry);
        }
        // Bound the HTTP request only. Retries join the original task until it settles.
        let deadline;
        try {
            const ok = await Promise.race([pending.get(id).task, new Promise(resolve => {
                deadline = setTimeout(() => {
                    timeouts++;
                    resolve(false);
                }, 20000);
            })]);
            res.sendStatus(ok ? 200 : 503);
        } finally { clearTimeout(deadline); }
    });

    return {
        get mode() { return enabled && !conflict ? 'webhook' : 'standby'; },
        stats: () => ({ pending:pending.size, oldestMs:oldestAge(), backlog, writeFailed, rejected, timeouts }),
        start() { return task ||= supervise(); },
        stop() {
            stopped = true; clearInterval(watchdog); clearTimeout(timer); wake?.();
            // Leave the registration intact so the next inbound message can wake Render.
        },
        isAlive: () => !stopped,
        isHealthy: healthy,
        lastFailure: () => failure,
        track(update, work) {
            const admission = admissions.get(update);
            if (admission) admission.work = work;
        },
        async once(update, next) {
            const admission = admissions.get(update);
            if (!admission) throw Error('Update di luar route webhook.');
            // During cold start let Telegram retry. Never run a checkout without a durable claim.
            if (!dataReady() || writeFailed) {
                if (/^\/botstatus(?:@\w+)?$/.test(update.message?.text || '')) {
                    try { await next(); }
                    catch (error) { admission.retry = true; throw error; }
                    return;
                }
            }
            if (!dataReady()) {
                // No delayed purchase execution. Safe menu commands can be retried on wake.
                if (Date.now() - started < 15000) {
                    admission.retry = true;
                    return;
                }
                try {
                    const notice = 'Database sedang dipulihkan. Coba lagi nanti. Jika sudah bayar, jangan bayar ulang.';
                    if (update.callback_query) await bot.telegram.answerCbQuery(update.callback_query.id, notice, { show_alert:true });
                    else if (update.message?.chat?.type === 'private') await bot.telegram.sendMessage(update.message.chat.id, notice);
                } catch { admission.retry = true; }
                return;
            }
            const cb = update.callback_query;
            if (!update.message && cb?.message?.chat?.type === 'private' &&
                cb.from?.id === cb.message.chat.id && menuButton.test(cb.data)) {
                if (menus.get(update.update_id) > Date.now()) return;
                try { await next(); }
                catch (error) { admission.retry = true; throw error; }
                if (menus.size >= 2048) menus.delete(menus.keys().next().value);
                menus.set(update.update_id, Date.now() + 120000);
                return;
            }
            let storing = true;
            try {
                if (!indexed) {
                    await receipts().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, timeoutMS:10000 });
                    indexed = true;
                }
                const key = botId + ':' + update.update_id;
                const token = crypto.randomUUID();
                const now = Date.now();
                const readOnly = /^(?:\/(?:start|stock|caraorder|botstatus)(?:@\w+)?|🛒 List Produk|📦 Cek Stok|🧾 Riwayat Transaksi)$/.test(update.message?.text || '') ||
                    /^(?:show_stock|refresh_stock|show_history|back_to_start|history_page_\d+|list_products_\d+|show_product_.+_page_\d+)$/.test(update.callback_query?.data || '');
                const claim = { token, state: 'running', leaseUntil: new Date(now + 90000) };
                try {
                    await receipts().insertOne({ _id: key, ...claim, expiresAt: new Date(now + 2 * 86400000) },
                        { writeConcern: { w: 'majority' }, timeoutMS:10000 });
                } catch (error) {
                    if (error.code !== 11000) throw error;
                    const prior = await receipts().findOne({ _id:key }, { timeoutMS:5000 });
                    // Old receipts have no state. Their effects cannot be replayed safely.
                    if (prior && (!prior.state || prior.state === 'done')) return;
                    if (!prior || prior.leaseUntil > new Date()) { admission.retry = true; return; }
                    const reclaimed = await receipts().updateOne({ _id: key, token: prior.token, state: 'running' },
                        { $set: claim }, { timeoutMS:5000 });
                    if (!reclaimed.matchedCount) { admission.retry = true; return; }
                    if (!readOnly) {
                        // A checkout or admin action may have committed before the crash.
                        // Notify the sender instead of executing that operation again.
                        if (!onInterrupted) throw Error('No interruption handler');
                        await onInterrupted(update);
                        await receipts().updateOne({ _id: key, token }, { $set: { state: 'done' } }, { timeoutMS:5000 });
                        return;
                    }
                }
                writeFailed = false;
                storing = false;
                try {
                    await next();
                } catch (error) {
                    if (readOnly) await receipts().deleteOne({ _id: key, token }, { timeoutMS:5000 });
                    admission.retry = true;
                    throw error;
                }
                storing = true;
                await receipts().updateOne({ _id: key, token }, { $set: { state: 'done' } }, { timeoutMS:5000 });
                writeFailed = false;
            } catch (err) {
                if (storing) writeFailed = true;
                failure = { code:storing ? 'RECEIPT_WRITE' : 'HANDLER', at:Date.now() };
                admission.retry = true;
                throw err;
            }
        },
    };
};
