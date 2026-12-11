// 定时器:每分钟检查一次,把 Shopify 上每条内容的上下线状态对齐到「此刻应该的状态」。
//   - 只动已批准、并且已经写进 Shopify(有 shopifyId)的条目
//   - 按当前时间算应有状态,而不是「到点触发」—— 服务器停过一阵,恢复后第一次运行就会自动补上
//   - 每次真的切换都记操作日志;失败记下来,下一轮自动重试
//   - 顺便发飞书:上下线、失败、到点还没批准;每天 10:00(英国时间)发一次汇总
import { load, replace, listShops, appendLog, allItems } from './schedule-store.js';
import { desiredPublishStatus, campaignIndex } from './schedule-core.js';
import { titleOf } from './schedule-actions.js';
import { setPublishStatus as realSetStatus } from './metaobjects.js';
import { getToken } from './token-store.js';
import { withLock, syncItem } from './sync.js';
import { schedulerEvents, digestEvents, relatedOf, londonDate } from './notifier.js';
import { dispatch, flushQueue } from './notify-center.js';
import { itemPath, oneOr } from './app-links.js';
import { findItem } from './schedule-actions.js';
import { alignCollections } from './collection-order.js';
import { syncAllJoint, syncNotes } from './joint-sync.js';
import { historyRecorder } from './col-history.js';
import { graphql } from './shopify.js';
import { syncThemeBanners, themeBannerSyncOn } from './theme-banner-sync.js';

export const INTERVAL_MS = 60_000;

// 合集排序一轮的结果写进操作日志(定时器、保存后自动执行共用)
export function logColReport(state, col, by, now = Date.now()) {
  for (const a of col.applied) appendLog(state, { at: now, action: 'up', kind: 'pin', title: a.title, by,
    note: `按「${a.pin}」排了店里的 Collection:${a.moved} 个产品换位置${a.added ? `、${a.added} 个加进 Collection` : ''}${a.removed ? `、${a.removed} 个临时移出` : ''}${a.back ? `、${a.back} 个加回来` : ''}` });
  for (const r of col.restored) appendLog(state, { at: now, action: 'down', kind: 'pin', title: r.title, by,
    note: `「${r.pin}」结束,${r.keptOrder ? 'Collection 顺序保持后台改过的样子(之前选了保留)' : 'Collection 顺序已还原'}${r.added ? `(${r.added} 个产品加回 Collection)` : ''}${r.missing?.length ? `；跳过 ${r.missing.length} 个店里已查不到的产品（${r.missing.join('、')}）` : ''}` });
  for (const h of col.holds) if (h.fresh) appendLog(state, { at: now, action: 'failure', kind: 'pin', title: h.title, by,
    note: '有人在 Shopify 后台手动改过这个 Collection 的顺序 —— 已暂停接管,不覆盖别人的改动' });
  for (const f of col.failures) appendLog(state, { at: now, action: 'failure', kind: 'pin', title: f.collection || 'Collection 排序', note: f.message, by });
  for (const x of col.sortOn || []) appendLog(state, { at: now, action: 'up', kind: 'pin', title: x.title, by,
    note: `「${x.pin}」生效:Collection 页改成完全按本次排序显示(不套「手动前 12 个 + 其余新到旧」)${x.already ? ',原来就是这样' : ''}` });
  for (const x of col.sortOff || []) appendLog(state, { at: now, action: 'down', kind: 'pin', title: x.title, by,
    note: `「${x.pin}」结束:Collection 页的排序方式恢复成原来的设置` });
}

// 跑一个店铺一轮。依赖都可以注入,方便测试。
export function runOnce(shop, { now = Date.now(), token = getToken(shop), setStatus = realSetStatus, send, sendDm, gql = graphql, collections = alignCollections, themeBanners = syncThemeBanners } = {}) {
  return withLock(shop, async () => {
    const state = load(shop);
    const camps = campaignIndex(state.campaigns);
    const todo = allItems(state)
      .filter((it) => it.state === 'approved' && it.shopifyId)
      .map((it) => ({ it, want: desiredPublishStatus(it, camps, now, { colState: state.colState }) }))
      .filter(({ it, want }) => it.syncedStatus !== want || (it.kind === 'pin' && it.syncError));

    const changes = [], failures = [];
    if (todo.length && !token) failures.push({ id: null, message: '没有店铺授权(请在 Shopify 后台打开一次 app)' });
    else {
      for (const { it, want } of todo) {
        try {
          const changedStatus = it.syncedStatus !== want;
          if (it.kind === 'pin' && it.syncError) await syncItem({ shop, token }, state, it, { gql, now });
          else { await setStatus({ shop, token }, it.shopifyId, want); it.syncedStatus = want; it.syncedAt = now; it.syncError = null; }
          if (changedStatus) changes.push({ kind: it.kind, id: it.id, title: titleOf(it), to: want });
          else appendLog(state, { at: now, action: 'sync', kind: 'pin', title: titleOf(it), note: '排序清单已重新写入店铺', by: '定时器' });
        } catch (e) {
          it.syncError = String(e.message || e);
          failures.push({ kind: it.kind, id: it.id, title: titleOf(it), message: it.syncError });
        }
      }
    }
    for (const c of changes) appendLog(state, { at: now, action: c.to === 'ACTIVE' ? 'up' : 'down', kind: c.kind, title: c.title, note: '定时器自动' + (c.to === 'ACTIVE' ? '上线' : '下线'), by: '定时器' });
    for (const f of failures) appendLog(state, { at: now, action: 'failure', kind: f.kind || 'system', title: f.title || '定时器', note: f.message, by: '定时器' });
    if (token) await dropPinPromo({ shop, token }, state, { now, gql });

    const extra = []; // Collection 排序 / 联合推广出的问题,和下面的通知一起交给通知中心
    // 合集排序:把手动合集真的对齐到「这一刻该有的顺序」(自动归类的合集跳过,由主题前台排)
    let col = { applied: [], restored: [], holds: [], failures: [], skipped: [] };
    if (token && collections) {
      const record = historyRecorder(shop);
      try { col = await collections({ shop, token }, state, { now, gql, record }); }
      catch (e) { col.failures.push({ message: String(e.message || e) }); }
      record.flush();
      logColReport(state, col, '定时器', now);
      extra.push(...pinEvents(state, col, now));
      // 这一轮刚发现有人在后台改了顺序(暂停接管)/ 重新接管了:排序计划在网站上的开关马上跟着变,不等下一分钟
      for (const it of (state.pins || []).filter((p) => p.state === 'approved' && p.shopifyId)) {
        if (it.syncError) continue; // 整份内容写入失败时，不用一次状态切换掩盖错误。
        const want = desiredPublishStatus(it, camps, now, { colState: state.colState });
        if (it.syncedStatus === want) continue;
        try { await setStatus({ shop, token }, it.shopifyId, want); it.syncedStatus = want; it.syncedAt = now; it.syncError = null; }
        catch (e) { it.syncError = String(e.message || e); }
      }
    }

    // 联合推广:每小时把兼容产品同步进合集一次(新上架的符合条件的产品自动进名单)
    if (token) {
      try {
        for (const r of await syncAllJoint({ shop, token }, state, { gql, now })) {
          for (const x of syncNotes(r)) {
            appendLog(state, { at: now, action: x.failed ? 'failure' : 'edit', kind: 'callout', title: r.name, note: x.note, by: '定时器' });
            const it = x.failed && findItem(state, r.id);
            if (x.failed) extra.push({ ev: 'joint.failure', key: `joint-fail:${r.id}:${londonDate(now)}:${x.note}`, page: 'callouts', path: it ? itemPath(it) : '/callouts', related: it ? relatedOf(state, it) : [],
              data: { name: r.name || '联合推广', reason: x.note, note: '下一个小时会自动再试;一直失败请打开这条推广检查' } });
          }
        }
      } catch (e) { appendLog(state, { at: now, action: 'failure', kind: 'callout', title: '联合推广', note: String(e.message || e), by: '定时器' }); }
    }

    // 首页 Banner 的备用:上线中的 Banner 变了就同步进主题编辑器的轮播模块(每天还核对一次);出错只记第一次
    if (token && themeBanners && (themeBanners !== syncThemeBanners || themeBannerSyncOn())) { // 默认关(2026-11-02 用户暂停),测试注入的照跑
      const prevErr = state.themeBanners?.error || null;
      const tb = await themeBanners({ shop, token }, state, { now, gql });
      if (tb.done) appendLog(state, { at: now, action: 'edit', kind: 'banner', title: '主题编辑器里的备用 Banner', by: '定时器',
        note: `按上线中的 ${tb.count} 张更新了主题「${tb.theme}」首页轮播模块里的 Slide(换掉原来的 ${tb.removed} 个)` });
      if (tb.error && tb.error !== prevErr) appendLog(state, { at: now, action: 'failure', kind: 'banner', title: '主题编辑器里的备用 Banner', note: tb.error, by: '定时器' });
    }

    // Collection 排序也属于定时任务，不能让总状态在它持续失败时仍显示正常。
    state.scheduler = { lastRun: now, lastError: failures[0]?.message || col.failures[0]?.message || null,
      lastChanges: changes.length, lastCollectionFailures: col.failures.length };
    // 通知:发给谁 / 发群还是私信 / 马上还是合进每天 10:00 的汇总,由通知中心按规则定
    const opts = { appUrl: state.appUrl || '', now };
    const msgs = [...schedulerEvents(state, { changes, failures }, opts), ...digestEvents(state, opts), ...extra];
    await dispatch(shop, msgs, { sched: state, now, appUrl: opts.appUrl, sendGroup: send, sendDm });
    await flushQueue(shop, { sched: state, now, appUrl: opts.appUrl, sendGroup: send, sendDm }); // 到时间的:合成一条 / 每天汇总 / 等上班的
    replace(shop, state);
    return { changes, failures, collections: col };
  });
}

// Collection 排序出的问题 → 通知(相关的人 = 管这个 Collection 的排序计划是谁建 / 改的)
const cid = (x) => String(x?.id ?? x ?? '').split('/').pop();
export function pinEvents(state, col, now = Date.now()) {
  const out = [];
  const pinsOf = (c) => (state.pins || []).filter((p) => cid(p.collection) === cid(c));
  const rel = (c) => [...new Set(pinsOf(c).flatMap((p) => relatedOf(state, p)))];
  // 按钮:这个 Collection 只有一份排序计划就打开它,否则打开 Collection 排序页
  const pathOf = (c) => oneOr(pinsOf(c).map(itemPath), '/pins');
  for (const h of col.holds || []) if (h.fresh) out.push({ ev: 'pins.hold', page: 'pins', path: pathOf(h.collection), related: rel(h.collection),
    data: { collection: h.title || '', name: h.pin || '', note: 'app 已暂停接管,网站先按后台顺序显示,不会覆盖别人的改动;请在「Collection 排序」里选「按本次排序」或「保留后台排序」' } });
  for (const f of col.failures || []) out.push({ ev: 'pins.failure', key: `pin-fail:${cid(f.collection)}:${londonDate(now)}:${f.message}`, page: 'pins', path: f.collection ? pathOf(f.collection) : '/pins', related: f.collection ? rel(f.collection) : [],
    data: { collection: f.title || (typeof f.collection === 'object' ? f.collection?.title : '') || '', reason: f.message, note: '下一分钟会自动重试;同一个原因一天只报一次' } });
  return out;
}

// 2026-10-29 用户:排序计划的「产品卡上的促销标签」(倒计时 / 徽章)整个去掉。以前设过的:清掉、店里的条目重写一次(写的是空),
// 每份记一笔操作日志(写清原来是什么,要的话去活动里设)。写失败就把值放回去,下一分钟再试
export async function dropPinPromo(ctx, state, { now = Date.now(), gql = graphql } = {}) {
  const out = [];
  for (const it of state.pins || []) {
    if (!it.badge && !it.countdown) continue;
    const old = { badge: it.badge || '', countdown: !!it.countdown };
    it.badge = ''; it.countdown = false;
    if (it.state === 'approved' && it.shopifyId) {
      try { await syncItem(ctx, state, it, { gql, now }); }
      catch (e) { Object.assign(it, old); appendLog(state, { at: now, action: 'failure', kind: 'pin', title: titleOf(it), note: `去掉产品卡上的促销标签时写店铺失败:${String(e.message || e)},下一分钟再试`, by: '系统' }); continue; }
    }
    const what = [old.badge && `徽章「${old.badge}」`, old.countdown && '倒计时'].filter(Boolean).join('和');
    appendLog(state, { at: now, action: 'edit', kind: 'pin', title: titleOf(it), note: `去掉了产品卡上的${what}(排序计划不再管促销标签;要的话在活动里设)`, by: '系统' });
    out.push({ id: it.id, ...old });
  }
  return out;
}

let timer = null;
let running = false;
export function startScheduler({ intervalMs = INTERVAL_MS } = {}) {
  if (timer || process.env.SCHEDULER_DISABLED === '1') return;
  const tick = async () => {
    if (running) return; // 上一轮还没跑完就跳过,不叠加
    running = true;
    try {
      for (const shop of listShops()) {
        const r = await runOnce(shop).catch((e) => ({ changes: [], failures: [{ message: String(e.message || e) }] }));
        if (r.changes.length || r.failures.length) console.log(`[scheduler] ${shop} 切换 ${r.changes.length} 条,失败 ${r.failures.length} 条`);
      }
    } finally { running = false; }
  };
  timer = setInterval(tick, intervalMs);
  setTimeout(tick, 5000); // 启动后先补跑一次(宕机期间错过的切换在这里补上)
  console.log(`[scheduler] 已启动,每 ${intervalMs / 1000} 秒检查一次`);
}
export const schedulerInfo = (shop) => ({ running: !!timer, intervalSec: INTERVAL_MS / 1000, ...load(shop).scheduler });
