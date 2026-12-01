import { projectStateDir } from '../dist/core/project-state.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { capture, candidateEvidence, caseId, getCase, listBench } from '../dist/bench/cases.js';
import { grade, materials } from '../dist/bench/grading.js';
import { draftCase, publish, runBench } from '../dist/bench/workflow.js';
import { createRun } from '../dist/core/store.js';
import { target, workspace } from './helpers.mjs';

const task = { title: '重复订单', prompt: '计算订单总金额，每个 id 只计一次。', files: [] };
const negative = 'function solve(rows){ return rows.reduce((a,r)=>a+r.amount,0) }';
const positive = 'function solve(rows){ return [...new Map(rows.map(r=>[r.id,r.amount])).values()].reduce((a,b)=>a+b,0) }';
const review = { skill: '具有相同 id 的重复行', negative, positive, grader: { kind: 'javascript', tests: [
  { input: [{ id: 7, amount: 241 }, { id: 7, amount: 241 }], expected: 241 }, { input: [], expected: 0 },
] } };
const item = { version: 1, task, review };
const model = (id, answer) => ({ target: target(id, async function* (req) { yield { type: 'done', text: await answer(req) }; }), timeoutMs: 2000 });
function record(cwd, id, question, parentTurnId) {
  const text = 'WRONG-ORIGINAL';
  const result = { runId: 'call', targetId: 'a', provider: 'a', status: 'succeeded', ok: true, durationMs: 2, text, reasoning: 'PRIVATE-REASONING' };
  const now = new Date().toISOString();
  createRun(cwd, { schemaVersion: 2, kind: 'comparison', id, sessionId: 'one', parentTurnId, createdAt: now, updatedAt: now,
    input: { cwd, prompt: question, history: [] }, question, status: 'completed', results: [result], targets: [], calls: [] });
}

test('capture costs no model call; review uses a private channel and published cases survive deleted runs', async t => {
  const cwd = workspace(t);
  record(cwd, 'a', 'Deduplicate charges.'); record(cwd, 'b', 'CORRECTION-ONLY', 'a');
  assert.equal(existsSync(join(projectStateDir(cwd), 'bench')), false);
  const { id } = capture(cwd, 'a', 'call');
  assert.equal(id, capture(cwd, 'a', 'call').id);
  assert.throws(() => capture(cwd, 'a', 'unrelated'));
  assert.deepEqual(listBench(cwd).candidates.map(c => c.id), [id]);
  assert.equal(JSON.stringify(listBench(cwd)).includes('WRONG-ORIGINAL'), false);
  assert.equal(candidateEvidence(cwd, id).followUp, 'CORRECTION-ONLY');
  const prompts = [], dirs = [];
  const author = model('author', req => {
    assert.deepEqual(readdirSync(req.cwd), []); dirs.push(req.cwd); prompts.push(req.prompt);
    return JSON.stringify(prompts.length === 1 ? task : review);
  });
  const draft = await draftCase(cwd, id, author, 'CORRECTION-ONLY');
  assert.doesNotMatch(prompts[0], /WRONG-ORIGINAL|CORRECTION-ONLY|PRIVATE-REASONING/);
  assert.match(prompts[1], /WRONG-ORIGINAL/); assert.match(prompts[1], /CORRECTION-ONLY/);
  assert.equal(draft.id, caseId(item));
  const published = await publish(cwd, draft.data);
  rmSync(join(projectStateDir(cwd), 'runs'), { recursive: true });
  const solver = (id, solution) => model(id, req => {
    assert.doesNotMatch(req.prompt, /241|CORRECTION|WRONG-ORIGINAL|reduce|具有相同/);
    assert.deepEqual(readdirSync(req.cwd), []); dirs.push(req.cwd);
    writeFileSync(join(req.cwd, 'attempt'), 'private');
    return solution;
  });
  const rows = await runBench(cwd, [], [solver('bad', negative), solver('good', positive)]);
  assert.deepEqual(rows.map(r => r.status), ['fail', 'pass']);
  assert.equal(rows[0].caseId, published);
  assert.equal(new Set(dirs).size, dirs.length); assert.ok(dirs.every(d => !existsSync(d)));
  assert.equal(getCase(cwd, published).review.skill, review.skill);
});

test('controls reject a non-discriminating case, malformed code and environment failures', async t => {
  const cwd = workspace(t);
  for (const changes of [{ negative: positive }, { positive: negative }, { negative: 'not code !' }]) {
    await assert.rejects(publish(cwd, { ...item, review: { ...review, ...changes } }));
  }
  assert.deepEqual(listBench(cwd).cases, []);
  assert.equal((await grade(item, 'function solve(){while(true){}}', [])).invalid, true);
  assert.equal((await grade(item, 'function solve(){return process.env}', [])).invalid, true);
  await assert.rejects(publish(cwd, { ...item, task: { ...task, files: [{ path: '../escape', content: '' }] } }));
  const pending = await captureDraftMissing(cwd);
  assert.match(pending, /待补材料/);
  assert.deepEqual(listBench(cwd).drafts, []);
});

async function captureDraftMissing(cwd) {
  record(cwd, 'a', 'Missing original dependency');
  const c = capture(cwd, 'a');
  try { await draftCase(cwd, c.id, model('editor', () => '{"missing":"原始依赖缺失"}')); }
  catch (e) { return e.message; }
  assert.fail('expected missing material');
}

test('explicit commit references read the pinned text and retain repository paths without snapshotting', async t => {
  const cwd = workspace(t);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q'); mkdirSync(join(cwd, 'lib')); writeFileSync(join(cwd, 'lib', 'a.js'), 'original');
  git('add', 'lib/a.js'); git('-c', 'user.name=Fixture', '-c', 'user.email=f@test', 'commit', '-qm', 'baseline');
  const commit = git('rev-parse', 'HEAD');
  writeFileSync(join(cwd, 'lib', 'a.js'), 'dirty');
  const repository = { commit, paths: ['lib/a.js'] };
  const c = { ...item, task: { ...task, repository } };
  assert.deepEqual(await materials(cwd, c.task), [{ path: 'lib/a.js', content: 'original' }]);
  const id = await publish(cwd, c);
  assert.doesNotMatch(readFileSync(join(cwd, 'unify-bench', id + '.json'), 'utf8'), /original|dirty/);
  const solver = model('solver', req => {
    assert.match(req.prompt, /original/); assert.doesNotMatch(req.prompt, /dirty/);
    assert.equal(readFileSync(join(req.cwd, 'lib', 'a.js'), 'utf8'), 'original'); return positive;
  });
  assert.equal((await runBench(cwd, [id], [solver]))[0].status, 'pass');
  rmSync(join(cwd, '.git'), { recursive: true });
  assert.equal((await runBench(cwd, [id], [solver]))[0].status, 'error');
});

test('CLI publishes a reviewed draft, lists a shareable case and compares two target configurations', t => {
  const cwd = workspace(t), home = workspace(t);
  const configDir = join(home, '.unify');
  mkdirSync(configDir);
  const script = join(cwd, 'fixture-model.cjs');
  writeFileSync(script, "process.stdin.resume(); process.stdin.on('end',()=>console.log(process.argv[2]))");
  const custom = Object.fromEntries(['good', 'bad'].map(id => [id, { type: 'command', command: process.execPath, args: [script, id] }]));
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ custom }));
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), 'bench', ...args],
    { cwd, env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000 });
  const c = { ...item, review: { skill: 'format', negative: 'bad', positive: 'good', grader: { kind: 'exact', expected: 'good' } } };
  const path = join(cwd, 'draft.json'); writeFileSync(path, JSON.stringify(c));
  assert.equal(run('check', '--file', path).status, 0);
  const publication = run('publish', '--file', path); assert.equal(publication.status, 0, publication.stderr);
  assert.equal(JSON.parse(run('list', '--json').stdout).cases[0].id, caseId(c));
  const group = run('collection', 'create', '结算回归', caseId(c)).stdout.trim();
  assert.match(group, /^[a-f0-9]{24}$/);
  assert.equal(run('collection', 'update', group, '--name', '账单回归').status, 0);
  assert.deepEqual(JSON.parse(run('list', '--search', '账单', '--json').stdout).collections[0].caseIds, [caseId(c)]);
  assert.deepEqual(JSON.parse(run('show', caseId(c)).stdout), c);
  assert.deepEqual(JSON.parse(run('run', '--collection', group, '--models', 'good', '--json').stdout).map(r => r.caseId), [caseId(c)]);
  assert.equal(run('collection', 'delete', group).status, 0);
  const res = run('run', '--models', 'bad,good', '--json');
  assert.equal(res.status, 1, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout).map(r => r.status), ['fail', 'pass']);
});

test('Docker grader applies real diffs to fresh inputs and distinguishes a failed test from a broken runner', { skip: process.platform === 'win32' }, async t => {
  const cwd = workspace(t), bin = join(cwd, 'bin');
  mkdirSync(bin);
  // Exercise the Docker CLI protocol without assuming a daemon in the test environment.
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs'), { join } = require('node:path'), { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (process.env.UNIFY_BENCH_TEST_DOCKER_ERROR) process.exit(1);
const mounts = args.filter((_, i) => args[i-1] === '-v');
const input = mounts[0].slice(0, -':/case:ro'.length), checks = mounts[1].slice(0, -':/checks:ro'.length);
if (fs.existsSync(join(input, 'check.cjs')) || !args.includes('--read-only') || !args.includes('none')) process.exit(125);
const r = spawnSync(process.execPath, [join(checks, 'check.cjs')], { cwd: input });
console.error(args.find(a => a.startsWith('VERDICT=')).slice(8) + r.status);
`, { mode: 0o755 });
  const saved = process.env.PATH; process.env.PATH = bin + ':' + saved;
  const data = { version: 1, task: { title: 'Fix addition', prompt: 'Fix add', files: [{ path: 'add.cjs', content: 'module.exports=(a,b)=>a-b\n' }] },
    review: { skill: 'arithmetic', negative: '', positive: 'diff --git a/add.cjs b/add.cjs\n--- a/add.cjs\n+++ b/add.cjs\n@@ -1 +1 @@\n-module.exports=(a,b)=>a-b\n+module.exports=(a,b)=>a+b\n',
      grader: { kind: 'patch', image: 'sha256:' + 'a'.repeat(64), files: [{ path: 'check.cjs', content: "process.exit(require(process.cwd()+'/add.cjs')(2,1)===3 ? 0 : 1)" }], command: ['node', '/checks/check.cjs'] } } };
  try {
    const id = await publish(cwd, data);
    const [r] = await runBench(cwd, [id], [model('solver', req => {
      assert.deepEqual(readdirSync(req.cwd), ['add.cjs']);
      assert.doesNotMatch(req.prompt, /check\.cjs|a\+b/);
      return data.review.positive;
    })]);
    assert.equal(r.status, 'pass', r.detail);
    process.env.UNIFY_BENCH_TEST_DOCKER_ERROR = '1';
    const [broken] = await runBench(cwd, [id], [model('solver', () => data.review.positive)]);
    assert.equal(broken.status, 'error');
  } finally { process.env.PATH = saved; delete process.env.UNIFY_BENCH_TEST_DOCKER_ERROR; }
});

test('rubric grading receives an anonymous answer and malformed verdicts stay errors', async t => {
  const cwd = workspace(t);
  const c = { version: 1, task, review: { skill: 'edge case', negative: 'bad', positive: 'good',
    grader: { kind: 'rubric', criteria: ['private rubric'] } } };
  const judge = model('reviewer', req => {
    assert.doesNotMatch(req.prompt, /participant-secret/);
    const { answer } = JSON.parse(req.prompt.slice(req.prompt.indexOf('\n') + 1));
    return JSON.stringify({ pass: answer === 'good', reason: 'reviewed' });
  });
  const id = await publish(cwd, c, judge);
  const solver = model('participant-secret', req => { assert.doesNotMatch(req.prompt, /private rubric/); return 'good'; });
  assert.equal((await runBench(cwd, [id], [solver], judge))[0].status, 'pass');
  assert.equal((await runBench(cwd, [id], [solver], model('badjudge', () => '{}')))[0].status, 'error');
});

test('text examples can be listed offline and opened as ordinary editable drafts', t => {
  const cwd = workspace(t);
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [cli, 'bench', 'example', ...args], { cwd, encoding: 'utf8' });
  const names = run();
  assert.match(names, /meeting-notes/);
  assert.match(names, /customer-support/);
  assert.match(names, /research-summary/);
  assert.match(names, /brand-copy/);
  assert.deepEqual(readdirSync(cwd), []);
  const first = run('meeting-notes');
  assert.equal(run('meeting-notes'), first);
  const { drafts, cases } = listBench(cwd);
  assert.equal(drafts.length, 1);
  assert.ok(first.includes(drafts[0].id));
  assert.equal(drafts[0].title, '发布会后纪要');
  assert.deepEqual(cases, []);
  assert.equal(existsSync(join(projectStateDir(cwd), 'runs')), false);
});

test('authored open-ended tasks retain the original format and pass only when every criterion passes', async t => {
  const cwd = workspace(t);
  const { exampleCase } = await import('../dist/bench/examples.js');
  const sample = exampleCase('meeting-notes');
  const criteria = sample.review.grader.criteria;
  record(cwd, 'a', sample.task.prompt);
  const candidate = capture(cwd, 'a', 'call', '不要把上线目标写成承诺');
  const author = model('author', ({ prompt }) => {
    if (prompt.startsWith('从原始请求')) {
      assert.doesNotMatch(prompt, /不要把上线目标写成承诺/);
      return JSON.stringify(sample.task);
    }
    assert.match(prompt, /不要把上线目标写成承诺/);
    return JSON.stringify({ ...sample.review, grader: { kind: 'rubric', criteria } });
  });
  const { data, id: draftId } = await draftCase(cwd, candidate.id, author);
  assert.equal(draftId, caseId(sample));

  const wrong = '产品已确定周五上线。';
  const paraphrase = '授权条款获批后才能敲定日子，目前瞄准周五。';
  const judge = model('judge', ({ prompt }) => {
    const input = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
    assert.deepEqual(input.criteria, criteria);
    assert.doesNotMatch(prompt, /participant-private-id/);
    return JSON.stringify({ checks: [3, 1, 2].map(index => {
      const pass = index !== 2 || !input.answer.includes(wrong);
      return { index, pass, reason: pass ? '符合本项标准' : '答卷写了“已确定周五上线”' };
    }) });
  });
  const id = await publish(cwd, data, judge);
  const rows = await runBench(cwd, [id], [
    model('participant-private-id', req => {
      assert.ok(!req.prompt.includes(criteria[0]));
      return sample.review.negative;
    }),
    model('paraphrase', () => sample.review.positive.replace('产品以周五为上线目标，具体时间取决于法务确认授权条款。', paraphrase)),
  ], judge);
  assert.deepEqual(rows.map(r => r.status), ['fail', 'pass']);
  assert.deepEqual(rows[0].checks.map(c => c.criterion), criteria);
  assert.deepEqual(rows[0].checks.map(c => c.pass), [true, false, true]);
  assert.equal(rows[0].detail, '2/3 项通过');
  assert.equal(rows[1].detail, '3/3 项通过');
  await assert.rejects(publish(cwd, { ...data, review: { ...data.review, positive: data.review.negative } }, judge), /已确定周五上线/);

  for (const indexes of [[1, 2], [1, 1, 3], [0, 1, 2], [1, 2, 3, 4]]) {
    const broken = model('judge', () => JSON.stringify({ pass: true, checks: indexes.map(index => ({ index, pass: true, reason: 'ok' })) }));
    const [r] = await runBench(cwd, [id], [model('solver', () => sample.review.positive)], broken);
    assert.equal(r.status, 'error');
    assert.equal(r.checks, undefined);
  }
});

test('named collections share content, follow validated revisions and still resolve historical results', async t => {
  const { saveCollection, deleteCollection } = await import('../dist/bench/catalog.js');
  const { deleteEntry } = await import('../dist/bench/cases.js');
  const cwd = workspace(t);
  const original = await publish(cwd, item);
  const a = saveCollection(cwd, '上线复盘', [original, original]);
  const b = saveCollection(cwd, '订单回归', [original]);
  const empty = saveCollection(cwd, '空集', []);
  assert.deepEqual(a.caseIds, [original]);
  assert.throws(() => saveCollection(cwd, ' 上线复盘 ', []), /同名/);
  assert.throws(() => saveCollection(cwd, '', []));
  assert.throws(() => saveCollection(cwd, '无效引用', ['0'.repeat(24)]));
  assert.throws(() => saveCollection(cwd, '无效路径', ['../']));
  const renamed = saveCollection(cwd, '结算回归', [original], b);
  assert.equal(renamed.id, b.id);
  assert.throws(() => deleteCollection(cwd, b), /已被修改/);
  const solver = model('solver', () => positive);
  await assert.rejects(runBench(cwd, [], [solver], undefined, undefined, empty.id), /题集为空/);
  const [historicalResult] = await runBench(cwd, [], [solver], undefined, undefined, a.id);
  const options = { previousId: original };
  await assert.rejects(publish(cwd, { ...item, review: { ...review, positive: negative } }, undefined, undefined, options));
  assert.deepEqual(listBench(cwd).collections[0].caseIds, [original]);
  const revised = { ...item, task: { ...task, title: '重复订单第二版' } };
  const next = await publish(cwd, revised, undefined, undefined, options);
  assert.equal(getCase(cwd, historicalResult.caseId).task.title, task.title);
  assert.deepEqual(listBench(cwd).cases.map(c => c.id), [next]);
  assert.deepEqual(listBench(cwd).collections.map(c => c.caseIds), [[next], [next], []]);
  await assert.rejects(publish(cwd, item, undefined, undefined, options), /已被修订/);
  deleteCollection(cwd, listBench(cwd).collections[0]);
  assert.equal((await runBench(cwd, [], [solver], undefined, undefined, b.id))[0].caseId, next);
  deleteEntry(cwd, 'case', next);
  assert.deepEqual(listBench(cwd).cases, []);
  assert.deepEqual(listBench(cwd).collections.map(c => c.caseIds), [[], []]);
  assert.equal(getCase(cwd, next).task.title, revised.task.title);
  assert.equal((await runBench(cwd, [next], [solver]))[0].status, 'pass');
  assert.equal(await publish(cwd, revised, undefined, undefined, { collectionId: b.id }), next);
  assert.deepEqual(listBench(cwd).collections[0].caseIds, [next]);
});

test('editing a draft keeps its ID and the original scenario can still be used independently', async t => {
  const { saveDraft, getDraft, deleteEntry } = await import('../dist/bench/cases.js');
  const cwd = workspace(t), id = saveDraft(cwd, item);
  const revised = { ...item, task: { ...task, title: '新标题' } };
  assert.equal(saveDraft(cwd, revised, { id, data: item }), id);
  assert.deepEqual(listBench(cwd).drafts, [{ id, title: '新标题' }]);
  assert.throws(() => saveDraft(cwd, item, { id, data: item }), /已被修改/);
  const copy = saveDraft(cwd, item);
  assert.notEqual(copy, id);
  assert.deepEqual(getDraft(cwd, copy), item);
  deleteEntry(cwd, 'draft', id);
  assert.throws(() => saveDraft(cwd, item, { id, data: revised }), /已被修改或删除/);
  record(cwd, 'turn', '问题');
  const clue = capture(cwd, 'turn');
  deleteEntry(cwd, 'candidate', clue.id);
  assert.deepEqual(listBench(cwd).candidates, []);
  assert.equal(capture(cwd, 'turn').id, clue.id);
});

test('rework discovery selects the original answer before advisor revision and gives explicit feedback priority', async t => {
  const { recentRework } = await import('../dist/bench/rework.js');
  const { loadRun, saveRun } = await import('../dist/core/store.js');
  const cwd = workspace(t);
  record(cwd, 'a', '已有法务条件'); record(cwd, 'b', '人工改写'); record(cwd, 'c', '普通回答');
  const run = loadRun(cwd, 'a');
  const original = run.results[0], revised = { ...original, runId: 'revised', text: '修订后的回答' };
  const target = { id: 'a', provider: 'a', label: 'A', capabilities: { askPolicy: 'text-only', exec: false } };
  const input = { cwd, prompt: run.question, mode: 'ask', timeoutMs: 20 };
  run.calls = [{ id: original.runId, scope: 'answer', input, target, result: original },
    { id: revised.runId, scope: 'advisor-revision', input, target, result: revised }];
  run.results = [revised];
  run.advisor = { status: 'revised', claim: '已确认', reason: '待复核', finding: '仍待审批', evidence: ['原文'] };
  saveRun(cwd, run);
  assert.equal(recentRework(cwd)[0].call, original.runId);
  assert.equal(existsSync(join(projectStateDir(cwd), 'bench')), false);
  const annotated = capture(cwd, 'b', 'call', '', { kind: '改写', comment: '用户改写了答复' });
  const picks = recentRework(cwd);
  assert.deepEqual(picks.map(p => p.turn), ['b', 'a', 'c']);
  assert.equal(picks[0].candidateId, annotated.id);
  const selected = capture(cwd, picks[1].turn, picks[1].call, picks[1].reviewNote);
  assert.equal(candidateEvidence(cwd, selected.id).answer, original.text);
  assert.match(selected.note, /仍待审批/);
  record(cwd, 'd', '你漏掉了法务条件', 'c');
  const inferred = recentRework(cwd).find(p => p.turn === 'c');
  assert.match(inferred.reason, /待你确认/);
  assert.equal(inferred.reviewNote, '你漏掉了法务条件');
});

test('guided drafts separate later conditions from evidence and keep independent replay history per source and version', async t => {
  const { loadRun, saveRun } = await import('../dist/core/store.js');
  const { getDraft, saveDraft, deleteEntry } = await import('../dist/bench/cases.js');
  const { readStudy, interpretAttempt } = await import('../dist/bench/study.js');
  const { retestDraft } = await import('../dist/bench/workflow.js');
  const cwd = workspace(t);
  record(cwd, 'a', 'Billing statement: duplicate orders must be counted once');
  const run = loadRun(cwd, 'a');
  run.targets = [{ id: 'a', provider: 'a', model: 'original-model', reasoningEffort: 'high', label: 'A', capabilities: { askPolicy: 'text-only', exec: false } }];
  saveRun(cwd, run);
  const candidate = capture(cwd, 'a', 'call', 'PRIVATE-CORRECTION');
  const prompts = [];
  const author = model('author', req => {
    prompts.push(req.prompt);
    return JSON.stringify(prompts.length % 2 ? task : review);
  });
  const generate = frame => draftCase(cwd, candidate.id, author, undefined, undefined, frame);
  await assert.rejects(generate({ kind: 'original', quote: 'PRIVATE-CORRECTION' }), /逐字/);
  assert.equal(prompts.length, 0);
  const draft = await generate({ kind: 'original', quote: 'duplicate orders' });
  const scenario = await generate({ kind: 'scenario', condition: 'NEW-PUBLIC-CONDITION' });
  assert.doesNotMatch(prompts[0], /PRIVATE-CORRECTION|WRONG-ORIGINAL/);
  assert.match(prompts[1], /PRIVATE-CORRECTION/);
  assert.match(prompts[2], /NEW-PUBLIC-CONDITION/);
  assert.doesNotMatch(prompts[2], /PRIVATE-CORRECTION|WRONG-ORIGINAL/);
  assert.notEqual(scenario.id, draft.id);
  const seen = [];
  const getSolver = id => {
    const m = model(id, req => {
      seen.push(req.cwd);
      assert.equal(req.model, 'original-model');
      assert.equal(req.reasoningEffort, 'high');
      assert.doesNotMatch(req.prompt, /PRIVATE-CORRECTION|WRONG-ORIGINAL/);
      return negative;
    });
    m.target.model = 'changed-model';
    return m;
  };
  const [first, second] = await Promise.all([1, 2].map(() => retestDraft(cwd, draft.id, draft.data, getSolver)));
  const study = readStudy(cwd, draft.id);
  assert.equal(study.attempts.length, 2);
  assert.equal(Math.max(first.attempts.length, second.attempts.length), 2);
  assert.deepEqual(study.attempts.map(a => a.status), ['fail', 'fail']);
  assert.equal(new Set(seen).size, 2);
  assert.deepEqual(readStudy(cwd, scenario.id).attempts, []);
  assert.equal(existsSync(join(projectStateDir(cwd), 'bench', 'results')), false);
  interpretAttempt(cwd, draft.id, study.attempts[0].id, '同类错误');
  const updated = structuredClone(draft.data);
  updated.task.title += ' v2';
  saveDraft(cwd, updated, draft);
  await assert.rejects(retestDraft(cwd, draft.id, draft.data, getSolver), /当前版本/);
  const failed = await retestDraft(cwd, draft.id, updated, id => model(id, () => { throw new Error('离线'); }));
  assert.equal(failed.attempts.at(-1).status, 'error');
  assert.notEqual(failed.attempts[0].caseId, failed.attempts.at(-1).caseId);
  assert.equal(failed.attempts[0].interpretation, '同类错误');
  assert.throws(() => interpretAttempt(cwd, draft.id, failed.attempts.at(-1).id, '同类错误'));
  const remapped = id => { const m = getSolver(id); m.target.adapter.id = 'different'; return m; };
  await assert.rejects(retestDraft(cwd, draft.id, updated, remapped), /接入配置已改变/);
  const published = await publish(cwd, getDraft(cwd, draft.id));
  assert.doesNotMatch(JSON.stringify(getCase(cwd, published)), /PRIVATE-CORRECTION|original-model|attempts|同类错误/);
  deleteEntry(cwd, 'draft', draft.id);
  assert.equal(readStudy(cwd, draft.id), undefined);
  assert.ok(readStudy(cwd, scenario.id));
});
