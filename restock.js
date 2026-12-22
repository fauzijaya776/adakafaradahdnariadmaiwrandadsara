'use strict';

const { Types } = require('mongoose');
const { createJobs } = require('./broadcast');

const menuLabel = '🔔 Pengaturan Notifikasi';
const forever = Date.parse('9999-12-31T00:00:00Z');
const hours = { '1h': 1, '24h': 24, '7d': 168 };
const button = (text, data) => ({ text, callback_data: 'rst:' + data });

function attachSettings(bot, User, now = Date.now) {
    async function settings(ctx) {
        if (ctx.callbackQuery) ctx.answerCbQuery().catch(() => {});
        if (ctx.chat?.type !== 'private') return;
        const id = String(ctx.from.id);
        const choice = ctx.callbackQuery && ctx.match[1];
        const time = now();
        let until;
        if (choice && choice !== 'settings') {
            until = choice === 'on' ? null : new Date(choice === 'off' ? forever : time + hours[choice] * 3600000);
            await User.updateOne({ id }, { $set: { restockMuteUntil: until } }, { upsert: true });
        } else {
            until = (await User.findOne({ id }, 'restockMuteUntil').lean())?.restockMuteUntil;
        }
        const status = !until || until <= time ? '🔔 Aktif' : +until === forever ? '🔕 Nonaktif' :
            '🔕 Senyap sampai ' + until.toLocaleString('id-ID', { timeZone: 'Asia/Makassar' }) + ' WITA';
        const text = 'Notifikasi stok FZI STORE\n' + status + '\n\nPesan pesanan dan pembayaran tetap dikirim.';
        const options = { reply_markup: { inline_keyboard: [
            [button('🔕 1 jam', '1h'), button('🔕 24 jam', '24h'), button('🔕 7 hari', '7d')],
            [button('Matikan sampai saya aktifkan lagi', 'off')],
            [button('🔔 Aktifkan notifikasi stok', 'on')],
        ] } };
        if (!choice || choice === 'settings') return ctx.reply(text, options);
        try { await ctx.editMessageText(text, options); }
        catch (err) {
            if (!/message is not modified/i.test(err.response?.description || '')) return ctx.reply(text, options);
        }
    }
    bot.hears(menuLabel, settings);
    bot.command('notifikasi', settings);
    bot.action(/^rst:(settings|1h|24h|7d|off|on)$/, settings);
}

// Only public fields leave MongoDB. Never copy account contents to the queue or Telegram.
async function snapshot(Product, variantId) {
    const id = new Types.ObjectId(variantId);
    const match = { 'variants._id': id };
    const [item] = await Product.aggregate([
        { $match: match }, { $unwind: '$variants' }, { $match: match },
        { $project: { _id: 0, id: 1, name: 1, variant: '$variants.name', slug: '$variants.slug',
            price: '$variants.price', bulk_pricing: '$variants.bulk_pricing', count: { $size: { $ifNull: ['$variants.stock', []] } } } },
    ]);
    return item?.count > 0 ? item : null;
}

function notice(item, job) {
    const text = ['📦 Stok baru di FZI STORE', '', [item.name, item.variant].join(' • '),
        '➕ Ditambah ' + job.added, '📦 Stok saat ini ' + item.count,
        '💰 Rp' + item.price.toLocaleString('id-ID')].join('\n');
    return [text, { disable_notification: false, link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: [
            [button('🛒 Beli sekarang', 'buy:' + job.variantId)],
            [{ text: '🌐 Beli via website', url: 'https://fzistore.my.id' }],
            [button('🔕 Senyapkan notifikasi stok', 'settings')],
        ] } }];
}

function createRestocks({ connection, key, User, Product, telegram, now = Date.now, wait }) {
    const collection = () => connection.collection('fzi_restock_jobs');
    const enabled = () => ({ $or: [
        { restockMuteUntil: null }, { restockMuteUntil: { $lte: new Date(now()) } },
    ] });
    const jobs = createJobs({
        collection, key, User, wait, interval: 150, pageSize: 20,
        recipients: () => ({ id: /^[1-9][0-9]*$/, ...enabled() }),
        prepare: async job => {
            const item = await snapshot(Product, job.variantId);
            if (!item || !Number.isFinite(item.price)) return false;
            job.message = notice(item, job);
            return true;
        },
        async send(id, job) {
            // Preferences may have changed while this page was in flight or during a 429 delay.
            if (!await User.exists({ id, broadcastInactive: { $ne: true }, ...enabled() })) return false;
            return telegram.sendMessage(id, ...job.message);
        },
        report: async (_, result) => console.info('[Restock]', result),
    });

    // The inventory write and its notification must commit or roll back together.
    async function enqueue(id, added, session) {
        const variantId = String(id);
        await collection().updateOne({ _id: key + ':' + variantId }, {
            $inc: { added }, $set: { bot: key, variantId, due: new Date(now() + 60000) },
        }, { session, upsert: true });
    }

    async function run() {
        const db = collection();
        const active = await db.findOne({ _id: key, done: false });
        if (!active) {
            const due = await db.findOne({ bot: key, due: { $lte: new Date(now()) } }, { sort: { due: 1 } });
            if (!due) return;
            // A second worker cannot promote this batch twice or overwrite a running job.
            await connection.transaction(async session => {
                if (await db.findOne({ _id: key, done: false }, { session })) return;
                const batch = await db.findOneAndDelete({ _id: due._id, due: { $lte: new Date(now()) } },
                    { session, includeResultMetadata: false });
                if (batch) await jobs.start({ variantId: batch.variantId, added: batch.added }, session);
            });
        }
        await jobs.run();
    }
    return { enqueue, run, stop: jobs.stop };
}

module.exports = { attachSettings, menuLabel, createRestocks, snapshot };
