'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const EventEmitter = require('events');
const paths = require('../paths');
const { ControllerApi } = require('./api');
const { AutoSwitcher } = require('./auto-switch');
const { sleep } = require('../util');

function portFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

async function findFreePort(start, max = 40, exclude = null, cancelled = () => false) {
  if (!Number.isInteger(start) || start < 1) return null;
  for (let p = start; p < start + max && p <= 65535; p++) {
    if (cancelled()) break;
    if (p !== exclude && await portFree(p)) return p;
  }
  return null;
}

// 保存请求的配置值，不能用顺延后的监听端口判断用户是否修改了设置。
function endpoints(s) {
  return { mixed: Number(s.mixedPort) || 7890, controller: Number(s.controllerPort) || 9090, secret: String(s.secret || '') };
}

function matches(a, b) {
  return !!a && a.mixed === b.mixed && a.controller === b.controller && a.secret === b.secret;
}

function cancelledResult() {
  return { ok: false, cancelled: true, error: '内核操作已取消' };
}

/**
 * mihomo sidecar 托管：起停 / 健康检查 / 崩溃重启 / 日志环形缓冲。
 */
class CoreManager extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.proc = null;
    this.pid = null;
    this.status = 'idle'; // idle | starting | running | stopping | error
    this.startedAt = null;
    this.version = null;
    this.lastError = null;
    this.logs = [];
    this.logFile = path.join(paths.subDir('logs'), 'core.log');
    this.restarts = 0;
    this.shouldRun = false;
    this.api = null;
    this.meta = null;
    this.currentPorts = { mixed: null, controller: null };
    this._requested = null;
    this._tail = null;
    this._generation = 0;
    this._interrupt = null;
    this._restartTimer = null;
    this._stableTimer = null;
    this._selectChain = null;
    this._selectWant = null;
    this._userSelectAt = 0;   // 用户最近一次手动切换的时间，巡检器据此避让
    this.autoSwitcher = new AutoSwitcher(this, store);
    this._logBuf = '';
    this._logFlushTimer = null;
    this._logPendingLines = 0;
  }

  /** 磁盘日志按大小滚动，避免 core.log 无限增长撑大便携目录 */
  rotateLogIfNeeded() {
    try {
      const st = fs.statSync(this.logFile);
      if (st.size > 5 * 1024 * 1024) {
        const old = this.logFile + '.1';
        try { fs.rmSync(old, { force: true }); } catch (_) {}
        fs.renameSync(this.logFile, old);
      }
    } catch (_) { /* 文件不存在或无法 stat：忽略 */ }
  }

  pushLog(line, stream = 'stdout') {
    const entry = { t: Date.now(), stream, line: String(line).replace(/\r/g, '') };
    this.logs.push(entry);
    if (this.logs.length > 1200) this.logs.splice(0, this.logs.length - 1200);
    this.emit('log', entry);
    /* 每行都 appendFileSync 等于每行一次 open+write+close 同步系统调用，
       代理繁忙时（mihomo 每建立/关闭连接都打日志）会阻塞整个主进程事件循环。
       改为内存缓冲：攒 250ms 或 64KB 后合并成一次异步写入。 */
    this._logBuf += `[${new Date(entry.t).toISOString()}] ${stream}: ${entry.line}\n`;
    if (this._logBuf.length >= 65536) this.flushLogFile();
    else if (!this._logFlushTimer) this._logFlushTimer = setTimeout(() => this.flushLogFile(), 250);
  }

  /** 落盘缓冲日志；sync=true 用于退出/停止前的最后刷写 */
  flushLogFile(sync = false) {
    if (this._logFlushTimer) { clearTimeout(this._logFlushTimer); this._logFlushTimer = null; }
    const buf = this._logBuf;
    if (!buf) return;
    this._logBuf = '';
    this._logPendingLines += buf.split('\n').length - 1;
    // 每累计 200 行检查一次体积，避免每行都 stat 带来的开销
    if (this._logPendingLines >= 200) { this._logPendingLines = 0; this.rotateLogIfNeeded(); }
    try {
      if (sync) fs.appendFileSync(this.logFile, buf);
      else fs.appendFile(this.logFile, buf, () => {});
    } catch (_) {}
  }

  ensureGeoFiles() {
    const dir = paths.dataDir();
    const targets = [
      ['geoip.metadb', 'geoip.metadb'],
      ['country.mmdb', 'country.mmdb'],
      ['geosite.dat', 'geosite.dat'],
      ['GeoLite2-ASN.mmdb', 'GeoLite2-ASN.mmdb']
    ];
    for (const [src, dst] of targets) {
      const from = paths.geoFile(src);
      const to = path.join(dir, dst);
      try {
        if (fs.existsSync(from) && !fs.existsSync(to)) {
          fs.copyFileSync(from, to);
          this.pushLog(`[wallnut] 已内置 ${dst}`, 'system');
        }
      } catch (err) { this.pushLog(`[wallnut] 复制 ${dst} 失败: ${err.message}`, 'system'); }
    }
  }

  /** 写入生成的 YAML 并返回路径 */
  writeConfig(yaml) {
    const file = paths.configPath();
    const tmp = file + '.tmp';
    // 备份上一份可用配置
    try { if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak'); } catch (_) {}
    fs.writeFileSync(tmp, yaml);
    fs.renameSync(tmp, file);
    return file;
  }

  /** mihomo -t 离线校验 */
  validate(file = paths.configPath()) {
    this.ensureGeoFiles();
    return new Promise((resolve) => {
      const bin = paths.coreBinary();
      if (!fs.existsSync(bin)) return resolve({ ok: false, output: '内核不存在: ' + bin });
      const p = spawn(bin, ['-t', '-d', paths.dataDir(), '-f', file], { windowsHide: true });
      let out = '';
      const timer = setTimeout(() => { try { p.kill(); } catch (_) {} }, 30000);
      p.stdout.on('data', (d) => { out += d.toString(); });
      p.stderr.on('data', (d) => { out += d.toString(); });
      p.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, output: out.trim(), code });
      });
      p.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, output: err.message }); });
    });
  }

  // 所有起停和写配置操作串行执行；stop 同步作废此前的任务，不能跳过实际清理。
  _enqueue(kind, action) {
    const prev = this._tail;
    if (prev && prev.kind === kind && (kind === 'start' || kind === 'restart' || kind === 'stop')) return prev.promise;
    const generation = this._generation;
    const cancelled = () => generation !== this._generation;
    const ready = prev ? prev.promise.catch(() => {}) : Promise.resolve();
    const promise = ready.then(() => (kind !== 'stop' && cancelled()) ? cancelledResult() : action(cancelled));
    const entry = { kind, promise };
    this._tail = entry;
    const done = () => { if (this._tail === entry) this._tail = null; };
    promise.then(done, done);
    return promise;
  }

  // 不让停止被 version/reload 的网络超时阻塞。调用方醒来后还须核对代次和进程。
  async _wait(promise) {
    const interrupted = new Promise((resolve) => { this._interrupt = resolve; });
    try { return await Promise.race([promise, interrupted]); }
    finally { this._interrupt = null; }
  }

  _cancelRestart() {
    clearTimeout(this._restartTimer);
    this._restartTimer = null;
  }

  _clearProcess() {
    clearTimeout(this._stableTimer);
    this._stableTimer = null;
    this.proc = this.pid = this.api = this._requested = null;
    this.startedAt = this.version = null;
    this.currentPorts = { mixed: null, controller: null };
    this._selectWant = this._selectChain = null;
    this.autoSwitcher.stop();
  }

  _fail(error) {
    if (!this.proc) this._clearProcess();
    this.lastError = error;
    this.status = 'error';
    this.emit('status', this.snapshot());
    return { ok: false, error, log: this.logs.slice(-30).map((l) => l.line).join('\n') };
  }

  async start({ configYaml } = {}) {
    this._cancelRestart();
    return this._enqueue('start', (cancelled) => {
      if (!this.proc) this.restarts = 0;
      return this._start(cancelled, configYaml);
    });
  }

  async _start(cancelled, configYaml) {
    if (cancelled()) return cancelledResult();
    if (this.proc) {
      if (this.status === 'running') return { ok: true, already: true, status: this.status };
      return { ok: false, error: '上一个内核进程尚未退出' };
    }
    this._cancelRestart();
    this.shouldRun = true;
    this.status = 'starting';
    this.lastError = null;
    try {
      const bin = paths.coreBinary();
      if (!fs.existsSync(bin)) return this._fail('找不到内核二进制：' + bin);
      this.ensureGeoFiles();
      const requested = endpoints(this.store.get().settings);
      const mixed = await this._wait(findFreePort(requested.mixed, 41, null, cancelled));
      if (cancelled()) return cancelledResult();
      const ctrl = await this._wait(findFreePort(requested.controller, 41, mixed, cancelled));
      if (cancelled()) return cancelledResult();
      const state = this.store.get();
      if (!matches(requested, endpoints(state.settings))) return this._start(cancelled, configYaml);
      if (!mixed || !ctrl) return this._fail('没有可用的混合端口或控制端口');
      if (mixed !== requested.mixed) this.pushLog(`[wallnut] 混合端口 ${requested.mixed} 被占用，改用 ${mixed}`, 'system');
      if (ctrl !== requested.controller) this.pushLog(`[wallnut] 控制端口 ${requested.controller} 被占用，改用 ${ctrl}`, 'system');
      this._requested = requested;
      this.currentPorts = { mixed, controller: ctrl };
      this.api = new ControllerApi(ctrl, requested.secret);
      let yaml = configYaml;
      if (!yaml) {
        const { buildConfig } = require('../config/generate');
        yaml = buildConfig(state, this.currentPorts).yaml;
      } else if (mixed !== requested.mixed || ctrl !== requested.controller) {
        const doc = require('yaml').parseDocument(yaml);
        doc.set('mixed-port', mixed);
        doc.set('external-controller', `127.0.0.1:${ctrl}`);
        yaml = doc.toString();
      }
      const file = this.writeConfig(yaml);
      this.emit('status', this.snapshot());
      if (cancelled()) return cancelledResult();
      const proc = spawn(bin, ['-d', paths.dataDir(), '-f', file], {
        cwd: paths.dataDir(), windowsHide: true, env: { ...process.env }
      });
      this.proc = proc;
      this.pid = proc.pid;
      this._watch(proc);

      const deadline = Date.now() + 20000;
      while (!cancelled() && this.proc === proc && Date.now() < deadline) {
        let v;
        try { v = await this._wait(this.api.version()); } catch (_) {}
        if (cancelled() || this.proc !== proc) break;
        // 启动中设置页可能跳过 apply；不要把已经过期的端点发布为 running。
        if (!matches(requested, endpoints(this.store.get().settings))) return this._restart(cancelled, configYaml);
        if (v) {
          this.version = v.version + (v.meta ? ' meta' : '');
          this.status = 'running';
          this.startedAt = Date.now();
          if (this.restarts) {
            this._stableTimer = setTimeout(() => {
              if (this.proc === proc && this.status === 'running') this.restarts = 0;
            }, 60000);
            this._stableTimer.unref?.();
          }
          this.emit('status', this.snapshot());
          if (cancelled() || this.proc !== proc) return cancelledResult();
          this.autoSwitcher.start();
          return { ok: true, status: 'running', version: this.version, ports: this.currentPorts };
        }
        await this._wait(sleep(400));
      }
      if (cancelled()) return cancelledResult();
      if (this.proc !== proc) return this._fail(this.lastError || '内核启动期间退出');
      throw new Error('内核启动超时（控制器未响应）');
    } catch (err) {
      if (cancelled()) return cancelledResult();
      if (this.proc) {
        const stopped = await this._stop();
        if (cancelled()) return cancelledResult();
        if (!stopped.ok) return stopped;
      }
      return this._fail(err.message);
    }
  }

  _watch(proc) {
    proc.stdout.on('data', (d) => { if (this.proc === proc) this.pushLog(d.toString(), 'stdout'); });
    proc.stderr.on('data', (d) => { if (this.proc === proc) this.pushLog(d.toString(), 'stderr'); });
    const onExit = (code, signal) => {
      if (this.proc !== proc) return;
      const crashed = this.shouldRun && this.status === 'running';
      if (this._interrupt) this._interrupt();
      this._clearProcess();
      this.status = 'idle';
      this.pushLog(`[wallnut] 内核退出 code=${code} signal=${signal || ''}`, 'system');
      this.flushLogFile(true); // 退出原因必须落盘，不能留在缓冲里
      if (crashed) this.scheduleRestart();
      this.emit('status', this.snapshot());
      if (crashed) this.emit('crash', { code, signal: signal || null });
    };
    proc.on('error', (err) => {
      if (this.proc !== proc) return;
      this.lastError = err.message;
      this.pushLog('[wallnut] 进程错误: ' + err.message, 'system');
      if (!proc.pid) onExit(null, null); // spawn 失败不保证触发 exit
    });
    proc.once('exit', onExit);
    proc.once('close', onExit);
  }

  scheduleRestart() {
    if (!this.shouldRun || this.proc || this._restartTimer) return;
    if (this.restarts >= 6) {
      this.shouldRun = false;
      this.pushLog('[wallnut] 连续崩溃，停止自动重启', 'system');
      return;
    }
    this.restarts += 1;
    const delay = Math.min(1000 * Math.pow(2, this.restarts - 1), 15000);
    const timer = setTimeout(() => {
      this._enqueue('auto', async (cancelled) => {
        if (this._restartTimer !== timer || !this.shouldRun || this.proc) return;
        const result = await this._start(cancelled);
        if (!result.ok && !cancelled() && !this.proc) this.scheduleRestart();
      });
    }, delay);
    this._restartTimer = timer;
    this.pushLog(`[wallnut] ${delay}ms 后尝试重启（第 ${this.restarts} 次）`, 'system');
  }

  async stop() {
    this._generation += 1;
    this.shouldRun = false;
    this._cancelRestart();
    if (this._interrupt) this._interrupt();
    return this._enqueue('stop', () => this._stop());
  }

  async _stop() {
    this.shouldRun = false;
    this._cancelRestart();
    this.autoSwitcher.stop();
    const proc = this.proc;
    if (!proc) {
      this._clearProcess();
      this.status = 'idle';
      this.emit('status', this.snapshot());
    } else {
      this.status = 'stopping';
      this.emit('status', this.snapshot());
      // kill 只是发信号，连强杀也必须等到退出；超时保留句柄，禁止重叠启动。
      for (const signal of ['SIGTERM', 'SIGKILL']) {
        if (this.proc !== proc) break;
        try { proc.kill(signal); } catch (_) {}
        const deadline = Date.now() + (signal === 'SIGTERM' ? 5000 : 2000);
        while (this.proc === proc && Date.now() < deadline) await sleep(100);
      }
    }
    this.flushLogFile(true);
    if (proc && this.proc === proc) return this._fail('内核停止超时，进程尚未退出');
    return { ok: true };
  }

  async restart() {
    this._cancelRestart();
    return this._enqueue('restart', (cancelled) => {
      this.restarts = 0;
      return this._restart(cancelled);
    });
  }

  async _restart(cancelled, configYaml) {
    if (cancelled()) return cancelledResult();
    const stopped = await this._stop();
    if (!stopped.ok) return stopped;
    if (cancelled()) return cancelledResult();
    await this._wait(sleep(300));
    return this._start(cancelled, configYaml);
  }

  /** 重新生成配置并热加载（端点变化或失败则重启） */
  async apply(meta) {
    return this._enqueue('apply', async (cancelled) => {
      const { buildConfig } = require('../config/generate');
      const state = this.store.get();
      const proc = this.status === 'running' ? this.proc : null;
      const changed = proc && !matches(this._requested, endpoints(state.settings));
      const built = buildConfig(state, proc && !changed ? this.currentPorts : undefined);
      // 换端点时等旧进程退出、重新探测后再写最终配置。
      const file = changed ? null : this.writeConfig(built.yaml);
      this.meta = built.meta;
      this.emit('meta', built.meta);
      if (cancelled()) return cancelledResult();
      if (!proc) return { ok: true, reloaded: false, restarted: false, meta: built.meta };
      const stale = () => cancelled() || !this.shouldRun || this.proc !== proc;
      if (stale()) return cancelledResult();
      if (!changed) {
        try {
          await this._wait(this.api.reloadConfig(file, { force: true }));
          if (stale()) return cancelledResult();
          this.pushLog('[wallnut] 配置已热加载', 'system');
          return { ok: true, reloaded: true, meta: built.meta };
        } catch (err) {
          if (stale()) return cancelledResult();
          this.pushLog('[wallnut] 热加载失败（' + err.message + '），转为重启内核', 'system');
        }
      }
      if (stale()) return cancelledResult();
      const r = await this._restart(cancelled);
      if (cancelled()) return cancelledResult();
      return { ok: !!r.ok, reloaded: false, restarted: !!r.ok, meta: built.meta, error: r.error };
    });
  }

  /**
   * 热切换某个策略组（selector）的当前节点。
   * 只发 PUT /proxies/{group}，**不重载配置** —— reloadConfig 会重建全部代理并断开
   * 现存连接，正在下载/视频/SSH 会立刻断流。连点多个节点时按 latest-wins 排队，
   * 只有最后点的那次真正执行，避免请求乱序导致「切了 A 结果停在 B」。
   */
  async select(group, name, { retries = 1, timeout = 8000, auto = false } = {}) {
    if (this.status !== 'running' || !this.shouldRun) return { ok: false, error: 'mihomo 未运行' };
    const api = this.api;
    const stale = () => !this.shouldRun || this.status !== 'running' || this.api !== api;
    // 手动切换后 45 秒内巡检器不插手，避免和用户抢方向盘
    if (!auto) this._userSelectAt = Date.now();
    const want = { group, name };
    this._selectWant = want;
    const prev = this._selectChain || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      let lastErr = null;
      for (let i = 0; i <= retries; i += 1) {
        if (stale()) return cancelledResult();
        if (this._selectWant !== want) return { ok: true, skipped: true };
        try {
          await api.select(group, name, timeout);
          if (stale()) return cancelledResult();
          this.pushLog(`[wallnut] 切换「${group}」→ ${name}`, 'system');
          return { ok: true, group, name };
        } catch (err) {
          lastErr = err;
          // 控制器在批量测速/高并发下偶发超时，重试一次即可，不要升级成重载配置
          if (i < retries) await sleep(150);
        }
      }
      return { ok: false, error: (lastErr && lastErr.message) || '切换失败' };
    });
    this._selectChain = run;
    return run;
  }

  controllerCoords() {
    const requested = this._requested || endpoints(this.store.get().settings);
    return { host: '127.0.0.1', port: this.currentPorts.controller || requested.controller, mixedPort: this.currentPorts.mixed, secret: requested.secret };
  }

  snapshot() {
    return {
      status: this.status,
      running: this.status === 'running',
      pid: this.pid,
      version: this.version,
      startedAt: this.startedAt,
      error: this.lastError,
      ports: this.controllerCoords(),
      restarts: this.restarts,
      autoSwitch: this.autoSwitcher ? this.autoSwitcher.summary() : null
    };
  }
}

module.exports = { CoreManager, portFree, findFreePort };
