// KitBundle gets a dedicated browser-bound authorization channel, not a Promo session.
import { Router } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { teamEnabled, authorizeUrl, loginWithCode } from './lark-login.js';
import { load } from './schedule-store.js';
import { isAdmin } from './members.js';

const key = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');
const valid = value => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const cookieName = '__Host-kb_state';
const cookieOptions = { secure: true, httpOnly: true, sameSite: 'lax', path: '/' };
export function kitbundleAuth({ enabled = teamEnabled, authorize = authorizeUrl, identify = loginWithCode,
  read = load, now = Date.now, targetOrigin = process.env.KITBUNDLE_AUTH_ORIGIN,
  brokerOrigin = 'https://promotion-cgp-dzvz8efs.sealosgzg.site' } = {}) {
  const router = Router(), pending = new Map(), grants = new Map(), sessions = new Map();
  let origin = '';
  try { const u = new URL(targetOrigin); if (u.protocol === 'https:' && !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash) origin = u.origin; } catch { /* disabled until configured */ }
  const callback = brokerOrigin + '/auth/lark/callback';
  function remember(map, id, value, seconds) {
    for (const [k, v] of map) if (v.until <= now()) map.delete(k);
    if (map.size >= 2048) return false;
    map.set(id, { ...value, until: now() + seconds * 1000 }); return true;
  }
  function member(id, tenant) {
    const state = read('cinegearpro.myshopify.com');
    if (!id || !tenant || tenant !== state.larkTenant) return null;
    const m = (state.members || []).find(x => x.id === id && x.status === 'active');
    return m ? { id, name: m.name, admin: isAdmin(m), avatar: m.avatar || '' } : null;
  }
  function protect(req, res, next) {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "frame-ancestors 'none'" });
    if (!enabled() || !origin) return res.sendStatus(503);
    next();
  }
  const fail = (res, reason) => res.redirect(303, origin + '/staff-login?error=' + reason);
  router.get('/kitbundle/start', protect, (req, res) => {
    if (!valid(req.query.challenge)) return res.sendStatus(400);
    const state = 'kb_' + key();
    if (!remember(pending, state, { challenge: req.query.challenge }, 600)) return res.sendStatus(429);
    res.cookie(cookieName, state, { ...cookieOptions, maxAge: 600000 });
    res.redirect(303, authorize(callback, state));
  });
  router.get('/lark/callback', (req, res, next) => {
    if (!String(req.query.state).startsWith('kb_')) return next('route');
    next();
  }, protect, async (req, res) => {
    const state = req.query.state, flow = pending.get(state);
    const matched = String(req.headers.cookie || '').split(';').some(c => c.trim() === cookieName + '=' + state);
    if (!flow || flow.until <= now() || !matched) return fail(res, 'expired');
    pending.delete(state); res.clearCookie(cookieName, cookieOptions);
    if (req.query.error || typeof req.query.code !== 'string' || !req.query.code) return fail(res, 'cancelled');
    try {
      const { openId: id, tenantKey: tenant } = await identify(req.query.code, callback);
      if (!member(id, tenant)) return fail(res, 'denied');
      const code = key();
      if (!remember(grants, hash(code), { id, tenant, challenge: flow.challenge }, 60)) return fail(res, 'busy');
      return res.redirect(303, origin + '/staff-callback?code=' + code);
    } catch { return fail(res, 'busy'); }
  });
  router.post('/kitbundle/exchange', protect, (req, res) => {
    const { code, verifier } = req.body || {};
    if (!valid(code) || !valid(verifier)) return res.sendStatus(400);
    const grant = grants.get(hash(code));
    if (!grant || grant.until <= now() || grant.challenge !== hash(verifier)) return res.sendStatus(401);
    grants.delete(hash(code));
    if (!member(grant.id, grant.tenant)) return res.sendStatus(403);
    const token = key();
    if (!remember(sessions, hash(token), { id: grant.id, tenant: grant.tenant }, 43200)) return res.sendStatus(503);
    return res.json({ token, expiresIn: 43200 });
  });
  router.post('/kitbundle/:operation', protect, (req, res) => {
    const token = req.get('Authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
    if (!token) return res.sendStatus(401);
    const id = hash(token), session = sessions.get(id);
    if (req.params.operation === 'logout') { sessions.delete(id); return res.sendStatus(204); }
    if (req.params.operation !== 'member') return res.sendStatus(404);
    if (!session || session.until <= now()) return res.sendStatus(401);
    const person = member(session.id, session.tenant);
    if (!person) { sessions.delete(id); return res.sendStatus(403); }
    return res.json(person);
  });
  return router;
}
