/* 节点页：分段「节点 / 订阅与本地节点」；节点段为搜索 + 地区筛选 + 分组节点表 + 批量测速（对应原型画板 02） */

import { html, Icon, Chip, PageHead, Search, Tag, Lat, Empty, Spinner, useStore, useState, fmtBytes } from '../ui.js';
import { S, call, toast, runAllTest, cancelTest, delayMap } from '../store.js';
import { SubsPanel } from './subs.js';

/* 兼容外壳顶栏的订阅入口；页面已合并为单一的「订阅与本地节点」 */
export function focusNodesTab() {}

function sourceGroups(nodes) {
  const map = new Map();
  for (const n of nodes) {
    const key = n.sourceId || 'local';
    if (!map.has(key)) {
      /* 本地节点不显示后端的分段名（server_local），统一叫「本地节点」 */
      const isLocal = key === 'local' || /server[_\s-]?local/i.test(n.source || '');
      map.set(key, { id: key, name: isLocal ? '本地节点' : (n.source || '本地节点'), nodes: [] });
    }
    map.get(key).nodes.push(n);
  }
  return [...map.values()];
}

/* 节点分组折叠状态：跨页面切换与重启保留 */
const COLLAPSED_KEY = 'wallnut.nodeCollapsed';
function loadCollapsed() {
  try { return JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '{}') || {}; } catch (_) { return {}; }
}
function toggleCollapsed(id) {
  const next = { ...loadCollapsed(), [id]: !loadCollapsed()[id] };
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next)); } catch (_) {}
  return next;
}

export default function Nodes() {
  const s = useStore();
  const [query, setQuery] = useState('');
  const [region, setRegion] = useState('all');
  const [sortDelay, setSortDelay] = useState(false);
  const [localDelay, setLocalDelay] = useState({});
  const [testing, setTesting] = useState({});
  const [collapsed, setCollapsed] = useState(loadCollapsed());

  const mainGroup = (S.state && S.state.settings.defaultTarget) || '主策略';
  const dmap = { ...delayMap(), ...localDelay };
  const now = (S.runtime.proxies && S.runtime.proxies.proxies && S.runtime.proxies.proxies[mainGroup] || {}).now;

  /* 节点所属订阅 → 该订阅的剩余流量（机场按订阅计费，节点级只多一个「N 天后重置」） */
  const subById = {};
  for (const sb of (S.state && S.state.subscriptions) || []) subById[sb.id] = sb;
  const subRemain = (id) => {
    const t = subById[id] && subById[id].traffic;
    if (!t || t.remain == null) return null;
    const r = fmtBytes(t.remain);
    return `剩余 ${r.v} ${r.u}`;
  };
  const subReset = (id) => {
    const t = subById[id] && subById[id].traffic;
    return t && t.resetDays != null ? `${t.resetDays} 天后重置` : '';
  };
  const scanAll = async () => {
    const r = await call('sub:usage', {}, { silent: true });
    const list = (r && r.results) || [];
    const good = list.filter((x) => x.ok && x.traffic);
    const skip = list.length - good.length;
    if (!list.length) return toast('没有可查询的订阅', 'info');
    if (!good.length) return toast(skip ? '这些订阅都不提供流量信息' : '查询失败', 'info');
    toast(`已刷新 ${good.length} 个订阅的流量${skip ? `，${skip} 个不提供` : ''}`, 'ok');
    if (good[0] && good[0].text) toast(good[0].text, 'info');
  };
  const curNode = S.nodes.find((n) => n.name === now);
  const curSubId = curNode && curNode.sourceId;

  const regionFlags = {};
  for (const r of S.regions) regionFlags[r.id] = r.flag;
  const regionNames = {};
  for (const r of S.regions) regionNames[r.id] = r.name;

  let list = S.nodes.filter((n) => {
    if (region !== 'all' && n.region !== region) return false;
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    return n.name.toLowerCase().includes(q) || (n.type || '').toLowerCase().includes(q)
      || (n.source || '').toLowerCase().includes(q) || (regionNames[n.region] || '').toLowerCase().includes(q);
  });

  if (sortDelay) {
    list = [...list].sort((a, b) => {
      const da = dmap[a.name]; const db = dmap[b.name];
      const va = da && da > 0 ? da : 1e9; const vb = db && db > 0 ? db : 1e9;
      return va - vb;
    });
  }

  const groups = sourceGroups(list);
  const total = list.length;
  const measured = list.filter((n) => dmap[n.name] && dmap[n.name] > 0).length;
  const fastest = list.reduce((best, n) => {
    const d = dmap[n.name];
    if (!d || d <= 0) return best;
    return !best || d < best.delay ? { name: n.name, delay: d } : best;
  }, null);

  const testOne = async (n) => {
    setTesting((t) => ({ ...t, [n.name]: true }));
    const r = await call('test:one', { name: n.name }, { silent: true });
    setTesting((t) => ({ ...t, [n.name]: false }));
    if (r && r.ok) setLocalDelay((d) => ({ ...d, [n.name]: r.delay }));
    else toast(`${n.name} 测速失败：${r.error || '超时'}`, 'error');
  };

  const subsCount = (S.state && S.state.subscriptions || []).length;
  const localCount = (S.state && S.state.localNodes || []).length;
  const headSub = `${S.nodes.length} 个节点 · ${subsCount} 个订阅 · ${localCount} 个本地节点 · 主策略「${mainGroup}」`;

  return html`<div class="nodes-page">
    <${PageHead} title="订阅与本地节点" sub=${`${S.nodes.length} 个可用节点 · ${S.regions.filter((r) => r.count > 0).length} 个地区 · 主策略「${mainGroup}」`} />


    <${SubsPanel} />

    <div class="node-pane card">
        <div class="np-head">
          <div class="np-title">
            <span>全部节点</span>
            <span class="np-count">${S.nodes.length}</span>
          </div>
          <div class="np-actions">
            <button class="btn sm" title="向订阅服务器查询剩余流量（节点所属订阅的额度）" onClick=${scanAll}>
              <${Icon} name="refresh" />查询流量
            </button>
            <${Search} cls="node" value=${query} onInput=${setQuery} placeholder="搜索节点、协议或地区" style="width:230px;height:32px" />
            ${S.test && S.test.running
              ? html`<button class="btn primary sm" onClick=${() => cancelTest()}><${Spinner} />停止 ${S.test.done}/${S.test.total}</button>`
              : html`<button class="btn primary sm" disabled=${!S.core.running || !S.nodes.length} onClick=${() => runAllTest()}>
                  <${Icon} name="gauge" />批量测速
                </button>`}
          </div>
        </div>

        <div class="np-regions">
          <${Chip} on=${region === 'all'} onClick=${() => setRegion('all')}>全部 <span>${S.nodes.length}</span></${Chip}>
          ${S.regions.filter((r) => r.count > 0).map((r) => html`<${Chip} key=${r.id} on=${region === r.id} onClick=${() => setRegion(r.id)}>
            ${r.flag} ${r.name} <span>${r.count}</span>
          </${Chip}>`)}
        </div>

        <div class="np-body">
          ${!S.nodes.length
            ? html`<${Empty} icon="node" title="还没有节点" sub="在左侧添加订阅，或导入本地节点。" />`
            : !groups.length
              ? html`<div class="np-empty">没有匹配的节点，换一个搜索词或地区试试。</div>`
              : groups.map((g) => html`<div class="np-group" key=${g.id}>
                  <div class="grouphead">
                    <button class="gh-left" onClick=${() => setCollapsed(toggleCollapsed(g.id))} style="background:none">
                      <${Icon} name="chev" style=${collapsed[g.id] ? 'transform:rotate(-90deg);transition:transform .15s' : 'transition:transform .15s'} />
                      <${Icon} name="server" />
                      <span class="gh-name">${g.name}</span>
                      <span class="gh-meta">${g.nodes.length} 个节点</span>
                      ${subRemain(g.id) ? html`<span class="gh-sub">${subRemain(g.id)}${subReset(g.id) ? ' · ' + subReset(g.id) : ''}</span>` : null}
                    </button>
                  </div>
                  ${collapsed[g.id] ? null : html`<div class="node-card card">
                    <div class="node-list">
                      ${g.nodes.map((n) => {
                        const d = dmap[n.name];
                        return html`<div key=${n.name} class="node-row">
                          <span class="flag-em">${regionFlags[n.region] || '🌐'}</span>
                          <span class="node-name">${n.name}</span>
                          <span class="node-tags">
                            <${Tag}>${(n.type || '').toUpperCase()}</${Tag}>
                            ${n.udp ? html`<${Tag} cls="udp">UDP</${Tag}>` : null}
                          </span>
                          <${Lat} ms=${d} />
                          <button class="btn ghost sm" title="单独测速" onClick=${() => testOne(n)}>
                            ${testing[n.name] ? html`<${Spinner} />` : html`<${Icon} name="gauge" />`}
                          </button>
                        </div>`;
                      })}
                    </div>
                  </div>`}
                </div>`)}
        </div>

        <div class="np-bar">
          <div class="lb-left">
            <span class="lb-dot" style=${S.core.running ? 'background:var(--green)' : ''}></span>
            <strong>${total}</strong> 个节点
            <span class="sb-dot"></span>
            <span>已测 <strong>${measured}</strong></span>
            <span class="sb-dot"></span>
            <span>${fastest ? html`最快 <strong>${fastest.name}</strong> · ${fastest.delay}ms` : '未测速'}</span>
          </div>
          <div class="lb-right">
            <span class="np-current">当前 ${now || '—'}${subRemain(curSubId) ? html` · <span class="np-sub">${subRemain(curSubId)}</span>` : null}</span>
            <button class="btn sm" onClick=${() => setSortDelay(!sortDelay)}>
              <${Icon} name="filter" />${sortDelay ? '按延迟' : '按名称'}
            </button>
            <button class="btn sm" onClick=${async () => { await call('dns:flush'); toast('DNS 缓存已清空', 'ok'); }}>清缓存</button>
          </div>
        </div>
    </div>
  </div>`;
}
