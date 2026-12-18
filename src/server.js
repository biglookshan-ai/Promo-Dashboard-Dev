import express from 'express';
import compression from 'compression';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { requireAccess, needMember } from './auth-embedded.js';
import { publicAuthRouter, apiAuthRouter, authConfig } from './auth-routes.js';
import { clearToken, getToken, knownShops } from './token-store.js';
import { runInventory } from './inventory.js';
import { getCached, setCached } from './inventory-cache.js';
import { buildRegistry } from './registry.js';
import { scanTheme } from './theme-scan.js';
import { getAll as getAnnotations, setOne as setAnnotation } from './annotations.js';
import { resourcesWithMetafield, metaobjectEntriesWithRefs } from './drilldown.js';
import { startScheduler } from './scheduler.js';
import { scheduleRouter, warmCaches } from './schedule-api.js';
import { priceRouter } from './price/api.js';
import { startExecutor } from './price/executor.js';
import { notifyRouter } from './notify-api.js';
import { extRouter } from './ext-api.js';
import { auditTrail, readAudit, MOD_CN } from './audit.js';
import { load as loadScheduleState } from './schedule-store.js';
import { teamEnabled } from './lark-login.js';
import { kitbundleAuth } from './kitbundle-auth.js';
import { assertDeploymentData, stagingGate, stagingMode } from './deployment-safety.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// --- tiny .env loader (Railway injects vars directly; this is for local dev) ---
const envPath = path.join(ROOT, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const API_KEY = process.env.SHOPIFY_API_KEY || '';
assertDeploymentData();
const app = express();
app.get('/healthz', (req, res) => res.json({ ok: true, mode: stagingMode() ? 'staging' : 'live', build: process.env.APP_BUILD || 'local' }));
app.use(stagingGate);
// 2026-10-28 用户:整个系统加载慢 —— 返回的数据和页面脚本都压缩传输(schedule.js 46 万字节 → 14 万;改价 / 排期的数据也小很多)
app.use(compression({ threshold: 1024 }));
app.use(express.json({ limit: '2mb' }));
// 带版本号(?v=提交号)的页面脚本 / 样式:同一个版本内容不会变,让浏览器缓存一年,只有部署新版本才重新下载
app.use((req, res, next) => {
  if (req.method === 'GET' && req.query.v && /\.(js|css)$/.test(req.path) && !req.path.startsWith('/lib/')) res.set('Cache-Control', 'public, max-age=31536000, immutable');
  next();
});

// Allow the app to be framed by Shopify admin (required for embedded apps).
app.use((req, res, next) => {
  const shop = (req.query.shop || '').toString();
  const frame = shop ? `https://${shop} https://admin.shopify.com` : 'https://*.myshopify.com https://admin.shopify.com';
  res.setHeader('Content-Security-Policy', `frame-ancestors ${frame};`);
  next();
});

// Serve the embedded UI with the API key injected (App Bridge needs it).
// 每次部署给页面资源加版本号,免得浏览器还用旧缓存(Railway 注入提交号;本地用启动时间)
const BUILD = (process.env.APP_BUILD || process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 12) || String(Date.now());
const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
  // 用「/」开头的地址:app 里每个页面都有自己的网址(/price/xxx),相对地址会变成 /price/style.css(2026-11-09)
  .replace(/(href|src)="(style\.css|auth\.js|nav\.js|app\.js|tips\.js|registry\.js|schedule\.js|notify\.js|dept\.js|price\.js)"/g, `$1="/$2?v=${BUILD}"`);
function sendIndex(req, res) {
  res.set('Cache-Control', 'no-store');
  res.set('Content-Type', 'text/html').send(indexHtml.replaceAll('%%API_KEY%%', API_KEY));
}
app.get('/', sendIndex);
app.get('/index.html', sendIndex);
app.use(express.static(path.join(ROOT, 'public')));
// 浏览器和服务器共用的排期规则(只放行这两个纯函数文件)
for (const f of ['schedule-core.js', 'schedule-actions.js', 'order-diff.js', 'sale-link.js', 'col-sort.js', 'notify-catalog.js']) {
  app.get(`/lib/${f}`, (req, res) => res.type('text/javascript').sendFile(path.join(ROOT, 'src', f)));
}
for (const f of ['price-core.js', 'price-actions.js']) {
  app.get(`/lib/${f}`, (req, res) => res.type('text/javascript').sendFile(path.join(ROOT, 'src', 'price', f)));
}

app.get('/api/config', (req, res) =>
  res.json({ apiKey: API_KEY, version: process.env.SHOPIFY_API_VERSION || '2026-04' })
);

// 飞书登录(v3):公开的跳转 / 回调页,和「飞书登录开没开」
app.use('/auth', kitbundleAuth());
app.use('/auth', publicAuthRouter());
app.get('/api/auth/config', authConfig);
// Shopify 后台扩展(Collection 页面上的「CGP 排序」卡片):只认 Shopify 身份凭证、只读,要在下面的 /api(飞书登录)之前
app.use('/api/ext', extRouter());

// 下面都要认人:Shopify session token(后台里打开)和 / 或 app 会话(飞书登录)。没配飞书时和以前一样只认 Shopify。
const api = express.Router();
// 每个回应都带上「现在开没开飞书登录」:页面是开关切换前打开的,对不上就自己刷新一次(2026-10-28 踩过:
// 开 TEAM_MODE 时页面没刷新,后台自动刷新拿到飞书模式的数据,设置页却还是旧界面 —— 没头像、改名字报「找不到这个成员」)
api.use((req, res, next) => { res.set('X-Team-Mode', teamEnabled() ? 'on' : 'off'); next(); });
api.use(requireAccess());
// 操作记录(2026-10-28):每个改东西的请求都记一条,谁做的 = 飞书登录的成员;没开飞书登录时按 Shopify 员工(成员表里的名字)
api.use(auditTrail((req) => {
  if (req.ctx?.member) return { id: req.ctx.member.id, name: req.ctx.member.name };
  try { const u = (loadScheduleState(req.ctx.shop).staff || []).find((x) => x.id === (req.ctx.user || 'admin-token')); if (u) return { id: u.id, name: u.name }; } catch { /* 读不到就用默认 */ }
  return { id: req.ctx?.user || 'admin', name: '管理员' };
}));
api.use(apiAuthRouter()); // /auth/lark/start、/auth/lark/poll、/me、/members、/roles
// 操作记录:所有登录的人都能看全部(用户 2026-10-28 选的)
api.get('/audit', needMember(), (req, res) => {
  const n = (k) => Number(req.query[k]) || 0;
  // 头像按成员表给(包括待分配 / 停用的人),记录里只存 id 和名字
  const avatars = Object.fromEntries((loadScheduleState(req.ctx.shop).members || []).filter((m) => m.avatar).map((m) => [m.id, m.avatar]));
  res.json({ ...readAudit(req.ctx.shop, { who: String(req.query.who || ''), mod: String(req.query.mod || ''), since: n('since'), before: n('before'), q: String(req.query.q || ''), limit: Math.min(500, n('limit') || 200) }), mods: MOD_CN, avatars });
});
// 工具(元数据总账 / 促销盘点)只给能看「工具」的人(管理员)
api.use(['/inventory', '/registry', '/drill', '/annotations'], needMember('tools'));
const wrap = (fn) => async (req, res) => {
  try { res.json(await fn(req)); }
  catch (e) { console.error(e); res.status(500).json({ error: String(e.message || e) }); }
};

// Returns the cached result instantly; ?refresh=1 forces a fresh scan and re-caches.
api.get('/inventory', wrap(async (req) => {
  if (req.query.refresh !== '1') {
    const cached = getCached(req.ctx.shop);
    if (cached) { console.log('[inventory] cache HIT', req.ctx.shop); return { ...cached, cached: true }; }
    console.log('[inventory] cache MISS → scanning', req.ctx.shop);
  } else {
    console.log('[inventory] refresh requested → scanning', req.ctx.shop);
  }
  const data = await runInventory(req.ctx);
  setCached(req.ctx.shop, data);
  return { ...data, cached: false };
}));
// ---- 元数据总账 ----
// 定义 + 计数走 API(秒出);主题扫描需要 read_themes,没权限时降级(少一列,不报错)。
api.get('/registry', wrap(async (req) => {
  if (req.query.refresh !== '1') {
    const cached = getCached(req.ctx.shop, 'registry');
    // 旧版本写的缓存没有 store 字段(前端拼深链要用),结构不对就当没命中重建。
    if (cached && cached.store) {
      console.log('[registry] cache HIT', req.ctx.shop);
      return { ...cached, annotations: getAnnotations(req.ctx.shop), cached: true };
    }
    console.log('[registry] cache MISS/过期结构 → building', req.ctx.shop);
  } else {
    console.log('[registry] refresh requested', req.ctx.shop);
  }

  const scan = await scanTheme(req.ctx, { themeId: req.query.themeId || null });
  // buildRegistry 已把命中的文件/行号直接写进每一行的 themeUsage,
  // 所以原始索引(Map)不用进缓存,省体积。
  const data = await buildRegistry(req.ctx, { themeIndex: scan.ok ? scan : null });
  data.themeScanError = scan.ok ? null : scan.reason;
  data.themes = scan.ok ? scan.themes : [];
  setCached(req.ctx.shop, data, 'registry');
  return { ...data, annotations: getAnnotations(req.ctx.shop), cached: false };
}));

// 钻取:按需查,不缓存(数据要实时,量也不大)
api.get('/drill/metafield', wrap(async (req) => {
  const { ownerType, namespace, key } = req.query;
  if (!ownerType || !namespace || !key) throw new Error('缺少 ownerType / namespace / key');
  // expected 来自总账的 metafieldsCount:找齐就提前停,不必扫完全店
  const expected = Number.parseInt(req.query.expected, 10);
  return resourcesWithMetafield(req.ctx, {
    ownerType, namespace, key,
    expected: Number.isFinite(expected) && expected > 0 ? expected : 0,
  });
}));
api.get('/drill/metaobject', wrap(async (req) => {
  if (!req.query.type) throw new Error('缺少 type');
  return metaobjectEntriesWithRefs(req.ctx, { type: req.query.type });
}));

api.get('/annotations', wrap(async (req) => ({ annotations: getAnnotations(req.ctx.shop) })));
api.put('/annotations', wrap(async (req) => {
  const { key, purpose, project, status } = req.body || {};
  if (!key) throw new Error('缺少 key');
  return { key, value: setAnnotation(req.ctx.shop, key, { purpose, project, status }) };
}));

api.post('/reconnect', wrap(async (req) => { clearToken(req.ctx.shop); return { ok: true }; }));

// ---- 排期系统(src/schedule-api.js)----
api.use('/schedule', needMember(), scheduleRouter());
// 改价:只有能看「改价」页面的人(定价角色 + 管理员)
api.use('/price', needMember('price'), priceRouter());
api.use('/notify', needMember(), notifyRouter()); // 通知中心(规则 / 群 / 记录给管理员;「我的通知」每个人)

app.use('/api', api);

// 每个页面的网址(/banners/xxx、/price/xxx…,见 public/nav.js)都返回同一个页面,由页面自己打开对应的地方。
// 带扩展名的(找不到的 .js / .css / 图片)照常 404,别把网页当脚本返回
app.get(/^\/(?!api(?:\/|$))(?!.*\.[a-z0-9]+$).*/i, sendIndex);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`promo-manager (embedded) on :${PORT}`));
if (!stagingMode()) {
  startScheduler();
  startExecutor(); // 改价执行器:每分钟把店里价格对齐到「此刻应有的价」
} else console.log('[migration] 验收模式：API、登录与所有执行器均关闭');
// 启动几秒后先把店铺设置 / 主题读进缓存(读主题要好几秒),第一个打开 app 的人不用等
if (!stagingMode() && process.env.SCHEDULER_DISABLED !== '1') setTimeout(() => warmCaches(knownShops(), getToken).catch((e) => console.warn('[cache] 预热失败', e.message)), 3000);
