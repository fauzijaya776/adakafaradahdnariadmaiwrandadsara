'use strict';

// Only acknowledge buttons that do not need a validation alert or a payment result.
const simple = /^(?:list_products_\d+|show_product_[^_]+_page_\d+|back_to_details_[^_]+_page_\d+|show_stock|show_history|history_page_\d+|back_to_start)$/;
function acknowledge(ctx) {
    if (!simple.test(ctx.callbackQuery?.data || '') || ctx.chat?.type !== 'private') return;
    const answer = ctx.answerCbQuery.bind(ctx);
    // A slow or expired callback must not stop a menu edit.
    answer().catch(() => {});
    ctx.answerCbQuery = async text => {
        if (text) await ctx.reply(text).catch(() => {});
    };
}

// Only suppress redundant profile writes after a successful private interaction.
// Never serve balances, stock, permissions or order data from this map.
function profileTracker(limit = 4096, now = Date.now) {
    const seen = new Map();
    return async (ctx, save) => {
        const id = String(ctx.from.id);
        const privateChat = ctx.chat?.type === 'private' && !!(ctx.message || ctx.callbackQuery);
        const navigation = simple.test(ctx.callbackQuery?.data || '') ||
            /^(?:refresh_stock|qty_mod:.*|qty_set:.*|buy_qty_.*)$/.test(ctx.callbackQuery?.data || '') ||
            /^(?:🛒 List Produk|📦 Cek Stok|🧾 Riwayat Transaksi|\/stock)$/.test(ctx.message?.text || '');
        const previous = seen.get(id);
        if (privateChat && navigation && previous && previous.until > now() &&
            previous.username === ctx.from.username) return;
        const user = await save();
        if (privateChat && user) {
            seen.delete(id);
            if (seen.size >= limit) seen.delete(seen.keys().next().value);
            seen.set(id, { username: ctx.from.username, until: now() + 30000 });
        }
        return user;
    };
}

module.exports = { acknowledge, profileTracker };
