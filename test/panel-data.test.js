'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const ejs=require('ejs');
const panel=require('../panel_data');

test('stock saves reject stale pages, duplicates, reserved items and concurrent sales',async()=>{
    let stock=['a','b'], reserved=['c'], race=false;
    const Product={
        findOne:()=>({lean:async()=>({variants:[{stock:[...stock]}]})}),
        updateOne:async(f,u)=>{
            if(race)stock.shift();
            const check=f.variants.$elemMatch;
            if(JSON.stringify(check.stock)!==JSON.stringify(stock)||reserved.some(x=>check.reserved_stock.$nin.includes(x)))return {matchedCount:0};
            stock=u.$set['variants.$.stock'];
            return {matchedCount:1};
        }
    };
    const save=(text,version=panel.version(stock))=>panel.saveStock(Product,'p','v',{stockVersion:version,current_stock:text});
    assert.equal(await save('a','old'),false);
    assert.equal(await save('a\na'),false);
    assert.equal(await save('a\nc'),false);
    assert.equal(await save('a\nb\nd'),true);
    race=true;
    assert.equal(await save('a\nb\nd\ne'),false);
    assert.deepEqual(stock,['b','d']);
});

test('render admin pages with bounded pagination and one escaped stock payload',async()=>{
    assert.equal(panel.pageOf('-1'),1);
    assert.equal(panel.pageOf('2'),2);
    const data={page:2,hasMore:true,users:[],products:[],locals:{},product:{id:'p',name:'Example',variants:[
        {price:2000,slug:'x',name:'Demo',stock:["unique-item's"],stockVersion:'hash'}]}};
    for(const file of ['products','users']){
        const html=await ejs.renderFile('views/'+file+'.ejs',data);
        assert.match(html,/page=3/);assert.match(html,/page=1/);
    }
    const html=await ejs.renderFile('views/manage-product.ejs',data);
    assert.equal(html.split('unique-item').length,2);
    assert.match(html,/name="stockVersion"/);
});
