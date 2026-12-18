import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { kitbundleAuth } from '../src/kitbundle-auth.js';

test('KitBundle channel binds the browser and verifier, rejects replay and observes revocation', async t => {
  let now = 1000;
  const person = { id: 'staff', name: 'Team member', roles: ['admin'], status: 'active' };
  const app = express().use(express.json()).use('/auth', kitbundleAuth({
    targetOrigin: 'https://kitbundle.example', enabled: () => true, now: () => now,
    authorize: (callback, state) => callback + '?state=' + state,
    identify: async code => ({ openId: 'staff', tenantKey: code }),
    read: () => ({ larkTenant: 'CGP', members: [person] }),
  }));
  app.get('/auth/lark/callback', (req, res) => res.send('original'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/auth/';
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const get = (path, cookie = '') => fetch(base + path, { redirect: 'manual', headers: { cookie } });
  const post = (path, body = {}, token = '') => fetch(base + 'kitbundle/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
  assert.equal(await (await get('lark/callback?state=other')).text(), 'original');
  const start = await get('kitbundle/start?challenge=' + challenge);
  const callback = new URL(start.headers.get('location'));
  const path = 'lark/callback' + callback.search + '&code=CGP';
  assert.match((await get(path)).headers.get('location'), /expired$/);
  const cookie = start.headers.get('set-cookie').split(';')[0];
  const ready = await get(path, cookie);
  const code = new URL(ready.headers.get('location')).searchParams.get('code');
  assert.equal((await post('exchange', { code, verifier: randomBytes(32).toString('base64url') })).status, 401);
  const response = await post('exchange', { code, verifier });
  assert.equal(response.status, 200);
  const { token } = await response.json();
  assert.equal((await post('exchange', { code, verifier })).status, 401);
  assert.equal((await post('member', {}, token)).status, 200);
  // A token from another service's channel isn't accepted here.
  assert.equal((await post('member', {}, randomBytes(32).toString('base64url'))).status, 401);
  person.status = 'disabled';
  assert.equal((await post('member', {}, token)).status, 403);
  person.status = 'active';
  assert.equal((await post('member', {}, token)).status, 401);
  now += 600001;
  assert.match((await get(path, cookie)).headers.get('location'), /expired$/);
});
