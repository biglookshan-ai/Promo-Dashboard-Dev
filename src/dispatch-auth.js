// Dedicated Lark sign-in for Stock & Dispatch. No Promo session, OAuth token,
// credentials, or other store data cross the application boundary.
import { Router } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { teamEnabled, authorizeUrl, loginWithCode } from './lark-login.js';
import { isAdmin } from './members.js';
import { load } from './schedule-store.js';

const shop = 'cinegearpro.myshopify.com';
const promo = 'https://promotion-cgp-dzvz8efs.sealosgzg.site';
const callback = promo + '/auth/lark/callback';
const dispatch = 'https://sdx-cgp-dzvz8efs.sealosgzg.site';
const key = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');
const valid = value => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const cookie = '__Host-sdx_state';
const cookieOptions = { secure: true, httpOnly: true, sameSite: 'lax', path: '/' };
const MAX_AGE = 12 * 3600;

export function dispatchAuth({ enabled = teamEnabled, authorize = authorizeUrl, identify = loginWithCode,
  read = load, now = Date.now } = {}) {
  const router = Router();
  // Single instance. A restart deliberately signs out staff. Store only hashes of session IDs.
  const pending = new Map(), grants = new Map(), sessions = new Map();
  function remember(map, id, data, ttl) {
    for (const [k, v] of map) if (v.until <= now()) map.delete(k);
    if (map.size >= 2048) return false;
    map.set(id, { ...data, until: now() + ttl * 1000 });
    return true;
  }
  function member(id, tenant) {
    const s = read(shop);
    if (!tenant || tenant !== s.larkTenant || !id) return null;
    const m = s.members.find(x => x.id === id && x.status === 'active');
    return m ? { id, name: m.name, admin: isAdmin(m) } : null;
  }
  function protect(req, res, next) {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "frame-ancestors 'none'" });
    if (!enabled()) return res.sendStatus(503);
    next();
  }
  const fail = (res, reason) => res.redirect(303, dispatch + '/staff-login?error=' + reason);
  router.get('/dispatch/start', protect, (req, res) => {
    const challenge = req.query.challenge;
    if (!valid(challenge)) return res.sendStatus(400);
    const state = 'sdx_' + key();
    if (!remember(pending, state, { challenge }, 600)) return res.sendStatus(429);
    res.cookie(cookie, state, { ...cookieOptions, maxAge: 600000 });
    res.redirect(303, authorize(callback, state));
  });
  // Share the registered redirect URI. All other Lark flows continue unmodified.
  router.get('/lark/callback', (req, res, next) => {
    if (!String(req.query.state).startsWith('sdx_')) return next('route');
    next();
  }, protect, async (req, res) => {
    const state = req.query.state;
    const flow = pending.get(state);
    if (!flow || flow.until <= now() || !String(req.headers.cookie || '').split(';').some(c => c.trim() === cookie + '=' + state))
      return fail(res, 'expired');
    pending.delete(state);
    res.clearCookie(cookie, cookieOptions);
    if (req.query.error || typeof req.query.code !== 'string' || !req.query.code) return fail(res, 'cancelled');
    try {
      const { openId: id, tenantKey: tenant } = await identify(req.query.code, callback);
      if (!member(id, tenant)) return fail(res, 'denied');
      const code = key();
      if (!remember(grants, hash(code), { id, tenant, challenge: flow.challenge }, 60)) return fail(res, 'busy');
      res.redirect(303, dispatch + '/staff-callback?code=' + code);
    } catch { return fail(res, 'busy'); }
  });
  router.post('/dispatch/exchange', protect, (req, res) => {
    const { code, verifier } = req.body || {};
    if (!valid(code) || !valid(verifier)) return res.sendStatus(400);
    const grant = grants.get(hash(code));
    if (!grant || grant.until <= now() || grant.challenge !== hash(verifier)) return res.sendStatus(401);
    grants.delete(hash(code));
    const { id, tenant } = grant;
    if (!member(id, tenant)) return res.sendStatus(403);
    const token = key();
    if (!remember(sessions, hash(token), { id, tenant }, MAX_AGE)) return res.sendStatus(503);
    res.json({ token, expiresIn: MAX_AGE });
  });
  router.post('/dispatch/:op', protect, (req, res) => {
    const token = req.get('Authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
    if (!token) return res.sendStatus(401);
    const k = hash(token), s = sessions.get(k);
    if (req.params.op === 'logout') { sessions.delete(k); return res.sendStatus(204); }
    if (req.params.op !== 'member') return res.sendStatus(404);
    if (!s || s.until <= now()) return res.sendStatus(401);
    const current = member(s.id, s.tenant);
    if (!current) { sessions.delete(k); return res.sendStatus(403); }
    res.json(current);
  });
  return router;
}
