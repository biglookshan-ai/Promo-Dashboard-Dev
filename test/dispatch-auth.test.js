import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { dispatchAuth } from '../src/dispatch-auth.js';

test('dispatch sign-in is browser-bound, short-lived and limited to active Promo members', async t => {
  let now = 0, enabled = true;
  const person = {id:'staff', name:'Demo', roles:['admin'], status:'active'};
  const app = express().use(express.json()).use('/auth', dispatchAuth({
    enabled:()=>enabled, now:()=>now, authorize:(uri,state)=>uri+'?state='+state,
    read:()=>({larkTenant:'CGP',members:[person]}),
    identify: async code => ({openId:'staff',tenantKey:code}),
  }));
  app.get('/auth/lark/callback', (req,res)=>res.send('original'));
  const srv=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>srv.once('listening',resolve));
  t.after(()=>srv.close());
  const get=(url,cookie='')=>fetch('http://127.0.0.1:'+srv.address().port+'/auth/'+url,{redirect:'manual',headers:{cookie}});
  const post=(url,body={},token='')=>fetch('http://127.0.0.1:'+srv.address().port+'/auth/dispatch/'+url,
    {method:'POST',body:JSON.stringify(body),headers:{'Content-Type':'application/json',Authorization:'Bearer '+token}});
  const verifier=randomBytes(32).toString('base64url');
  const challenge=createHash('sha256').update(verifier).digest('base64url');
  async function begin() {
    const r=await get('dispatch/start?challenge='+challenge);
    assert.equal(r.status,303);
    const cb=new URL(r.headers.get('location'));
    assert.equal(cb.pathname,'/auth/lark/callback');
    return {url:'lark/callback'+cb.search+'&code=',cookie:r.headers.get('set-cookie').split(';')[0]};
  }
  assert.equal(await (await get('lark/callback?state=original')).text(),'original');
  assert.equal((await get('dispatch/start')).status,400);
  for(const [status,tenant] of [['active','other'],['pending','CGP'],['disabled','CGP']]){
    person.status=status;
    const f=await begin();
    assert.match((await get(f.url+tenant,f.cookie)).headers.get('location'),/error=denied/);
  }
  person.status='active';
  const f=await begin();
  const expire=/error=expired/;
  assert.match((await get(f.url+'CGP')).headers.get('location'),expire);
  const r=await get(f.url+'CGP',f.cookie);
  const code=new URL(r.headers.get('location')).searchParams.get('code');
  assert.ok(code);
  assert.match((await get(f.url+'CGP',f.cookie)).headers.get('location'),expire);
  assert.equal((await post('exchange',{code,verifier:challenge})).status,401);
  const {token}=await (await post('exchange',{code,verifier})).json();
  assert.equal((await post('exchange',{code,verifier})).status,401);
  assert.deepEqual(await (await post('member',{},token)).json(),{id:'staff',name:'Demo',admin:true});
  person.roles=[];
  assert.equal((await (await post('member',{},token)).json()).admin,false);
  person.status='disabled';
  assert.equal((await post('member',{},token)).status,403);
  person.status='active';
  assert.equal((await post('member',{},token)).status,401);
  async function signIn() {
    const g=await begin();
    const code=new URL((await get(g.url+'CGP',g.cookie)).headers.get('location')).searchParams.get('code');
    return (await (await post('exchange',{code,verifier})).json()).token;
  }
  const out=await signIn();
  assert.equal((await post('logout',{},out)).status,204);
  assert.equal((await post('member',{},out)).status,401);
  const old=await signIn();
  const pending=await begin();
  now+=43200000;
  assert.match((await get(pending.url+'CGP',pending.cookie)).headers.get('location'),expire);
  assert.equal((await post('member',{},old)).status,401);
  enabled=false;
  assert.equal((await get('dispatch/start?challenge='+challenge)).status,503);
  assert.equal(await (await get('lark/callback?state=regular')).text(),'original');
});
