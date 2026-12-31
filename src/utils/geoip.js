import { debug, loadSiteSettings } from './settings.js';

const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const RETRY_DELAY = 30 * 60 * 1000;
const LOOKUP_TIMEOUT = 3000;
const LEASE_TTL = 15000;
const MAX_CACHE_SIZE = 2000;
const cache = new Map();

export function createGeoIpTable(db) {
  return db.prepare(`
    CREATE TABLE IF NOT EXISTS geoip_cache (
      ip TEXT PRIMARY KEY,
      region TEXT NOT NULL DEFAULT '',
      expires_at INTEGER NOT NULL,
      retry_at INTEGER NOT NULL DEFAULT 0
    )
  `).run();
}

export function clearGeoIpCache() {
  cache.clear();
}

function remember(ip, row) {
  cache.delete(ip);
  cache.set(ip, row);
  if (cache.size > MAX_CACHE_SIZE) cache.delete(cache.keys().next().value);
}

// 只向第三方发送明确的公网地址。拒绝占位符、内网、运营商 NAT、文档及保留网段。
export function publicGeoIp(value) {
  if (typeof value !== 'string') return '';
  const ip = value.trim();
  if (!ip || ip.length > 45 || !/^[a-fA-F0-9:.]+$/.test(ip)) return '';
  if (!ip.includes(':')) {
    const parts = ip.split('.');
    if (parts.length !== 4 || !parts.every(p => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return '';
    const [a, b, c] = parts.map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
        (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
        (a === 203 && b === 0 && c === 113)) return '';
    return ip;
  }

  // URL 解析器负责校验并规范化 IPv6，避免同一地址因缩写不同重复查询。
  let address;
  try {
    address = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return '';
  }
  const mapped = address.match(/^::ffff:([a-f0-9]+):([a-f0-9]+)$/);
  if (mapped) {
    const [hi, lo] = mapped.slice(1).map(n => parseInt(n, 16));
    return publicGeoIp([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  }
  const [first, second] = address.split(':').map(n => parseInt(n || '0', 16));
  if (first < 0x2000 || first >= 0x4000 || first === 0x2002 ||
      (first === 0x2001 && (second < 0x200 || second === 0xdb8)) ||
      (first === 0x3fff && second < 0x1000)) return '';
  return address;
}

async function readCache(db, ip) {
  const now = Date.now();
  const local = cache.get(ip);
  if (local && Math.max(local.expires_at, local.retry_at) > now) return local;

  // 已部署的旧库可能在首次访问 /api/config 之前就收到上报。
  const read = () => db.prepare('SELECT region, expires_at, retry_at FROM geoip_cache WHERE ip = ?').bind(ip).first();
  let row;
  try {
    row = await read();
  } catch (error) {
    if (!/no such table: geoip_cache/i.test(error.message)) throw error;
    await createGeoIpTable(db);
    row = await read();
  }
  if (!row) return { region: '', expires_at: 0, retry_at: 0 };
  // 旧版在 Workers 构造请求时就失败，留下 30 分钟的空结果。按 IP 解锁一次，
  // 保留正在执行的短租约、已有地区以及新版的正常失败缓存。
  if (!row.region && row.expires_at === 0 && row.retry_at > now + LEASE_TTL) {
    await db.prepare("UPDATE geoip_cache SET retry_at = 0 WHERE ip = ? AND region = '' AND expires_at = 0 AND retry_at = ?")
      .bind(ip, row.retry_at).run();
    row.retry_at = 0;
  }
  if (row.expires_at + CACHE_TTL <= now) row.region = '';
  remember(ip, row);
  return row;
}

async function fetchRegion(ip) {
  try {
    const response = await fetch(`https://api.ip.sb/geoip/${ip}`, {
      headers: { Accept: 'application/json' },
      // 项目的 Workers 兼容日期不支持 redirect: 'error'。手动处理并拒绝所有 3xx。
      redirect: 'manual',
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT)
    });
    if (!response.ok) {
      debug('[GeoIP] IP.SB HTTP', response.status);
      return '';
    }
    const data = await response.json();
    if (publicGeoIp(data.ip) !== ip || typeof data.country_code !== 'string') return '';
    const region = data.country_code.trim().toUpperCase();
    return /^[A-Z]{2}$/.test(region) && region !== 'XX' ? region : '';
  } catch (error) {
    // 错误消息可能含查询地址，只记录异常类型。
    debug('[GeoIP] IP.SB 查询失败', error?.name);
    return '';
  }
}

async function refreshRegion(db, ip, previous) {
  const now = Date.now();
  // HTTP Worker 与上报 DO 共享 D1。仅抢到短期租约的一方发起外部请求。
  const lease = now + LEASE_TTL;
  const claim = await db.prepare(`
    INSERT INTO geoip_cache (ip, expires_at, retry_at) VALUES (?, 0, ?)
    ON CONFLICT(ip) DO UPDATE SET retry_at = excluded.retry_at
    WHERE expires_at <= ? AND retry_at <= ?
  `).bind(ip, lease, now, now).run();
  if (!claim.meta.changes) return (await readCache(db, ip)).region;

  const region = await fetchRegion(ip);
  // 无可用地区时短期缓存空结果；有旧值时保留原有效期，单独延迟重试。
  const retryAt = Date.now() + RETRY_DELAY;
  const row = region
    ? { region, expires_at: Date.now() + CACHE_TTL, retry_at: 0 }
    : previous.region
      ? { ...previous, retry_at: retryAt }
      : { region: '', expires_at: retryAt, retry_at: 0 };
  const result = await db.prepare(`
    UPDATE geoip_cache SET region = ?, expires_at = ?, retry_at = ? WHERE ip = ? AND retry_at = ?
  `).bind(row.region, row.expires_at, row.retry_at, ip, lease).run();
  if (result.meta.changes) remember(ip, row);
  return row.region;
}

// 只读取探针原始上报，不能把来源 IP 补位后的指标用来查询。外部请求留到落库后执行。
export async function getRegionLookup(db, metrics, manualRegion) {
  if (manualRegion || (!metrics?.ip_v4 && !metrics?.ip_v6)) return {};
  const settings = await loadSiteSettings(db);
  if (settings.region_source !== 'server_ip') return {};
  const ips = [...new Set([publicGeoIp(metrics.ip_v4), publicGeoIp(metrics.ip_v6)].filter(Boolean))];
  const candidates = [];
  let region = '';
  for (const ip of ips) {
    const row = await readCache(db, ip);
    const due = Math.max(row.expires_at, row.retry_at) <= Date.now();
    if (due || row.region) candidates.push({ ip, row, due });
    if (row.region) {
      region = row.region;
      break;
    }
  }
  if (!candidates.some(item => item.due)) return { region };
  return {
    region,
    async refresh() {
      // 老 Worker 实例可能仍缓存着开启状态。发起外部请求前再次确认开关。
      const current = await loadSiteSettings(db, { forceRefresh: true });
      if (current.region_source !== 'server_ip') return '';
      for (const { ip, row, due } of candidates) {
        const resolved = due ? await refreshRegion(db, ip, row) : row.region;
        if (resolved) return resolved;
      }
      return '';
    }
  };
}
