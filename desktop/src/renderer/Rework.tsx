import { useState } from 'react';
import type { AttemptVerdict, DraftStudy, Evidence, Framing, ReworkItem } from '../shared/api.js';

export function ReworkList({ items, onUse, onExample }: {
  items: ReworkItem[]; onUse: (item: ReworkItem) => void; onExample: () => void;
}) {
  return <section className="bench-sheet">
    <h1 className="bench-doc-title">从最近对话找题</h1>
    {items.length === 0 && <p>当前项目还没有可用的回答。可以先用一份会议纪要试走出题流程。</p>}
    {items.map((item, i) => <article className="bench-doc-block" key={item.candidateId ?? item.turn + ':' + item.call}>
      <p className="bench-muted">{item.reason}</p><h2>{item.title}</h2>
      <p className="bench-prose">{item.excerpt}</p>
      <button type="button" className="bench-btn" aria-label={'选用第 ' + (i + 1) + ' 条线索'} onClick={() => onUse(item)}>选用这条线索</button>
    </article>)}
    <button type="button" className="bench-btn" onClick={onExample}>试用会议纪要示例</button>
  </section>;
}

export function EvidencePicker({ prior, frame, onChange }: { prior: Evidence['prior']; frame?: Framing; onChange: (f: Framing) => void }) {
  const [index, setIndex] = useState(0);
  const material = prior[index];
  return <section className="bench-doc-block">
    <h2>作答时已有判断依据吗？</h2>
    <label className="bench-field"><span>材料与场景</span>
      <select className="bench-select" value={frame?.kind ?? ''} onChange={e => onChange(e.target.value === 'original'
        ? { kind: 'original', quote: '' } : { kind: 'scenario', condition: '' })}>
        <option value="" disabled>请选择</option><option value="original">已有依据，复现这次返工</option>
        <option value="scenario">后来才补充，构造新场景</option>
      </select>
    </label>
    {frame?.kind === 'original' && <>
      <label className="bench-field"><span>查看作答前的材料</span>
        <select className="bench-select" value={index} onChange={e => setIndex(Number(e.target.value))}>
          {prior.map((m, i) => <option key={i} value={i}>{m.label}</option>)}
        </select>
      </label>
      {material && <label className="bench-field"><span>选中一段原文作为依据</span>
        <textarea readOnly rows={4} value={material.text} onSelect={e => {
          const el = e.currentTarget;
          if (el.selectionStart !== el.selectionEnd) onChange({ kind: 'original', quote: el.value.slice(el.selectionStart, el.selectionEnd) });
        }} /></label>}
      <label className="bench-field"><span>已选依据（也可粘贴原文）</span>
        <textarea rows={2} value={frame.quote} onChange={e => onChange({ kind: 'original', quote: e.target.value })} /></label>
    </>}
    {frame?.kind === 'scenario' && <label className="bench-field"><span>参评模型应看到的新增条件</span>
      <textarea rows={3} placeholder="只填写任务条件，把参考答案留在评审侧" value={frame.condition}
        onChange={e => onChange({ kind: 'scenario', condition: e.target.value })} /></label>}
  </section>;
}

export function RetestPanel({ study, version, dirty, canRun, onRun, onInterpret }: {
  study: DraftStudy; version: string; dirty: boolean; canRun: boolean; onRun: () => void;
  onInterpret: (id: string, value: AttemptVerdict) => void;
}) {
  const { framing, target } = study.origin;
  const current = study.attempts.filter(a => a.caseId === version);
  return <section className="bench-runner">
    <h2>{framing.kind === 'original' ? '原场景复测' : '新场景试跑'}</h2>
    <p>{framing.kind === 'original' ? '作答前的依据：' + framing.quote : '新增条件：' + framing.condition}</p>
    {target ? <><p className="bench-muted">{[target.label, target.model || '沿用服务默认型号', target.reasoningEffort].filter(Boolean).join(' · ')} · 每次从新会话作答</p>
      <button type="button" className="bench-btn" disabled={dirty || !canRun} onClick={onRun}>用原配置复测一次</button>
      {dirty && <p>保存修改后可复测当前版本。</p>}</> : <p>原记录缺少唯一的模型配置，收录后可选择模型对照。</p>}
    {current.length > 0 && <p>已保存版本共 {current.length} 次，{current.filter(a => a.status === 'pass').length} 次通过，{current.filter(a => a.status === 'fail').length} 次未通过，{current.filter(a => a.status === 'error').length} 次运行错误。</p>}
    {[...study.attempts].reverse().map(a => <details key={a.id} className="bench-fold">
      <summary>{a.caseId === version ? '已保存版本' : '先前版本'} · {new Date(a.at).toLocaleString()} · {({ pass: '通过', fail: '未通过', error: '运行错误' })[a.status]} {a.interpretation}</summary>
      <div className="bench-fold-body"><p>{a.detail}</p>
        <p className="bench-muted">题目版本 {a.caseId.slice(0, 8)} · {(a.durationMs / 1000).toFixed(1)} 秒
          {a.judgeSetup && ' · 评审 ' + [a.judgeSetup.label, a.judgeSetup.model, a.judgeSetup.reasoningEffort].filter(Boolean).join(' / ')}</p>
        {a.answer && <pre className="bench-code">{a.answer}</pre>}
        {a.checks?.map((c, i) => <p key={i}>{c.pass ? '通过' : '未通过'} · {c.criterion} · {c.reason}</p>)}
        {a.status !== 'error' && <label className="bench-field">人工复核
          <select value={a.interpretation ?? ''} onChange={e => onInterpret(a.id, e.target.value as AttemptVerdict)}>
            <option value="" disabled>选择判断</option>{['同类错误', '其他问题', '评分有误', '符合预期'].map(v => <option key={v}>{v}</option>)}
          </select></label>}
      </div>
    </details>)}
  </section>;
}
