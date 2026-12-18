'use strict';

// One Telegram payment message can create at most one invoice, regardless
// of gateway, update_id, callback_query.id or the number of running instances.
function checkoutKey(ctx) {
    const msg = ctx.callbackQuery?.message;
    if (msg?.chat?.type !== 'private' || msg.chat.id !== ctx.from?.id ||
        !Number.isSafeInteger(msg.message_id) || msg.message_id < 1) return null;
    return [ctx.botInfo.id, msg.chat.id, msg.message_id].join(':');
}

function assertSelection(variant, items, quantity) {
    if (!Number.isSafeInteger(quantity) || quantity < 1 || items.length !== quantity ||
        new Set(items).size !== quantity) throw Error('Stok duplikat/tidak konsisten. Hubungi admin.');
    const selected = new Set(items);
    if (items.some(x => typeof x !== 'string' || !x.trim()) ||
        variant.stock.some(x => selected.has(x)) || variant.reserved_stock.some(x => selected.has(x))) {
        throw Error('Stok duplikat/tidak konsisten. Hubungi admin.');
    }
}

// Called inside the same MongoDB transaction as the order insert. Match the
// exact variant and available items again, even if a web checkout raced us.
async function reserve(Product, product, variant, items, quantity, session) {
    if (!session?.inTransaction()) throw Error('Reservasi memerlukan transaksi aktif.');
    assertSelection(variant, items, quantity);
    if (product.variants.filter(v => v.slug === variant.slug).length !== 1)
        throw Error('Varian tidak unik. Hubungi admin.');
    const result = await Product.updateOne({
        _id: product._id,
        variants: { $elemMatch: { slug: variant.slug, stock: { $all: items }, reserved_stock: { $nin: items } } },
    }, {
        $pull: { 'variants.$.stock': { $in: items } },
        $push: { 'variants.$.reserved_stock': { $each: items } },
        $inc: { __v: 1 },
    }, { session });
    if (result.modifiedCount !== 1) throw Error('Maaf, stok tidak mencukupi.');
}

module.exports = { checkoutKey, reserve, assertSelection };
