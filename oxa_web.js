'use strict';
// Read-only view of FZI web orders. No merchant key, stock writes or payment links.
const crypto = require('node:crypto');
const scope = { gateway: 'oxapay', orderId: { $regex: '^W-[A-Z0-9]{10}$' } };
const fields = { _id: 0, orderId: 1, status: 1, oxaState: 1, 'oxa.usdt': 1, 'oxa.network': 1, createdAt: 1 };
const labels = {
  PAID: 'Lunas', NEEDS_ACTION: 'Perlu bantuan admin', FAILED: 'Gagal', EXPIRED: 'Kedaluwarsa',
  CANCELLED: 'Dibatalkan', REFUNDING: 'Pengembalian dana diproses', REFUNDED: 'Dana dikembalikan',
};
function status(o) {
  if (o.status !== 'PENDING') return labels[o.status] || 'Sedang diperiksa';
  return ({ paying: 'Menunggu konfirmasi', review: 'Sedang diperiksa', underpaid: 'Kurang bayar, hubungi admin',
    paid: 'Pembayaran diterima, pesanan diproses' })[o.oxaState] || 'Menunggu pembayaran';
}
const line = o => o.orderId + ' · ' + (o.oxa?.usdt ?? '—') + ' USDT · ' + status(o);
const button = (text, callback_data) => ({ text, callback_data });
const privateChat = ctx => ctx.chat?.type === 'private' && ctx.from?.id === ctx.chat.id;

module.exports = function attach(bot, db, owners) {
  const orders = () => db.collection('web_orders');
  async function admin(ctx, review, id) {
    if (!privateChat(ctx) || !owners().includes(String(ctx.from.id))) return;
    try {
      const filter = { ...scope };
      if (id) {
        if (!/^W-[A-Z0-9]{10}$/.test(id)) return ctx.reply('Gunakan /oxapay W-XXXXXXXXXX');
        filter.orderId = id;
      }
      if (review) {
        filter.$or = [{ oxaReview: true }, { status: 'NEEDS_ACTION' }];
        filter.handledAt = { $exists: false };
      }
      const rows = await orders().find(filter, { projection: fields, maxTimeMS: 2500 })
        .sort({ createdAt: -1 }).limit(10).toArray();
      const title = review ? 'Perlu ditinjau' : id ? 'Detail pesanan' : '10 pesanan terbaru';
      const text = ['OxaPay · Web FZI', title, '', ...rows.map(line),
        rows.length ? '' : 'Tidak ada pesanan.', 'Cari dengan /oxapay W-XXXXXXXXXX'].join('\n');
      return ctx.reply(text, { reply_markup: { inline_keyboard: [
        [button('Terbaru', 'oxa_recent'), button('Perlu ditinjau', 'oxa_review')],
        [button('Panel admin', 'admin_menu')],
      ] } });
    } catch { return ctx.reply('Data OxaPay belum tersedia. Coba lagi nanti.'); }
  }
  async function buyer(ctx, token) {
    if (!privateChat(ctx)) return;
    const invalid = () => ctx.reply('Link pelacakan tidak berlaku. Buka lagi dari riwayat pesanan web FZI.');
    const match = /^oxa_([A-Z0-9]{10})_([0-9a-f]{32})$/.exec(token);
    if (!match) return invalid();
    try {
      const orderId = 'W-' + match[1];
      const o = await orders().findOne({ gateway: 'oxapay', orderId }, {
        projection: { ...fields, keyHash: 1 }, maxTimeMS: 2500,
      });
      if (!o?.keyHash) return invalid();
      const expected = crypto.createHash('sha256').update('oxa-status|' + orderId + '|' + o.keyHash).digest().subarray(0, 16);
      if (!crypto.timingSafeEqual(expected, Buffer.from(match[2], 'hex'))) return invalid();
      return ctx.reply('Status pesanan web FZI\n' + line(o) + '\n\nSimpan link pesanan asli. Jangan bagikan kunci pesanan.', {
        protect_content: true,
        reply_markup: { inline_keyboard: [[button('Perbarui status', token)], [button('Menu utama', 'back_to_start')]] },
      });
    } catch { return ctx.reply('Status belum tersedia. Coba lagi nanti.'); }
  }
  bot.command('oxapay', ctx => admin(ctx, false, ctx.message.text.trim().split(/\s+/)[1]?.toUpperCase()));
  bot.action('oxa_recent', ctx => admin(ctx, false));
  bot.action('oxa_review', ctx => admin(ctx, true));
  bot.action(/^oxa_[A-Z0-9]{10}_[0-9a-f]{32}$/, ctx => buyer(ctx, ctx.callbackQuery.data));
  bot.command('start', (ctx, next) => {
    const token = ctx.message.text.trim().split(/\s+/)[1];
    return token?.startsWith('oxa_') ? buyer(ctx, token) : next();
  });
};
