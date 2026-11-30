import { z } from 'zod';
import { listRunIds, loadRun, type RunRecord } from '../core/store.js';
import { getCandidate, candidateIds, type Candidate } from './cases.js';

export const framingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('original'), quote: z.string().trim().min(1, '请选择作答前已有的依据') }),
  z.object({ kind: z.literal('scenario'), condition: z.string().trim().min(1, '请填写新场景中公开的条件') }),
]);
export type Framing = z.infer<typeof framingSchema>;

// Only material available before the selected answer may substantiate the original task.
export function priorMaterials(run: RunRecord) {
  return [
    { label: '原始问题', text: run.input.userContent || run.question },
    ...run.input.history.flatMap((h, i) => [
      { label: '前序提问 ' + (i + 1), text: h.userContent || h.question },
      { label: '前序回答 ' + (i + 1), text: h.answer },
    ]),
    ...(run.input.materials ?? []).map(m => ({ label: m.name, text: m.text })),
    { label: '共享文件内容', text: run.input.sharedContext ?? '' },
    { label: '给定方案', text: run.planSource?.planText ?? '' },
  ].filter(m => m.text.trim());
}

export type ReworkItem = { turn: string; call?: string; title: string; reason: string; excerpt: string; reviewNote?: string; candidateId?: string };

export function recentRework(cwd: string): ReworkItem[] {
  const recent = listRunIds(cwd).slice(-40).reverse();
  const turns = new Set(recent);
  const saved = new Map<string, Candidate[]>();
  for (const id of candidateIds(cwd)) {
    const c = getCandidate(cwd, id);
    if (!turns.has(c.source.turn) || !c.feedback || !['改写', '比较', '反例'].includes(c.feedback.kind)) continue;
    const group = saved.get(c.source.turn) ?? [];
    group.push(c); saved.set(c.source.turn, group);
  }
  const strong: ReworkItem[] = [], corrections: ReworkItem[] = [], other: ReworkItem[] = [];
  const followUps = new Map<string, RunRecord>();
  for (const turn of recent) {
    let run: RunRecord;
    try { run = loadRun(cwd, turn); } catch { continue; } // A deleted or unreadable turn cannot supply evidence.
    if (run.kind === 'comparison' && run.parentTurnId && !run.retryOf && !run.supplementOf &&
        /你(?:刚才|上次)?(?:写错|算错|理解错|漏掉|遗漏)|这(?:里|个结论|个回答)(?:不对|有误)|(?:you (?:missed|misread)|that(?:'s| is) incorrect)\b/iu.test(run.question)) {
      if (!followUps.has(run.parentTurnId)) followUps.set(run.parentTurnId, run);
    }
    const title = run.question.slice(0, 100);
    const seen = new Set<string | undefined>();
    for (const c of saved.get(turn) ?? []) {
      strong.push({ turn, call: c.source.call, title, reason: '你已标记「' + c.feedback!.kind + '」',
        excerpt: (c.feedback!.quote || c.feedback!.comment || c.note).slice(0, 200), candidateId: c.id });
      seen.add(c.source.call);
    }
    const first = run.calls.find(c => c.scope === 'answer' && c.result.ok);
    if (run.advisor?.status === 'revised' && run.advisor.evidence?.length && first && !seen.has(first.id)) {
      strong.push({ turn, call: first.id, title, reason: '顾问核对证据后，首答已修订', excerpt: run.advisor.claim,
        reviewNote: [run.advisor.finding, ...run.advisor.evidence].filter(Boolean).join('\n') });
      seen.add(first.id);
    }
    const next = followUps.get(turn);
    if (!seen.size && next?.sessionId === run.sessionId) {
      const selected = next.input.history.find(h => h.turnId === turn)?.answerRunId;
      const results = [...run.results, ...(run.synthesis ? [run.synthesis.result] : [])].filter(r => r.ok);
      const answer = results.find(r => r.runId === selected) ?? (results.length === 1 ? results[0] : undefined);
      if (results.length) {
        corrections.push({ turn, call: answer?.runId, title, reason: '后续提问指出了问题，待你确认',
          excerpt: next.question.slice(0, 200), reviewNote: next.question });
        seen.add(answer?.runId);
      }
    }
    if (!seen.size && !run.retryOf) {
      for (const result of run.results.filter(r => r.ok && !!r.text.trim())) {
        other.push({ turn, call: result.runId, title, reason: '近期回答 · ' + result.targetId, excerpt: result.text.slice(0, 200) });
      }
    }
  }
  return [...strong, ...corrections, ...other].slice(0, 12);
}
