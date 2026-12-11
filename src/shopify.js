// Shopify Admin API GraphQL client. ctx = { shop, token } resolved per-request
// from the App Bridge session token (see auth-embedded.js), or from a fixed
// SHOPIFY_ADMIN_TOKEN for CLI use.
const VERSION = process.env.SHOPIFY_API_VERSION || '2026-04';
export const API_VERSION = VERSION;
// 2026-07 起合集有了新模型(Collection.sources:条件 + 单独加的产品 + 排除);旧版本的接口看不到用了新功能的合集
export const NEW_COLLECTIONS = VERSION >= '2026-07';
// 只给本地测试环境用(scripts/live-harness.mjs 的假 Shopify);线上不设这个变量
const ORIGIN = process.env.SHOPIFY_GRAPHQL_ORIGIN || '';

const headers = (token) => ({
  'X-Shopify-Access-Token': token,
  'Content-Type': 'application/json',
  Accept: 'application/json',
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readOnly = (query) => {
  const text = String(query).replace(/#[^\r\n]*/g, '').trim();
  return /^(query\b|\{)/.test(text) && !/\bmutation\b/.test(text);
};
const causeCode = (err) => {
  for (let e = err, depth = 0; e && depth < 6; e = e.cause, depth++) {
    if (typeof e.code === 'string' && /^[A-Z0-9_]+$/.test(e.code)) return e.code;
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return e.name;
  }
  return 'NETWORK_ERROR';
};

// 只读请求遇到断线/网关故障可以有限重试。写入超时可能已经在 Shopify 生效，
// 不在这里重发，交给各模块的下一轮对齐（改价仍先核对写前意图与实际价格）。
export function createGraphqlClient({ fetchImpl = (...args) => globalThis.fetch(...args), wait = sleep, timeoutMs = 20_000, readAttempts = 3 } = {}) {
  return async function graphql(ctx, query, variables = {}, { version = VERSION } = {}) {
    const isRead = readOnly(query); const attempts = isRead ? readAttempts : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      let transport = false;
      try {
        let res;
        try {
          res = await fetchImpl(`${ORIGIN || `https://${ctx.shop}`}/admin/api/${version}/graphql.json`, {
            method: 'POST', headers: headers(ctx.token), body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (err) { transport = true; throw err; }
        let json;
        try { json = await res.json(); }
        catch (err) {
          // 已收到明确 HTTP 错误时保留状态码；否则不能把中断/损坏的响应当成功。
          if (!res.ok) json = {};
          else { transport = true; throw err; }
        }
        if (!res.ok) {
          // Cloudflare 的 DNS 1001 使用 HTTP409，不是 Shopify 的业务冲突。
          // 只把明确识别的这类边缘故障纳入读取重试；普通409保持原处理。
          if (res.status === 409 && (Number(json?.error_code) === 1001 || /^Error 1001: DNS resolution error/i.test(json?.title || ''))) {
            const err = new Error('Shopify 域名解析暂时失败（Cloudflare 1001 / HTTP 409）');
            err.code = 'CF_DNS_RESOLUTION'; err.retryable = true;
            err.requestId = res.headers?.get?.('cf-ray') || json.instance || '';
            console.warn(`[shopify] CF_DNS_RESOLUTION shop=${ctx.shop} status=409 request-id=${err.requestId}`);
            throw err;
          }
          const err = new Error(`GraphQL HTTP ${res.status}: ${JSON.stringify(json).slice(0, 400)}`);
          err.retryable = res.status >= 500 && res.status <= 504;
          throw err;
        }
        if (json?.errors) throw new Error(`GraphQL errors: ${JSON.stringify(json.errors).slice(0, 400)}`);
        if (!json?.data || typeof json.data !== 'object') throw new Error('Shopify 响应缺少数据，未确认执行成功');
        return json.data;
      } catch (err) {
        const code = transport ? causeCode(err) : null;
        if (isRead && (transport || err.retryable) && attempt + 1 < attempts) {
          console.warn(`[shopify] 只读请求重试 ${attempt + 1}/${attempts - 1}，原因 ${code || err.message.split(':')[0]}`);
          await wait(250 * (attempt + 1));
          continue;
        }
        if (transport) {
          console.error(`[shopify] ${isRead ? '读取' : '写入'}请求失败，原因 ${code}`);
          throw new Error(`Shopify 请求失败（${code}），${isRead ? '读取未完成' : '结果待下一轮核对'}：${err.name === 'SyntaxError' ? '响应格式错误' : '连接中断或超时'}`, { cause: err });
        }
        throw err;
      }
    }
  };
}

// version:个别查询用新版接口（旧接口可能看不到新版 Collection）。
export const graphql = createGraphqlClient();
