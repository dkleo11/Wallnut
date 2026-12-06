'use strict';

/* 应用更新检查：GitHub Releases 最新版（直连失败时借本机内核出口再试一次）
   结果缓存在 state.json 的 ui.update 里，界面只用缓存渲染，不阻塞启动。 */

const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');
const EventEmitter = require('events');

const HOMEPAGE = 'https://github.com/dkleo11/Wallnut';
const API_URL = 'https://api.github.com/repos/dkleo11/Wallnut/releases/latest';
/* 自动检查冷却：同一版本安装器里连着开合十几次也没必要每次都打 GitHub API。
   30 分钟内优先用缓存；手动「检查更新」不受冷却限制。 */
const AUTO_COOLDOWN = 30 * 60 * 1000;

function apiUrl() {
  // 只给测试用：指向本地假接口，避免联网
  return process.env.WALLNUT_UPDATE_API || API_URL;
}

/** 版本号拆成 [major, minor, patch] + 预发布标记 */
function parseVer(value) {
  const m = String(value == null ? '' : value).trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+]([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return { n: [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0], pre: m[4] || '' };
}

/** a>b → 1，相等 → 0，a<b → -1；解析失败按相等处理，避免把垃圾 tag 当成新版本 */
function compareVer(a, b) {
  const x = parseVer(a);
  const y = parseVer(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (x.n[i] !== y.n[i]) return x.n[i] > y.n[i] ? 1 : -1;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1; // 正式版 > 预发布版
  if (!y.pre) return -1;
  return x.pre > y.pre ? 1 : -1;
}

function once(fn) {
  let used = false;
  return (...args) => { if (used) return; used = true; fn(...args); };
}

/**
 * GET 一个 JSON 接口。
 * proxyPort：给了就走 127.0.0.1:<proxyPort> 的 CONNECT 隧道（本机内核的混合端口）。
 */
function requestJson(url, { timeout = 8000, proxyPort = 0, ua = 'Wallnut' } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch (e) { return reject(new Error('更新接口地址无效')); }
    const isHttps = target.protocol === 'https:';
    if (!isHttps && target.protocol !== 'http:') return reject(new Error('只支持 http/https'));

    const done = once((err, value) => (err ? reject(err) : resolve(value)));
    const headers = {
      'User-Agent': ua,
      Accept: 'application/vnd.github+json',
      'Accept-Encoding': 'gzip'
    };

    const handle = (res) => {
      const status = res.statusCode || 0;
      let stream = res;
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      if (enc.includes('gzip')) stream = res.pipe(zlib.createGunzip());
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (status < 200 || status >= 300) {
          const hint = status === 403 || status === 429 ? '（接口限流或网络被拦截）' : '';
          return done(new Error(`HTTP ${status}${hint}`));
        }
        try {
          done(null, JSON.parse(text));
        } catch (_) {
          done(new Error('接口返回的不是 JSON'));
        }
      });
      stream.on('error', (e) => done(e));
    };

    const send = (socket) => {
      const opts = { hostname: target.hostname, port: target.port || (isHttps ? 443 : 80), path: target.pathname + target.search, method: 'GET', headers };
      if (socket) {
        // 已经把 TLS 握完的 socket 交给 https，避免再拨一次
        const agent = new https.Agent({ keepAlive: false });
        agent.createConnection = () => socket;
        opts.agent = agent;
      }
      const req = (isHttps ? https : http).request(opts, handle);
      req.setTimeout(timeout, () => req.destroy(new Error('请求超时')));
      req.on('error', (e) => done(e));
      req.end();
    };

    if (!proxyPort || !isHttps) return send(null);

    const authority = `${target.hostname}:${target.port || 443}`;
    const preq = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority }
    });
    preq.setTimeout(timeout, () => preq.destroy(new Error('代理连接超时')));
    preq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return done(new Error(`代理拒绝连接（HTTP ${res.statusCode}）`)); }
      const secure = tls.connect({ socket, servername: target.hostname }, () => send(secure));
      secure.on('error', (e) => done(e));
    });
    preq.on('error', (e) => done(new Error('本机代理不可用：' + (e.code || e.message))));
    preq.end();
  });
}

function pickRelease(doc) {
  if (!doc || typeof doc !== 'object') throw new Error('接口返回格式异常');
  const tag = String(doc.tag_name || doc.name || '').trim();
  if (!tag) throw new Error('接口里没有版本号');
  return {
    tag,
    name: String(doc.name || tag),
    url: String(doc.html_url || HOMEPAGE + '/releases/latest'),
    publishedAt: String(doc.published_at || ''),
    prerelease: doc.prerelease === true,
    notes: String(doc.body || '').replace(/\r/g, '').slice(0, 600)
  };
}

class UpdateChecker extends EventEmitter {
  constructor({ store, currentVersion, proxyPort, coreRunning } = {}) {
    super();
    this.store = store;
    this.currentVersion = String(currentVersion || '0.0.0');
    this.proxyPort = typeof proxyPort === 'function' ? proxyPort : () => 0;
    this.coreRunning = typeof coreRunning === 'function' ? coreRunning : () => false;
    this.checking = false;
    this.inflight = null;
    this.timer = null;
    this.retryTimer = null;
    this.started = false;
  }

  cache() {
    const ui = this.store.get().ui || {};
    return ui.update || {};
  }

  snapshot() {
    const c = this.cache();
    const latest = String(c.latest || '');
    const newer = latest ? compareVer(latest, this.currentVersion) > 0 : false;
    return {
      current: this.currentVersion,
      latest,
      url: String(c.url || ''),
      publishedAt: String(c.publishedAt || ''),
      checkedAt: Number(c.checkedAt) || 0,
      failedAt: Number(c.failedAt) || 0,
      error: this.checking ? '' : String(c.error || ''),
      checking: this.checking,
      dismissed: String(c.dismissed || ''),
      hasUpdate: newer && latest !== String(c.dismissed || '')
    };
  }

  /** 忽略某个版本：不再为它亮提示，下一个更高版本仍会提示；clear=true 时恢复提示 */
  dismiss(version, { clear = false } = {}) {
    const v = clear ? '' : String(version || this.snapshot().latest || '');
    if (!clear && !v) return this.snapshot();
    this.store.update((d) => {
      d.ui = d.ui || {};
      d.ui.update = Object.assign({}, d.ui.update || {}, { dismissed: v });
    });
    this.emit('change', this.snapshot());
    return this.snapshot();
  }

  /** 手动检查（force）与启动检查共用一条路径；冷却期直接用缓存 */
  check({ force = false } = {}) {
    const c = this.cache();
    if (!force && c.checkedAt && Date.now() - Number(c.checkedAt) < AUTO_COOLDOWN) return Promise.resolve(this.snapshot());
    if (this.inflight) return this.inflight;
    this.inflight = this.run()
      .catch((err) => {
        // 兜底：run 内部已记录网络失败，这里只防意外异常把 checking 卡住
        this.checking = false;
        return this.snapshot();
      })
      .finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async run() {
    this.checking = true;
    this.emit('change', this.snapshot());
    try {
      const port = this.coreRunning() ? Number(this.proxyPort()) || 0 : 0;
      const info = await this.fetchLatest(port);
      this.store.update((d) => {
        d.ui = d.ui || {};
        d.ui.update = Object.assign({}, d.ui.update || {}, {
          checkedAt: Date.now(),
          failedAt: 0,
          error: '',
          latest: info.tag,
          name: info.name,
          url: info.url,
          publishedAt: info.publishedAt,
          prerelease: info.prerelease,
          notes: info.notes
        });
      });
    } catch (err) {
      // 网络问题不是错误状态：静默记下时间，下次启动再试，界面不报红
      this.store.update((d) => {
        d.ui = d.ui || {};
        d.ui.update = Object.assign({}, d.ui.update || {}, {
          failedAt: Date.now(),
          error: String((err && err.message) || err || '检查失败')
        });
      });
    } finally {
      this.checking = false;
      this.emit('change', this.snapshot());
    }
    return this.snapshot();
  }

  async fetchLatest(port) {
    const url = apiUrl();
    const ua = `Wallnut/${this.currentVersion}`;
    try {
      return pickRelease(await requestJson(url, { timeout: 8000, ua }));
    } catch (directErr) {
      if (!port) throw directErr;
      // GitHub 在国内经常直连不通：借本机内核出口再试一次（用户本来就开着代理）
      try {
        return pickRelease(await requestJson(url, { timeout: 10000, ua, proxyPort: port }));
      } catch (_) {
        throw directErr;
      }
    }
  }

  /** 启动后延迟检查：先让窗口渲染、内核拉起，避免和启动抢网络 */
  start(delay) {
    if (this.started) return;
    this.started = true;
    const wait = Number.isFinite(delay)
      ? delay
      : (process.env.WALLNUT_SMOKE === '1' ? 900 : 6000 + Math.random() * 3000);
    this.timer = setTimeout(() => { this.check().catch(() => {}); }, Math.max(0, wait));
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.timer = null;
    this.retryTimer = null;
  }
}

module.exports = { UpdateChecker, compareVer, parseVer, API_URL, HOMEPAGE };
