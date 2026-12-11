import test from 'node:test';
import assert from 'node:assert/strict';
import { syncItem } from '../src/sync.js';

const gid = (n) => `gid://shopify/Product/${n}`;
const pin = () => ({ id:'pin',kind:'pin',name:'Blazar',state:'approved',collection:{id:'99'},products:[{id:gid(1),title:'valid'},{id:gid(2),title:'deleted listed'}],hidden:[{id:gid(3),title:'deleted hidden'}],shopifyId:'gid://shopify/Metaobject/7',syncedStatus:'ACTIVE',syncError:'old reference error' });
const fake = (nodes) => {
  const writes=[];
  return { writes, gql:async(ctx,q,v)=>{
    if(q.includes('nodes(ids: $ids)')) {if(nodes instanceof Error) throw nodes;return {nodes};}
    assert.ok(q.includes('metaobjectUpsert'));writes.push(v);
    return {metaobjectUpsert:{metaobject:{id:'gid://shopify/Metaobject/7',capabilities:{publishable:{status:'ACTIVE'}}},userErrors:[]}};
  }};
};
test('发布副本跳过明确不存在的排序/隐藏引用，保留本地名单并给出警告',async()=>{
  const it=pin(),original=JSON.stringify([it.products,it.hidden]),f=fake([{id:gid(1)},null,null]);
  await syncItem({}, {campaigns:[]},it,{gql:f.gql});
  assert.equal(f.writes.length,1);const fields=Object.fromEntries(f.writes[0].metaobject.fields.map(x=>[x.key,x.value]));
  assert.equal(fields.products,JSON.stringify([gid(1)]));assert.equal(fields.hidden_products,'');
  assert.equal(JSON.stringify([it.products,it.hidden]),original);assert.equal(it.syncError,null);assert.equal(it.missingProductRefs.length,2);assert.match(it.syncWarning,/deleted hidden/);
  it.hidden=[];it.products=[it.products[0]];const valid=fake([{id:gid(1)}]);await syncItem({}, {campaigns:[]},it,{gql:valid.gql});assert.equal(it.syncWarning,null);assert.deepEqual(it.missingProductRefs,[]);
});
test('读取失败、响应缺项或错误编号都不允许过滤引用后继续写入',async()=>{
  for(const nodes of [new Error('read failed'),[],[{id:gid(9)},null,null]]){
    const it=pin(),f=fake(nodes),before=JSON.stringify(it);
    await assert.rejects(syncItem({}, {campaigns:[]},it,{gql:f.gql}));assert.equal(f.writes.length,0);assert.equal(JSON.stringify(it),before);
  }
});
