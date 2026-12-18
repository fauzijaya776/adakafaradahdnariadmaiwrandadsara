'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { Product, Order } = require('../db');
const { checkoutKey, reserve, assertSelection } = require('../checkout_guard');
const { acknowledge, profileTracker } = require('../navigation');
const source = fs.readFileSync(require.resolve('../all'), 'utf8');

test('same invoice button has one indexed key across callbacks and gateways', () => {
    const ctx = { botInfo:{id:10}, from:{id:12}, callbackQuery:{id:'one', data:'first',
        message:{message_id:101,chat:{type:'private',id:12}}} };
    const first = checkoutKey(ctx);
    assert.equal(first, '10:12:101');
    ctx.callbackQuery.id = 'two'; ctx.callbackQuery.data = 'other';
    assert.equal(checkoutKey(ctx),first);
    ctx.callbackQuery.message.message_id++;
    assert.notEqual(checkoutKey(ctx),first);
    ctx.from.id++;
    assert.equal(checkoutKey(ctx),null);
    const unique = field => Order.schema.indexes().find(([keys,opts])=>keys[field] && opts.unique)?.[1];
    assert.ok(unique('telegramCheckoutKey'));
    if (Order.schema.path('pendingTelegramBuyer')) {
        assert.equal(unique('pendingTelegramBuyer').partialFilterExpression.status,'PENDING');
    } else assert.ok(unique('activeBuyerKey'));
    const start = source.indexOf('await checkout.reserve(');
    const save = source.indexOf('telegramCheckoutKey',start);
    assert.ok(start > 0 && save > start && source.indexOf('await session.commitTransaction()',start) > save);
});

test('web and Telegram race for last unit in both orders using the Mongoose-cast filter', async t => {
    class Session { inTransaction() { return true; } }
    const session = new Session();
    const product = new Product({id:'p',variants:[{slug:'v',stock:['only']}]});
    const variant = product.variants[0];
    const items = variant.stock.splice(0,1);
    let stock, held;
    function apply(condition) {
        if (!condition.stock.$all.every(x=>stock.includes(x)) ||
            condition.reserved_stock.$nin.some(x=>held.includes(x))) return false;
        held.push(...stock.splice(0,1));
        return true;
    }
    t.mock.method(Product.collection,'updateOne',async (filter,update,opts)=>{
        assert.equal(opts.session,session);
        assert.equal(filter.variants.$elemMatch.slug,'v');
        assert.deepEqual(update.$pull['variants.$.stock'].$in,['only']);
        assert.deepEqual(update.$push['variants.$.reserved_stock'].$each,['only']);
        assert.equal(update.$inc.__v,1);
        return {modifiedCount:Number(apply(filter.variants.$elemMatch))};
    });
    for (const webFirst of [true,false]) {
        stock=['only']; held=[];
        const web = () => apply({stock:{$all:['only']},reserved_stock:{$nin:['only']}});
        if (webFirst) assert.ok(web());
        const bot = reserve(Product,product,variant,items,1,session);
        if (webFirst) await assert.rejects(bot,/stok tidak mencukupi/);
        else { await bot; assert.equal(web(),false); }
        assert.deepEqual(stock,[]); assert.deepEqual(held,['only']);
    }
    await assert.rejects(reserve(Product,product,variant,items,1,null),/transaksi aktif/);
});

test('duplicate, corrupt and already reserved credentials fail closed', () => {
    for (const [stock,reserved_stock,items] of [
        [['a'],[],['a']], [[],['a'],['a']], [[],[],['a','a']], [[],[],[' ']], [[],[],[]],
    ]) assert.throws(()=>assertSelection({stock,reserved_stock},items,items.length));
});

test('navigation acknowledgement does not wait for Telegram and never consumes payment alerts', async () => {
    let answers=0;
    const ctx={chat:{type:'private'},callbackQuery:{data:'show_product_p_page_1'},
        answerCbQuery:()=>{answers++;return new Promise(()=>{});}};
    acknowledge(ctx);
    assert.equal(answers,1);
    await ctx.answerCbQuery();
    assert.equal(answers,1);
    for(const data of ['tokopay_p_v_1','autogopay_p_v_1','cancel_payment_a','qty_mod:p:v:1:1:1']) {
        acknowledge({...ctx,callbackQuery:{data},answerCbQuery:()=>assert.fail(data)});
    }
});

test('profile deduplication requires a successful write and never caches an order or balance',async()=>{
    let time=0, writes=0;
    const track=profileTracker(2,()=>time);
    const ctx={chat:{type:'private'},from:{id:1},message:{text:'📦 Cek Stok'}};
    const save=async()=>{writes++;return {balance:writes};};
    await track(ctx,async()=>null);
    await track(ctx,save);
    assert.equal(await track(ctx,save),undefined);
    ctx.from.username='new';await track(ctx,save);
    time+=31000;await track(ctx,save);
    ctx.message.text='/start';await track(ctx,save);
    assert.equal(writes,4);
});

test('quantity change reads once, answers once and edits text or photo with fresh stock',async()=>{
    let action,reads=0;
    const code = source.slice(source.indexOf('bot.action(/^qty_mod:'),source.indexOf('// ==== PILIH JUMLAH'));
    vm.runInNewContext(code,{
        bot:{action:(_,fn)=>{action=fn;}},
        findProductAndVariant:async()=>{reads++;return {variant:{stockCount:2}};},
        generateQuantityMessageAndKeyboard:async(p,v,q,page,selection)=>{
            assert.equal(selection.variant.stockCount,2);
            return {message:String(q),keyboard:{}};
        },
    });
    for(const photo of [false,true]){
        const answers=[], edits=[];
        await action({match:['','p','v','5','1','1'],callbackQuery:{message:{photo}},
            answerCbQuery:async x=>answers.push(x),editMessageText:async x=>edits.push('text'+x),
            editMessageCaption:async x=>edits.push('photo'+x)});
        assert.equal(answers.length,1);assert.deepEqual(edits,[photo?'photo2':'text2']);
    }
    assert.equal(reads,2);
});

test('legacy payment callbacks roll back an inventory mismatch and retry only once', async()=>{
    let state={pending:true,held:false,spent:0};
    const context={
        mongoose:{connection:{transaction:async fn=>{
            const copy={...state};const result=await fn(copy);state=copy;return result;
        }}},
        Order:{findOneAndUpdate:async(filter,update,{session})=>{
            assert.equal(filter.status,'PENDING');
            if (!session.pending) return null;
            session.pending=false;
            return {quantity:1,reservedItems:['x'],customerInfo:{telegramUserId:'1'},amount:10};
        }},
        Product:{updateOne:async(filter,update,{session})=>{
            if (!session.held) return {modifiedCount:0};
            session.held=false;return {modifiedCount:1};
        }},
        User:{updateOne:async(filter,update,{session})=>{session.spent+=update.$inc.totalSpent;}},
    };
    vm.runInNewContext(source.slice(source.indexOf('async function settleLegacy('),
        source.indexOf('async function fulfillQrinPaidOrder(')),context);
    await assert.rejects(context.settleLegacy('id','pakasir'),/Reservasi/);
    assert.equal(state.pending,true);
    state.held=true;
    await context.settleLegacy('id','pakasir');
    assert.equal(await context.settleLegacy('id','pakasir'),null);
    assert.deepEqual(state,{pending:false,held:false,spent:10});
});

test('late legacy retry after accounting failure takes one fresh unit, never a web hold',async()=>{
    let state={status:'EXPIRED',items:['web'],stock:['fresh'],spent:0};
    const context={
        checkout:require('../checkout_guard'),
        mongoose:{connection:{transaction:async work=>{
            const copy=structuredClone(state);const result=await work(copy);state=copy;return result;
        }}},
        Order:{findOneAndUpdate:async(filter,update,{session})=>{
            if (!filter.status.$in.includes(session.status)) return null;
            session.status=update.$set.status;
            session.items=update.$set.reservedItems;
            return {quantity:1,variantSlug:'v',customerInfo:{telegramUserId:'1'},amount:10,
                async save(){session.items=this.reservedItems;}};
        }},
        Product:{findOne:()=>({session:async s=>({
            variants:[{slug:'v',stock:s.stock.slice(),reserved_stock:['web']}],
            async save(){s.stock=this.variants[0].stock;},
        })})},
        User:{updateOne:async()=>{throw Error('offline');}},
    };
    vm.runInNewContext(source.slice(source.indexOf('async function settleLatePakasir('),
        source.indexOf('async function fulfillLatePakasirOrder(')),context);
    await assert.rejects(context.settleLatePakasir('id'),/offline/);
    assert.deepEqual(state.stock,['fresh']);
    context.User.updateOne=async(f,u,{session})=>{session.spent+=u.$inc.totalSpent;};
    await context.settleLatePakasir('id');
    assert.equal(await context.settleLatePakasir('id'),null);
    assert.deepEqual(state,{status:'PAID',items:['fresh'],stock:[],spent:10});
});
