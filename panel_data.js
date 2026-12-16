'use strict';
const { createHash } = require('node:crypto');
const pageSize = 50;
const variants = { $ifNull: ['$variants', []] };
const totalStock = { $sum: { $map: { input:variants, as:'v',
    in:{ $size:{ $ifNull:['$$v.stock', []] } } } } };

function pageOf(raw) {
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 && value <= 1000000 ? value : 1;
}
async function listProducts(Product, page) {
    return Product.aggregate([
        { $sort: { _id:1 } }, { $skip:(page - 1)*pageSize }, { $limit:pageSize + 1 },
        { $project:{ id:1, name:1, description:1, totalStock, variantCount:{ $size:variants } } },
    ]);
}
async function countStock(Product) {
    const [row] = await Product.aggregate([
        { $project:{ totalStock } }, { $group:{ _id:null, count:{ $sum:'$totalStock' } } },
    ]);
    return row?.count || 0;
}
function version(stock) {
    return createHash('sha256').update(JSON.stringify(stock)).digest('hex');
}

// Reject stale tabs instead of applying a stale form after a sale or reservation.
async function saveStock(Product, id, slug, body) {
    if (typeof body.current_stock !== 'string') return false;
    const product = await Product.findOne({ id, 'variants.slug':slug }, { 'variants.$':1 }).lean();
    const variant = product?.variants?.[0];
    if (!variant || version(variant.stock || []) !== body.stockVersion) return false;
    const next = body.current_stock.split(/\r?\n/).filter(line => line.trim());
    if (new Set(next).size !== next.length) return false;
    const result = await Product.updateOne({ id, variants:{ $elemMatch:{
        slug, stock:variant.stock || [], reserved_stock:{ $nin:next },
    } } }, { $set:{ 'variants.$.stock':next } });
    return result.matchedCount === 1;
}
module.exports = { pageOf, pageSize, listProducts, countStock, saveStock, version };
