'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ipcMain, dialog, shell, app, nativeTheme } = require('electron');
const paths = require('./paths');
const { buildConfig, collectNodes } = require('./config/generate');
const { parseSubscriptionText, parseLocalText, dedupeNames, parseUri } = require('./subs/parse');
const { download } = require('./subs/download');
const { parseUserInfo, parseInfoNodes, mergeUsage, describe: describeUsage } = require('./subs/usage');
const { parseRewriteText } = require('./rewrite/remote');
const { SpeedTestRunner } = require('./core/speedtest');
const { detectRegion, allPresets, regionFlag } = require('./regions');
const { setSystemProxy, releaseSystemProxy, syncSystemProxy, readProxyState, isElevated, openProxySettings } = require('./net/system-proxy');
const { pickProxyPort } = require('./net/proxy-port');
const { uid, mergeDeep, sanitizeProxyName, clone } = require('./util');
const autostart = require('./autostart');
const i18n = require('./i18n');
const { notify } = require('./notify');
const { ControllerApi } = require('./core/api');

function publicState(state) {
  const { nodes, ...rest } = state;
  // 订阅体量大：只把统计信息发给渲染层
  const subs = (state.subscriptions || []).map((s) => {
    const { nodes: n, ...sub } = s;
    return { ...sub, nodeCount: (n || []).length };
  });
  // 线上重写规则集只同步元信息，规则本身体量可能很大，留在主进程
  const rewriteRemoteSets = (state.rewriteRemoteSets || []).map(({ rules, ...set }) => ({
    ...set, rulesCount: (rules || []).length
  }));
  return { ...rest, subscriptions: subs, rewriteRemoteSets };
}

function nodeList(state) {
  const collected = collectNodes(state);
  const out = [];
  for (const n of collected.nodes) {
    out.push({
      name: n.name,
      type: n.type,
      server: n.server,
      port: n.port,
      udp: n.udp !== false,
      source: n._src || '',
      sourceId: n._srcId || '',
      region: collected.regionOf.get(n.name) || null
    });
  }
  return out;
}

function regionSummary(state, nodes) {
  const regions = (state.regions || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  return regions.map((r) => {
    const list = nodes.filter((n) => n.region === r.id);
    return {
      id: r.id,
      name: r.name,
      flag: r.flag,
      keywords: r.keywords,
      enabled: r.enabled !== false,
      mode: r.mode || 'select',
      selected: r.selected || null,
      best: r.best || null,
      count: list.length,
      sources: [...new Set(list.map((n) => n.source))],
      nodes: list.map((n) => n.name)
    };
  });
}

function registerIpc({ store, core, rewrite, ca, getWindow, showWindow, quitApp, trayMgr, updater }) {
  const runner = new SpeedTestRunner(new ControllerApi(store.get().settings.controllerPort, store.get().settings.secret));
  let lastTest = null;

  const send = (channel, payload) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
  // 巡检器自动切换成功后推一条提示给界面（不阻塞切换本身）
  core.on('autoswitch', (info) => send('auto:switch', info));
  // 每次巡检的采样结果同步到界面（设置页显示「最近一次检查」，每 30 秒一次，开销可忽略）
  core.on('autoswitch-state', () => send('core', core.snapshot()));
  const refreshApi = () => {
    const c = core.controllerCoords();
    runner.api = new ControllerApi(c.port, c.secret);
  };

  const caSnapshot = async () => {
    if (!ca) return { exists: false, installed: false };
    const status = await ca.status();
    let sha256 = null;
    let validUntil = null;
    try {
      if (fs.existsSync(ca.rootCertPath)) {
        const cert = new crypto.X509Certificate(fs.readFileSync(ca.rootCertPath));
        sha256 = cert.fingerprint256;
        validUntil = cert.validTo;
      }
    } catch (_) {}
    return { exists: fs.existsSync(ca.rootCertPath), installed: status.installed === true, sha256, validUntil };
  };
  const rewriteStatus = async () => ({ ok: true, engine: rewrite ? rewrite.snapshot() : { running: false }, ca: await caSnapshot() });
  const broadcastRewrite = async () => send('rewrite', { engine: rewrite ? rewrite.snapshot() : null, ca: await caSnapshot() });
  // 端口选择与托盘共用（electron/net/proxy-port.js），重写在跑时要指向重写端口。
  const effectiveProxyPort = () => pickProxyPort({ store, core, rewrite });

  const bootstrap = async () => {
    const state = store.get();
    const nodes = nodeList(state);
    refreshApi();
    const [sp, elevated] = await Promise.all([readProxyState(), isElevated()]);
    return {
      state: publicState(state),
      nodes,
      regions: regionSummary(state, nodes),
      presets: allPresets(),
      core: core.snapshot(),
      rewrite: rewrite ? rewrite.snapshot() : { running: false },
      ca: await caSnapshot(),
      systemProxy: sp,
      elevated,
      theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
      paths: {
        dataDir: paths.dataDir(),
        config: paths.configPath(),
        core: paths.coreBinary(),
        exists: fs.existsSync(paths.coreBinary())
      },
      lastTest,
      version: app.getVersion(),
      update: updater ? updater.snapshot() : null,
      portable: process.env.WALLNUT_PORTABLE === '1'
    };
  };

  const broadcastState = () => {
    const state = store.get();
    const nodes = nodeList(state);
    send('state', { state: publicState(state), nodes, regions: regionSummary(state, nodes) });
  };

  /* ---------------- 应用级 ---------------- */
  ipcMain.handle('app:bootstrap', bootstrap);

  /* 更新检查：结果主进程缓存，界面只读快照；启动自动检查由 main.js 触发 */
  ipcMain.handle('app:updateCheck', async (_e, { force = true } = {}) => (updater ? updater.check({ force }) : null));
  ipcMain.handle('app:updateDismiss', async (_e, { version, clear } = {}) => (updater ? updater.dismiss(version, { clear: clear === true }) : null));

  // 同一轮释放、停监听和提交开关之间，不能插入另一个 IPC 接管请求。
  let switchQueue = Promise.resolve();
  const handleSwitch = (channel, handler) => ipcMain.handle(channel, (...args) => {
    switchQueue = switchQueue.then(() => handler(...args)).catch((err) => ({ ok: false, error: err.message }));
    return switchQueue;
  });
  const releaseProxy = async () => {
    const sp = await releaseSystemProxy({ port: effectiveProxyPort() });
    if (!sp.ok) return { ok: false, error: '系统代理释放失败：' + (sp.error || '未知错误') };
    return { ok: true, proxyChange: sp.skipped ? null : 'off', skipped: !!sp.skipped };
  };
  const stopRewrite = async () => {
    // _onStoreChange 会因禁用或端口变更自行关监听，故释放成功前不能提交这些设置。
    const sp = await releaseProxy();
    if (!sp.ok) return sp;
    let r;
    try { r = await rewrite.stop(); }
    catch (err) { r = { ok: false, error: err.message }; }
    const running = rewrite.snapshot().running;
    store.update((d) => {
      d.settings.systemProxy = false;
      d.settings.rewriteEnabled = running;
    });
    if (!r.ok || running) return { ok: false, error: '重写引擎：' + (r.error || '停止失败') };
    return { ...r, ...sp };
  };
  const startRewrite = async (keepExternal = false) => {
    if (!store.get().settings.rewriteEnabled) store.update((d) => { d.settings.rewriteEnabled = true; });
    let r;
    try { r = await rewrite.start(); }
    catch (err) { r = { ok: false, error: err.message }; }
    const running = rewrite.snapshot().running;
    if (!r.ok || !running) {
      store.update((d) => { d.settings.rewriteEnabled = running; });
      return { ok: false, error: '重写引擎：' + (r.error || '启动失败') };
    }
    if (!core.snapshot().running) {
      return { ...r, ok: false, error: '重写已启动，但内核未运行，未自动开启系统代理' };
    }
    if (keepExternal) return { ...r, skipped: true, proxyChange: null };
    const owned = store.get().settings.systemProxy;
    const options = { port: effectiveProxyPort() };
    const sp = owned ? await syncSystemProxy(options) : await setSystemProxy(true, options);
    if (!sp.ok || sp.skipped) {
      // 监听仍然有效；代理写入失败不能宣称已接管，也不能先关可能正在使用的监听。
      if (sp.skipped) store.update((d) => { d.settings.systemProxy = false; });
      return { ...r, ok: false, error: '重写已启动，但系统代理未切换：' + (sp.error || '已由其他程序接管') };
    }
    if (!owned) store.update((d) => { d.settings.systemProxy = true; });
    return { ...r, proxyChange: owned ? null : 'on' };
  };
  const applySettings = async (previousTun, tunChanged) => {
    let applied;
    try {
      applied = await core.apply();
      if (!applied || !applied.ok) throw new Error((applied && applied.error) || '内核配置应用失败');
      if (tunChanged && applied.reloaded === false && !applied.restarted && core.snapshot().running) {
        const r = await core.restart();
        if (!r || !r.ok) throw new Error((r && r.error) || '内核重启失败');
        applied = { ...applied, restarted: true };
      }
      if (applied.restarted) refreshApi();
      return { ok: true, applied };
    } catch (err) {
      if (tunChanged) {
        store.update((d) => { d.settings.tunEnabled = previousTun; });
        broadcastState();
      }
      return { ok: false, error: err.message, applied };
    }
  };

  handleSwitch('app:settings:save', async (_e, patch) => {
    const prev = clone(store.get().settings);
    const has = (k) => patch && Object.prototype.hasOwnProperty.call(patch, k);
    const next = mergeDeep(clone(prev), patch || {});
    // 保存同值不切代理；监听状态与目标不符时仍可重试或纠正。
    const engine = rewrite && (has('rewriteEnabled') || (has('rewritePort') && next.rewriteEnabled)) && rewrite.snapshot();
    const moveListener = engine && next.rewriteEnabled && engine.running &&
      (Number(engine.port) || Number(prev.rewritePort) || 8890) !== (Number(next.rewritePort) || 8890);
    const changeRewrite = engine && (moveListener || engine.running !== !!next.rewriteEnabled ||
      (next.rewriteEnabled && !prev.rewriteEnabled));
    let proxyChange = null, tunAutoEnabled = false, tunNeedsAdminFlag = false;
    if (changeRewrite && (!next.rewriteEnabled || moveListener)) {
      const stopped = await stopRewrite();
      if (!stopped.ok) { broadcastState(); await broadcastRewrite(); return stopped; }
      proxyChange = stopped.proxyChange;
    }
    store.update((d) => {
      const systemProxy = d.settings.systemProxy;
      d.settings = mergeDeep(d.settings, patch || {});
      // 接管状态只由系统代理操作的实际结果决定，不能由旧设置快照覆盖。
      d.settings.systemProxy = systemProxy;
    });
    // 自动切换的开关/间隔/阈值改动即时生效
    try { if (core.autoSwitcher) core.autoSwitcher.reconfigure(); } catch (_) {}
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'language')) {
      i18n.setLanguage(store.get().settings.language || 'zh-CN');
      try { if (trayMgr) trayMgr.refresh(true); } catch (_) {}
    }
    broadcastState();
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'launchAtLogin')) {
      const r = autostart.apply(patch.launchAtLogin === true);
      if (!r.ok) return { ok: false, error: '开机自启动设置失败：' + (r.error || '未知错误') };
    }
    if (changeRewrite) {
      if (next.rewriteEnabled) {
        const r = await startRewrite(moveListener ? !proxyChange : prev.rewriteEnabled && !prev.systemProxy);
        if (!r.ok) { broadcastState(); await broadcastRewrite(); return r; }
        proxyChange = r.proxyChange;
      } else if (!store.get().settings.tunEnabled) {
        // 释放并停监听后再交回 TUN；和同一批其他设置一起应用一次。
        if (await isElevated()) {
          store.update((d) => { d.settings.tunEnabled = true; });
          tunAutoEnabled = true;
        } else {
          tunNeedsAdminFlag = true;
        }
      }
      await broadcastRewrite();
      broadcastState();
    }
    const needRestart = ['mixedPort', 'controllerPort', 'secret', 'mode', 'logLevel', 'allowLan', 'ipv6', 'tunEnabled', 'tunStack', 'strictRoute', 'dns', 'unifiedDelay', 'findProcessMode']
      .some((k) => JSON.stringify(prev[k]) !== JSON.stringify(store.get().settings[k]));
    if (needRestart && core.snapshot().running) {
      const r = await applySettings(prev.tunEnabled, prev.tunEnabled !== store.get().settings.tunEnabled);
      if (!r.ok) return { ...r, proxyChange };
      return { ...r, proxyChange, tunAutoEnabled, tunNeedsAdmin: tunNeedsAdminFlag };
    }
    return { ok: true, proxyChange, tunAutoEnabled, tunNeedsAdmin: tunNeedsAdminFlag };
  });

  ipcMain.handle('app:openExternal', async (_e, url) => {
    if (!/^https?:\/\//i.test(String(url || ''))) return { ok: false, error: '仅允许 http/https 链接' };
    await shell.openExternal(url);
    return { ok: true };
  });

  ipcMain.handle('app:openDataDir', async () => { await shell.openPath(paths.dataDir()); return { ok: true }; });
  ipcMain.handle('app:trayReinit', async () => {
    const r = trayMgr ? trayMgr.reinit() : { ok: false };
    const visible = !!r.visible;
    return { ...r, hint: visible ? '托盘图标已显示' : '图标已重建，但 Windows 把它放在 ^ 溢出区，点 ^ 可查看' };
  });

  ipcMain.handle('app:openTaskbarSettings', async () => {
    await shell.openExternal('ms-settings:taskbar');
    return { ok: true };
  });
  ipcMain.handle('app:showWindow', async () => { showWindow && showWindow(); return { ok: true }; });
  ipcMain.handle('app:quit', async () => { quitApp ? quitApp() : app.quit(); return { ok: true }; });

  ipcMain.handle('app:autostart', async (_e, { enable } = {}) => {
    const r = autostart.apply(!!enable);
    if (r.ok) store.update((d) => { d.settings.launchAtLogin = !!enable; });
    if (!r.ok) notify({ title: 'Wallnut', body: '开机自启动设置失败：' + (r.error || '未知错误') });
    return r;
  });

  ipcMain.handle('app:autostartStatus', async () => autostart.status());

  ipcMain.handle('app:notifyTest', async () => {
    const r = notify({ title: 'Wallnut 通知测试', body: '看到这条说明系统通知与托盘链路正常。' });
    return { ok: r.ok, via: r.via, supported: require('electron').Notification.isSupported() };
  });
  ipcMain.handle('app:openProxySettings', async () => { await openProxySettings(); return { ok: true }; });

  ipcMain.handle('app:pickFile', async (_e, kind = 'sub') => {
    const win = getWindow();
    const r = await dialog.showOpenDialog(win, {
      title: kind === 'sub' ? '选择订阅配置文件' : '选择文件',
      properties: ['openFile'],
      filters: [{ name: '配置文件', extensions: ['yaml', 'yml', 'conf', 'txt', 'json'] }, { name: '全部文件', extensions: ['*'] }]
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    return { ok: true, path: r.filePaths[0], text: fs.readFileSync(r.filePaths[0], 'utf8') };
  });

  ipcMain.handle('app:theme', async (_e, theme) => {
    const t = ['light', 'dark', 'system'].includes(theme) ? theme : 'system';
    nativeTheme.themeSource = t;
    store.update((d) => { d.ui = { ...(d.ui || {}), theme: t }; });
    return { ok: true, dark: nativeTheme.shouldUseDarkColors };
  });

  ipcMain.handle('app:copyText', async (_e, text) => {
    require('electron').clipboard.writeText(String(text || ''));
    return { ok: true };
  });

  /* ---------------- 订阅 ---------------- */
  // store.update 会克隆整个状态，不能用订阅对象身份或毫秒时间判定先后。
  // 改址与旧地址刷新分开排序；改址提交时换代，A → B → A 也不会接收旧请求。
  const subVersions = new Map();
  let requestSeq = 0;
  const versionOf = (id) => {
    if (!subVersions.has(id)) subVersions.set(id, { save: 0, update: 0, usage: 0 });
    return subVersions.get(id);
  };
  const currentSub = (id, version, url) => subVersions.get(id) === version &&
    store.get().subscriptions.find((s) => s.id === id && s.url === url);
  const staleSub = () => ({ ok: false, skipped: true, error: '订阅已变化或有更新的请求，已忽略旧结果' });
  const applySub = async (id, { candidate } = {}) => {
    const sub = store.get().subscriptions.find((s) => s.id === id);
    if (!sub) return { ok: false, error: '订阅不存在' };
    const source = candidate || sub;
    const started = Date.now();
    let version = versionOf(id);
    const lane = candidate ? 'save' : 'update';
    const seq = ++requestSeq;
    version[lane] = seq;
    const valid = () => version[lane] === seq && currentSub(id, version, sub.url);
    let parsed, info, merged;
    try {
      const res = await download(source.url, { timeout: 25000, insecure: source.insecure === true });
      if (!valid()) return staleSub();
      parsed = parseSubscriptionText(res.text, source.name);
      // 仅有账户信息而没有可用节点，也不能覆盖原订阅。
      info = parseInfoNodes(parsed.nodes);
      if (!info.nodes.length) throw new Error(parsed.warnings.join('；') || '未解析到节点');
      merged = mergeUsage(parseUserInfo(res.headers), info.traffic);
    } catch (err) {
      if (!valid()) return staleSub();
      if (!candidate) {
        store.update((d) => {
          const s = d.subscriptions.find((x) => x.id === id);
          s.lastError = err.message;
          s.lastAttemptAt = Date.now();
        });
        broadcastState();
      }
      return { ok: false, error: err.message, format: parsed && parsed.format };
    }
    const changed = source.url !== sub.url;
    if (candidate) {
      // 下载期间单独切换过开关，只提交候选的其他字段。
      if (version.toggle > seq) delete candidate.enabled;
      version = { save: seq, update: seq, usage: changed ? 0 : version.usage };
      subVersions.set(id, version);
    }
    store.update((d) => {
      const s = d.subscriptions.find((x) => x.id === id);
      if (candidate) Object.assign(s, candidate);
      s.nodes = info.nodes;
      s.format = parsed.format;
      s.updatedAt = Date.now();
      s.lastAttemptAt = Date.now();
      s.lastError = null;
      s.nodeCount = info.nodes.length;
      s.remoteInfo = parsed.remotes || null;
      s.infoNodes = info.junk;
      // 同一地址的节点刷新不能覆盖随后发起且已完成的流量查询。
      if (changed || (merged && seq > version.usage)) {
        s.traffic = merged || null;
        version.usage = seq;
      }
    });
    broadcastState();
    const applied = await core.apply();
    const latest = currentSub(id, version, source.url);
    if (!latest || version.update !== seq) return staleSub();
    return {
      ok: !!(applied && applied.ok), error: applied && applied.ok ? undefined : (applied && applied.error) || '内核配置应用失败',
      format: parsed.format, nodeCount: info.nodes.length,
      infoNodes: info.junk.length, traffic: latest.traffic || null,
      warnings: parsed.warnings, applied, ms: Date.now() - started
    };
  };

  ipcMain.handle('sub:add', async (_e, { name, url, insecure }) => {
    if (!/^(https?|file):\/\//i.test(String(url || '')) && !fs.existsSync(String(url || ''))) {
      return { ok: false, error: '订阅地址需要是 http(s) 链接或本地文件路径' };
    }
    const id = uid('sub');
    store.update((d) => {
      d.subscriptions.push({
        id, name: sanitizeProxyName(name || '订阅', '订阅'), url: String(url),
        enabled: true, insecure: insecure === true, interval: Number(d.settings.subscriptionInterval ?? 1440),
        createdAt: Date.now(), nodes: [], nodeCount: 0
      });
    });
    const r = await applySub(id);
    if (!r.ok) return { ...r, id };
    return { ...r, id };
  });

  ipcMain.handle('sub:importText', async (_e, { name, text, url }) => {
    const id = uid('sub');
    const parsed = parseSubscriptionText(text, name);
    if (!parsed.nodes.length) return { ok: false, error: parsed.warnings.join('；') || '未解析到节点', format: parsed.format };
    // 粘贴导入的配置里同样可能有信息节点，一并分离出来当作用量
    const info = parseInfoNodes(parsed.nodes);
    if (!info.nodes.length) return { ok: false, error: '只解析到账户信息节点，没有可用节点', format: parsed.format };
    store.update((d) => {
      d.subscriptions.push({
        id, name: sanitizeProxyName(name || '导入配置', '导入配置'), url: url || ('inline:' + id),
        enabled: true, interval: 0, createdAt: Date.now(),
        nodes: info.nodes, nodeCount: info.nodes.length, format: parsed.format, updatedAt: Date.now(),
        remoteInfo: parsed.remotes || null, infoNodes: info.junk,
        traffic: mergeUsage(parseUserInfo({}), info.traffic) || null
      });
    });
    broadcastState();
    const applied = await core.apply();
    return { ok: true, id, nodeCount: info.nodes.length, format: parsed.format, warnings: parsed.warnings, applied };
  });

  ipcMain.handle('sub:update', async (_e, { id }) => {
    try { return await applySub(id); } catch (err) { return { ok: false, error: err.message }; }
  });

  ipcMain.handle('sub:updateAll', async () => {
    const results = [];
    for (const s of store.get().subscriptions.filter((x) => x.url && /^http/i.test(x.url))) {
      try { results.push({ id: s.id, name: s.name, ...(await applySub(s.id)) }); }
      catch (err) { results.push({ id: s.id, name: s.name, ok: false, error: err.message }); }
    }
    return { ok: true, results };
  });

  /**
   * 查询某订阅的剩余流量：只请求响应头，不下载订阅正文，开销极小。
   * 机场没返回 subscription-userinfo 时返回 skipped，界面据此显示「不支持」。
   */
  const queryUsage = async (id) => {
    const sub = store.get().subscriptions.find((s) => s.id === id);
    if (!sub) return { ok: false, error: '订阅不存在，可能已被删除' };
    if (!/^https?:\/\//i.test(String(sub.url || ''))) {
      return { ok: true, skipped: true, reason: '本地/内联订阅没有流量信息' };
    }
    const version = versionOf(id);
    const seq = ++requestSeq;
    version.query = seq;
    const valid = () => version.query === seq && seq >= version.usage && currentSub(id, version, sub.url);
    try {
      const res = await download(sub.url, { timeout: 15000, insecure: sub.insecure === true, headersOnly: true });
      const latest = valid();
      if (!latest) return staleSub();
      const usage = parseUserInfo(res.headers);
      const cached = latest.traffic || null;
      if (!usage) {
        // 机场没给响应头（一次性订阅链接很常见）。上次更新订阅时若从信息节点读到了用量，
        // 就继续用它并标注来源，而不是直接判定「无法查询」。
        if (cached && (cached.remain != null || cached.resetDays != null || cached.expireAt || cached.expireText)) {
          return {
            ok: true, traffic: cached, text: describeUsage(cached), source: cached.source || 'node',
            note: '该机场不返回 subscription-userinfo，用量取自订阅内的信息节点（更新订阅时获取）'
          };
        }
        return { ok: true, skipped: true, reason: '订阅服务器未返回 subscription-userinfo 头，订阅内也没有信息节点，无法查询流量' };
      }
      // 响应头是权威数据，但要保住信息节点提供的重置天数 / 到期文案（不带数值，避免口径打架）
      const supplement = cached && (cached.resetDays != null || cached.expireText || cached.site)
        ? { resetDays: cached.resetDays, expireText: cached.expireText, site: cached.site, remain: null, total: 0, expireAt: null, webPage: cached.webPage || null }
        : null;
      const merged = mergeUsage(usage, supplement);
      store.update((d) => {
        const s = d.subscriptions.find((x) => x.id === id);
        s.traffic = merged;
        version.usage = seq;
      });
      return { ok: true, traffic: merged, text: describeUsage(merged), source: merged.source };
    } catch (err) {
      if (!valid()) return staleSub();
      return { ok: false, error: err.message };
    }
  };

  ipcMain.handle('sub:usage', async (_e, { id, all } = {}) => {
    const ids = id ? [id] : (all === false ? [] : store.get().subscriptions.map((s) => s.id));
    const results = [];
    for (const sid of ids) results.push({ id: sid, ...(await queryUsage(sid)) });
    broadcastState();
    return { ok: true, results };
  });

  /** 启动/定时调用：只刷新「没有流量信息或已过期太久」的订阅 */
  const refreshStaleUsage = async (minAgeMs = 3600e3) => {
    const list = store.get().subscriptions.filter((s) => /^https?:\/\//i.test(String(s.url || ''))
      && (!s.traffic || !s.traffic.at || Date.now() - s.traffic.at > minAgeMs
        // 信息节点只给剩余额度、没有总额度：启动后补查一次响应头，把「涌浪」条变成真实百分比
        || (!s.traffic.total && s.traffic.source !== 'header')));
    const out = [];
    for (const s of list) out.push({ id: s.id, ...(await queryUsage(s.id)) });
    if (out.length) broadcastState();
    return out;
  };

  ipcMain.handle('sub:remove', async (_e, { id }) => {
    subVersions.delete(id);
    store.update((d) => { d.subscriptions = d.subscriptions.filter((s) => s.id !== id); });
    broadcastState();
    return applySettings();
  });

  ipcMain.handle('sub:toggle', async (_e, { id, enabled }) => {
    store.update((d) => {
      const s = d.subscriptions.find((x) => x.id === id);
      if (s) {
        s.enabled = !!enabled;
        versionOf(id).toggle = ++requestSeq;
      }
    });
    broadcastState();
    return applySettings();
  });

  ipcMain.handle('sub:save', async (_e, { id, name, url, interval, insecure, enabled } = {}) => {
    const current = (store.get().subscriptions || []).find((s) => s.id === id);
    if (!current) return { ok: false, error: '订阅不存在，可能已被删除' };
    const nextName = String(name == null ? current.name : name).trim();
    if (!nextName) return { ok: false, error: '请填写订阅名称' };
    const inline = String(current.url || '').startsWith('inline:');
    const nextUrl = inline && url == null ? current.url : String(url == null ? current.url : url).trim();
    if (!inline || url != null) {
      if (!/^https?:\/\//i.test(nextUrl) && !fs.existsSync(nextUrl)) {
        return { ok: false, error: '订阅地址需要是 http(s) 链接或本地文件路径' };
      }
    }
    const mins = Number(interval ?? current.interval ?? store.get().settings.subscriptionInterval ?? 1440);
    if (!Number.isFinite(mins) || mins < 0 || mins > 10080) return { ok: false, error: '更新间隔需要是 0-10080 分钟' };
    const urlChanged = String(current.url || '') !== nextUrl;
    const candidate = {
      name: sanitizeProxyName(nextName, '订阅'), url: nextUrl, interval: mins,
      insecure: insecure == null ? current.insecure === true : insecure === true
    };
    if (enabled != null) candidate.enabled = !!enabled;
    if (urlChanged || candidate.insecure !== (current.insecure === true)) {
      const r = await applySub(id, { candidate });
      return { ok: r.ok, urlChanged, nodeCount: r.nodeCount, format: r.format, warnings: r.warnings || [], error: r.error };
    }
    versionOf(id).save = ++requestSeq;
    store.update((d) => { Object.assign(d.subscriptions.find((x) => x.id === id), candidate); });
    broadcastState();
    const applied = await core.apply();
    return { ok: applied.ok, error: applied.error, urlChanged: false };
  });

  ipcMain.handle('sub:preview', async (_e, { url, insecure }) => {
    try {
      const res = await download(url, { timeout: 20000, insecure: insecure === true });
      const parsed = parseSubscriptionText(res.text, '预览');
      return { ok: true, format: parsed.format, nodeCount: parsed.nodes.length, warnings: parsed.warnings, sample: parsed.nodes.slice(0, 5).map((n) => n.name), remotes: parsed.remotes || null, usage: parseUserInfo(res.headers) };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  /* ---------------- 订阅节点编辑 ---------------- */
  const stripDedupeSuffix = (name) => String(name || '').replace(/ #\d+$/, '');

  /** 在订阅里定位原始节点；渲染层看到的名字可能带全局去重后缀「 #2」 */
  /** 节点改名后同步地区组的 selected/best 引用，避免策略仍指向旧名 */
  const remapRegionNode = (d, oldName, newName) => {
    if (!oldName || oldName === newName) return;
    for (const r of d.regions || []) {
      if (r.selected === oldName) r.selected = newName;
      if (r.best === oldName) r.best = newName;
    }
  };

  const resolveSubNode = (sub, name) => {
    if (!sub || !Array.isArray(sub.nodes)) return null;
    const exact = sub.nodes.filter((n) => n.name === name);
    if (exact.length > 1) return { ambiguous: true };
    if (exact.length === 1) return { index: sub.nodes.indexOf(exact[0]), node: exact[0] };
    const base = stripDedupeSuffix(name);
    const cands = sub.nodes.filter((n) => n.name === base);
    if (cands.length > 1) return { ambiguous: true };
    if (cands.length === 1) return { index: sub.nodes.indexOf(cands[0]), node: cands[0] };
    return null;
  };

  const nameTakenElsewhere = (state, subId, index, name) => {
    const lower = String(name || '').toLowerCase();
    for (const sub of state.subscriptions || []) {
      if ((sub.nodes || []).some((n, i) => !(sub.id === subId && i === index) && String(n.name || '').toLowerCase() === lower)) return true;
    }
    for (const n of state.localNodes || []) {
      if (String(n.name || '').toLowerCase() === lower) return true;
    }
    return false;
  };

  ipcMain.handle('sub:node:get', async (_e, { subId, name } = {}) => {
    const sub = store.get().subscriptions.find((s) => s.id === subId);
    if (!sub) return { ok: false, error: '订阅不存在' };
    const found = resolveSubNode(sub, name);
    if (!found || found.ambiguous) return { ok: false, error: found && found.ambiguous ? '该订阅内存在重名节点，暂不支持编辑' : '节点不存在，可能已被订阅更新覆盖' };
    return { ok: true, subName: sub.name, subEnabled: sub.enabled !== false, node: { ...found.node } };
  });

  ipcMain.handle('sub:node:save', async (_e, { subId, name, node } = {}) => {
    const sub = store.get().subscriptions.find((s) => s.id === subId);
    if (!sub) return { ok: false, error: '订阅不存在' };
    const found = resolveSubNode(sub, name);
    if (!found || found.ambiguous) return { ok: false, error: found && found.ambiguous ? '该订阅内存在重名节点，暂不支持编辑' : '节点不存在，可能已被订阅更新覆盖' };
    const rec = node && typeof node === 'object' ? node : {};
    const old = found.node;
    const newName = sanitizeProxyName(rec.name || old.name, old.name);
    const server = String(rec.server || '').trim();
    const port = Number(rec.port);
    const type = String(rec.type || old.type || '').trim().toLowerCase();
    if (!server) return { ok: false, error: '服务器不能为空' };
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: '端口需要是 1-65535 的整数' };
    if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(type)) return { ok: false, error: '协议类型无效' };
    if (newName.toLowerCase() !== old.name.toLowerCase()) {
      const st = store.get();
      if (nameTakenElsewhere(st, sub.id, found.index, newName)) return { ok: false, error: `已有节点使用名称「${newName}」，mihomo 不允许重名` };
    }
    const merged = { ...old, name: newName, type, server, port, udp: rec.udp !== false, enabled: rec.enabled !== false };
    for (const key of ['password', 'uuid', 'username', 'cipher', 'sni', 'servername', 'alterId']) {
      if (Object.prototype.hasOwnProperty.call(rec, key) && rec[key] !== undefined) merged[key] = rec[key];
    }
    delete merged.raw;
    store.update((d) => {
      const s = d.subscriptions.find((x) => x.id === subId);
      if (!s || !Array.isArray(s.nodes)) return;
      if (s.nodes[found.index]) s.nodes[found.index] = merged;
      else {
        const i = s.nodes.findIndex((n) => n.name === old.name);
        if (i >= 0) s.nodes[i] = merged;
      }
      remapRegionNode(d, old.name, merged.name);
    });
    broadcastState();
    const applied = await core.apply();
    return { ok: true, name: merged.name, applied };
  });

  /* ---------------- 本地节点 server_local ---------------- */
  ipcMain.handle('local:importText', async (_e, { text }) => {
    const r = parseLocalText(text);
    const nodes = (r.nodes || []).map((n) => ({ ...n, id: uid('ln'), enabled: true }));
    return { ok: nodes.length > 0, nodes: nodes.map((n) => ({ name: n.name, type: n.type, server: n.server, port: n.port, id: n.id, raw: n })), warnings: r.warnings, format: r.format, remotes: r.remotes || null };
  });

  ipcMain.handle('local:save', async (_e, { node }) => {
    if (!node || typeof node !== 'object') return { ok: false, error: '节点数据无效' };
    const server = String(node.server || '').trim();
    const port = Number(node.port);
    if (!server) return { ok: false, error: '服务器不能为空' };
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: '端口需要是 1-65535 的整数' };
    const existing = (store.get().localNodes || []).find((x) => x.id === node.id);
    const name = sanitizeProxyName(node.name || `${server}:${port}`, `${server}:${port}`);
    if (existing && name.toLowerCase() !== String(existing.name || '').toLowerCase()) {
      const taken = (store.get().localNodes || []).some((x) => x.id !== existing.id && String(x.name || '').toLowerCase() === name.toLowerCase())
        || (store.get().subscriptions || []).some((s) => (s.nodes || []).some((n) => String(n.name || '').toLowerCase() === name.toLowerCase()));
      if (taken) return { ok: false, error: `已有节点使用名称「${name}」，mihomo 不允许重名` };
    }
    store.update((d) => {
      const clean = { ...node, name, server, port };
      delete clean.raw;
      const current = (d.localNodes || []).find((x) => x.id === node.id);
      if (current) Object.assign(current, clean);
      else d.localNodes.push({ ...clean, id: clean.id || uid('ln'), enabled: clean.enabled !== false });
      remapRegionNode(d, existing && existing.name, name);
    });
    broadcastState();
    await core.apply();
    return { ok: true, name };
  });

  ipcMain.handle('local:remove', async (_e, { id }) => {
    store.update((d) => { d.localNodes = (d.localNodes || []).filter((x) => x.id !== id); });
    broadcastState();
    await core.apply();
    return { ok: true };
  });

  ipcMain.handle('local:testText', async (_e, { text }) => {
    const parsed = parseLocalText(text);
    return { ok: parsed.nodes.length > 0, count: parsed.nodes.length, warnings: parsed.warnings, nodes: parsed.nodes.map((n) => `[${n.type}] ${n.name} → ${n.server}:${n.port}`) };
  });

  /* ---------------- 地区 ---------------- */
  ipcMain.handle('region:save', async (_e, { region } = {}) => {
    if (!region || typeof region !== 'object') return { ok: false, error: '参数不完整' };
    const before = (store.get().regions || []).find((r) => r.id === region.id) || null;
    store.update((d) => {
      const idx = (d.regions || []).findIndex((r) => r.id === region.id);
      if (idx >= 0) d.regions[idx] = { ...d.regions[idx], ...region };
      else d.regions.push({ ...region, id: region.id || uid('rg'), order: d.regions.length, enabled: true });
    });
    broadcastState();
    /* 只有「组结构」变化才重建配置：reloadConfig 会断开所有现存连接。
       selected/best/order 之类的元数据变化不需要重载 —— 切换节点走热切换。 */
    const META_ONLY = new Set(['selected', 'best', 'order', 'count', 'sources']);
    const changed = Object.keys(region).filter(
      (k) => !META_ONLY.has(k) && JSON.stringify((before || {})[k]) !== JSON.stringify(region[k])
    );
    const structural = !before || changed.length > 0;
    if (structural) await core.apply();
    return { ok: true, applied: structural };
  });

  ipcMain.handle('region:remove', async (_e, { id }) => {
    store.update((d) => { d.regions = d.regions.filter((r) => r.id !== id); });
    broadcastState();
    await core.apply();
    return { ok: true };
  });

  ipcMain.handle('region:presetAdd', async (_e, { presetId }) => {
    const preset = allPresets().find((p) => p.id === presetId);
    if (!preset) return { ok: false, error: '未知地区' };
    if (store.get().regions.some((r) => r.id === preset.id)) return { ok: false, error: '该地区已存在' };
    store.update((d) => {
      d.regions.push({ ...preset, enabled: true, order: d.regions.length, mode: 'select', selected: null, best: null });
    });
    broadcastState();
    await core.apply();
    return { ok: true };
  });

  /** 应用某地区的最快节点；auto 组会先转为手动组 */
  ipcMain.handle('region:applyFastest', async (_e, { id, name, forceManual = true }) => {
    if (!core.snapshot().running) return { ok: false, error: 'mihomo 未运行，无法切换策略。请先在首页点击连接。' };
    const state = store.get();
    const region = state.regions.find((r) => r.id === id);
    if (!region) return { ok: false, error: '地区不存在' };
    const collected = collectNodes(state);
    const groupName = region.name;
    if (region.mode === 'auto' && forceManual) {
      store.update((d) => {
        const r = d.regions.find((x) => x.id === id);
        if (r) { r.mode = 'select'; r.selected = name; r.best = name; }
      });
      broadcastState();
      const result = await applySettings();
      if (!result.ok) return result;
      if (!result.applied.restarted) refreshApi();
      return { ...result, switched: 'manual' };
    }
    store.update((d) => {
      const r = d.regions.find((x) => x.id === id);
      if (r) { r.selected = name; r.best = name; }
    });
    broadcastState();
    refreshApi();
    // 热切换（带重试与串行化），不重载配置
    const r = await core.select(groupName, name);
    return r.ok ? { ok: true, group: groupName, name } : { ok: false, error: r.error };
  });

  /**
   * 节点热切换统一入口：只改 selector 的当前节点，不重载配置，不断流。
   * 组类型是 url-test/fallback 时 mihomo 不允许 PUT，会返回明确错误（前端可回退到
   * 「改模式 + 重建配置」那条路）。
   */
  ipcMain.handle('proxy:select', async (_e, { group, name, regionId = null } = {}) => {
    if (!core.snapshot().running) return { ok: false, error: 'mihomo 未运行，无法切换策略。请先在首页点击连接。' };
    const g = String(group || '').trim();
    const n = String(name || '').trim();
    if (!g || !n) return { ok: false, error: '参数不完整' };
    const r = await core.select(g, n);
    if (r.ok && !r.skipped) {
      /* 同步地区的 selected 元数据：配置重新生成时 select 组的默认选中项要跟上，
         否则下一次 apply（改规则/订阅更新）会把用户的选择跳回去。 */
      const regions = store.get().regions || [];
      const region = regionId ? regions.find((x) => x.id === regionId) : regions.find((x) => x.name === g);
      if (region && region.mode !== 'auto' && region.selected !== n) {
        store.update((d) => {
          const rr = d.regions.find((x) => x.id === region.id);
          if (rr) rr.selected = n;
        });
      } else {
        broadcastState();
      }
    }
    return r;
  });

  /* ---------------- 规则 ---------------- */
  ipcMain.handle('rule:save', async (_e, { rules }) => {
    store.update((d) => { d.rules = Array.isArray(rules) ? rules : []; });
    broadcastState();
    const applied = await core.apply();
    return { ok: true, applied };
  });

  ipcMain.handle('ruleprovider:save', async (_e, { provider }) => {
    store.update((d) => {
      const idx = d.ruleProviders.findIndex((p) => p.id === provider.id);
      const rec = {
        id: provider.id || uid('rp'),
        name: provider.name || '远程规则集',
        url: provider.url || '',
        behavior: provider.behavior || 'domain',
        format: provider.format === 'text' ? 'text' : 'yaml',
        interval: Number(provider.interval) || 86400,
        target: provider.target || d.settings.defaultTarget,
        enabled: provider.enabled !== false,
        updatedAt: provider.updatedAt || null
      };
      if (idx >= 0) d.ruleProviders[idx] = { ...d.ruleProviders[idx], ...rec };
      else d.ruleProviders.push(rec);
      return d;
    });
    broadcastState();
    const applied = await core.apply();
    return { ok: true, applied };
  });

  ipcMain.handle('ruleprovider:remove', async (_e, { id }) => {
    store.update((d) => { d.ruleProviders = d.ruleProviders.filter((p) => p.id !== id); });
    broadcastState();
    await core.apply();
    return { ok: true };
  });

  ipcMain.handle('ruleprovider:update', async (_e, { id }) => {
    const rp = store.get().ruleProviders.find((p) => p.id === id);
    if (!rp) return { ok: false, error: '规则集不存在' };
    try {
      refreshApi();
      const rname = 'rp_' + String(rp.id).replace(/[^a-z0-9_-]/gi, '').slice(0, 24);
      await runner.api.put(`/providers/rules/${encodeURIComponent(rname)}`, '', 20000);
      store.update((d) => {
        const p = d.ruleProviders.find((x) => x.id === id);
        if (p) { p.updatedAt = Date.now(); p.lastError = null; }
      });
      broadcastState();
      return { ok: true };
    } catch (err) {
      store.update((d) => {
        const p = d.ruleProviders.find((x) => x.id === id);
        if (p) { p.lastError = err.message; }
      });
      broadcastState();
      return { ok: false, error: err.message };
    }
  });

  /* ---------------- 策略组 ---------------- */
  ipcMain.handle('group:save', async (_e, { groups }) => {
    store.update((d) => { d.groups = Array.isArray(groups) ? groups : []; });
    broadcastState();
    const applied = await core.apply();
    return { ok: true, applied };
  });

  /* ---------------- 重写 / MITM ---------------- */
  ipcMain.handle('rewrite:status', rewriteStatus);
  handleSwitch('rewrite:start', async () => {
    const r = await startRewrite();
    await broadcastRewrite();
    broadcastState();
    return r;
  });
  handleSwitch('rewrite:stop', async () => {
    const r = await stopRewrite();
    await broadcastRewrite();
    broadcastState();
    return r;
  });
  ipcMain.handle('rewrite:save', async (_e, { rule }) => {
    const allowed = new Set(['reject', 'redirect', 'rewrite', 'request-header', 'response-header', 'response-body']);
    if (!rule || !allowed.has(rule.type)) return { ok: false, error: '不支持的重写类型' };
    const pattern = String(rule.pattern || '').trim();
    if (!pattern || pattern.length > 2000) return { ok: false, error: 'URL 正则不能为空或过长' };
    try { new RegExp(pattern); } catch (err) { return { ok: false, error: 'URL 正则无效：' + err.message }; }
    if (['rewrite', 'response-body'].includes(rule.type)) {
      try { new RegExp(String(rule.action || '')); } catch (err) { return { ok: false, error: '替换正则无效：' + err.message }; }
    }
    if (rule.type === 'redirect') {
      try { const u = new URL(String(rule.action || '')); if (!['http:', 'https:'].includes(u.protocol)) throw new Error('protocol'); }
      catch (_) { return { ok: false, error: '重定向目标必须是 http/https URL' }; }
    }
    if (['request-header', 'response-header'].includes(rule.type) && !/^[A-Za-z0-9-]+$/.test(String(rule.header || ''))) {
      return { ok: false, error: 'Header 名称无效' };
    }
    const clean = {
      id: rule.id || uid('rw'), type: rule.type, pattern,
      action: String(rule.action || (rule.type === 'reject' ? '403' : '')),
      header: String(rule.header || ''), value: String(rule.value || ''),
      replacement: String(rule.replacement || ''), note: String(rule.note || '').slice(0, 200),
      enabled: rule.enabled !== false
    };
    store.update((d) => {
      const i = d.rewrites.findIndex((x) => x.id === clean.id);
      if (i >= 0) d.rewrites[i] = clean; else d.rewrites.unshift(clean);
    });
    broadcastState();
    return { ok: true, rule: clean };
  });
  ipcMain.handle('rewrite:remove', async (_e, { id }) => {
    store.update((d) => { d.rewrites = d.rewrites.filter((r) => r.id !== id); });
    broadcastState();
    return { ok: true };
  });

  /* ---------------- 线上重写规则集 ---------------- */
  const remoteSetMeta = (set) => {
    if (!set) return null;
    const { rules, ...rest } = set;
    return { ...rest, rulesCount: (rules || []).length };
  };

  const failRemoteSet = (id, message) => {
    store.update((d) => {
      const s = (d.rewriteRemoteSets || []).find((x) => x.id === id);
      if (s) { s.lastError = String(message || '更新失败').slice(0, 500); s.lastAttemptAt = Date.now(); }
    });
    broadcastState();
  };

  const updateRewriteRemoteSet = async (id) => {
    const rec = (store.get().rewriteRemoteSets || []).find((s) => s.id === id);
    if (!rec) return { ok: false, error: '线上规则集不存在' };
    if (!/^https?:\/\//i.test(String(rec.url || ''))) {
      const msg = '只支持 http(s) 链接';
      failRemoteSet(id, msg);
      return { ok: false, error: msg };
    }
    let res;
    try {
      res = await download(rec.url, { timeout: 20000, maxBytes: 4 * 1024 * 1024 });
    } catch (err) {
      const msg = '下载失败：' + (err.message || '未知错误');
      failRemoteSet(id, msg);
      return { ok: false, error: msg };
    }
    const parsed = parseRewriteText(res.text, { setName: rec.name });
    if (!parsed.rules.length) {
      const msg = parsed.warnings.join('；').slice(0, 500) || '未解析到任何规则';
      failRemoteSet(id, msg);
      return { ok: false, error: msg, warnings: parsed.warnings };
    }
    store.update((d) => {
      const s = (d.rewriteRemoteSets || []).find((x) => x.id === id);
      if (!s) return;
      s.rules = parsed.rules;
      s.rulesCount = parsed.rules.length;
      s.updatedAt = Date.now();
      s.lastAttemptAt = Date.now();
      s.lastError = null;
      s.lastWarnings = parsed.warnings.slice(0, 10);
    });
    broadcastState();
    try { await broadcastRewrite(); } catch (_) {}
    return { ok: true, rulesCount: parsed.rules.length, warnings: parsed.warnings };
  };

  ipcMain.handle('rewrite:remote:save', async (_e, { set: payload } = {}) => {
    const input = payload && typeof payload === 'object' ? payload : {};
    const name = String(input.name || '').trim();
    const url = String(input.url || '').trim();
    if (!name) return { ok: false, error: '请填写规则集名称' };
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: '规则集地址需要是 http(s) 链接' };
    const interval = Number(input.interval);
    if (!Number.isFinite(interval) || interval < 0 || interval > 10080) return { ok: false, error: '更新间隔需要是 0-10080 分钟' };
    const id = String(input.id || '') || uid('rws');
    let urlChanged = false;
    store.update((d) => {
      if (!Array.isArray(d.rewriteRemoteSets)) d.rewriteRemoteSets = [];
      const idx = d.rewriteRemoteSets.findIndex((x) => x.id === id);
      if (idx >= 0) {
        urlChanged = String(d.rewriteRemoteSets[idx].url || '') !== url;
        d.rewriteRemoteSets[idx] = {
          ...d.rewriteRemoteSets[idx],
          name: sanitizeProxyName(name, '线上规则集'),
          url, interval,
          enabled: input.enabled !== false,
          ...(urlChanged ? { rules: [], rulesCount: 0, updatedAt: null, lastError: null } : {})
        };
      } else {
        d.rewriteRemoteSets.push({
          id, name: sanitizeProxyName(name, '线上规则集'), url, interval,
          enabled: input.enabled !== false, updatedAt: null, rulesCount: 0, lastError: null, rules: []
        });
      }
    });
    broadcastState();
    const rec = (store.get().rewriteRemoteSets || []).find((s) => s.id === id);
    return { ok: true, set: remoteSetMeta(rec), urlChanged };
  });

  ipcMain.handle('rewrite:remote:remove', async (_e, { id } = {}) => {
    store.update((d) => { d.rewriteRemoteSets = (d.rewriteRemoteSets || []).filter((s) => s.id !== id); });
    broadcastState();
    try { await broadcastRewrite(); } catch (_) {}
    return { ok: true };
  });

  ipcMain.handle('rewrite:remote:update', async (_e, { id } = {}) => updateRewriteRemoteSet(id));

  ipcMain.handle('rewrite:remote:updateAll', async () => {
    const sets = (store.get().rewriteRemoteSets || []).filter((s) => s.enabled !== false && /^https?:\/\//i.test(String(s.url || '')));
    const results = [];
    for (const s of sets) {
      try { results.push({ id: s.id, name: s.name, ...(await updateRewriteRemoteSet(s.id)) }); }
      catch (err) { results.push({ id: s.id, name: s.name, ok: false, error: err.message }); }
    }
    return { ok: true, results };
  });

  /* 定时更新：每 10 分钟检查一次，按各规则集的 interval（分钟）判断是否到期 */
  const dueRewriteRemotes = async () => {
    const now = Date.now();
    const due = (store.get().rewriteRemoteSets || []).filter((s) => {
      if (s.enabled === false || !/^https?:\/\//i.test(String(s.url || ''))) return false;
      const interval = Number(s.interval);
      if (!Number.isFinite(interval) || interval <= 0) return false;
      return !s.updatedAt || now - Number(s.updatedAt) > interval * 60 * 1000;
    });
    for (const s of due) {
      try { await updateRewriteRemoteSet(s.id); } catch (_) {}
    }
  };
  const remoteTimer = setInterval(() => { dueRewriteRemotes().catch(() => {}); }, 10 * 60 * 1000);
  if (remoteTimer && typeof remoteTimer.unref === 'function') remoteTimer.unref();
  ipcMain.handle('mitm:saveHosts', async (_e, { hosts }) => {
    const list = [...new Set((Array.isArray(hosts) ? hosts : []).map((h) => String(h).trim().toLowerCase()).filter(Boolean))];
    if (list.length > 200 || list.some((h) => h.length > 253 || !/^[a-z0-9.*-]+$/.test(h))) return { ok: false, error: '主机名无效，仅支持域名、点和 * 通配符' };
    store.update((d) => { d.mitmHosts = list; });
    broadcastState();
    return { ok: true, hosts: list };
  });
  ipcMain.handle('rewrite:caStatus', async () => ({ ok: true, ca: await caSnapshot() }));
  ipcMain.handle('rewrite:caGenerate', async () => { await ca.ensureRoot(); await broadcastRewrite(); return { ok: true, ca: await caSnapshot() }; });
  ipcMain.handle('rewrite:caInstall', async () => { await ca.install(); await broadcastRewrite(); return { ok: true, ca: await caSnapshot() }; });
  ipcMain.handle('rewrite:caUninstall', async () => {
    await ca.uninstall();
    store.update((d) => { d.settings.mitmEnabled = false; });
    broadcastState(); await broadcastRewrite();
    return { ok: true, ca: await caSnapshot() };
  });
  ipcMain.handle('rewrite:caExport', async () => {
    await ca.ensureRoot();
    const r = await dialog.showSaveDialog(getWindow(), { title: '导出 Wallnut Root CA', defaultPath: path.join(paths.dataDir(), 'Wallnut-Root-CA.crt'), filters: [{ name: '证书', extensions: ['crt'] }] });
    if (r.canceled || !r.filePath) return { ok: true, canceled: true };
    fs.copyFileSync(ca.rootCertPath, r.filePath);
    return { ok: true, path: r.filePath };
  });

  /* ---------------- 内核 ---------------- */
  ipcMain.handle('core:start', async () => { await switchQueue; const r = await core.start(); refreshApi(); return r; });
  handleSwitch('core:stop', async () => {
    // 普通混合端口和重写端口都依赖内核；不能在释放失败时先断掉上游。
    const sp = await releaseProxy();
    if (!sp.ok) return sp;
    if (store.get().settings.systemProxy) {
      store.update((d) => { d.settings.systemProxy = false; });
      broadcastState();
    }
    const r = await core.stop();
    if (r.ok && !sp.skipped) send('toast', { kind: 'warn', message: '内核已停止，已释放系统代理' });
    return r;
  });
  ipcMain.handle('core:restart', async () => { await switchQueue; const r = await core.restart(); refreshApi(); return r; });
  ipcMain.handle('core:apply', async () => { const r = await core.apply(); refreshApi(); return r; });
  ipcMain.handle('core:validate', async () => {
    const built = buildConfig(store.get());
    const file = path.join(paths.dataDir(), 'config.test.yaml');
    fs.writeFileSync(file, built.yaml);
    const v = await core.validate(file);
    try { fs.unlinkSync(file); } catch (_) {}
    return { ...v, yaml: built.yaml, meta: built.meta };
  });
  ipcMain.handle('core:logs', async (_e, { limit = 200 } = {}) => ({ logs: core.logs.slice(-limit) }));
  ipcMain.handle('core:configPreview', async () => {
    const built = buildConfig(store.get());
    return { yaml: built.yaml, meta: built.meta };
  });
  ipcMain.handle('core:meta', async () => {
    const built = buildConfig(store.get());
    return built.meta;
  });

  /* ---------------- 测速 ---------------- */
  ipcMain.handle('test:start', async (event, opts = {}) => {
    if (!core.snapshot().running) return { ok: false, error: 'mihomo 未运行，无法测速。请先在首页点击连接。' };
    if (runner.running) return { ok: false, error: '已有测速任务在进行' };
    refreshApi();
    const state = store.get();
    const collected = collectNodes(state);
    let names = [];
    if (Array.isArray(opts.names) && opts.names.length) names = opts.names;
    else if (opts.scope === 'region') {
      names = collected.nodes.filter((n) => collected.regionOf.get(n.name) === opts.regionId).map((n) => n.name);
    } else if (opts.scope === 'all') {
      names = collected.nodes.map((n) => n.name);
    } else names = collected.nodes.map((n) => n.name);
    if (!names.length) return { ok: false, error: '没有可测速的节点' };
    const settings = state.settings;
    const url = opts.url || settings.testUrl;
    const timeout = Number(opts.timeout) || Number(settings.testTimeout) || 5000;
    const concurrency = Number(opts.concurrency) || Number(settings.testConcurrency) || 16;
    lastTest = { scope: opts.scope || 'all', regionId: opts.regionId || null, startedAt: Date.now(), total: names.length };
    const onProgress = (ev) => {
      send('test', ev.type === 'start' ? { ...ev, scope: opts.scope || 'all', regionId: opts.regionId ?? null } : ev);
      if (ev.type === 'done') {
        lastTest = { ...lastTest, finishedAt: Date.now(), okCount: ev.okCount, failCount: ev.failCount, fastest: ev.fastest, results: ev.results };
        if (ev.cancelled) return;
        if (opts.scope === 'region' && ev.fastest) {
          store.update((d) => {
            const r = d.regions.find((x) => x.id === opts.regionId);
            if (r) r.best = ev.fastest.name;
          });
          broadcastState();
        }
        if (opts.scope !== 'region') {
          // 全量测速后，把每个国家的最快节点分别记到对应地区组
          const bestByRegion = {};
          for (const r of ev.results || []) {
            if (!r.ok || !r.delay) continue;
            const rid = collected.regionOf.get(r.name);
            if (!rid) continue;
            if (!bestByRegion[rid] || r.delay < bestByRegion[rid].delay) bestByRegion[rid] = { name: r.name, delay: r.delay };
          }
          store.update((d) => {
            for (const [rid, best] of Object.entries(bestByRegion)) {
              const r = d.regions.find((x) => x.id === rid);
              if (r) r.best = best.name;
            }
          });
          broadcastState();
        }
      }
    };
    try {
      const summary = await runner.run({ names, url, timeout, concurrency, onProgress });
      return { ok: true, summary };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('test:cancel', async () => { runner.cancel(); return { ok: true }; });

  /** 渲染层 → 内核 REST 代理（避免 file:// 下的 CORS 问题，密钥不出主进程） */
  ipcMain.handle('ctl:rest', async (_e, { method = 'GET', path: p, body, timeout = 10000 } = {}) => {
    if (!core.snapshot().running) return { ok: false, error: 'mihomo 未运行，控制器 9090 当前不可用。请先在首页点击连接。' };
    const target = String(p || '');
    if (!/^\/[A-Za-z0-9\/_.\-?=&%:]*$/.test(target)) return { ok: false, error: '非法路径' };
    refreshApi();
    try {
      const data = await runner.api.request(String(method).toUpperCase(), target, body, Math.min(Number(timeout) || 10000, 30000));
      return { ok: true, data };
    } catch (err) {
      return { ok: false, status: err.status, error: err.message };
    }
  });
  ipcMain.handle('test:last', async () => lastTest);

  /** 对单个节点测速（详情页 / 节点页按钮） */
  ipcMain.handle('test:one', async (_e, { name }) => {
    if (!core.snapshot().running) return { ok: false, error: '内核未运行' };
    refreshApi();
    const s = store.get().settings;
    try {
      const delay = await runner.api.delay(name, { url: s.testUrl, timeout: s.testTimeout });
      return { ok: true, delay };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  /* ---------------- 网络接管 ---------------- */
  handleSwitch('net:systemProxy', async (_e, { enable }) => {
    const port = effectiveProxyPort();
    const r = await setSystemProxy(!!enable, { port });
    if (!r.ok) return { ok: false, state: r, error: r.error || '系统代理切换失败' };
    store.update((d) => { d.settings.systemProxy = !r.skipped && !!enable; });
    broadcastState();
    if (r.skipped) return { ok: false, state: r, error: '系统代理已由其他程序接管，未修改' };
    return { ok: true, state: r };
  });

  handleSwitch('net:tun', async (_e, { enable }) => {
    const elevated = await isElevated();
    if (enable && !elevated) {
      return { ok: false, error: 'TUN 模式需要管理员权限。请关闭 Wallnut 后，用「以管理员身份运行」重新启动。', needsAdmin: true };
    }
    const previousTun = store.get().settings.tunEnabled;
    store.update((d) => { d.settings.tunEnabled = !!enable; });
    broadcastState();
    return applySettings(previousTun, true);
  });

  ipcMain.handle('net:status', async () => ({ systemProxy: await readProxyState(), elevated: await isElevated() }));

  /* ---------------- 清理 ---------------- */
  ipcMain.handle('dns:flush', async () => {
    refreshApi();
    try { await runner.api.post('/cache/dns/flush', {}); return { ok: true }; }
    catch (err) {
      try { await runner.api.post('/cache/flush', {}); return { ok: true }; }
      catch (e2) { return { ok: false, error: e2.message }; }
    }
  });

  ipcMain.handle('conn:closeAll', async () => {
    refreshApi();
    try { await runner.api.closeAllConnections(); return { ok: true }; } catch (err) { return { ok: false, error: err.message }; }
  });

  return { runner, broadcastState, refreshApi, applySub, updateDueSubscriptions, queryUsage, refreshStaleUsage };
}

/** 到期订阅批量更新（自动更新巡检用） */
async function updateDueSubscriptions(store, applySub, notify) {
  const state = store.get();
  if (!state.settings.autoUpdateSubs) return [];
  const due = (state.subscriptions || []).filter((s) => {
    if (!s.enabled || !s.url || !/^http/i.test(s.url)) return false;
    const interval = Number(s.interval ?? state.settings.subscriptionInterval ?? 1440) * 60 * 1000;
    if (!Number.isFinite(interval) || interval <= 0) return false;
    return !s.updatedAt || Date.now() - s.updatedAt > interval;
  });
  const results = [];
  // 开始前只提示一次，避免每个订阅各弹一条 toast 打扰用户；结束后由调用方汇总。
  if (notify && due.length) notify({ kind: 'info', message: `正在更新 ${due.length} 个订阅` });
  for (const sub of due) {
    try {
      results.push({ id: sub.id, name: sub.name, ...(await applySub(sub.id)) });
    } catch (err) {
      results.push({ id: sub.id, name: sub.name, ok: false, error: err.message });
    }
  }
  return results;
}

module.exports = { registerIpc, publicState, nodeList, regionSummary, updateDueSubscriptions };
