// 带条件的合集(Shopify 2026 新版合集,API 2026-07):app 改它的「单独加的产品 / 排除」名单来加减产品,不动条件。
// Shopify 可能在后台慢慢算 —— 这里的假店铺可以模拟「改了名单,下一轮才生效」。
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SHOPIFY_API_VERSION = '2026-07';
const { alignCollections } = await import('../src/collection-order.js');

const P = (n) => ({ id: `gid://shopify/Product/${n}` });
const pin = (o = {}) => ({ id: 'pin-1', name: 'Easter', kind: 'pin', state: 'approved', paused: false,
  collection: { id: 'gid://shopify/Collection/77', title: 'Easter Deals' }, products: [], hidden: [], start: 1000, end: 50 * 60_000, ...o });

function sourcesShop({ ids = ['1', '2', '3', '4', '5'], async = false, shareable = false } = {}) {
  const shop = { ids: [...ids], incl: new Set(), excl: new Set(), queue: [], calls: [], deleted: new Set() };
  shop.deleteProduct = (id) => { shop.deleted.add(id); shop.ids = shop.ids.filter((x) => x !== id); shop.incl.delete(id); shop.excl.delete(id); };
  const apply = (fn) => (async ? shop.queue.push(fn) : fn());
  shop.flush = () => { shop.queue.splice(0).forEach((fn) => fn()); }; // 模拟 Shopify 在后台算完
  shop.gql = async (ctx, q, v) => {
    if (q.includes('nodes(ids: $ids)')) return { nodes: v.ids.map((id) => shop.deleted.has(id.split('/').pop()) ? null : { id }) };
    if (q.includes('collection(id: $id)')) {
      return { collection: { id: v.id, title: 'Easter Deals', sortOrder: 'MANUAL', ruleSet: { appliedDisjunctively: false },
        sources: [{ __typename: 'CollectionConditionsSource', id: 'gid://shopify/CollectionConditionsSource/9', shareable, inclusion: { conditions: [{ __typename: 'C' }] } }],
        products: { nodes: shop.ids.map((id) => ({ id: `gid://shopify/Product/${id}` })), pageInfo: { hasNextPage: false } } } };
    }
    if (q.includes('collectionUpdate')) {
      const cond = v.c.sourcesToUpdate[0].condition;
      assert.equal(cond.id, 'gid://shopify/CollectionConditionsSource/9');
      const [part] = Object.keys(cond).filter((k) => k !== 'id');
      const [op] = Object.keys(cond[part]);
      const list = cond[part][op].map((x) => x.productId.split('/').pop());
      if (list.some((id) => shop.deleted.has(id))) return { collectionUpdate: { userErrors: [{ message: 'Product does not exist' }] } };
      shop.calls.push([part, op, list]);
      apply(() => {
        for (const id of list) {
          if (part === 'inclusion' && op === 'selectionsToAdd') { shop.incl.add(id); if (!shop.ids.includes(id)) shop.ids.push(id); }
          if (part === 'inclusion' && op === 'selectionsToRemove') { shop.incl.delete(id); shop.ids = shop.ids.filter((x) => x !== id); }
          if (part === 'exclusion' && op === 'selectionsToAdd') { shop.excl.add(id); shop.ids = shop.ids.filter((x) => x !== id); }
          if (part === 'exclusion' && op === 'selectionsToRemove') { shop.excl.delete(id); if (!shop.ids.includes(id)) shop.ids.push(id); }
        }
      });
      return { collectionUpdate: { collection: { id: v.c.id }, job: { id: 'j', done: !async }, userErrors: [] } };
    }
    if (q.includes('collectionReorderProducts')) {
      for (const m of v.moves) { const id = String(m.id).split('/').pop(); const at = shop.ids.indexOf(id); if (at === -1) continue; shop.ids.splice(at, 1); shop.ids.splice(+m.newPosition, 0, id); }
      shop.calls.push(['reorder', v.moves.length]);
      return { collectionReorderProducts: { job: { id: 'j' }, userErrors: [] } };
    }
    if (q.includes('collectionAddProducts') || q.includes('collectionRemoveProducts')) throw new Error('带条件的 Collection 不该用老的加减接口');
    throw new Error('没想到的查询 ' + q.slice(0, 50));
  };
  return shop;
}
const stateWith = (p) => ({ pins: [p], campaigns: [], colState: {} });

test('已结束计划的历史加入/排除产品已删除：跳过无效写入，完整还原有效产品并保留历史依据', async () => {
  const shop = sourcesShop(); const state = stateWith(pin({ products: [P(99), P(4)], hidden: [P(2), P(5)] }));
  await alignCollections({}, state, { now: 2000, gql: shop.gql });
  const snapshot = [...state.colState['77'].snapshot];
  shop.deleteProduct('99'); shop.deleteProduct('2'); const before = shop.calls.length; const history = [];
  const rep = await alignCollections({}, state, { now: 60 * 60_000, gql: shop.gql, record: (...args) => history.push(args) });
  assert.deepEqual(rep.failures, []); assert.deepEqual(rep.restored[0].missing.sort(), ['2', '99']);
  assert.deepEqual(shop.ids, ['1', '3', '4', '5']); assert.equal(state.colState['77'], undefined);
  assert.equal(shop.calls.slice(before).some(([, , ids]) => ids?.includes('99') || ids?.includes('2')), false);
  assert.deepEqual(snapshot, ['1', '2', '3', '4', '5']); assert.match(history[0][2].why, /跳过 2 个/);
  assert.equal(state.pins[0].products[0].id, P(99).id);
});

test('无法核对产品存在性时保留整份还原状态，不发任何写入', async () => {
  for (const response of [new Error('fetch failed'), { nodes: [] }, { nodes: [{ id: P(1).id }, { id: P(2).id }] }]) {
    const shop = sourcesShop(); const state = stateWith(pin({ products: [P(99)], hidden: [P(2)] }));
    await alignCollections({}, state, { now: 2000, gql: shop.gql });
    const before = structuredClone(state.colState); const writes = shop.calls.length;
    const gql = async (...args) => { if (args[1].includes('nodes(ids: $ids)')) { if (response instanceof Error) throw response; return response; } return shop.gql(...args); };
    const rep = await alignCollections({}, state, { now: 60 * 60_000, gql });
    assert.equal(rep.failures.length, 1); assert.deepEqual(state.colState, before); assert.equal(shop.calls.length, writes);
  }
});

test('异步还原等待期间保留已跳过商品的依据，完成后不会再次还原或重报', async () => {
  const shop = sourcesShop({ async: true }); const state = stateWith(pin({ products: [P(99), P(4)], hidden: [P(2)] }));
  await alignCollections({}, state, { now: 2000, gql: shop.gql }); shop.flush(); shop.deleteProduct('99');
  const first = await alignCollections({}, state, { now: 60 * 60_000, gql: shop.gql });
  assert.deepEqual(first.failures, []); assert.deepEqual(state.colState['77'].restoreMissing, ['99']);
  shop.flush();
  const second = await alignCollections({}, state, { now: 61 * 60_000, gql: shop.gql });
  assert.deepEqual(second.restored[0].missing, ['99']); assert.deepEqual(shop.ids, ['1', '2', '3', '4', '5']);
  const before = shop.calls.length;
  const third = await alignCollections({}, state, { now: 62 * 60_000, gql: shop.gql });
  assert.deepEqual(third.restored, []); assert.deepEqual(third.failures, []); assert.equal(shop.calls.length, before);
});

test('带条件的 Collection:Collection 外的产品加进「单独加的产品」,不显示的加进「排除」,顺序真的改,条件不动', async () => {
  const shop = sourcesShop();
  const state = stateWith(pin({ products: [P(99), P(4)], hidden: [P(2)] }));
  const r = await alignCollections({}, state, { now: 2000, gql: shop.gql });
  assert.equal(r.applied[0].via, 'sources');
  assert.deepEqual(shop.ids, ['99', '4', '1', '3', '5']);
  assert.deepEqual([...shop.incl], ['99']); assert.deepEqual([...shop.excl], ['2']);
  // 结束 → 撤掉我们加的单独产品和排除,顺序照原样
  await alignCollections({}, state, { now: 60 * 60_000, gql: shop.gql });
  assert.deepEqual(shop.ids, ['1', '2', '3', '4', '5']);
  assert.equal(shop.incl.size, 0); assert.equal(shop.excl.size, 0);
  assert.equal(state.colState['77'], undefined);
});

test('Shopify 在后台慢慢算:先不排新加的,等它出现了下一轮再排;不会重复加', async () => {
  const shop = sourcesShop({ async: true });
  const state = stateWith(pin({ products: [P(99), P(4)], hidden: [P(2)] }));
  const r1 = await alignCollections({}, state, { now: 2000, gql: shop.gql });
  assert.equal(r1.applied[0].pending, true);
  assert.ok(state.colState['77'].pending);
  const r2 = await alignCollections({}, state, { now: 62_000, gql: shop.gql }); // 还没算完:等着,什么都不写
  assert.equal(r2.applied.length, 0);
  shop.flush();                                                                  // 算完了
  const r3 = await alignCollections({}, state, { now: 122_000, gql: shop.gql });
  assert.equal(r3.applied.length, 1); assert.equal(r3.applied[0].pending, false);
  assert.deepEqual(shop.ids, ['99', '4', '1', '3', '5']);
  assert.equal(shop.calls.filter((c) => c[0] === 'inclusion').length, 1);        // 只加了一次
  assert.equal(state.colState['77'].pending, undefined);
  // 结束:撤销也是慢慢算 → 先记下「还原中」,算完再排回原顺序
  await alignCollections({}, state, { now: 60 * 60_000, gql: shop.gql });
  assert.ok(state.colState['77'].restoring);
  shop.flush();
  const r5 = await alignCollections({}, state, { now: 60 * 60_000 + 60_000, gql: shop.gql });
  assert.equal(r5.restored.length, 1);
  assert.deepEqual(shop.ids, ['1', '2', '3', '4', '5']);
});

test('中途改清单:只补差的那部分(多排除一个、少加一个)', async () => {
  const shop = sourcesShop();
  const p = pin({ products: [P(99), P(98)], hidden: [P(2)] });
  const state = stateWith(p);
  await alignCollections({}, state, { now: 2000, gql: shop.gql });
  p.products = [P(99)]; p.hidden = [P(2), P(3)];
  shop.calls = [];
  await alignCollections({}, state, { now: 3000, gql: shop.gql });
  assert.deepEqual(shop.calls.filter((c) => c[0] !== 'reorder'), [['inclusion', 'selectionsToRemove', ['98']], ['exclusion', 'selectionsToAdd', ['3']]]);
  assert.deepEqual(shop.ids, ['99', '1', '4', '5']);
});

test('共享的条件来源(会连带改到别的 Collection):不碰,加减交给前台', async () => {
  const shop = sourcesShop({ shareable: true });
  const state = stateWith(pin({ products: [P(99), P(4)], hidden: [P(2)] }));
  const r = await alignCollections({}, state, { now: 2000, gql: shop.gql });
  assert.equal(r.applied[0].via, null);
  assert.deepEqual(r.applied[0].front, { hidden: 1, outside: 1, needsNewApi: false });
  assert.equal(shop.incl.size + shop.excl.size, 0);
  assert.deepEqual(shop.ids, ['4', '1', '2', '3', '5']); // 顺序照样真的改
});
