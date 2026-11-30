import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { z } from 'zod';
import { atomicWrite } from '../core/atomic-write.js';
import { targetSchema } from '../core/store.js';
import { draftsDir, caseId, getDraft, type BenchCase } from './cases.js';
import { framingSchema } from './rework.js';
import { filename, idSchema, insert, read, withWriteLock } from './storage.js';

const verdict = z.enum(['同类错误', '其他问题', '评分有误', '符合预期']);
export type AttemptVerdict = z.infer<typeof verdict>;
const attemptSchema = z.object({
  id: z.uuid(), at: z.string(), caseId: idSchema, title: z.string(), target: z.string(), model: z.string().optional(),
  effort: z.string().optional(), judge: z.string().optional(), judgeSetup: targetSchema.optional(),
  status: z.enum(['pass', 'fail', 'error']), detail: z.string(), checks: z.array(z.object({
    criterion: z.string(), pass: z.boolean(), reason: z.string(),
  })).optional(), answer: z.string().optional(), durationMs: z.number(), interpretation: verdict.optional(),
});
const originSchema = z.object({
  candidateId: idSchema, framing: framingSchema, target: targetSchema.optional(),
});
const studySchema = z.object({ origin: originSchema, attempts: z.array(attemptSchema) });
export type DraftStudy = z.infer<typeof studySchema>;
type Attempt = DraftStudy['attempts'][number];

export function studyDraft(cwd: string, data: BenchCase, origin: DraftStudy['origin']) {
  const dir = draftsDir(cwd);
  return withWriteLock(dir, () => {
    // Identical public tasks from different conversations retain independent provenance.
    const id = randomUUID().replaceAll('-', '').slice(0, 24);
    const sidecar = filename(dir, id) + '.study';
    atomicWrite(sidecar, JSON.stringify(studySchema.parse({ origin, attempts: [] })));
    try { insert(dir, id, data); } catch (e) { unlinkSync(sidecar); throw e; }
    return id;
  });
}

export function readStudy(cwd: string, id: string): DraftStudy | undefined {
  const draft = filename(draftsDir(cwd), id);
  if (!existsSync(draft) || !existsSync(draft + '.study')) return;
  return studySchema.parse(read(draft + '.study'));
}

function updateStudy(cwd: string, id: string, update: (s: DraftStudy) => void) {
  return withWriteLock(draftsDir(cwd), () => {
    const study = readStudy(cwd, id);
    if (!study) throw new Error('草稿来源已删除或不可用');
    update(study);
    atomicWrite(filename(draftsDir(cwd), id) + '.study', JSON.stringify(study));
    return study;
  });
}

export function appendAttempt(cwd: string, id: string, attempt: Attempt) {
  return updateStudy(cwd, id, study => {
    if (caseId(getDraft(cwd, id)) !== attempt.caseId) throw new Error('复测期间草稿已修改，请重新打开后复测');
    study.attempts.push(attemptSchema.parse(attempt));
  });
}

export function interpretAttempt(cwd: string, id: string, attemptId: string, value: AttemptVerdict) {
  return updateStudy(cwd, id, study => {
    const attempt = study.attempts.find(a => a.id === attemptId);
    if (!attempt || attempt.status === 'error') throw new Error('没有可复核的答卷');
    attempt.interpretation = verdict.parse(value);
  });
}
