import { advisorPolicyAllowed } from '../../../src/core/advisor.js';
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { QUOTA_LOW_PERCENT, QUOTA_RESET_NOTICE_MINUTES } from '../../../src/quota/reminders.js';
import { answerEffortLabels } from '../../../src/core/routing.js';
import { effortLabel } from '../../../src/providers/effort.js';
import { isAgyProvider, modelSettings, type AgyModel } from '../../../src/providers/agy-models.js';
import type { ApiInfo, Config, SettingsInfo, TargetQuota, WorkspaceInfo } from '../shared/api.js';
import { unify } from './api.js';
import { Icon, Spinner, Switch, ago, hue, until } from './ui.js';
import { CollaborationGraph } from './CollaborationGraph.js';

type Notify = (msg: string, kind?: 'ok' | 'err') => void;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

// ── welcome ───────────────────────────────────────────────────────────────
export function Welcome({ onOpen }: { onOpen(dir?: string): void }) {
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => { void unify.recentWorkspaces().then(setRecent); }, []);
  return (
    <div className="welcome">
      <div className="welcome-inner">
        <div className="logo"><Icon name="spark" size={22} /></div>
        <h1>Unify</h1>
        <p className="lede">选择项目，开启多模型协作</p>
        <button className="btn primary big" onClick={() => onOpen()}><Icon name="folder" />打开项目文件夹</button>
        {recent.length > 0 && (
          <div className="recent">
            <div className="label">最近打开</div>
            {recent.map((p) => (
              <button key={p} className="recent-item" onClick={() => onOpen(p)}>
                <b>{p.split(/[\\/]/).filter(Boolean).pop()}</b><span>{p}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ── quota ─────────────────────────────────────────────────────────────────
export function QuotaPage({ quota, loading, refresh }: { quota?: TargetQuota[]; loading: boolean; refresh(): void }) {
  const groups = new Map<string, TargetQuota[]>();
  for (const q of quota ?? []) groups.set(q.provider, [...(groups.get(q.provider) ?? []), q]);
  const checked = quota?.[0]?.checkedAt;
  return (
    <div className="page page-enter">
      <header className="page-head">
        <div>
          <h1>套餐额度</h1>
          <p className="lede">每分钟检查。额度重置前 {QUOTA_RESET_NOTICE_MINUTES} 分钟仍有剩余，或余量降至 {QUOTA_LOW_PERCENT}% 时提醒。</p>
        </div>
        <button className="btn" onClick={refresh} disabled={loading}>{loading ? <Spinner /> : <Icon name="retry" />}刷新</button>
      </header>
      {checked && <div className="page-meta">更新于 {new Date(checked).toLocaleTimeString('zh-CN')}</div>}
      {!quota ? <div className="pending"><Spinner />正在查询…</div> : (
        <div className="quota-grid">
          {[...groups.entries()].map(([provider, rows], index) => {
            const { reading } = rows[0];
            return (
              <section key={provider} className="quota-card" style={{ '--h': hue(rows[0].targetId), '--stagger': index } as CSSProperties}>
                <header>
                  <i className="dot" />
                  <b>{rows.map((r) => r.label).join('、')}</b>
                  <span className="faint">{provider}</span>
                </header>
                {reading.status !== 'ok' ? (
                  <p className={`quota-msg ${reading.status}`}>{reading.status === 'error' ? '查询失败 · ' : ''}{reading.message}</p>
                ) : reading.limits.length === 0 ? <p className="quota-msg">没有返回额度项</p> : (
                  <ul className="limits">
                    {reading.limits.map((l, i) => {
                      const ratio = l.unit === '%' ? l.remaining / 100 : l.total ? l.remaining / l.total : undefined;
                      return (
                        <li key={i}>
                          <div className="limit-row">
                            <span>{l.label}</span>
                            <b>{l.remaining}{l.total !== undefined ? <span className="faint"> / {l.total}</span> : null}{l.unit === '%' ? '%' : ` ${l.unit}`}</b>
                          </div>
                          {ratio !== undefined && (
                            <div className={`meter${ratio < 0.15 ? ' low' : ratio < 0.4 ? ' mid' : ''}`}><i style={{ '--limit-width': `${Math.max(0, Math.min(1, ratio)) * 100}%` } as CSSProperties} /></div>
                          )}
                          {l.resetsAt && <div className="faint small">{until(l.resetsAt)}</div>}
                        </li>
                      );
                    })}
                    {reading.observedAt && <li className="faint small">数据时间 {ago(reading.observedAt)}</li>}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── memory ────────────────────────────────────────────────────────────────
export function MemoryPage({ cwd, notify }: { cwd: string; notify: Notify }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    setUrl(undefined);
    unify.memoryUrl(cwd).then(setUrl, (err) => notify(errText(err), 'err'));
  }, [cwd, notify]);
  if (!url) return <div className="page page-enter"><div className="pending"><Spinner />正在扫描记忆…</div></div>;
  return <iframe className="memory-frame page-enter" src={url} title="记忆管理" />;
}

// ── settings ──────────────────────────────────────────────────────────────
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="set-section">
      <h2>{title}</h2>
      <div className="set-rows">{children}</div>
    </section>
  );
}

function Row({ label, status, children }: { label: ReactNode; status?: string; children: ReactNode }) {
  return (
    <div className="set-row">
      <div className="set-label"><div>{label}</div>{status && <small>{status}</small>}</div>
      <div className="set-control">{children}</div>
    </div>
  );
}

function NumberField({ value, fallback, onSave }: { value?: number; fallback: number; onSave(v?: number): void }) {
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));
  useEffect(() => setDraft(value === undefined ? '' : String(value)), [value]);
  const commit = () => {
    const next = draft.trim() === '' ? undefined : Number(draft);
    if (next !== value) onSave(next);
  };
  return <input className="num" inputMode="numeric" value={draft} placeholder={String(fallback)} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />;
}

function ApiRow({ cwd, api, onSaved, notify }: { cwd: string; api: ApiInfo; onSaved(ws: WorkspaceInfo): void; notify: Notify }) {
  const [open, setOpen] = useState(false);
  const formId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [model, setModel] = useState(api.model);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => setModel(api.model), [api.model]);
  const status = api.blocked ? api.blocked : api.configured ? `已接入 · ${api.model}${api.hasKey ? '' : ` · 使用 ${api.apiKeyEnv}`}` : api.envKey ? `可用 · 环境变量 ${api.apiKeyEnv}` : '未接入';
  return (
    <div className={`api-row${open ? ' open' : ''}`}>
      <div className="set-row">
        <div className="set-label"><div>{api.label}</div><small className={api.configured || api.envKey ? 'ok-text' : ''}>{status}</small></div>
        <div className="set-control"><button ref={trigger} className="btn" disabled={!!api.blocked} aria-expanded={open}
          aria-controls={formId} onClick={() => setOpen(!open)}>{open ? '收起' : api.configured ? '修改' : '接入'}</button></div>
      </div>
      <div id={formId} className="motion-fold" data-presence={open ? 'open' : 'closing'} inert={!open}>
        <div className="motion-fold-inner">
          <form className="api-form" onSubmit={async (e) => {
            e.preventDefault();
            const form = e.currentTarget;
            setBusy(true);
            try {
              onSaved(await unify.saveApi(cwd, api.id, model, key.trim() || undefined));
              setKey('');
              if (form.contains(document.activeElement)) trigger.current?.focus();
              setOpen(false);
              notify(`已接入 ${api.label} · ${model}`, 'ok');
            } catch (err) { notify(errText(err), 'err'); }
            setBusy(false);
          }}>
            <label>模型
              <select value={model} onChange={(e) => setModel(e.target.value)}>
                {api.models.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </label>
            <label title={`~/.unify/api/${api.id}.json · ${api.baseUrl}`}>API Key（本地明文保存）
              <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false}
                placeholder={api.hasKey ? '留空沿用已保存的密钥' : api.envKey ? `留空使用 ${api.apiKeyEnv}` : '粘贴密钥'} />
            </label>
            <div className="json-acts"><button className="btn primary" disabled={busy || !model}>保存</button></div>
          </form>
        </div>
      </div>
    </div>
  );
}

export function SettingsPage({ ws, onChange, notify, initialGraph }: { ws: WorkspaceInfo; onChange(ws: WorkspaceInfo): void; notify: Notify; initialGraph?: string }) {
  const [tab,setTab] = useState(initialGraph === undefined ? 'general' : 'collaboration');
  const [info, setInfo] = useState<SettingsInfo>();
  const [agyCatalog, setAgyCatalog] = useState<AgyModel[]>();
  const [agyError, setAgyError] = useState('');
  const [agyAttempt, setAgyAttempt] = useState(0);
  const hasAgy = ws.targets.some(t => isAgyProvider(t.provider, t.askPolicy) && t.installed !== false);
  useEffect(() => {
    if (!hasAgy) return;
    let active = true;
    setAgyCatalog(undefined);
    setAgyError('');
    void unify.agyModels(ws.cwd).then(
      models => { if (active) setAgyCatalog(models); },
      err => { if (active) setAgyError(errText(err)); },
    );
    return () => { active = false; };
  }, [ws.cwd, hasAgy, agyAttempt]);
  const load = () => unify.settings(ws.cwd).then(setInfo, (err) => notify(errText(err), 'err'));
  useEffect(() => { void load(); }, [ws]);

  const save = async (key: keyof Config, value: unknown, entry?: string) => {
    try {
      onChange(await unify.setSetting(ws.cwd, key, value, entry));
      notify('已保存', 'ok');
    } catch (err) { notify(errText(err), 'err'); }
  };
  if (!info) return <div className="page page-enter"><div className="pending"><Spinner />读取设置…</div></div>;
  const cfg = info.merged;
  const providers = cfg.providers;
  const harnesses = ws.targets.filter(t => t.id === t.provider && t.supportsApprovals);
  const label = (id: string) => ws.targets.find((t) => t.id === id)?.label ?? id;

  return (
    <div className="page settings page-enter">
      <header className="page-head">
        <div>
          <h1>设置</h1>
        </div>
      </header>
      {ws.configError && <div className="error block"><Icon name="alert" size={14} /><span>{ws.configError}</span></div>}
      <nav className="cg-templates" aria-label="设置分类">
        <button aria-pressed={tab === 'general'} onClick={() => setTab('general')}>通用设置</button>
        <button aria-pressed={tab === 'collaboration'} onClick={() => setTab('collaboration')}>组合模版</button>
      </nav>
      {tab === 'collaboration' ? (
        <CollaborationGraph key={ws.cwd} ws={ws} initial={initialGraph} notify={notify} connect={() => setTab('general')} />
      ) : <div className="page-enter">
      <Section title="官方 API">
        {info.apis.map((api) => <ApiRow cwd={ws.cwd} key={api.id} api={api} notify={notify} onSaved={(next) => { onChange(next); void load(); }} />)}
      </Section>

      {harnesses.length > 0 && <Section title="Harness 工具授权">
        <p className="hint">按 Harness 设置，适用于所有项目及其模型别名。模型提问仍由你回答。</p>
        {harnesses.map(t => <Row key={t.id} label={t.label}>
          <select aria-label={t.label + ' 工具授权'} value={cfg.harnessApprovals?.[t.id] ?? 'ask'}
            onChange={e => void save('harnessApprovals', e.target.value === 'auto' ? 'auto' : undefined, t.id)}>
            <option value="ask">逐次确认</option><option value="auto">自动批准</option>
          </select>
        </Row>)}
      </Section>}

      <Section title="模型与思考强度">
        <Row label="回答模型">
          <select aria-label="回答模型" value={cfg.answerModel ?? ''} onChange={e => void save('answerModel', e.target.value || null)}>
            <option value="">自动（按问答模式）</option>
            {ws.targets.map(t => <option key={t.id} value={t.id}>{t.label}（{t.id}）</option>)}
          </select>
        </Row>
        <Row label="回答思考强度">
          <select aria-label="回答思考强度" value={cfg.answerEffort ?? 'target'} onChange={e => void save('answerEffort', e.target.value)}>
            {cfg.answerEffort === 'none' && <option value="none" disabled hidden>{effortLabel('none')}</option>}
            {Object.entries(answerEffortLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Row>
        {ws.targets.map((t) => {
          const agy = isAgyProvider(t.provider, t.askPolicy);
          const options = modelSettings(t, agy ? agyCatalog ?? [] : undefined);
          const loading = agy && t.installed !== false && !agyCatalog && !agyError;
          const modelOverride = agy ? info.project.models?.[t.id] : t.modelOverride;
          return (
            <div key={t.id} className="model-setting">
              <Row label={<span className="target-label" style={{ '--h': hue(t.id) } as CSSProperties}><i className="dot" />{t.label}<code>{t.id}</code></span>}
                status={t.installed === false ? '未检测到' : undefined}>
                <select aria-label={t.label + ' 模型'} disabled={loading} value={modelOverride ?? ''} onChange={(e) => void save('models', e.target.value || undefined, t.id)}>
                  <option value="">继承配置{t.model && !modelOverride ? `（${t.model}）` : ''}</option>
                  {options.models.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>
                <select aria-label={t.label + ' 思考强度'} value={options.effortValue} disabled={!options.efforts.length}
                  onChange={(e) => void save(options.effortField, e.target.value, t.id)}>
                  {options.effortField === 'reasoningEffort' && options.effortValue === 'none' && options.efforts.length > 0 &&
                    <option value="none" disabled hidden>{options.storedEffort}</option>}
                  {!options.efforts.length && <option value={options.effortValue}>{loading ? '加载中…' : options.storedEffort ?? (agyError && agy ? '未获取' : '无档位')}</option>}
                  {options.efforts.map(e => <option key={e.value} value={e.value}>{e.label}</option>)}
                </select>
                {agy && agyError && t.installed !== false && <button className="btn" title={agyError} onClick={() => setAgyAttempt(n => n + 1)}>重试模型列表</button>}
                <button className="btn" disabled={t.test?.status === 'testing' || !!ws.configError}
                  aria-label={`测试 ${t.label}（${t.id}）可用性`}
                  onClick={() => void unify.testTarget(ws.cwd, t.id).catch(err => notify(errText(err), 'err'))}>
                  {t.test?.status === 'testing' ? <><Spinner />测试中…</> : '测试可用性'}
                </button>
              </Row>
              {t.test && t.test.status !== 'testing' && (
                <p key={t.test.status} role="status" className={t.test.status === 'passed' ? 'test-result ok-text' : 'test-result err-text'}>
                  {t.test.status === 'failed' && '测试失败 · '}{t.test.message}
                </p>
              )}
            </div>
          );
        })}
      </Section>

      <Section title="回答、汇总与执行">
        <Row label="顾问复核">
          <select aria-label="顾问复核" value={cfg.advisor ?? 'auto'} onChange={e => void save('advisor', e.target.value)}>
            <option value="auto">自动选择</option><option value="off">关闭</option>
            {ws.targets.filter(t => advisorPolicyAllowed(t.askPolicy) && !['auto', 'off'].includes(t.id))
              .map(t => <option key={t.id} value={t.id}>{t.label}（{t.id}）</option>)}
          </select>
        </Row>
        <Row label="默认回答目标">
          <Switch label="自动选择" checked={!providers} onChange={(auto) => void save('providers', auto ? undefined : ws.defaults.length ? ws.defaults : ws.targets.slice(0, 1).map((t) => t.id))} />
        </Row>
        {providers && (
          <div className="checks">
            {ws.targets.map((t) => (
              <label key={t.id} className="check">
                <input type="checkbox" checked={providers.includes(t.id)} onChange={(e) => {
                  const next = e.target.checked ? [...providers, t.id] : providers.filter((p) => p !== t.id);
                  if (next.length) void save('providers', next); else notify('至少保留一个目标', 'err');
                }} />
                {t.label}
              </label>
            ))}
          </div>
        )}
        {([['synthesizer', '汇总模型'], ['executor', '执行模型'], ['decider', '决策模型']] as const).map(([key, title]) => (
          <Row key={key} label={title}>
            <select value={cfg[key] ?? ''} onChange={(e) => void save(key, e.target.value || undefined)}>
              <option value="">{key === 'decider' ? '不使用' : '默认'}</option>
              {ws.targets.filter((t) => key !== 'executor' || t.exec).map((t) => <option key={t.id} value={t.id}>{label(t.id)}</option>)}
            </select>
          </Row>
        ))}
      </Section>

      <Section title="并发与超时">
        {([['concurrency', '回答并发数', 3], ['timeoutSec', '回答与汇总超时（秒）', 600], ['decisionTimeoutSec', '决策超时（秒）', 60], ['execTimeoutSec', '执行超时（秒）', 3600]] as const).map(([key, title, fallback]) => (
          <Row key={key} label={title}><NumberField value={cfg[key]} fallback={fallback} onSave={(v) => void save(key, v)} /></Row>
        ))}
      </Section>

      <Section title="界面">
        <Row label="显示思考过程"><Switch label="显示思考过程" checked={cfg.showReasoning ?? false} onChange={(v) => void save('showReasoning', v)} /></Row>
      </Section>

      <Section title="高级">
        <Row label="配置文件">
          <button className="btn" onClick={() => void unify.reveal(ws.cwd, 'project-config')}>项目配置</button>
          <button className="btn" onClick={() => void unify.reveal(ws.cwd, 'user-config')}>用户配置</button>
        </Row>
        <Row label="全局禁用 Claude Code"><Switch label="全局禁用 Claude Code" checked={cfg.disableClaude ?? false} onChange={(v) => void save('disableClaude', v)} /></Row>
      </Section>
      </div>}
    </div>
  );
}
