import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';
import { Miniflare } from 'miniflare';
import { initDatabase } from '../src/database/schema.js';
import { handleUpdate } from '../src/handlers/update.js';
import { handleServerAPI, handleServersAPI } from '../src/handlers/dashboard.js';
import { handleAdminAPI } from '../src/handlers/admin.js';
import { generateToken } from '../src/middleware/auth.js';
import { MetricsBroadcaster } from '../src/durable/MetricsBroadcaster.js';
import { clearServerDetailCache, clearLatestMetricsCache } from '../src/utils/cache.js';
import { clearGeoIpCache, publicGeoIp, getRegionLookup } from '../src/utils/geoip.js';
import { loadSiteSettings, saveSiteOptions } from '../src/utils/settings.js';

// 真正在 workerd 内构造对外请求，仅在请求离开运行时之后模拟 IP.SB 响应。
const outbound = [];
const mf = new Miniflare({
  compatibilityDate: '2024-12-01',
  compatibilityFlags: ['nodejs_compat'],
  modules: true,
  modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
  scriptPath: 'geoip-runtime-test.mjs',
  script: `
    import { getRegionLookup } from './src/utils/geoip.js';
    export default {
      async fetch(request, env) {
        const lookup = await getRegionLookup(env.DB, await request.json());
        return Response.json(lookup.refresh ? await lookup.refresh() : lookup.region);
      }
    };
  `,
  outboundService(request) {
    outbound.push(request.url);
    const address = new URL(request.url).pathname.split('/').pop();
    if (address === '1.1.1.1') return Response.redirect('https://example.org/redirect');
    return answer(address, address === '223.5.5.5' ? 'CN' : 'US');
  },
  d1Databases: { DB: 'geoip-test' }
});
const db = await mf.getD1Database('DB');
const env = { DB: db, API_SECRET: 'test-secret' };
const ip = '8.8.8.8';
const ipv6 = '2001:4860:4860::8888';
const tasks = [];
const ctx = { waitUntil(task) { tasks.push(task); } };
const originalFetch = globalThis.fetch;
const calls = [];
const answer = (ip, country_code) => Response.json({ ip, country_code });
await initDatabase(db);
await db.prepare("INSERT INTO servers (id, name, history_partition_id) VALUES ('demo', 'demo', 1)").run();

beforeEach(async () => {
  calls.length = 0;
  outbound.length = 0;
  tasks.length = 0;
  clearGeoIpCache();
  clearServerDetailCache();
  clearLatestMetricsCache();
  await db.prepare('DELETE FROM geoip_cache').run();
  await db.prepare('DELETE FROM metrics_history').run();
  await db.prepare("UPDATE servers SET region = ''").run();
  await saveSiteOptions(db, { region_source: 'server_ip', password: 'test', jwt_secret: 'x'.repeat(32) });
  globalThis.fetch = async url => {
    calls.push(url);
    return answer(ip, 'jp');
  };
});

after(async () => {
  globalThis.fetch = originalFetch;
  await mf.dispose();
});

async function report(metrics, timestamp = Date.now()) {
  const req = new Request('https://example.test/update', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '1.1.1.1', 'CF-IPCountry': 'GB' },
    body: JSON.stringify({ id: 'demo', secret: env.API_SECRET, metrics: { ...metrics, timestamp } })
  });
  req.cf = { country: 'SG' };
  const result = await handleUpdate(req, env, ctx);
  assert.equal(result.status, 200);
}

const latest = () => db.prepare('SELECT region, ip_v4, ip_v6 FROM metrics_history ORDER BY id DESC LIMIT 1').first();
const detail = async () => (await handleServerAPI(new Request('https://example.test/api/server?id=demo'), env, { is_public: 'true' })).json();
const dashboard = async () => (await handleServersAPI(new Request('https://example.test/api/servers'), env, { is_public: 'true' })).json();

test('部署兼容日期下 workerd 能按 IP 区分地区，且不跟随第三方重定向', async () => {
  const lookup = async metrics => (await mf.dispatchFetch('https://example.test/lookup', {
    method: 'POST', body: JSON.stringify(metrics)
  })).json();
  assert.equal(await lookup({ ip_v4: '223.5.5.5' }), 'CN');
  assert.equal(await lookup({ ip_v4: ip }), 'US');
  assert.equal(await lookup({ ip_v6: ipv6 }), 'US');
  assert.equal(await lookup({ ip_v4: '1.1.1.1' }), '');
  assert.deepEqual(outbound, ['223.5.5.5', ip, ipv6, '1.1.1.1'].map(address => `https://api.ip.sb/geoip/${address}`));
});

test('公网地址规范化，排除私网、文档地址、占位符、畸形输入和伪装成 IPv6 的私网', () => {
  assert.equal(publicGeoIp(' 8.8.8.8 '), ip);
  assert.equal(publicGeoIp('::ffff:8.8.8.8'), ip);
  assert.equal(publicGeoIp('2001:4860:4860:0:0:0:0:8888'), ipv6);
  for (const input of [0, 1, '1', '0.0.0.0', '10.1.2.3', '127.0.0.1', '172.31.2.3', '100.64.1.1',
    '192.168.1.2', '169.254.2.3', '203.0.113.1', '198.51.100.1', '192.0.2.1', '224.0.0.1', '255.0.0.1',
    '8.8.8.8/path', '8.8.08.8', '8.8.8.999', '::', '::1', '::ffff:192.168.1.1', '::ffff:7f00:1',
    'fc00::1', 'fe80::1', 'ff02::1', '2001:db8::1', '2001::1::1', '1:2:3']) {
    assert.equal(publicGeoIp(input), '', String(input));
  }
});

test('后台保存并读取地区来源，默认或非法设置不向第三方发送 IP', async () => {
  const sys = await loadSiteSettings(db);
  const token = await generateToken(env, sys);
  for (const [value, expected] of [['invalid', 'cloudflare'], ['server_ip', 'server_ip'], ['cloudflare', 'cloudflare']]) {
    const request = new Request('https://example.test/admin/api', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'save_settings', settings: { region_source: value } })
    });
    const response = await handleAdminAPI(request, env, sys, null, ctx);
    assert.equal(response.status, 200, await response.text());
    assert.equal((await loadSiteSettings(db)).region_source, expected);
  }
  await report({ ip_v4: ip });
  assert.equal((await latest()).region, 'SG');
  assert.deepEqual(calls, []);
});

test('HTTP 首次上报不等待 IP.SB，回填后公共 API 仅暴露地区和可达性，D1 缓存可跨实例复用', async () => {
  await db.prepare('DROP TABLE geoip_cache').run(); // 模拟升级前的旧库
  const now = Date.now();
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  globalThis.fetch = async url => { calls.push(url); return delayed; };
  await report({ ip_v4: ip, ip_v6: ipv6 }, now);
  assert.equal((await latest()).region, 'SG');
  assert.equal((await dashboard()).servers[0].region, 'SG');
  release(answer(ip, 'jp'));
  await Promise.all(tasks);
  assert.equal((await latest()).region, 'JP');
  const server = await detail();
  assert.equal(server.region, 'JP');
  const list = await dashboard();
  assert.equal(list.servers[0].region, 'JP');
  assert.deepEqual(list.regionStats, { JP: 1 });
  assert.equal(server.ip_v4, '1');
  assert.equal(server.ip_v6, '1');
  assert.equal(JSON.stringify(server).includes(ip), false);
  clearGeoIpCache();
  await report({ ip_v4: ip }, now + 1000);
  assert.equal((await latest()).region, 'JP');
  assert.deepEqual(calls, [`https://api.ip.sb/geoip/${ip}`]);
});

test('手动地区优先，探针没有上报公网地址时不查询补位的来源 IP', async () => {
  const now = Date.now();
  await report({ ip_v4: '0', ip_v6: '0' }, now);
  assert.equal((await latest()).ip_v4, '1.1.1.1');
  assert.equal((await latest()).region, 'SG');
  await report({ ip_v4: '1', ip_v6: 'fc00::1' }, now + 1000);
  await db.prepare("UPDATE servers SET region = 'HK'").run();
  clearServerDetailCache();
  await report({ ip_v4: ip }, now + 2000);
  assert.equal((await detail()).region, 'HK');
  assert.deepEqual(calls, []);
});

test('WSS 使用上报地址，IPv4 查询失败后查 IPv6 并缓存失败，切回 Cloudflare 后忽略缓存', async () => {
  globalThis.WebSocketRequestResponsePair = class {};
  const state = { ...ctx, setWebSocketAutoResponse() {}, getWebSockets: () => [], storage: { async get() {}, async put() {} } };
  const broadcaster = new MetricsBroadcaster(state, env);
  let attachment = { region: 'GB', clientIp: '1.1.1.1' };
  const ws = {
    serializeAttachment(next) { attachment = next; },
    deserializeAttachment() { return attachment; },
    send() {}
  };
  globalThis.fetch = async url => {
    calls.push(url);
    if (url.endsWith(ip)) throw new Error('timeout');
    return answer(ipv6, 'DE');
  };
  const metrics = { ip_v4: ip, ip_v6: ipv6 };
  await broadcaster._handleAgentReportMessage(ws, JSON.stringify({ id: 'demo', secret: env.API_SECRET, metrics }), attachment);
  await Promise.all(tasks);
  assert.equal((await latest()).region, 'DE');
  clearGeoIpCache();
  const cached = await getRegionLookup(db, metrics);
  assert.equal(cached.region, 'DE');
  assert.equal(cached.refresh, undefined);
  assert.deepEqual(calls, [ip, ipv6].map(address => `https://api.ip.sb/geoip/${address}`));
  await saveSiteOptions(db, { region_source: 'cloudflare' });
  await report(metrics, Date.now() + 1000);
  assert.equal((await latest()).region, 'SG');
});

test('同一 IP 并发刷新只请求一次，换 IP 后重新定位，过期刷新失败保留旧地区', async () => {
  const metrics = { ip_v4: ip };
  const first = await getRegionLookup(db, metrics);
  const second = await getRegionLookup(db, metrics);
  await Promise.all([first.refresh(), second.refresh()]);
  assert.equal(calls.length, 1);
  await db.prepare('UPDATE geoip_cache SET expires_at = ?').bind(Date.now() - 1000).run();
  clearGeoIpCache();
  globalThis.fetch = async () => answer('1.1.1.1', 'US');
  const stale = await getRegionLookup(db, metrics);
  assert.equal(stale.region, 'JP');
  assert.equal(await stale.refresh(), 'JP');
  const changed = await getRegionLookup(db, { ip_v4: '1.1.1.1' });
  assert.equal(changed.region, '');
  assert.equal(await changed.refresh(), 'US');
});

test('旧版空结果立即重试，不打断正在查询的短租约和已有地区', async () => {
  const now = Date.now();
  const retry = now + 28 * 60 * 1000;
  await db.prepare(`
    INSERT INTO geoip_cache (ip, region, expires_at, retry_at)
    VALUES (?, '', 0, ?), (?, '', 0, ?), (?, 'DE', ?, ?)
  `).bind(ip, retry, ipv6, now + 15000, '1.1.1.1', now - 1000, retry).run();
  const lookup = await getRegionLookup(db, { ip_v4: ip });
  assert.equal(await lookup.refresh(), 'JP');
  assert.equal((await getRegionLookup(db, { ip_v6: ipv6 })).refresh, undefined);
  assert.deepEqual(await getRegionLookup(db, { ip_v4: '1.1.1.1' }), { region: 'DE' });
  assert.deepEqual(calls, [`https://api.ip.sb/geoip/${ip}`]);
});

test('第三方响应不可用时保留 Cloudflare 地区，失败记录可跨实例限频', async () => {
  globalThis.fetch = async url => {
    calls.push(url);
    return new Response('rate limited', { status: 429 });
  };
  await report({ ip_v4: ip });
  await Promise.all(tasks);
  assert.equal((await latest()).region, 'SG');
  clearGeoIpCache();
  assert.equal((await getRegionLookup(db, { ip_v4: ip })).refresh, undefined);
  assert.equal(calls.length, 1);
});

test('关闭服务器 IP 识别后，旧缓存生成但未执行的查询也应停止', async () => {
  const lookup = await getRegionLookup(db, { ip_v4: ip });
  await db.prepare("UPDATE settings SET value = json_remove(value, '$.region_source') WHERE key = 'site_options'").run();
  assert.equal(await lookup.refresh(), '');
  assert.equal((await loadSiteSettings(db)).region_source, 'cloudflare');
  assert.deepEqual(calls, []);
});
