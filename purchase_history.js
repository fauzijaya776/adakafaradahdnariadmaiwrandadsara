'use strict';

const pageSize = 10;

module.exports = function historyHandler(Order, Markup) {
    return async function showHistory(ctx) {
        const requested = Number(ctx.match?.[1] || 1);
        const page = Number.isSafeInteger(requested) && requested > 0 && requested < 100000000 ? requested : 1;
        if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => {});
        try {
            const [result] = await Order.aggregate([
                { $match: { 'customerInfo.telegramUserId': String(ctx.from.id), status: 'PAID' } },
                { $group: { _id: { product: '$productName', variant: '$variantName' },
                    quantity: { $sum: '$quantity' }, orders: { $sum: 1 } } },
                { $facet: {
                    totals: [{ $group: { _id: null, orders: { $sum: '$orders' }, groups: { $sum: 1 } } }],
                    items: [{ $sort: { '_id.product': 1, '_id.variant': 1 } }, { $skip: (page - 1) * pageSize }, { $limit: pageSize }],
                } },
            ]);
            const total = result?.totals[0];
            if (!total) return await ctx.reply('Anda belum memiliki riwayat transaksi yang berhasil.');
            const pages = Math.ceil(total.groups / pageSize);
            const lines = [`📋 RIWAYAT PEMBELIAN ANDA\nTotal transaksi berhasil: ${total.orders}`];
            const buttons = [];
            if (page > pages) {
                lines.push('Halaman ini sudah kosong.');
                buttons.push(Markup.button.callback('Kembali ke awal', 'history_page_1'));
            } else {
                lines.push(`Halaman ${page}/${pages}`);
                for (const [index, item] of result.items.entries()) {
                    const name = Array.from([item._id.product, item._id.variant].filter(Boolean).join(' ')).slice(0, 150).join('');
                    lines.push(`${(page - 1) * pageSize + index + 1}. ${name} × ${item.quantity}`);
                }
                if (page > 1) buttons.push(Markup.button.callback('⬅️ Sebelumnya', `history_page_${page - 1}`));
                if (page < pages) buttons.push(Markup.button.callback('Berikutnya ➡️', `history_page_${page + 1}`));
            }
            const options = Markup.inlineKeyboard(buttons.length ? [buttons] : []);
            const message = lines.join('\n');
            if (ctx.callbackQuery?.data?.startsWith('history_page_')) {
                try { return await ctx.editMessageText(message, options); }
                catch (error) {
                    if (/message is not modified/i.test(error.description || error.message || '')) return;
                }
            }
            return await ctx.reply(message, options);
        } catch (error) {
            console.error('[Riwayat]', error.message);
            return ctx.reply('❌ Gagal mengambil riwayat transaksi.');
        }
    };
};
