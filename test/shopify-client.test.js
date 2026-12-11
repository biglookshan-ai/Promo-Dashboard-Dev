import test from 'node:test';
import assert from 'node:assert/strict';
import { createGraphqlClient } from '../src/shopify.js';

const ctx = { shop: 'test.myshopify.com', token: 'private-test-token' };
const QUERY = 'query { shop { id } }';
const MUTATION = '# query is not the operation\nmutation { exampleUpdate { id } }';
const response = (data = { shop: { id: '1' } }, status = 200) => ({ ok: status < 400, status, json: async () => ({ data }) });
const disconnected = () => new TypeError('fetch failed', { cause: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }) });

test('Cloudflare DNS1001的409可重试读取，普通409及写入不重发，错误文案不随ray变化', async()=>{
  const cf=(ray)=>({ok:false,status:409,headers:{get:()=>ray},json:async()=>({error_code:1001,title:'Error 1001: DNS resolution error',instance:ray})});
  let calls=0;const read=createGraphqlClient({wait:async()=>{},fetchImpl:async()=>++calls<3?cf('ray'+calls):response()});
  assert.deepEqual(await read(ctx,QUERY),{shop:{id:'1'}});assert.equal(calls,3);
  const messages=[];
  for(const ray of ['ray-a','ray-b']){
    let writes=0;const client=createGraphqlClient({fetchImpl:async()=>{writes++;return cf(ray)}});
    await assert.rejects(client(ctx,MUTATION),e=>{assert.equal(e.code,'CF_DNS_RESOLUTION');messages.push(e.message);return true});assert.equal(writes,1);
  }
  assert.equal(messages[0],messages[1]);let ordinary=0;
  const conflict=createGraphqlClient({fetchImpl:async()=>{ordinary++;return{ok:false,status:409,json:async()=>({error:'Conflict'})}}});
  await assert.rejects(conflict(ctx,QUERY),/HTTP 409/);assert.equal(ordinary,1);
});

test('读取断线后有限重试，成功返回，保留认证/接口版本并设置超时', async () => {
  const calls = []; const delays = [];
  const gql = createGraphqlClient({ wait: async (ms) => delays.push(ms), fetchImpl: async (url, options) => {
    calls.push({ url, options }); if (calls.length < 3) throw disconnected(); return response();
  } });
  assert.deepEqual(await gql(ctx, QUERY, {}, { version: '2026-07' }), { shop: { id: '1' } });
  assert.equal(calls.length, 3); assert.deepEqual(delays, [250, 500]);
  assert.match(calls[0].url, /2026-07\/graphql.json$/); assert.equal(calls[0].options.headers['X-Shopify-Access-Token'], ctx.token);
  assert.ok(calls[0].options.signal instanceof AbortSignal);
});

test('写入断线只提交一次，错误保留底层代码，不泄露凭证', async () => {
  let calls = 0; const source = disconnected();
  const gql = createGraphqlClient({ wait: async () => assert.fail('写入不应重试'), fetchImpl: async () => { calls++; throw source; } });
  await assert.rejects(gql(ctx, MUTATION), (err) => {
    assert.match(err.message, /ECONNRESET/); assert.match(err.message, /下一轮核对/);
    assert.equal(err.cause, source); assert.equal(err.message.includes(ctx.token), false); return true;
  });
  assert.equal(calls, 1);
});

test('读取超时最多三次便失败，不让定时任务永久挂起', async () => {
  let calls = 0;
  const gql = createGraphqlClient({ timeoutMs: 5, wait: async () => {}, fetchImpl: async (url, options) => {
    calls++; await new Promise((resolve) => setTimeout(resolve, 15)); options.signal.throwIfAborted();
  } });
  await assert.rejects(gql(ctx, QUERY), /TimeoutError/); assert.equal(calls, 3);
});

test('网关503只重试读取，写入即使响应丢失也不重发', async () => {
  for (const [query, expected] of [[QUERY, 3], [MUTATION, 1]]) {
    let calls = 0;
    const gql = createGraphqlClient({ wait: async () => {}, fetchImpl: async () => { calls++; return response({}, 503); } });
    await assert.rejects(gql(ctx, query), /GraphQL HTTP 503/); assert.equal(calls, expected);
  }
});

test('业务/权限错误不靠重复请求处理，缺失data不能当成功', async () => {
  for (const body of [{ errors: [{ message: 'Access denied' }] }, {}]) {
    let calls = 0;
    const gql = createGraphqlClient({ fetchImpl: async () => { calls++; return { ok: true, json: async () => body }; } });
    await assert.rejects(gql(ctx, QUERY), /Access denied|缺少数据/); assert.equal(calls, 1);
  }
});

test('接收响应体时断线会重试读取，写入不重发，JSON损坏不能静默返回空结果', async () => {
  for (const [query, expected] of [[QUERY, 3], [MUTATION, 1]]) {
    let calls = 0;
    const gql = createGraphqlClient({ wait: async () => {}, fetchImpl: async () => { calls++; return { ok: true, json: async () => { throw new SyntaxError('partial JSON'); } }; } });
    await assert.rejects(gql(ctx, query), /响应格式错误/); assert.equal(calls, expected);
  }
});
