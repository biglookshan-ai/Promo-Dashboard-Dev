import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 用临时目录当数据卷,测试不碰真实数据
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-sched-'));
process.env.SCHEDULER_DISABLED = '1';
const store = await import('../src/schedule-store.js');
const { runOnce, dropPinPromo } = await import('../src/scheduler.js');

const SHOP = 'test-shop.myshopify.com';
const H = 3600_000, T = Date.UTC(2026, 9, 1, 12);
function seed(items) {
  store.update(SHOP, (s) => { Object.assign(s, { banners: [], topbar: [], tbstyles: [], campaigns: [], log: [], notified: {} }, items); });
}
const fakeShopify = () => {
  const calls = [];
  return { calls, setStatus: async (ctx, id, status) => { calls.push({ id, status }); return status; } };
};

test('已是ACTIVE但有发布错误的排序清单重新写完整内容，失败不被切状态掩盖',async()=>{
  const item={id:'retry-pin',kind:'pin',state:'approved',name:'Blazar',products:[{id:'1'}],hidden:[],collection:{id:'99'},shopifyId:'gid://shopify/Metaobject/7',syncedStatus:'ACTIVE',syncError:'missing resource'};
  const empty=async()=>({applied:[],restored:[],holds:[],failures:[],skipped:[],sortOn:[],sortOff:[]});let writes=0;
  seed({pins:[item],callouts:[],colState:{},sortFlags:{}});
  const gql=async(ctx,q,v)=>{
    if(q.includes('nodes(ids: $ids)'))return{nodes:v.ids.map(id=>({id}))};
    assert.ok(q.includes('metaobjectUpsert'));writes++;return{metaobjectUpsert:{metaobject:{id:item.shopifyId,capabilities:{publishable:{status:'ACTIVE'}}},userErrors:[]}};
  };
  await runOnce(SHOP,{token:'x',now:T,themeBanners:null,collections:empty,gql,setStatus:async()=>assert.fail('不应仅切换状态')});
  assert.equal(writes,1);assert.equal(store.load(SHOP).pins[0].syncError,null);
  seed({pins:[{...item,syncedStatus:'DRAFT'}],callouts:[],colState:{},sortFlags:{}});
  await runOnce(SHOP,{token:'x',now:T+60_000,themeBanners:null,collections:empty,gql:async()=>{throw Error('query offline')},setStatus:async()=>assert.fail('不应掩盖内容失败')});
  assert.equal(store.load(SHOP).pins[0].syncError,'query offline');
});

test('Collection 持续失败反映在定时任务状态，下一轮成功后清除', async () => {
  seed({ pins: [], callouts: [], sortFlags: {}, colState: {} });
  const empty = () => ({ applied: [], restored: [], holds: [], failures: [], skipped: [], sortOn: [], sortOff: [] });
  const opts = { themeBanners: null, token: 'x', send: async () => {}, sendDm: async () => {} };
  await runOnce(SHOP, { ...opts, now: T, collections: async () => ({ ...empty(), failures: [{ collection: '99', message: 'Product does not exist' }] }) });
  let s = store.load(SHOP); assert.equal(s.scheduler.lastError, 'Product does not exist'); assert.equal(s.scheduler.lastCollectionFailures, 1);
  await runOnce(SHOP, { ...opts, now: T + 60_000, collections: async () => empty() });
  s = store.load(SHOP); assert.equal(s.scheduler.lastError, null); assert.equal(s.scheduler.lastCollectionFailures, 0);
});

test('到点上线:已批准且到开始时间的切成 ACTIVE,并记日志', async () => {
  seed({ banners: [{ id: 'b1', kind: 'banner', state: 'approved', title: 'New Lens', start: T, end: null, shopifyId: 'gid://shopify/Metaobject/1', syncedStatus: 'DRAFT' }] });
  const f = fakeShopify();
  const r = await runOnce(SHOP, { themeBanners: null, now: T + 1, token: 'x', setStatus: f.setStatus });
  assert.deepEqual(f.calls, [{ id: 'gid://shopify/Metaobject/1', status: 'ACTIVE' }]);
  assert.equal(r.changes.length, 1);
  const s = store.load(SHOP);
  assert.equal(s.banners[0].syncedStatus, 'ACTIVE');
  assert.equal(s.log[0].action, 'up');
  assert.equal(s.scheduler.lastChanges, 1);
});

test('状态已经对了就不重复调用 Shopify', async () => {
  const f = fakeShopify();
  await runOnce(SHOP, { themeBanners: null, now: T + 2, token: 'x', setStatus: f.setStatus });
  assert.equal(f.calls.length, 0);
});

test('到期下线', async () => {
  seed({ topbar: [{ id: 't1', kind: 'topbar', state: 'approved', text: 'Sale', start: T - H, end: T, shopifyId: 'gid://shopify/Metaobject/2', syncedStatus: 'ACTIVE' }] });
  const f = fakeShopify();
  await runOnce(SHOP, { themeBanners: null, now: T, token: 'x', setStatus: f.setStatus });
  assert.deepEqual(f.calls, [{ id: 'gid://shopify/Metaobject/2', status: 'DRAFT' }]);
});

test('没批准 / 还没写进 Shopify 的不碰', async () => {
  seed({ banners: [
    { id: 'b1', kind: 'banner', state: 'pending', start: null, end: null, shopifyId: 'gid://shopify/Metaobject/3', syncedStatus: 'DRAFT' },
    { id: 'b2', kind: 'banner', state: 'approved', start: null, end: null },
  ] });
  const f = fakeShopify();
  await runOnce(SHOP, { themeBanners: null, now: T, token: 'x', setStatus: f.setStatus });
  assert.equal(f.calls.length, 0);
});

test('宕机后补跑:错过了上线和下线,恢复后一次对齐', async () => {
  seed({ banners: [
    { id: 'b1', kind: 'banner', state: 'approved', start: T - 5 * H, end: null, shopifyId: 'gid://1', syncedStatus: 'DRAFT' },
    { id: 'b2', kind: 'banner', state: 'approved', start: T - 9 * H, end: T - 2 * H, shopifyId: 'gid://2', syncedStatus: 'ACTIVE' },
  ] });
  const f = fakeShopify();
  await runOnce(SHOP, { themeBanners: null, now: T, token: 'x', setStatus: f.setStatus });
  assert.deepEqual(f.calls.sort((a, b) => a.id.localeCompare(b.id)), [{ id: 'gid://1', status: 'ACTIVE' }, { id: 'gid://2', status: 'DRAFT' }]);
});

test('跟随活动:活动到点,挂在下面的内容一起上线', async () => {
  seed({
    campaigns: [{ id: 'c1', kind: 'campaign', state: 'approved', name: 'Autumn', start: T, end: T + 5 * H, shopifyId: 'gid://c', syncedStatus: 'DRAFT' }],
    banners: [{ id: 'b1', kind: 'banner', state: 'approved', campaign: 'c1', start: null, end: null, shopifyId: 'gid://b', syncedStatus: 'DRAFT' }],
  });
  const f = fakeShopify();
  await runOnce(SHOP, { themeBanners: null, now: T, token: 'x', setStatus: f.setStatus });
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every((c) => c.status === 'ACTIVE'));
});

test('Shopify 报错:记失败、不改本地状态,下一轮会重试', async () => {
  seed({ banners: [{ id: 'b1', kind: 'banner', state: 'approved', title: 'X', start: null, end: null, shopifyId: 'gid://1', syncedStatus: 'DRAFT' }] });
  const r = await runOnce(SHOP, { themeBanners: null, now: T, token: 'x', setStatus: async () => { throw new Error('Throttled'); } });
  assert.equal(r.failures.length, 1);
  const s = store.load(SHOP);
  assert.equal(s.banners[0].syncedStatus, 'DRAFT');
  assert.equal(s.log[0].action, 'failure');
  assert.match(s.scheduler.lastError, /Throttled/);
  const f = fakeShopify();
  await runOnce(SHOP, { themeBanners: null, now: T + 60_000, token: 'x', setStatus: f.setStatus });
  assert.equal(f.calls.length, 1);
});

test('没有店铺授权:不调用、记原因', async () => {
  seed({ banners: [{ id: 'b1', kind: 'banner', state: 'approved', start: null, end: null, shopifyId: 'gid://1', syncedStatus: 'DRAFT' }] });
  const f = fakeShopify();
  const r = await runOnce(SHOP, { themeBanners: null, now: T, token: null, setStatus: f.setStatus });
  assert.equal(f.calls.length, 0);
  assert.equal(r.failures.length, 1);
});

test('飞书:自动上下线发一条汇总消息;没填 webhook 不发', async () => {
  seed({ banners: [{ id: 'b1', kind: 'banner', state: 'approved', title: 'New Lens', start: T, end: null, shopifyId: 'gid://1', syncedStatus: 'DRAFT' }] });
  store.update(SHOP, (s) => { s.settings.larkWebhook = 'https://open.larksuite.com/open-apis/bot/v2/hook/abc'; });
  const cards = [];
  await runOnce(SHOP, { themeBanners: null, now: T + 1, token: 'x', setStatus: async () => {}, send: async (cfg, card) => { cards.push(card); } });
  assert.equal(cards.length, 1);
  assert.match(cards[0].title, /Banner已上线 · New Lens/); // 2026-11-09 消息中心 v2:每类通知单独设,一条一张(同一轮几条合成一张)
  store.update(SHOP, (s) => { s.settings.larkWebhook = ''; s.banners[0].syncedStatus = 'DRAFT'; });
  const cards2 = [];
  await runOnce(SHOP, { themeBanners: null, now: T + 2, token: 'x', setStatus: async () => {}, send: async (c, card) => cards2.push(card) });
  assert.equal(cards2.length, 0);
});

test('飞书:到点还没批准的提醒只发一次', async () => {
  seed({ banners: [{ id: 'b9', kind: 'banner', state: 'pending', title: 'Late', start: T - H, end: null }] });
  store.update(SHOP, (s) => { s.settings.larkWebhook = 'https://open.larksuite.com/open-apis/bot/v2/hook/abc'; });
  const cards = [];
  const send = async (c, card) => cards.push(card);
  await runOnce(SHOP, { themeBanners: null, now: T, token: 'x', setStatus: async () => {}, send });
  await runOnce(SHOP, { themeBanners: null, now: T + 60_000, token: 'x', setStatus: async () => {}, send });
  assert.equal(cards.filter((c) => /到点了但没上线/.test(c.title) && /没批准/.test(JSON.stringify(c.rows))).length, 1);
});

test('飞书:没开审批时,跟随的活动还是草稿 → 提醒说「活动还是草稿」,不叫人审核', async () => {
  seed({ campaigns: [{ id: 'c1', kind: 'campaign', state: 'draft', name: 'BF', start: T - H, end: null }],
    banners: [{ id: 'b8', kind: 'banner', state: 'approved', title: 'BF Banner', campaign: 'c1', start: null, end: null }] });
  store.update(SHOP, (s) => { s.settings.larkWebhook = 'https://open.larksuite.com/open-apis/bot/v2/hook/abc'; });
  const cards = [];
  await runOnce(SHOP, { themeBanners: null, now: T, token: 'x', setStatus: async () => {}, send: async (c, card) => cards.push(card) });
  const c = cards.find((x) => /到点了但没上线/.test(x.title) && /还是草稿/.test(JSON.stringify(x.rows)));
  assert.ok(c, '有「跟随的活动还是草稿」的提醒');
  assert.ok(!JSON.stringify(cards).includes('审核'));
});


test('排序计划的促销标签整个去掉(2026-10-29):设过的清掉、店里重写一次(写空)、每份记一笔;写失败就放回去下次再试', async () => {
  const pin = (o) => ({ kind: 'pin', state: 'approved', name: 'Flash', collection: { id: '1', title: 'C' }, products: [], hidden: [], start: null, end: null, ...o });
  const state = { campaigns: [], log: [], pins: [
    pin({ id: 'p1', shopifyId: 'gid://shopify/Metaobject/9', badge: 'Flash Deal', countdown: true }),
    pin({ id: 'p2', shopifyId: 'gid://shopify/Metaobject/10' }),
    pin({ id: 'p3', state: 'draft', badge: '草稿里的' }),
  ] };
  const sent = [];
  const gql = async (ctx, q, v) => { sent.push(v); return { metaobjectUpsert: { metaobject: { id: 'gid://shopify/Metaobject/9', capabilities: { publishable: { status: 'ACTIVE' } } }, userErrors: [] } }; };
  const out = await dropPinPromo({ shop: 'x', token: 't' }, state, { now: T, gql });
  assert.deepEqual(out.map((x) => x.id), ['p1', 'p3']);
  assert.equal(sent.length, 1); // 只有上线过的那份要重写店里
  const f = Object.fromEntries(sent[0].metaobject.fields.map((x) => [x.key, x.value]));
  assert.equal(f.badge_text, ''); assert.equal(f.show_countdown, 'false');
  assert.ok(state.pins.every((p) => !p.badge && !p.countdown));
  assert.ok(state.log.some((l) => /徽章「Flash Deal」和倒计时/.test(l.note)));
  assert.equal((await dropPinPromo({ shop: 'x', token: 't' }, state, { now: T, gql })).length, 0); // 第二次什么都不做
  // 写失败:值放回去,下一分钟再试
  const st2 = { campaigns: [], log: [], pins: [pin({ id: 'p9', shopifyId: 'gid://shopify/Metaobject/11', badge: 'B' })] };
  await dropPinPromo({ shop: 'x', token: 't' }, st2, { now: T, gql: async () => { throw new Error('网络断了'); } });
  assert.equal(st2.pins[0].badge, 'B');
  assert.ok(st2.log.some((l) => l.action === 'failure'));
});

test('主题编辑器里的备用 Banner(2026-11-02):同步了记一笔;出错只在第一次 / 原因变了时记', async () => {
  seed({});
  const f = fakeShopify();
  const ok = async (ctx, state) => { state.themeBanners = { count: 3 }; return { done: true, count: 3, removed: 37, theme: '正式主题' }; };
  await runOnce(SHOP, { now: T, token: 'x', setStatus: f.setStatus, collections: null, themeBanners: ok });
  assert.match(store.load(SHOP).log[0].note, /按上线中的 3 张更新了主题「正式主题」.*换掉原来的 37 个/);
  seed({});
  const bad = async (ctx, state) => { state.themeBanners = { error: '没权限' }; return { done: false, error: '没权限' }; };
  await runOnce(SHOP, { now: T, token: 'x', setStatus: f.setStatus, collections: null, themeBanners: bad });
  await runOnce(SHOP, { now: T + 60_000, token: 'x', setStatus: f.setStatus, collections: null, themeBanners: bad });
  assert.equal(store.load(SHOP).log.filter((x) => x.action === 'failure' && /没权限/.test(x.note)).length, 1);
});

// 2026-11-18:后台被人改了顺序(暂停接管)→ 同一轮里就把这份排序计划在网站上暂停,不等下一分钟;点「按本次排序」后恢复
test('排序计划:发现有人在后台改了顺序 → 同一轮就在网站上暂停(店里条目切草稿)', async () => {
  const pin = { id: 'pin-x', kind: 'pin', state: 'approved', name: 'Flash', collection: { id: 'gid://shopify/Collection/77' }, products: [{ id: 1 }], hidden: [],
    start: T - H, end: T + H, shopifyId: 'gid://shopify/Metaobject/9', syncedStatus: 'ACTIVE' };
  seed({ pins: [pin], colState: { 77: { pinId: 'pin-x', pinName: 'Flash', at: T - 10 * 60_000 } } });
  const f = fakeShopify();
  // 假的「对齐 Collection」:这一轮发现后台被人改了 → 标 hold(和 collection-order.js 一样)
  const collections = async (ctx, state) => { state.colState['77'].hold = 'manual'; return { applied: [], restored: [], holds: [{ collection: '77', title: 'C', pin: 'Flash', fresh: true }], failures: [], skipped: [] }; };
  await runOnce(SHOP, { themeBanners: null, now: T, token: 'x', setStatus: f.setStatus, collections, send: async () => ({}), sendDm: async () => ({}) });
  assert.deepEqual(f.calls, [{ id: 'gid://shopify/Metaobject/9', status: 'DRAFT' }]);
  assert.equal(store.load(SHOP).pins[0].syncedStatus, 'DRAFT');
  // 点了「按本次排序」(hold 清掉)→ 下一轮恢复
  store.update(SHOP, (s) => { delete s.colState['77'].hold; });
  const g = fakeShopify();
  await runOnce(SHOP, { themeBanners: null, now: T + 60_000, token: 'x', setStatus: g.setStatus, collections: async () => ({ applied: [], restored: [], holds: [], failures: [], skipped: [] }), send: async () => ({}), sendDm: async () => ({}) });
  assert.deepEqual(g.calls, [{ id: 'gid://shopify/Metaobject/9', status: 'ACTIVE' }]);
});
