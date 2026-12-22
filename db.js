const mongoose = require('mongoose');
require('dotenv').config();

const connectDB = async () => {
    // Let the bot retry temporary outages; CLI callers still receive a rejected promise.
    await mongoose.connect(process.env.MONGO_URI, {
        serverSelectionTimeoutMS: 15000,
        connectTimeoutMS: 10000,
    });
    console.log('MongoDB Connected...');
};

// Skema untuk Variant dalam Produk
const VariantSchema = new mongoose.Schema({
    name: String,
    slug: { type: String },
    price: Number,
    stock: [String],
    reserved_stock: [String],
    snk: { type: String, default: '-' },
    bulk_pricing: {
        min_quantity: Number,
        price_per_item: Number,
    }
});

// Skema untuk Produk
const ProductSchema = new mongoose.Schema({
    id: { type: String, unique: true, required: true },
    name: String,
    description: String,
    variants: [VariantSchema]
});

// Skema untuk Pengguna
const UserSchema = new mongoose.Schema({
    id: { type: String, unique: true, required: true },
    username: String,
    // Kapan owner menandai user ini "sudah dihubungi" soal pindah bot (menu Pembeli DO).
    movedNotifiedAt: Date,
    broadcastInactive: Boolean,
    restockMuteUntil: Date,
    balance: { type: Number, default: 0 },
    totalSpent: { type: Number, default: 0 }
});

// Skema untuk Pesanan
const OrderSchema = new mongoose.Schema({
    telegramCheckoutKey: String,
    orderId: { type: String, unique: true, required: true },
    // Dipakai TTL index di bawah: order yang TIDAK jadi dibayar otomatis
    // dihapus MongoDB setelah tanggal ini. Order PAID -> field ini di-unset,
    // sehingga tidak pernah kedaluwarsa (dokumen tanpa field ini diabaikan TTL).
    expiresAt: { type: Date },
    internalRefId: String,
    depositId: String,
    // Pakasir API v2: txn_id transaksi. Dipakai untuk cek status & rekonsiliasi.
    pakasirTxnId: String,
    autogopayTxnId: String,
    autogopayExpiresAt: Date,
    autogopayQrString: String,
    invoiceRedisplayAt: Date,
    autogopayCheckedAt: Date,
    activeBuyerKey: String,
    reservationAudit: [String],
    inventoryState: { type: String, enum: ['HELD', 'RELEASED', 'SOLD', 'REVIEW'] },
    paymentReviewReason: String,
    reminderAt: Date,
    paymentReviewAt: Date,
    providerTerminalAt: Date,
    deliveryState: { type: String, enum: ['READY', 'SENDING', 'RETRY', 'DELIVERED', 'REVIEW'] },
    deliveryStartedAt: Date,
    deliveryRetryAt: Date,
    deliveryAttempts: { type: Number, default: 0 },
    deliveryReviewReason: String,
    deliveryMessageId: Number,
    reviewNotifiedAt: Date,
    amount: Number,
    // Rincian bayar (dipakai struk testimoni): biaya QRIS & total yang dibayar customer.
    fee: Number,
    totalPaid: Number,
    // Pemantauan Pakasir (pembayaran telat / setelah restart) — lihat sweepPakasirOrders().
    pakasirCheckedAt: Date,   // terakhir dicek ke Pakasir oleh sweeper
    pakasirFinal: Boolean,    // Pakasir sudah bilang canceled/expired -> tidak dicek lagi
    latePaid: Boolean,        // dibayar SETELAH invoice kedaluwarsa/dibatalkan (tetap dikirim)
    qrMsgId: Number,          // id pesan QRIS di chat pembeli (dihapus setelah lunas/kedaluwarsa)
    gmailResultMsgId: Number, // id pesan "Pengecekan Otomatis Selesai" di chat pembeli
    gmailUnverified: Number,  // jumlah akun Gmail yang terkirim tanpa lolos cek live
    // Antrean testimoni channel (tahan restart & coba ulang otomatis). Lihat testimoni.js.
    testiQueuedAt: Date,    // kapan masuk antrean (akun pertama kali terkirim)
    testiPostedAt: Date,    // kapan berhasil diposting ke channel
    testiAttempts: Number,  // jumlah percobaan posting
    testiLockUntil: Date,   // kunci anti-dobel saat sedang dikirim
    testiMethod: String,    // label metode bayar untuk struk
    testiLastError: String, // alasan gagal terakhir
    status: { type: String, enum: ['PENDING', 'PAID', 'CANCELLED', 'EXPIRED', 'FAILED'], default: 'PENDING' },
    // Penanda apakah akun sudah BENAR-BENAR terkirim ke customer.
    // status PAID = uang masuk; delivered = akun sampai ke pembeli.
    // Dipakai untuk mendeteksi "sudah bayar tapi akun belum terkirim".
    delivered: { type: Boolean, default: false },
    deliveredAt: Date,
    createdAt: { type: Date, default: Date.now },
    paidAt: Date,
    cancelledAt: Date,
    productId: String,
    variantSlug: String,
    productName: String,
    variantName: String,
    quantity: Number,
    reservedItems: [String],
    customerInfo: {
        telegramUserId: String,
        first_name: String,
    },
    paymentGateway: String,
    paymentDetails: Object
});

const SettingsSchema = new mongoose.Schema({
    // Dibuat unik agar hanya ada satu dokumen pengaturan
    identifier: { type: String, default: 'global-settings', unique: true }, 
    quickStockRoutes: { type: mongoose.Schema.Types.Mixed, default: {} },
    quickStockRevision: { type: Number, default: 0 },
    autogopayActiveOrder: String,
    autogopayNextGenerateAt: Date,
    autogopayCircuitOpen: { type: Boolean, default: false },
    autogopayHour: Number,
    autogopayHourCount: Number,
    autogopayDay: Number,
    autogopayDayCount: Number,
    linkqu_enabled: { type: Boolean, default: true },
    dana_enabled: { type: Boolean, default: true },
    tokopay_enabled: { type: Boolean, default: true },
    // Testimoni channel dikirim tanpa bunyi (default ON). Diubah lewat Admin Panel Telegram.
    testi_silent: { type: Boolean, default: true },
    // Cek Gmail live (QuickEmailVerification) sebelum QRIS dibuat. Diubah lewat Admin Panel Telegram.
    gmailcheck_enabled: { type: Boolean, default: true },
    // Template pesan "bot pindah" (menu Pembeli DO). Kosong = pakai template bawaan.
    move_template: String,
    // Kapan webhook Pakasir terakhir diterima / ditolak (X-Secret salah). Untuk diagnosa Dana Alim.
    pakasir_webhook_ok_at: Date,
    pakasir_webhook_rejected_at: Date,
});

// =============================================================
// INDEX & HEMAT STORAGE (MongoDB Atlas M0 = 512MB)
// Kuota M0 dihitung dari dataSize + indexSize, jadi menghapus dokumen
// benar-benar menurunkan pemakaian kuota.
// =============================================================

// TTL index: MongoDB menghapus dokumen otomatis saat `expiresAt` terlewat.
// expireAfterSeconds: 0 = kedaluwarsa tepat pada jam yang tersimpan di field.
// Dokumen yang TIDAK punya field `expiresAt` (semua order PAID) tidak pernah
// disentuh TTL monitor.
OrderSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'ttl_expiresAt' });

// Dipakai fitur 'Riwayat Transaksi' (sebelumnya collection scan tiap ditekan).
OrderSchema.index({ telegramCheckoutKey: 1 }, { unique: true,
    partialFilterExpression: { telegramCheckoutKey: { $type: 'string' } } });
OrderSchema.index({ 'customerInfo.telegramUserId': 1, status: 1 });
OrderSchema.index({ activeBuyerKey: 1 }, { unique: true,
    partialFilterExpression: { activeBuyerKey: { $type: 'string' } } });
OrderSchema.index({ autogopayTxnId: 1 }, { unique: true,
    partialFilterExpression: { autogopayTxnId: { $type: 'string' } } });
// Dipakai sweeper Pakasir (cek ulang order 24 jam terakhir).
OrderSchema.index({ paymentGateway: 1, status: 1, createdAt: -1 });

// Dipakai penyapu antrean testimoni (hanya order yang pernah masuk antrean).
OrderSchema.index({ testiQueuedAt: 1 }, { sparse: true });

// Catatan dana order tokotelealim (prefix ALIM-) yang masuk ke akun Pakasir
// bersama. Hanya CATATAN: dipakai untuk tahu berapa yang harus dibayarkan ke
// pemilik tokotelealim saat pencairan. settled=true artinya sudah di-reset
// (sudah dibayarkan) — datanya tetap disimpan sebagai riwayat.
const AlimSaleSchema = new mongoose.Schema({
    orderId: { type: String, unique: true, required: true }, // kunci anti-dobel (webhook bisa dikirim ulang)
    txnId: String,
    amount: { type: Number, default: 0 },   // nominal dasar order (bagian tokotelealim)
    completedAt: Date,
    createdAt: { type: Date, default: Date.now },
    settled: { type: Boolean, default: false },
    settledAt: Date,
    settleBatch: String,                    // penanda satu kali reset (lihat alimcair.js settle)
    via: String,                            // 'webhook' (notifikasi Pakasir) | 'sync' (dari database Alim, lihat alimsync.js)
});
AlimSaleSchema.index({ settled: 1, createdAt: -1 });
AlimSaleSchema.index({ settleBatch: 1 }, { sparse: true });

// Cache hasil cek Gmail (QuickEmailVerification) per alamat email, supaya akun
// yang baru dicek tidak memakan kuota lagi (mis. pembeli batal lalu dibeli orang lain).
// Dihapus otomatis oleh MongoDB setelah expireAt (hemat storage).
const GmailCheckSchema = new mongoose.Schema({
    email: { type: String, unique: true, required: true }, // huruf kecil
    status: { type: String, enum: ['live', 'dead'] },
    reason: String,
    checkedAt: Date,
    expireAt: Date,
});
GmailCheckSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

// "Stok mati": akun Gmail yang terdeteksi mati/di-disable dan dikeluarkan otomatis
// dari stok. Disimpan (tidak dihapus) supaya owner bisa cek/klaim garansi ke supplier.
const GmailDeadSchema = new mongoose.Schema({
    item: String,          // baris stok lengkap (email|password|...)
    email: String,
    reason: String,
    productId: String,
    variantSlug: String,
    productName: String,
    variantName: String,
    removedAt: { type: Date, default: Date.now },
    handled: { type: Boolean, default: false }, // true = sudah diurus owner
});
GmailDeadSchema.index({ handled: 1, removedAt: -1 });

const Settings = mongoose.model('Settings', SettingsSchema);
const GmailCheck = mongoose.model('GmailCheck', GmailCheckSchema);
const GmailDead = mongoose.model('GmailDead', GmailDeadSchema);
const AlimSale = mongoose.model('AlimSale', AlimSaleSchema);
const Product = mongoose.model('Product', ProductSchema);
const User = mongoose.model('User', UserSchema);
const Order = mongoose.model('Order', OrderSchema);

// Buang payload mentah gateway (bisa berisi QR base64 / objek besar) dan
// simpan hanya field scalar yang berguna untuk audit. Ini penghemat terbesar
// pada dokumen Order.
function slimPaymentDetails(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    const KEEP = [
        'status', 'status_trx', 'rc', 'response_code',
        'reference', 'reff_id', 'partnerreff', 'trx_id', 'transaction_id',
        'order_id', 'merchant_ref', 'amount', 'total_bayar', 'nominal',
        'payment_channel', 'channel', 'paid_at', 'payment_time',
        'settlement_time', 'fee'
    ];
    const slim = {};
    for (const key of KEEP) {
        const value = raw[key];
        if (value === undefined || value === null) continue;
        if (typeof value === 'object') continue; // buang objek/array besar
        slim[key] = (typeof value === 'string' && value.length > 120)
            ? value.slice(0, 120)
            : value;
    }
    return Object.keys(slim).length > 0 ? slim : undefined;
}

module.exports = {
    connectDB,
    Product,
    User,
    Order,
    Settings,
    AlimSale,
    GmailCheck,
    GmailDead,
    slimPaymentDetails
};
