import { HarnessPool } from '../core/harness-pool.js';
import { capture } from '../bench/cases.js';
import { recommend, recommendationLabel } from '../bench/recommend.js';
import { createHandoff, editHandoff, handoffPath, readHandoff } from '../core/handoff.js';
import { applyTrial, runTrial } from '../core/trial.js';
import { TrialView } from './trial-view.js';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentGitBranch, listGitBranches, switchGitBranch, type GitBranches } from '../core/git-branches.js';
import { loadConfig, loadRunRecap, saveRun, saveRunRecap, type Config, type RunRecord } from '../core/store.js';
import { timeoutMillis } from '../core/config.js';
import { graphIssue, graphPlanResult, roleNames } from '../core/collaboration.js';
import { runOne } from '../core/orchestrator.js';
import { recapPrompt } from '../core/recap.js';
import { advisorText } from '../core/advisor.js';
import { answerMode, routingLabels, routingNotice, type SupplementAction } from '../core/routing.js';
import { readSessionRuns, runningStatus, summarizeSessions } from '../core/sessions.js';
import { InteractionView } from './interaction.js';
import { HistoryView, historyEntries } from './history.js';
import { Picker } from './picker.js';
import { MobileShare, mobileNetworks } from '../mobile/share.js';
import { ShareView } from './share-view.js';
import { elapsedMs, setClockRunning, type ModelTarget, type ProviderEvent, type RunResult, type RunTiming } from '../core/types.js';
import { chooseExecutor, selectPlan, startComparison, startExecution, type WorkflowEvent, type WorkflowHandle } from '../core/workflow.js';
import { defaultContext } from '../memory/scan.js';
import { formatMemoryReferences } from '../memory/report.js';
import type { MemoryContext } from '../memory/types.js';
import { startMemoryServer, type MemoryServer } from '../memory/server.js';
import { buildRegistry } from '../providers/index.js';
import { readTargetQuotas } from '../quota/index.js';
import { readCacheReport } from '../core/cache-monitor.js';
import { defaultTargetIds, detectTargets } from '../core/targets.js';
import { ModelTests } from '../core/model-tests.js';
import { displaySynthesisEvents } from '../ui/synthesis.js';
import { AnswerSourceView, synthesisText } from './answer-source.js';
import { COMMANDS, complete, listFiles, type Completion } from './complete.js';
import { readApiProfile, saveApiProfile, type ApiProfile, type OfficialApi } from '../providers/official.js';
import { SettingsView, writeSetting } from './settings.js';
import { ApiView } from './api.js';
import { Editor } from './editor.js';
import { KeyParser, type Key } from './keys.js';
import { layout, wrap } from './markdown.js';
import { MemoryView } from './memory.js';
import { QuotaView } from './quota.js';
import { Screen, charWidth, rgb, textWidth, toCells, truncate, type Cell, type Point, type Rect, type TextRange } from './screen.js';
import { SourceView, type SourceReference } from './source.js';

// ── palette ────────────────────────────────────────────────────────────────
const GOLD = rgb(232, 196, 104); // the synthesis: where the voices converge
const VIOLET = rgb(190, 140, 255); // execution
const DIM = rgb(120, 125, 135);
const BORDER = rgb(72, 76, 86);
const RED = rgb(240, 90, 90);
const YELLOW = rgb(235, 190, 90);
const PROVIDER_COLORS: Record<string, string> = {
  claude: rgb(217, 119, 87),
  codex: rgb(25, 195, 155),
  deepseek: rgb(110, 130, 250),
};
const FALLBACK_COLORS = [rgb(230, 130, 180), rgb(120, 200, 230), rgb(170, 210, 110)];
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const kilo = (n: number) => (n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(2)}M`);
const EDITING = new Set(['char', 'paste', 'backspace', 'delete', 'wordback', 'worddel', 'altenter', 'ctrl+j', 'ctrl+w', 'ctrl+u', 'ctrl+k', 'ctrl+d']);
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

interface Pane {
  id: string; // 'a:<target>' | 'synth' | 'exec'
  targetId: string;
  kind: 'answer' | 'synth' | 'exec';
  title: string;
  color: string;
  text: string;
  reasoning: string;
  status: 'run' | 'ok' | 'err' | 'cancelled' | 'timed_out';
  error?: string;
  tool?: string;
  timing: RunTiming;
  scroll: number;
  follow: boolean;
  viewH: number;
  maxScroll: number;
  synthesis?: ReturnType<typeof synthesisText>;
  cache?: { key: string; lines: Cell[][] };
}

interface ComposerArea {
  x: number;
  width: number;
  bottom: number;
}

export interface TuiIO {
  cols(): number;
  rows(): number;
  write(s: string): void;
  platform?: NodeJS.Platform;
  setMouse?(on: boolean): void;
  setClipboard?(text: string): void;
}

export class App {
  private readonly harnesses = new HarnessPool();
  onQuit: () => void = () => {};

  private installed = new Map<string, boolean>();
  private selected: string[] = [];
  private panes: Pane[] = [];
  private synth?: Pane;
  private exec?: Pane;
  private question = '';
  private turn = 0;
  private lastRun?: RunRecord;
  private lastExecution?: RunRecord;
  private recap?: { turnId: string; text: string; style: string };
  private readonly recapController = new AbortController();
  private recapWork: Promise<void> = Promise.resolve();
  private active?: WorkflowHandle;
  private graphId?: string;
  private picker?: Picker;
  private historyView?: HistoryView;
  private trialView?: TrialView;
  private projectWork?: Promise<void>;
  private lastTrial?: string;
  private draftHandoff?: string;
  private editingHandoff?: { id: string; before: string };
  private pendingHandoff?: ReturnType<typeof readHandoff>;
  private share?: MobileShare;
  private shareView?: ShareView;
  private interactions: InteractionView[] = [];
  private prompt?: InteractionView;
  private detecting = new AbortController();

  private ed = new Editor();
  private history: string[] = [];
  private histIdx = 0;
  private draft = '';
  private comp?: Completion;
  private compIdx = 0;
  private compOff = false;
  private files?: string[];
  /** Messages submitted while a turn is running; sent in order once it ends. */
  private queue: string[] = [];
  private userCancel = false;
  private busyTiming: RunTiming = { durationMs: 0 };
  private quitArmed = 0;
  private help = false;
  private tokens = { input: 0, output: 0 };
  private branch?: string | null;
  private branchOperation?: Promise<void>;
  private switchingBranch = false;
  private branchView?: GitBranches & { offset: number };
  private memory?: Promise<MemoryServer>;
  private mem?: MemoryView;
  private settings?: SettingsView;
  private api?: ApiView;
  private quota?: QuotaView;
  private quotaDetails = false;
  private sources: (SourceView | AnswerSourceView)[] = [];
  private sourceError?: string;

  private focus = 'input';
  private zoomId?: string;
  private activeAnswer = 0;
  private busy = false;
  private ctl?: AbortController;
  private confirm?: { text: string; yes: () => void };
  private notice = '';
  private noticeColor = DIM;
  private showReasoning = false;

  private frame = 0;
  private prev: string[] = [];
  private prevCols = 0;
  private last?: Screen;
  private cursor: { x: number; y: number } | null = null;
  private pending = false;
  private ticker?: NodeJS.Timeout;
  private disposed = false;
  private rects: (Rect & { id: string; interaction?: { item: InteractionView; top: number } })[] = [];
  private drag?: { range: TextRange; moved: boolean };
  private selection?: { range: TextRange; text: string };
  private inputTop = 0;
  private mouseOn = true;
  private manualModels = false;
  private continueFrom?: string;
  private readonly modelTests: ModelTests;

  constructor(
    private io: TuiIO,
    private cwd: string,
    private cfg: Config,
    private all: ModelTarget[],
    private memoryCtx: MemoryContext = defaultContext(cwd),
  ) { this.modelTests = new ModelTests(cwd, () => this.requestRender()); }

  // ── lifecycle ────────────────────────────────────────────────────────────
  async init(open?: 'memory'): Promise<void> {
    const initialBranch = currentGitBranch(this.cwd).catch(() => undefined);
    this.showReasoning = this.cfg.showReasoning ?? false;
    this.mouseOn = this.cfg.mouse ?? true;
    if (!this.mouseOn) this.io.setMouse?.(false);
    if (open === 'memory') this.openMemory();
    else this.startQuotaMonitor();
    this.render();
    this.ticker = setInterval(() => {
      if (this.busy || this.installed.size < this.all.length) {
        this.frame++;
        this.render();
      }
    }, 100);
    const initial = this.all;
    const [detected, branch] = await Promise.all([detectTargets(initial, this.detecting.signal, this.harnesses.available), initialBranch]);
    if (this.disposed) return;
    if (!this.branchOperation && this.branch === undefined) this.branch = branch;
    for (const target of initial) {
      if (this.adapter(target.id) === target) this.installed.set(target.id, detected.get(target.id) ?? false);
    }
    if (!this.manualModels) {
      const wanted = defaultTargetIds(this.cfg, this.all);
      this.selected = this.cfg.answerModel ? [this.cfg.answerModel] : this.cfg.providers ?? wanted.filter((id) => this.installed.get(id));
    }
    this.requestRender();
  }

  private startQuotaMonitor(): void {
    this.quota ??= new QuotaView((signal) => readTargetQuotas(this.all, this.cwd, signal), () => this.requestRender());
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopSharing();
    this.quota?.dispose();
    if (this.ticker) clearInterval(this.ticker);
    this.ctl?.abort();
    this.recapController.abort();
    this.detecting.abort();
    await Promise.all([this.active?.done.catch(() => undefined), this.projectWork, this.recapWork, this.branchOperation, this.modelTests.reset()]);
    await this.harnesses.dispose();
    await this.memory?.then((m) => m.close(), () => undefined);
  }

  /** Wait for model cleanup and record persistence; also used by terminal hosts. */
  async waitForIdle(): Promise<void> {
    await this.projectWork;
    await this.active?.done.catch(() => undefined);
  }

  invalidate(): void {
    this.prev = [];
    this.render();
  }

  snapshot(): string[] {
    return this.last?.toPlain() ?? [];
  }

  private requestRender(): void {
    if (this.pending) return;
    this.pending = true;
    setTimeout(() => {
      this.pending = false;
      this.render();
    }, 16);
  }

  private say(text: string, color = DIM): void {
    this.notice = text;
    this.noticeColor = color;
    this.requestRender();
  }

  private colorOf(id: string): string {
    return PROVIDER_COLORS[id] ?? FALLBACK_COLORS[Math.max(0, this.all.findIndex((a) => a.id === id)) % FALLBACK_COLORS.length];
  }

  private adapter(id: string): ModelTarget | undefined {
    return this.all.find((a) => a.id === id);
  }

  private get platform(): NodeJS.Platform { return this.io.platform ?? process.platform; }

  private get selectionCopyLabel(): string { return this.platform === 'darwin' ? '⌘C' : 'Ctrl+C'; }

  private get answerCopyLabel(): string {
    return this.platform === 'darwin' ? '⌘C' : this.platform === 'win32' ? 'Ctrl+C' : 'y';
  }

  private newPane(targetId: string, kind: Pane['kind'], title: string, color: string): Pane {
    const id = kind === 'answer' ? `a:${targetId}` : kind;
    return { id, targetId, kind, title, color, text: '', reasoning: '', status: 'run', timing: { durationMs: 0 }, scroll: 0, follow: true, viewH: 1, maxScroll: 0 };
  }

  private apply(p: Pane, ev: ProviderEvent): void {
    p.cache = undefined;
    if (ev.type === 'delta') {
      p.text += ev.text;
      p.tool = undefined;
    } else if (ev.type === 'reasoning') {
      p.reasoning += ev.text;
    } else if (ev.type === 'tool') {
      p.tool = ev.name;
      if (p.kind === 'exec') {
        const detail = ev.detail ? ' ' + ev.detail.replace(/\s+/g, ' ').slice(0, 160) : '';
        p.text += `${p.text && !p.text.endsWith('\n') ? '\n' : ''}⚙ ${ev.name}${detail}\n`;
      }
    } else if (ev.type === 'done') {
      p.status = 'ok';
      p.tool = undefined;
      if (p.kind !== 'exec' && ev.text) p.text = ev.text; // the final answer, without tool-use chatter
      p.text += formatMemoryReferences(ev.memoryReferences);
      if (p.kind === 'answer' && p.follow) {
        // A finished answer is read from its beginning, not its tail.
        p.follow = false;
        p.scroll = 0;
      }
    } else if (ev.type === 'error') {
      p.status = ev.status === 'cancelled' || ev.status === 'timed_out' ? ev.status : 'err';
      p.error = ev.message;
    }
    this.requestRender();
  }

  // ── flows ────────────────────────────────────────────────────────────────
  private get hasFullScreenView(): boolean {
    return !!(this.source || this.trialView || this.shareView || this.picker || this.historyView || this.branchView || this.api || this.settings || this.quotaDetails || this.mem);
  }

  private get source(): SourceView | AnswerSourceView | undefined {
    return this.sources.at(-1);
  }

  private handleCallState(ev: WorkflowEvent, record: RunRecord): boolean {
    if (ev.type === 'timing') {
      this.busyTiming = setClockRunning(this.busyTiming, record.calls.some(call => call.result.runningSince !== undefined));
      const id = this.callPaneId(ev.scope, ev.targetId);
      const pane = id && this.findPane(id);
      if (pane) pane.timing = ev.timing;
    } else if (ev.type === 'interaction') {
      const paneId = this.callPaneId(ev.scope, ev.targetId);
      if (!paneId) return false;
      if (ev.scope === 'decision' && !this.synth) {
        this.synth = this.newPane(ev.targetId, 'synth', `决策 · ${ev.targetLabel}`, this.colorOf(ev.targetId));
        this.synth.timing = record.calls.find(c => c.id === ev.callId)!.result;
      }
      const item = new InteractionView(ev.turnId, paneId, ev.targetLabel, ev.request);
      this.interactions.push(item);
      if (ev.request.kind === 'approval' && !this.prompt && this.ed.empty && !this.hasFullScreenView && !this.help) {
        this.prompt = item;
        this.render();
        return true;
      }
    } else if (ev.type === 'interaction-resolved') {
      this.interactions = this.interactions.filter(item => item.turnId !== ev.turnId || item.request.id !== ev.interactionId);
      if (this.prompt && !this.interactions.includes(this.prompt)) this.prompt = this.interactions[0];
    } else return false;
    this.requestRender();
    return true;
  }

  private callPaneId(scope: RunRecord['calls'][number]['scope'], targetId: string): string | undefined {
    switch (scope) {
      case 'answer': return `a:${targetId}`;
      case 'decision': case 'synthesis': case 'plan-review': return 'synth';
      case 'exec': case 'result-review': case 'report': return 'exec';
    }
  }

  private workflowEvent(ev: WorkflowEvent, record: RunRecord): void {
    if (this.handleCallState(ev, record)) return;
    if (ev.type === 'stage' && ev.stage === 'answering') {
      this.synth = undefined;
      this.panes = [...record.results.map(r => this.restoredPane(record, r, 'answer', '')),
        ...ev.targets.map(t => this.newPane(t.id, 'answer', t.label, this.colorOf(t.id)))];
    } else if (ev.type === 'call' && (ev.scope === 'synthesis' || ev.scope === 'plan-review')) {
      this.synth = this.newPane(ev.target.id, 'synth', `${ev.scope === 'plan-review' ? '方案复核' : '汇总'} · ${ev.target.label}`, GOLD);
      if (ev.scope === 'synthesis') this.synth.synthesis = synthesisText(record);
    } else if (ev.type === 'provider') {
      const id = this.callPaneId(ev.scope, ev.targetId);
      const pane = id && this.findPane(id);
      if (pane) this.apply(pane, ev.event);
    } else if (ev.type === 'notice') this.say(ev.message);
    this.requestRender();
  }

  private ask(question: string, retryIds?: string[], revise?: RunRecord, supplement?: { action: SupplementAction; targetId?: string }): string | void {
    if (this.switchingBranch) return this.say('正在切换 Git 分支，请稍候', YELLOW);
    const previous = revise ?? this.lastRun;
    if (supplement && (!previous || this.lastExecution)) return this.say('请先打开可追加的最新问答轮次', YELLOW);
    const graph = supplement ? undefined : retryIds || revise ? previous?.collaboration : this.selectedGraph;
    if (graph) {
      const issue = graphIssue(graph, this.all.map(t => ({ id: t.id, installed: this.installed.get(t.id), exec: t.adapter.capabilities.exec })));
      if (issue) return this.say(issue, YELLOW);
    } else if (!this.selected.length && !retryIds && !supplement && !this.cfg.answerModel && answerMode(this.cfg) !== 'auto') {
      return this.say('没有可用的模型，输入 /settings 接入官方 API，或检查 CLI 登录状态', RED);
    }
    try {
      const ctl = new AbortController();
      const display = displaySynthesisEvents((ev, record) => this.workflowEvent(ev, record), false);
      this.active = startComparison({ harnesses: this.harnesses,
        cwd: this.cwd, config: this.cfg, targets: this.all, question, selected: this.selected,
        previous: supplement ? undefined : previous, continueFrom: retryIds || revise || supplement ? undefined : this.continueFrom,
        handoff: supplement ? undefined : this.pendingHandoff,
        collaboration: graph, collaborationTargets: revise?.collaborationTargets,
        manualSelection: !supplement && this.manualModels, signal: ctl.signal, interactive: true,
        retry: retryIds && previous ? { record: previous, targetIds: retryIds } : undefined,
        supplement: supplement && previous ? { source: previous, ...supplement } : undefined,
        onEvent: (ev, record) => { this.share?.update(record); display(ev, record); },
      });
      this.ctl = ctl;
    } catch (err) { return this.say(err instanceof Error ? err.message : String(err), RED); }
    this.begin();
    this.pendingHandoff = undefined;
    this.continueFrom = undefined;
    this.question = question;
    this.turn++;
    this.panes = this.active.record.results.map(r => this.restoredPane(this.active!.record, r, 'answer', ''));
    this.synth = this.exec = undefined;
    this.lastRun = this.active.record;
    this.lastExecution = undefined;
    this.zoomId = undefined;
    this.focus = 'input';
    this.activeAnswer = 0;
    this.render();
    this.share?.update(this.active.record);
    void this.observeQuestion(this.active);
    return this.active.record.id;
  }

  private async observeQuestion(handle: WorkflowHandle): Promise<void> {
    const run = handle.record;
    const auto = answerMode(this.cfg) === 'auto' && !run.collaboration && !run.retryOf;
    try {
      const result = await handle.done;
      if (result.advisor) {
        this.panes = result.results.map(r => this.restoredPane(result, r, 'answer', ''));
        this.synth = this.advisorPane(result.advisor);
      }
      this.addUsage(result);
      if (result.error) this.say(result.error, RED);
      else if (graphPlanResult(result)) this.say('方案已就绪 · /exec 确认实施 · /revise 修改要求 · /close-plan 终止', GOLD);
    } catch (err) {
      this.say(`出错: ${err instanceof Error ? err.message : err}`, RED);
    } finally {
      const recap = auto ? run.synthesis?.result.ok : run.routing?.kind !== 'direct';
      if (recap && !run.supplementOf) this.enqueueRecap(run);
      this.finish();
    }
  }

  private requireLatest(run: RunRecord): RunRecord {
    const latest = readSessionRuns(this.cwd, run.sessionId).at(-1);
    if (latest?.id !== run.id) throw new Error('这段会话已有更新，请用 /resume 打开最新轮次');
    if (latest.collaborationClosed) throw new Error('这份方案已终止');
    return latest;
  }

  private startExec(executorId?: string): void {
    if (this.switchingBranch) return this.say('正在切换 Git 分支，请稍候', YELLOW);
    if (this.busy) return this.say('请等待当前请求完成，或按 Ctrl+C 取消', YELLOW);
    const run = this.lastRun;
    if (!run) return this.say('还没有可实施的方案：先提一个问题', YELLOW);

    const focused = this.panes.find((p) => p.id === this.focus);
    const from = run.collaboration ? undefined : focused?.id.slice(2);
    try {
      if (run.collaboration) {
        this.requireLatest(run);
        for (const stage of ['audit', 'report'] as const) {
          const role = run.collaboration[stage];
          if (role && !this.installed.get(role.target)) throw new Error(`${roleNames[stage]}目标 ${role.target} 不可用`);
        }
        if (executorId && executorId !== run.collaboration.execution.target) throw new Error('该模版已指定执行模型 ' + run.collaboration.execution.target);
      }
      const plan = selectPlan(run, from);
      const chosen = chooseExecutor(this.all, executorId ?? run.collaboration?.execution.target ?? this.cfg.executor, this.installed);
      this.confirm = {
        text: `按 y 确认 · 其他键取消 — 让 ${chosen.label} 按「${plan.source.targetId}」修改 ${basename(this.cwd)}/ 下的文件`,
        yes: () => void this.runExec(chosen, run, from),
      };
    } catch (err) { return this.say(err instanceof Error ? err.message : String(err), YELLOW); }
    this.requestRender();
  }

  private async runExec(executor: ModelTarget, source: RunRecord, from?: string): Promise<void> {
    if (source.collaboration) {
      try { this.requireLatest(source); }
      catch (err) { return this.say(err instanceof Error ? err.message : String(err), YELLOW); }
    }
    const pane = (this.exec = this.newPane(executor.id, 'exec', `实施 · ${executor.label}`, VIOLET));
    this.focus = 'input';
    this.zoomId = undefined;
    this.begin();
    const ctl = (this.ctl = new AbortController());
    let execution: RunRecord | undefined;
    this.render();
    try {
      this.active = startExecution({ harnesses: this.harnesses,
        cwd: this.cwd, config: this.cfg, targets: this.all, executor, source, from, signal: ctl.signal, interactive: true,
        onEvent: (ev, record) => {
          this.share?.update(record);
          if (this.handleCallState(ev, record)) return;
          if (ev.type === 'call' && (ev.scope === 'result-review' || ev.scope === 'report')) {
            const stage = ev.scope === 'report' ? '结果汇报' : '实施复核';
            this.exec = this.newPane(ev.target.id, 'exec', `${stage} · ${ev.target.label}`, GOLD);
          }
          if (ev.type === 'provider') this.apply(this.exec!, ev.event);
        },
      });
      this.lastExecution = execution = this.active.record;
      this.share?.update(this.lastExecution);
      this.addUsage(await this.active.done);
      if (pane.status === 'ok' && !source.collaboration?.report) this.say('实施完成，请用 git diff 检查改动', GOLD);
    } catch (err) {
      this.say(`实施失败: ${err instanceof Error ? err.message : err}`, RED);
    } finally {
      if (execution) this.enqueueRecap(source, execution);
      this.finish();
    }
  }

  /** Show the memory manager in place of the comparison screen until it is closed. */
  openMemory(): void {
    try {
      this.mem = new MemoryView(this.memoryCtx, {
        close: () => { this.mem = undefined; this.startQuotaMonitor(); },
        web: () => this.memoryWeb(),
      });
      this.quota?.dispose();
      this.quota = undefined;
    } catch (err) { this.say(`无法读取记忆: ${err instanceof Error ? err.message : err}`, RED); }
    this.requestRender();
  }

  /** One web server per session; it stops when the TUI exits. */
  private memoryWeb(): Promise<string> {
    this.memory ??= startMemoryServer(this.memoryCtx);
    return this.memory.then((m) => { this.requestRender(); return m.url; }, (err) => { this.memory = undefined; this.requestRender(); throw err; });
  }

  private begin(): void {
    this.busy = true;
    this.busyTiming = { durationMs: 0 };
    this.userCancel = false;
  }

  /** End of a turn: send the next queued message, or hand the queue back after an interrupt. */
  private finish(): void {
    this.busy = false;
    this.interactions = [];
    this.prompt = undefined;
    this.requestRender();
    if (!this.queue.length || this.disposed) return;
    if (!this.userCancel) return void this.ask(this.queue.shift()!);
    const queued = this.queue.splice(0).join('\n\n');
    this.ed.set(this.ed.empty ? queued : `${queued}\n\n${this.ed.text}`);
    this.say('已中断，排队的消息已放回输入框', YELLOW);
  }

  private interrupt(): void {
    this.userCancel = true;
    this.ctl?.abort();
    this.say('已取消当前请求', YELLOW);
  }

  private addUsage(run: RunRecord): void {
    for (const call of run.calls) this.addCallUsage(call.result);
  }

  private addCallUsage(result: RunResult): void {
    this.tokens.input += result.usage?.inputTokens ?? 0;
    this.tokens.output += result.usage?.outputTokens ?? 0;
  }

  private enqueueRecap(run: RunRecord, execution?: RunRecord): void {
    const signal = this.recapController.signal;
    if (signal.aborted) return;
    const turn = execution ?? run;
    const preferred = !execution && run.routing?.mode === 'auto' ? run.synthesis?.provider : this.cfg.synthesizer ?? 'claude';
    const id = [preferred, run.synthesis?.provider, ...run.results.map(r => r.targetId), ...this.selected]
      .find(id => id && this.installed.get(id));
    const target = id ? this.adapter(id) : undefined;
    const show = (text: string, style: string) => {
      if (signal.aborted || turn.id !== (this.lastExecution ?? this.lastRun)?.id) return;
      this.recap = { turnId: turn.id, text, style };
      this.requestRender();
    };
    if (!target) return show('没有可用的回顾模型', YELLOW);
    show('正在生成…', DIM);
    const timeoutSec = this.cfg.timeoutSec ?? 60;
    this.recapWork = this.recapWork.then(async () => {
      if (signal.aborted) return;
      const result = await runOne(target, {
        cwd: this.cwd, mode: 'ask', prompt: recapPrompt(run, execution), timeoutMs: timeoutMillis(timeoutSec), signal,
        cache: { scope: 'recap', turnId: turn.id, sessionId: turn.sessionId },
      });
      this.addCallUsage(result);
      if (signal.aborted) return;
      if (!result.ok) throw new Error(result.error ?? '模型未返回内容');
      const chars = Array.from(result.text.replace(/\s+/g, ' ').trim());
      const text = chars.length > 160 ? chars.slice(0, 159).join('') + '…' : chars.join('');
      show(text, GOLD);
      try { saveRunRecap(this.cwd, turn.id, text); }
      catch (err) {
        if (turn.id === (this.lastExecution ?? this.lastRun)?.id) {
          this.say(`回顾保存失败 · ${err instanceof Error ? err.message : String(err)}`, YELLOW);
        }
      }
    }).catch(err => show(`生成失败 · ${err instanceof Error ? err.message : String(err)}`, YELLOW));
  }

  private copy(): void {
    const p = this.findPane(this.focus) ?? this.bottomPane() ?? this.panes[this.activeAnswer];
    if (!p || !p.text.trim()) return this.say('没有可复制的内容', YELLOW);
    this.copyText(p.synthesis?.format(p.text) ?? p.text, p.title);
  }

  private copyText(text: string, title: string): void {
    const copied = () => this.say('已复制「' + title + '」到剪贴板', GOLD);
    if (this.io.setClipboard) {
      this.io.setClipboard(text);
      return copied();
    }
    const [cmd, args, data]: [string, string[], Buffer] =
      this.platform === 'win32'
        ? ['clip', [], Buffer.from('\uFEFF' + text, 'utf16le')]
        : this.platform === 'darwin'
          ? ['pbcopy', [], Buffer.from(text, 'utf8')]
          : ['xclip', ['-selection', 'clipboard'], Buffer.from(text, 'utf8')];
    const terminalClipboard = () => {
      this.io.write('\x1b]52;c;' + Buffer.from(text, 'utf8').toString('base64') + '\x07');
      this.say('已向终端发送剪贴板内容', GOLD);
    };
    try {
      const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      child.on('error', () => {}); // A spawn failure also emits close.
      child.on('close', (code) => code === 0 ? copied() : terminalClipboard());
      child.stdin.on('error', () => {}); // The clipboard helper may exit before reading stdin.
      child.stdin.end(data);
    } catch {
      terminalClipboard();
    }
  }

  private newConversation(): void {
    if (this.busy) return this.say('请等待当前请求完成，或按 Ctrl+C 取消', YELLOW);
    this.pendingHandoff = this.editingHandoff = undefined;
    this.recap = undefined;
    this.stopSharing();
    this.panes = [];
    this.synth = this.exec = undefined;
    this.lastRun = undefined;
    this.lastExecution = undefined;
    this.continueFrom = undefined;
    this.question = '';
    this.turn = 0;
    this.focus = 'input';
    this.zoomId = undefined;
    this.say('已开始新对话');
  }

  private useApi(api: OfficialApi, profile: ApiProfile): void {
    const registry = buildRegistry(this.cfg, other => other.id === api.id ? profile : readApiProfile(other));
    const updated = Object.values(registry).filter(t => t.adapter.id === api.id);
    saveApiProfile(api, profile);
    void this.modelTests.reset();
    this.all = [...this.all.filter(t => t.adapter.id !== api.id), ...updated];
    for (const t of updated) this.installed.set(t.id, true);
    this.selected = [api.id];
    this.graphId = undefined;
    this.manualModels = true;
    this.quota?.dispose();
    this.quota = undefined;
    this.startQuotaMonitor();
    this.say(`已选用 ${api.label} · ${registry[api.id].model ?? profile.model}，可以直接提问`, GOLD);
  }

  private applySetting(field: keyof Config, value: unknown, entry?: string): void {
    const { cfg, targets } = writeSetting(this.cwd, field, value, entry);
    void this.modelTests.reset();
    this.cfg = cfg;
    this.all = targets;
    if (field === 'mouse') {
      this.mouseOn = cfg.mouse ?? true;
      this.io.setMouse?.(this.mouseOn);
    }
    if (field === 'showReasoning') this.showReasoning = cfg.showReasoning ?? false;
    if (field === 'routing') this.graphId = undefined;
    if (field === 'providers' || field === 'answerModel' || (field === 'routing' && cfg.routing === 'auto')) this.manualModels = false;
    this.selected = this.selected.filter(id => targets.some(t => t.id === id));
    const selectDefaults = () => {
      if (!this.manualModels) this.selected = cfg.answerModel ? [cfg.answerModel] : cfg.providers ?? defaultTargetIds(cfg, targets).filter(id => this.installed.get(id));
    };
    const transportChanged = ['targets', 'custom', 'disableClaude'].includes(field);
    if (transportChanged) this.installed.clear();
    selectDefaults();
    if (targets.some(t => !this.installed.has(t.id))) void detectTargets(targets, this.detecting.signal).then(installed => {
      if (this.disposed || this.all !== targets) return;
      this.installed = installed;
      selectDefaults();
      this.requestRender();
    });
    if (['targets', 'models', 'custom', 'quotaCommands', 'disableClaude'].includes(field)) {
      this.quota?.dispose();
      this.quota = undefined;
      this.startQuotaMonitor();
    }
  }

  private get selectedGraph() {
    return this.graphId ? this.cfg.collaborationGraphs?.[this.graphId] : undefined;
  }

  private stopSharing(): void {
    this.shareView = undefined;
    this.share?.close();
    this.share = undefined;
  }

  private shareCommand(arg: string): void {
    if (arg === 'off') {
      this.stopSharing();
      return this.say('手机共享已关闭');
    }
    if (arg) return this.say('输入 /share 开启共享，或 /share off 停止', YELLOW);
    if (this.share) {
      if (this.share.ready) this.shareView = new ShareView(this.share.info().url);
      else this.say('正在开启手机共享…');
      return;
    }
    const id = this.lastRun?.sessionId;
    if (!id) return this.say('请先提问，或用 /resume 打开要共享的会话', YELLOW);
    const networks = mobileNetworks();
    if (!networks.length) return this.say('未找到局域网或私有 VPN IPv4 地址', YELLOW);
    if (networks.length === 1) return void this.startSharing(id, networks[0].address);
    this.picker = new Picker('手机共享 · 选择手机能访问的网络地址', networks.map(n => ({
      id: n.address, label: n.name + ' · ' + n.address, detail: '同一可信 Wi-Fi，或两端已接入的私有 VPN',
    })), undefined, address => void this.startSharing(id, address), () => { this.picker = undefined; });
  }

  private async startSharing(id: string, address: string): Promise<void> {
    let share: MobileShare | undefined;
    try {
      share = new MobileShare({
        cwd: this.cwd,
        session: sessionId => {
          const runs = readSessionRuns(this.cwd, sessionId);
          const live = this.active?.record;
          return this.busy && live ? runs.map(r => r.id === live.id ? live : r) : runs;
        },
        liveTurn: turnId => {
          if (!this.busy || this.active?.record.id !== turnId) return;
          return { waitingForInput: this.active.waitingForInput, cancel: () => this.interrupt() };
        },
        ask: (question, parent, signal) => {
          signal.throwIfAborted();
          if (this.disposed || this.lastRun?.sessionId !== id) throw new Error('终端已切换会话，请重新扫码');
          if (this.busy) throw new Error('请等待当前轮次结束后发送');
          if (this.confirm) throw new Error('终端正在等待确认，请处理后再发送');
          const runs = readSessionRuns(this.cwd, id);
          if (runs.some(r => runningStatus(r.status))) throw new Error('这段会话有请求正在进行');
          if ((this.lastExecution ?? this.lastRun).id !== runs.at(-1)?.id) throw new Error('会话已更新，请先在终端用 /resume 恢复最新轮次');
          if (parent !== runs.at(-1)?.id) throw new Error('对话已有新一轮，请查看后再次发送');
          this.shareView = undefined;
          const turnId = this.ask(question);
          if (!turnId) throw new Error(this.notice);
          return turnId;
        },
        supplement: (parent, action, signal) => {
          signal.throwIfAborted();
          if (this.disposed || this.lastRun?.sessionId !== id || this.lastRun.id !== parent) throw new Error('请在当前会话的最新轮次操作');
          if (this.busy || this.confirm) throw new Error('请等待终端当前请求结束');
          this.shareView = undefined;
          const turnId = this.ask(this.lastRun.question, undefined, undefined, { action });
          if (!turnId) throw new Error(this.notice);
          return turnId;
        },
      }, id, fileURLToPath(new URL('../mobile/', import.meta.url)));
      this.share = share;
      const info = await share.listen(address);
      if (this.share === share) this.shareView = new ShareView(info.url);
    } catch (err) {
      if (share && this.share !== share) return;
      this.stopSharing();
      this.say(err instanceof Error ? err.message : String(err), RED);
    }
    this.requestRender();
  }

  private chooseGraph(id?: string): void {
    const graphs = this.cfg.collaborationGraphs ?? {};
    if (id === undefined) {
      const choices = [{ id: '', label: '普通问答', detail: '使用当前回答和汇总模型' },
        ...Object.entries(graphs).map(([id, g]) => ({
          id, label: g.name, detail: `${id} · ${g.plans.map(p => p.target).join(' + ')} → 实施 ${g.execution.target}`,
        }))];
      this.picker = new Picker('选择协作模版', choices, this.graphId ?? '',
        picked => this.chooseGraph(picked), () => { this.picker = undefined; });
    } else {
      if (id && !Object.hasOwn(graphs, id)) return this.say('找不到模版，输入 /graph 查看列表', YELLOW);
      this.graphId = id || undefined;
      this.say(id ? `已选择模版「${graphs[id].name}」，输入任务即可开始` : '已切换为普通问答', GOLD);
    }
  }

  private resumeSession(id?: string): void {
    try {
      if (this.busy) return this.say('请在当前请求结束后恢复会话', YELLOW);
      if (!id) {
        const sessions = summarizeSessions(this.cwd, readSessionRuns(this.cwd));
        if (!sessions.length) return this.say('当前项目还没有历史会话');
        const choices = sessions.map(s => ({
          id: s.id, label: `${s.pinned ? '★ ' : ''}${s.title || '（空问题）'} · ${s.turns} 轮`,
          detail: `${s.updatedAt.slice(0, 10)} · ${s.id}`,
        }));
        this.picker = new Picker('恢复当前项目的会话', choices, this.lastRun?.sessionId,
          picked => this.resumeSession(picked), () => { this.picker = undefined; });
        return;
      }
      const runs = readSessionRuns(this.cwd, id);
      if (runs.some(r => runningStatus(r.status))) return this.say('该会话正在运行，请在结束后继续', YELLOW);
      const comparisons = runs.filter(r => r.kind === 'comparison');
      const last = comparisons.at(-1);
      if (!last) return this.say('找不到可继续的会话，输入 /resume 查看列表', YELLOW);
      const latest = runs[runs.length - 1];
      const execution = latest.kind === 'execution' && latest.planSource?.turnId === last.id ? latest : undefined;
      if (this.share && this.share.id !== last.sessionId) this.stopSharing();
      this.lastRun = last;
      this.pendingHandoff = this.editingHandoff = undefined;
      this.lastExecution = execution;
      const turnId = (execution ?? last).id;
      const recap = loadRunRecap(this.cwd, turnId);
      if (recap) this.recap = { turnId, text: recap, style: GOLD };
      this.question = last.question;
      this.turn = comparisons.length;
      this.continueFrom = this.zoomId = this.graphId = undefined;
      this.focus = 'input';
      this.activeAnswer = 0;
      this.panes = last.results.map(result => this.restoredPane(last, result, 'answer', ''));
      const review = last.calls.find(c => c.scope === 'plan-review');
      this.synth = last.advisor ? this.advisorPane(last.advisor) : review ? this.restoredPane(last, review.result, 'synth', '方案复核')
        : last.synthesis ? this.restoredPane(last, last.synthesis.result, 'synth', '汇总') : undefined;
      const stage = execution?.calls.filter(c => c.scope === 'report' || c.scope === 'result-review').at(-1);
      const result = stage?.result ?? execution?.results[0];
      this.exec = execution && result ? this.restoredPane(execution, result, 'exec',
        stage?.scope === 'report' ? roleNames.report : stage ? roleNames.audit : roleNames.execution) : undefined;
      const hint = comparisons.length > 1 || execution ? ' · ← 查看上一轮' : '';
      this.say(last.advisor ? advisorText(last.advisor) + hint : last.routing ? routingNotice(last.routing) + hint : `已恢复会话 · 第 ${this.turn} 轮${hint}`, GOLD);
    } catch (err) { this.say(err instanceof Error ? err.message : String(err), RED); }
  }

  private openPreviousTurn(): void {
    const current = this.lastExecution ?? this.lastRun;
    if (!current) return;
    try {
      const earlier = readSessionRuns(this.cwd, current.sessionId).filter(run => run.id < current.id && !runningStatus(run.status));
      if (earlier.length) this.historyView = new HistoryView(this.cwd, historyEntries(earlier), earlier.length - 1, this.showReasoning);
    } catch (err) { this.say(err instanceof Error ? err.message : String(err), RED); }
  }

  private advisorPane(advisor: NonNullable<RunRecord['advisor']>): Pane {
    const pane = this.newPane(advisor.reviewer ?? '', 'synth', '顾问复核', GOLD);
    pane.text = advisorText(advisor);
    pane.status = advisor.status === 'failed' ? 'err' : 'ok';
    pane.follow = false;
    return pane;
  }

  private restoredPane(run: RunRecord, result: RunRecord['results'][number], kind: Pane['kind'], stage: string): Pane {
    const target = run.calls.find(c => c.id === result.runId)?.target ?? run.targets.find(t => t.id === result.targetId);
    const label = target?.label ?? result.targetId;
    const pane = this.newPane(result.targetId, kind, stage ? `${stage} · ${label}` : label,
      kind === 'answer' ? this.colorOf(result.targetId) : kind === 'exec' ? VIOLET : GOLD);
    if (result.runId === run.synthesis?.result.runId) pane.synthesis = synthesisText(run);
    pane.text = result.text + formatMemoryReferences(result.memoryReferences);
    pane.reasoning = result.reasoning;
    pane.status = result.ok ? 'ok' : result.status === 'cancelled' || result.status === 'timed_out' ? result.status : 'err';
    pane.error = result.error;
    pane.timing = { durationMs: result.durationMs };
    pane.follow = false;
    return pane;
  }

  private changeBranch(branch: string): void {
    if (this.branchOperation) return this.say('Git 分支操作正在进行，请稍候', YELLOW);
    if (branch && this.busy) return this.say('请等待当前请求结束后切换分支', YELLOW);
    this.switchingBranch = !!branch;
    if (branch) this.say('正在切换 Git 分支…');
    this.branchOperation = (async () => {
      if (!branch) {
        const branches = await listGitBranches(this.cwd);
        if (this.branch !== branches.current) this.files = undefined;
        this.branch = branches.current;
        this.branchView = { ...branches, offset: Math.max(0, branches.local.indexOf(branches.current ?? '')) };
        return;
      }
      try {
        await switchGitBranch(this.cwd, branch);
        this.say(`已切换到 ${branch}`, GOLD);
      } finally {
        const current = await currentGitBranch(this.cwd).catch(() => undefined);
        if (current !== this.branch || current === branch) this.files = undefined;
        this.branch = current;
      }
    })().catch((err: Error) => this.say(err.message.replace(/\s*\r?\n\s*/g, ' '), RED))
      .finally(() => {
        this.branchOperation = undefined;
        this.switchingBranch = false;
        this.requestRender();
      });
  }

  private projectTask(label: string, work: (signal: AbortSignal) => Promise<void>) {
    const ctl = new AbortController();
    this.ctl = ctl;
    this.begin();
    this.say(label);
    this.projectWork = work(ctl.signal).catch(err => this.say(err instanceof Error ? err.message : String(err), RED))
      .finally(() => { this.projectWork = undefined; this.finish(); });
  }

  private handoffMenu(id: string) {
    const draft = readHandoff(this.cwd, id);
    this.draftHandoff = id;
    this.picker = new Picker('会话交接单', [
      { id: 'show', label: '阅读交接单', detail: handoffPath(this.cwd, id) },
      { id: 'edit', label: '编辑交接单', detail: '在输入框编辑正文，Enter 保存' },
      { id: 'use', label: '确认并接入新会话', detail: '下一次提问带入交接单，可先选择模型' },
    ], undefined, action => {
      if (action === 'show') {
        this.openSource({ path: handoffPath(this.cwd, id) });
        this.say('阅读后输入 /handoff open 返回交接单菜单');
      } else if (action === 'edit') {
        this.editingHandoff = { id, before: draft.answer };
        this.ed.set(draft.answer);
        this.focus = 'input';
        this.say('编辑交接单 · Enter 保存 · Esc 放弃');
      } else this.useHandoff(id);
    }, () => { this.picker = undefined; });
  }

  private useHandoff(id: string) {
    const draft = readHandoff(this.cwd, id);
    this.newConversation();
    this.graphId = undefined;
    this.pendingHandoff = draft;
    this.say('已带入交接单，可选择回答目标并输入下一步任务', GOLD);
  }

  private openTrial(id: string) {
    this.trialView = new TrialView(this.cwd, id, slot => {
      this.trialView = undefined;
      this.confirm = { text: '将方案 ' + slot + ' 应用到当前工作区？[y/N]', yes: () => {
        try { applyTrial(this.cwd, id, slot); this.say('已采纳方案 ' + slot, GOLD); }
        catch (err) { this.say(String(err), RED); }
      } };
    }, () => { this.trialView = undefined; });
  }

  private trialCommand(arg: string) {
    const show = /^show(?:\s+(\S+))?$/.exec(arg);
    if (show) {
      const id = show[1] ?? this.lastTrial;
      if (!id) throw new Error('请指定试跑 ID');
      return this.openTrial(id);
    }
    const source = this.lastRun;
    const answers = source?.results.filter(r => r.ok && r.text.trim()) ?? [];
    if (!source || answers.length < 2 || source.collaboration) throw new Error('请先在普通问答中取得两个成功回答');
    if (!arg) {
      const choose = (first?: string) => {
        const items = answers.filter(r => r.targetId !== first).map(r =>
          ({ id: r.targetId, label: r.targetId, detail: r.text.trim().replace(/\s+/g, ' ').slice(0, 160) }));
        this.picker = new Picker(first ? '选择第二份回答' : '选择第一份回答', items, undefined, picked => {
          if (!first) return choose(picked);
          this.ed.set('/trial ' + first + ',' + picked + ' ');
          this.focus = 'input';
          this.say('在末尾输入两个方案都要运行的验证命令，例如 npm ci && npm test');
        }, () => { this.picker = undefined; });
      };
      return choose();
    }
    const match = /^(\S+),(\S+)\s+(.+)$/s.exec(arg);
    if (!match) throw new Error('用法：/trial 目标A,目标B 验证命令');
    const executor = chooseExecutor(this.all, this.cfg.executor, this.installed);
    const [, a, b, check] = match;
    this.confirm = { text: '用 ' + executor.label + ' 实施两份方案并运行 ' + check + '？[y/N]', yes: () =>
      this.projectTask('正在创建试跑工作树…', async signal => {
        const result = await runTrial(this.cwd, source, [a,b], executor, check, timeoutMillis(this.cfg.execTimeoutSec ?? 3600),
          signal, id => { this.lastTrial = id; this.say('正在试跑 ' + id); });
        if (!signal.aborted) this.openTrial(result.id);
      }) };
  }

  private command(line: string): void {
    const branch = /^\/branch(?:[ \t]+(.*))?$/.exec(line);
    if (branch) return this.changeBranch(branch[1] ?? '');
    const [name, ...rest] = line.slice(1).trim().split(/\s+/);
    const arg = rest.join(' ');
    if (['trial', 'handoff', 'recommend'].includes(name)) {
      if (this.busy || this.switchingBranch) return this.say('请等待当前操作结束', YELLOW);
      try {
        if (name === 'trial') return this.trialCommand(line.slice(6).trim());
        if (name === 'recommend') return this.projectTask('正在读取项目评测和额度…', async signal => {
          const result = await recommend(this.cwd, this.all, signal, arg || undefined);
          const items = result.rows.map(row => ({ id: row.target, label: recommendationLabel(row), detail: row.quotaText }));
          this.picker = new Picker(result.recommended ? '按项目选模型 · 推荐 ' + result.recommended : '尚无通过样本可供推荐',
            items, result.recommended ?? undefined, id => {
              if (!result.rows.find(r => r.target === id)?.eligible) return this.say('该目标当前不可用', YELLOW);
              this.selected = [id]; this.manualModels = true; this.graphId = undefined;
              this.say('已选用 ' + id, GOLD);
            }, () => { this.picker = undefined; });
        });
        if (rest[0] === 'use' || rest[0] === 'open') {
          const id = rest[1] ?? this.draftHandoff;
          if (!id) throw new Error('请指定交接单 ID');
          return rest[0] === 'use' ? this.useHandoff(id) : this.handoffMenu(id);
        }
        const session = this.lastRun?.sessionId;
        if (!session) throw new Error('请先完成一轮问答，或用 /resume 打开会话');
        const target = this.adapter(arg || this.cfg.synthesizer || this.selected[0]);
        if (!target || !this.installed.get(target.id)) throw new Error('请用 /handoff 目标ID 选择可用的整理模型');
        return this.projectTask('正在整理会话交接单…', async signal => {
          const draft = await createHandoff(this.cwd, session, target, timeoutMillis(this.cfg.timeoutSec ?? 600), signal);
          this.handoffMenu(draft.id);
        });
      } catch (err) { return this.say(err instanceof Error ? err.message : String(err), RED); }
    }
    if (name === 'share') return this.shareCommand(arg);
    if (['graph', 'resume', 'revise', 'close-plan'].includes(name)) {
      if (this.busy) return this.say('请在当前请求结束后操作', YELLOW);
      if (name === 'graph') return this.chooseGraph(arg === 'off' ? '' : arg || undefined);
      if (name === 'resume') return this.resumeSession(arg || undefined);
      const source = this.lastExecution ?? this.lastRun;
      if (!source?.collaboration) return this.say('当前轮次没有协作方案', YELLOW);
      try {
        const latest = this.requireLatest(source);
        if (name === 'revise') {
          const change = line.slice('/revise'.length).trim();
          if (!change) return this.say('用法：/revise 修改要求', YELLOW);
          void this.ask(change, undefined, latest);
        } else {
          selectPlan(latest);
          latest.collaborationClosed = true;
          saveRun(this.cwd, latest);
          this.lastRun = latest;
          this.say('已终止这份待实施方案');
        }
      } catch (err) { this.say(err instanceof Error ? err.message : String(err), YELLOW); }
      return;
    }
    if (name === 'settings') {
      if (arg) return this.say('请单独输入 /settings', YELLOW);
      if (this.busy) return this.say('请等待本轮结束后修改设置', YELLOW);
      this.settings = new SettingsView(
        this.cwd, this.modelTests,
        () => ({
          cfg: this.cfg, targets: this.all, selected: this.selected, showReasoning: this.showReasoning, mouse: this.mouseOn,
          installed: this.installed, currentTurn: this.lastExecution ? undefined : this.lastRun,
        }),
        (field, value, entry) => this.applySetting(field, value, entry),
        (action, targetId) => {
          if (this.busy || this.confirm) throw new Error('请先等待当前请求结束');
          if (!this.ask(this.lastRun?.question ?? '', undefined, undefined, { action, targetId })) throw new Error(this.notice);
          this.settings = undefined;
        },
        () => {
          this.api = new ApiView(this.cfg, (api, profile) => {
            this.useApi(api, profile);
            this.settings = undefined;
          }, () => { this.api = undefined; });
        },
        () => { this.settings = undefined; },
        () => this.requestRender(),
      );
    }
    else if (name === 'bench') {
      if (this.busy || !this.lastRun) return this.say('请先完成一轮问答', YELLOW);
      try {
        const pane = this.findPane(this.focus);
        const source = pane?.kind === 'exec' ? this.lastExecution : this.lastRun;
        if (!source) return this.say('没有可保存的实施记录', YELLOW);
        const call = pane?.kind === 'synth' ? source.synthesis?.result.runId
          : source.results.find(r => r.targetId === pane?.targetId)?.runId;
        const item = capture(this.cwd, source.id, call, line.slice('/bench'.length).trim());
        this.say('已留作评测候选 ' + item.id + ' · unify bench help 查看出题用法', GOLD);
      } catch (e) { this.say(e instanceof Error ? e.message : String(e), RED); }
    }
    else if (name === 'exec') this.startExec(arg || undefined);
    else if (name === 'use') {
      if (!this.lastRun) return this.say('还没有可沿用的上一轮回答', YELLOW);
      if (!arg) {
        this.continueFrom = undefined;
        return this.say('下轮追问将恢复默认上下文');
      }
      const ok = arg === 'synthesis'
        ? !!(this.lastRun.synthesis?.result.ok && this.lastRun.synthesis.result.text.trim())
        : this.lastRun.results.some((r) => r.targetId === arg && r.ok && r.text.trim());
      if (!ok) return this.say(`上一轮中没有来自 "${arg}" 的可用回答`, RED);
      this.continueFrom = arg;
      this.say(`下轮追问将沿用「${arg}」的回答（输入 /use 重置）`, GOLD);
    }
    else if (name === 'cancel') {
      if (!this.busy) return this.say('没有正在运行的请求');
      if (!arg) return this.interrupt();
      if (!this.active?.cancelTarget(arg)) return this.say(`目标 ${arg} 未在回答`, YELLOW);
      this.say(`已取消 ${arg}`, YELLOW);
    } else if (name === 'retry') {
      if (this.busy) return this.say('请先等待当前请求结束', YELLOW);
      if (!this.lastRun) return this.say('没有可重试的记录', YELLOW);
      const ids = arg ? arg.split(/[,\s]+/) : this.lastRun.targets.filter((t) => !this.lastRun!.results.find((r) => r.targetId === t.id)?.ok).map((t) => t.id);
      if (this.lastRun.collaboration) {
        if (arg) return this.say('协作模版会按原分工重试，直接输入 /retry 即可', YELLOW);
        return void this.ask(this.lastRun.question, this.lastRun.collaboration.plans.map(p => p.target));
      }
      if (!ids.length) return this.say('没有失败目标；用 /retry 目标 指定重新回答');
      void this.ask(this.lastRun.question, ids);
    }
    else if (name === 'new') this.newConversation();
    else if (name === 'copy') this.copy();
    else if (name === 'help') this.help = true;
    else if (name === 'quota') this.quotaDetails = true;
    else if (name === 'cache') {
      void readCacheReport().then(r => this.say(`缓存监控 · ${r.reported}/${r.calls.length} 次已上报 · ${r.warned} 次预警 · unify cache 查看明细`, r.warned ? YELLOW : DIM),
        err => this.say('读取缓存记录失败 · ' + String(err), RED));
    }
    else if (name === 'memory') {
      if (arg === 'web') this.memoryWeb().then((url) => this.say(`记忆管理界面（仅本机）: ${url}`, GOLD), (err) => this.say(`无法启动记忆管理界面: ${err instanceof Error ? err.message : err}`, RED));
      else this.openMemory();
    }
    else if (name === 'exit') this.onQuit();
    else {
      this.say(`未知命令 /${name}；输入 / 查看命令列表，/help 查看快捷键`, YELLOW);
    }
  }

  // ── input ────────────────────────────────────────────────────────────────
  handleKey(k: Key): void {
    if (k.name === 'mousedown' || k.name === 'mousedrag' || k.name === 'mouseup') {
      const point = { x: k.x ?? -1, y: k.y ?? -1 };
      if (!this.pointer(k.name, point)) return this.requestRender();
      k = { name: 'click', ...point };
    }
    if (this.selection) {
      const { text } = this.selection;
      this.selection = undefined;
      if (k.name === 'cmd+c' || k.name === 'ctrl+y' || (k.name === 'ctrl+c' && this.platform !== 'darwin')) {
        this.copyText(text, '选中文字');
        return this.requestRender();
      }
      if (k.name === 'esc') return this.requestRender();
    }
    this.drag = undefined;
    this.sourceError = undefined;
    if (k.name === 'click' && !this.confirm) {
      const point = { x: k.x ?? -1, y: k.y ?? -1 };
      const ref = this.last?.sourceAt(point);
      if (ref && 'blocks' in ref) {
        this.sources.push(new AnswerSourceView(ref));
        return this.render();
      }
      if (ref) {
        const hit = this.paneAt(point);
        const history = !this.source && !this.prompt ? this.historyView?.synthesisAt(point.y) : undefined;
        return this.openSource(ref, history ?? (hit && this.findPane(hit.id)));
      }
    }
    if (k.name === 'ctrl+g' && this.interactions.length) {
      this.sources.length = 0;
      const current = this.prompt ? this.interactions.indexOf(this.prompt) : -1;
      this.prompt = this.interactions[(current + 1) % this.interactions.length];
      return this.render();
    }
    if (this.source) {
      if (k.name === 'ctrl+d') return this.onQuit();
      if (k.name === 'esc' || k.name === 'ctrl+c') this.sources.pop();
      else this.source.handleKey(k);
      return this.requestRender();
    }
    if ((this.prompt || !this.hasFullScreenView) && (k.name === 'wheelup' || k.name === 'wheeldown' || k.name === 'click')) {
      this.mouse(k);
      return this.requestRender();
    }
    if (this.prompt) {
      if (k.name === 'ctrl+d') return this.onQuit();
      if (k.name === 'tab' || k.name === 'shifttab') {
        this.prompt = undefined;
      } else if (k.name === 'ctrl+c') {
        this.prompt = undefined;
        this.interrupt();
      } else {
        const item = this.prompt;
        const response = item.handleKey(k);
        if (response && this.active?.record.id === item.turnId) {
          this.active.respondInteraction(item.request.id, response);
        }
      }
      return this.requestRender();
    }
    if (this.shareView) {
      if (k.name === 'ctrl+d') return this.onQuit();
      if (k.name === 'esc' || k.name === 'ctrl+c' || k.name === 'enter') this.shareView = undefined;
      else if (k.name === 'char' && k.text?.toLowerCase() === 'l') this.shareView.toggleLink();
      else if (k.name === 'char' && k.text?.toLowerCase() === 'c') {
        this.copyText(this.shareView.url, '手机连接链接');
        this.shareView = undefined;
      }
      return this.requestRender();
    }
    if (this.trialView) {
      if (k.name === 'ctrl+d') return this.onQuit();
      this.trialView.handleKey(k);
      return this.requestRender();
    }
    if (this.editingHandoff && (k.name === 'esc' || k.name === 'ctrl+c')) {
      this.editingHandoff = undefined;
      this.ed.clear();
      this.say('已放弃编辑');
      return this.requestRender();
    }
    if (this.picker) {
      if (k.name === 'ctrl+d') return this.onQuit();
      try { this.picker.handleKey(k); } catch (err) { this.say(String(err), RED); }
      return this.requestRender();
    }
    if (this.historyView) {
      if (k.name === 'ctrl+d') return this.onQuit();
      if (k.name === 'esc' || k.name === 'ctrl+c' || (k.name === 'right' && !this.historyView.hasNewerEntry)) this.historyView = undefined;
      else this.historyView.handleKey(k);
      return this.requestRender();
    }
    const branches = this.branchView;
    if (branches) {
      if (k.name === 'ctrl+d') return this.onQuit();
      if (k.name === 'esc' || k.name === 'ctrl+c' || k.name === 'enter') {
        this.branchView = undefined;
      } else if (k.name === 'up' || k.name === 'wheelup') {
        branches.offset--;
      } else if (k.name === 'down' || k.name === 'wheeldown') {
        branches.offset++;
      }
      return this.requestRender();
    }
    const view = this.api ?? this.settings;
    if (view) {
      if (k.name === 'ctrl+d') return this.onQuit();
      view.handleKey(k);
      return this.requestRender();
    }
    if (this.quotaDetails && this.quota) {
      if (k.name === 'ctrl+d') return this.onQuit();
      if (k.name === 'esc' || k.name === 'ctrl+c' || (k.name === 'char' && k.text === 'q')) {
        this.quotaDetails = false;
      } else this.quota.handleKey(k);
      return this.requestRender();
    }
    if (this.mem) {
      if (k.name === 'ctrl+d') return this.onQuit();
      this.mem.handleKey(k);
      return this.requestRender();
    }
    this.notice = '';
    if (k.name !== 'ctrl+c') this.quitArmed = 0;
    if (this.help) {
      this.help = false;
      if (k.name !== 'ctrl+c' && k.name !== 'ctrl+d') return this.requestRender();
    }
    if (this.confirm) {
      const c = this.confirm;
      this.confirm = undefined;
      if (k.name === 'char' && /^[yY]$/.test(k.text ?? '')) c.yes();
      else this.say('已取消');
      return this.requestRender();
    }
    const typing = this.focus === 'input';
    switch (k.name) {
      case 'ctrl+c':
        if (this.busy) this.interrupt();
        else if (!typing && this.platform === 'win32') this.copy();
        else if (!this.ed.empty) this.ed.clear();
        else if (Date.now() - this.quitArmed < 2000) this.onQuit();
        else {
          this.quitArmed = Date.now();
          this.say('再按一次 Ctrl+C 退出', YELLOW);
        }
        break;
      case 'ctrl+d':
        if (typing && !this.ed.empty) this.ed.del();
        else this.onQuit();
        break;
      case 'tab':
      case 'shifttab':
        if (typing && this.comp) this.accept();
        else this.cycleFocus(k.name === 'tab' ? 1 : -1);
        break;
      case 'ctrl+e':
        if (typing && !this.ed.empty) this.ed.end();
        else this.startExec();
        break;
      case 'left':
        if (typing && !this.ed.empty) this.inputKey(k);
        else this.openPreviousTurn();
        break;
      case 'cmd+c':
        if (!typing || this.ed.empty) this.copy();
        break;
      case 'ctrl+y':
        this.copy();
        break;
      case 'ctrl+n':
        this.newConversation();
        break;
      case 'ctrl+r':
        this.showReasoning = !this.showReasoning;
        this.say(this.showReasoning ? '显示思考过程' : '隐藏思考过程');
        break;
      case 'pgup':
      case 'pgdn':
        this.scrollPane(this.findPane(this.focus) ?? this.bottomPane() ?? this.panes[this.activeAnswer], k.name === 'pgup' ? -1 : 1, true);
        break;
      default:
        if (typing) this.inputKey(k);
        else this.paneKey(k);
    }
    this.suggest(EDITING.has(k.name));
    this.requestRender();
  }

  /** Recompute the completion popup for the text at the caret. */
  private suggest(edited: boolean): void {
    if (edited) this.compOff = false;
    let c: Completion | undefined;
    if (this.focus === 'input' && !this.compOff && !this.ed.empty) {
      const targets = this.all.filter((t) => this.installed.get(t.id)).map((t) => ({ id: t.id, label: t.label, exec: t.adapter.capabilities.exec }));
      c = complete(this.ed.chars, this.ed.caret, targets, () => (this.files ??= listFiles(this.cwd)));
      // Keep exact command matches visible; completed arguments need no popup.
      if (c && c.kind === 'argument' && c.items.length === 1 && c.items[0].value === this.ed.chars.slice(c.start, c.end).join('')) c = undefined;
    }
    const same = !!c && !edited && this.comp?.kind === c.kind && this.comp.start === c.start;
    this.compIdx = same ? clamp(this.compIdx, 0, c!.items.length - 1) : 0;
    this.comp = c;
  }

  /** Apply the highlighted suggestion. Returns whether the text changed. */
  private accept(): boolean {
    const c = this.comp;
    const item = c?.items[this.compIdx];
    if (!c || !item) return false;
    const current = this.ed.chars.slice(c.start, c.end).join('');
    const value = c.kind === 'command' && !/\s/.test(this.ed.chars[c.end] ?? '') ? `${item.value} ` : item.value;
    this.ed.replace(c.start, c.end, value);
    this.compOff = false;
    return item.value !== current;
  }

  private openSource(ref: SourceReference, context?: Pick<Pane, 'text' | 'synthesis'>): void {
    try { this.sources.push(new SourceView(this.cwd, ref)); }
    catch (err) {
      const code = err instanceof Error && 'code' in err ? err.code : undefined;
      const missing = code === 'ENOENT' || code === 'ENOTDIR';
      if (missing && !ref.git) {
        const cited = context?.synthesis?.branchSource(this.cwd, context.text, ref);
        if (cited) return this.openSource(cited);
      }
      const detail = missing ? '找不到文件'
        : code === 'EACCES' || code === 'EPERM' ? '没有读权限' : String(err instanceof Error ? err.message : err);
      const message = `无法预览 ${ref.path} · ${detail}`;
      if (!this.source && (!this.historyView || this.prompt)) return this.say(message, YELLOW);
      this.sourceError = message;
    }
    this.render();
  }

  /** Keep a selection that starts inside a model panel within that panel's text area. */
  private pointer(action: string, point: Point): boolean {
    if (action === 'mousedown') {
      this.selection = undefined;
      if (!this.last || point.x < 0 || point.y < 0 || point.x >= this.last.cols || point.y >= this.last.rows) return false;
      const pane = this.rects.find(r => point.x >= r.x + 2 && point.x < r.x + r.w - 2 && point.y > r.y && point.y < r.y + r.h - 1);
      const bounds = pane
        ? { x: pane.x + 2, y: pane.y + 1, w: pane.w - 4, h: pane.h - 2 }
        : { x: 0, y: 0, w: this.last.cols, h: this.last.rows };
      this.drag = { range: { from: point, to: point, bounds }, moved: false };
      return false;
    }
    const drag = this.drag;
    if (!drag) return false;
    drag.range.to = point;
    drag.moved ||= point.x !== drag.range.from.x || point.y !== drag.range.from.y;
    if (action === 'mousedrag') return false;
    this.drag = undefined;
    if (!drag.moved) return true;
    const text = this.last?.select(drag.range);
    if (text?.trim()) this.selection = { range: drag.range, text };
    return false;
  }

  private paneAt({ x, y }: Point) {
    return this.rects.find(r => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
  }

  private mouse(k: Key): void {
    const x = k.x ?? -1;
    const y = k.y ?? -1;
    const hit = this.paneAt({ x, y });
    const card = hit?.interaction && y >= hit.interaction.top && y < hit.y + hit.h - 1 && this.interactions.includes(hit.interaction.item)
      ? hit.interaction.item : undefined;
    if (k.name === 'click') {
      if (this.confirm) return;
      const selected = this.prompt;
      this.prompt = card ?? (selected?.request.kind === 'approval' && selected.paneId === hit?.id ? selected
        : this.interactions.find(item => item.paneId === hit?.id && item.request.kind === 'approval'));
      if (this.prompt) return this.render();
      if (hit) {
        this.focus = hit.id;
        const ai = this.panes.findIndex((p) => p.id === hit.id);
        if (ai >= 0) this.activeAnswer = ai;
      } else if (y >= this.inputTop) this.focus = 'input';
      return;
    }
    // The wheel scrolls whatever is under the pointer, without moving focus.
    if (card) { card.handleKey(k); return; }
    const pane = hit ? this.findPane(hit.id) : (this.bottomPane() ?? this.panes[this.activeAnswer]);
    for (let n = 0; n < 3; n++) this.scrollPane(pane, k.name === 'wheelup' ? -1 : 1);
  }

  private focusOrder(): string[] {
    return ['input', ...this.panes.map((p) => p.id), ...(this.synth ? ['synth'] : []), ...(this.exec ? ['exec'] : [])];
  }

  private cycleFocus(dir: number): void {
    const order = this.focusOrder();
    const i = Math.max(0, order.indexOf(this.focus));
    this.focus = order[(i + dir + order.length) % order.length];
    const ai = this.panes.findIndex((p) => p.id === this.focus);
    if (ai >= 0) this.activeAnswer = ai;
    if (this.zoomId) this.zoomId = this.focus === 'input' ? undefined : this.focus;
  }

  private findPane(id: string): Pane | undefined {
    return id === 'synth' ? this.synth : id === 'exec' ? this.exec : this.panes.find((p) => p.id === id);
  }

  /** The pane shown in the lower region: the synthesis, or the execution once it exists. */
  private bottomPane(): Pane | undefined {
    if (this.focus === 'synth') return this.synth;
    return this.exec ?? this.synth;
  }

  private scrollPane(p: Pane | undefined, dir: number, page = false): void {
    if (!p) return;
    const top = (p.follow ? p.maxScroll : p.scroll) + dir * (page ? Math.max(1, p.viewH - 2) : 1);
    p.scroll = clamp(top, 0, p.maxScroll);
    p.follow = p.scroll >= p.maxScroll;
  }

  private paneKey(k: Key): void {
    const p = this.findPane(this.focus);
    if (!p) {
      this.focus = 'input';
      return;
    }
    const ch = k.name === 'char' ? k.text : '';
    if (k.name === 'up' || ch === 'k') this.scrollPane(p, -1);
    else if (k.name === 'down' || ch === 'j') this.scrollPane(p, 1);
    else if (ch === ' ') this.scrollPane(p, 1, true);
    else if (k.name === 'home' || ch === 'g') {
      p.scroll = 0;
      p.follow = p.maxScroll === 0;
    } else if (k.name === 'end' || ch === 'G') p.follow = true;
    else if (k.name === 'enter' || ch === 'z') this.zoomId = this.zoomId ? undefined : p.id;
    else if (ch === 'y') this.copy();
    else if (ch === 'b') this.command('/bench');
    else if (ch === 'u' && (p.kind === 'answer' || p.kind === 'synth')) {
      if (p.status !== 'ok' || !p.text.trim()) return this.say('该回答尚未完成，无法作为追问上下文', YELLOW);
      this.continueFrom = p.kind === 'synth' ? (this.lastRun?.advisor ? this.lastRun.results[0]?.targetId : 'synthesis') : p.targetId;
      this.zoomId = undefined;
      this.focus = 'input';
      this.say(`下轮追问将沿用「${p.title}」的回答（输入 /use 重置）`, GOLD);
    }
    else if (k.name === 'esc' || ch === 'i') {
      if (this.zoomId) this.zoomId = undefined;
      else this.focus = 'input';
    }
  }

  private inputKey(k: Key): void {
    const ed = this.ed;
    switch (k.name) {
      case 'char':
      case 'paste':
        ed.insert(k.text ?? '');
        break;
      case 'altenter':
      case 'ctrl+j':
        ed.insert('\n');
        break;
      case 'enter': {
        const c = this.comp;
        if (c && this.accept()) {
          // A completed command runs at once unless it still needs its argument.
          const spec = c.kind === 'command' ? COMMANDS.find((v) => `/${v.name}` === c.items[this.compIdx].value) : undefined;
          if (!spec || spec.required) break;
        }
        this.submit();
        break;
      }
      case 'esc':
        if (this.comp) this.compOff = true;
        else if (this.busy) this.interrupt();
        break;
      case 'backspace':
        ed.backspace();
        break;
      case 'delete':
        ed.del();
        break;
      case 'left':
      case 'ctrl+b':
        ed.left();
        break;
      case 'right':
      case 'ctrl+f':
        ed.right();
        break;
      case 'wordleft':
        ed.wordLeft();
        break;
      case 'wordright':
        ed.wordRight();
        break;
      case 'wordback':
      case 'ctrl+w':
        ed.deleteWordBack();
        break;
      case 'worddel':
        ed.deleteWordForward();
        break;
      case 'home':
      case 'ctrl+a':
        ed.home();
        break;
      case 'end':
        ed.end();
        break;
      case 'ctrl+u':
        ed.killToStart();
        break;
      case 'ctrl+k':
        ed.killToEnd();
        break;
      case 'up':
      case 'down': {
        const dir = k.name === 'up' ? -1 : 1;
        if (this.comp) {
          const n = this.comp.items.length;
          this.compIdx = (this.compIdx + dir + n) % n;
          break;
        }
        if (ed.vertical(dir)) break;
        const next = clamp(this.histIdx + dir, 0, this.history.length);
        if (next === this.histIdx) break;
        if (this.histIdx === this.history.length) this.draft = ed.text;
        this.histIdx = next;
        ed.set(this.history[next] ?? this.draft);
        this.compOff = true; // arrows keep walking history rather than a popup
        break;
      }
    }
  }

  private submit(): void {
    if (this.editingHandoff) {
      const { id, before } = this.editingHandoff;
      try {
        editHandoff(this.cwd, id, before, this.ed.text);
        this.editingHandoff = undefined;
        this.ed.clear();
        this.handoffMenu(id);
      } catch (err) { this.say(String(err), RED); }
      return;
    }
    const raw = this.ed.text.trimStart();
    const text = /^\/branch(?:[ \t]|$)/.test(raw) ? raw.replace(/[ \t\r\n]+$/, '') : raw.trimEnd();
    if (!text) return;
    if (this.switchingBranch && !text.startsWith('/')) return this.say('正在切换 Git 分支，请稍候', YELLOW);
    if (!/^\/settings\s/.test(text) && this.history[this.history.length - 1] !== text) this.history.push(text);
    this.histIdx = this.history.length;
    this.draft = '';
    this.ed.clear();
    if (text.startsWith('/')) return this.command(text);
    if (this.busy) return void this.queue.push(text);
    void this.ask(text);
  }

  // ── rendering ────────────────────────────────────────────────────────────
  render(): void {
    if (this.disposed) return;
    const s = this.compose();
    const first = this.interactions[0];
    if (first && ((!this.prompt && this.hasFullScreenView) || this.source)) {
      s.put(0, s.rows - 1, ' '.repeat(s.cols));
      const hint = this.source ? first.summary + ' · Esc 返回' : first.summary;
      s.put(1, s.rows - 1, truncate(hint, s.cols - 2), `1;${YELLOW}`);
    }
    if (this.drag?.moved) s.select(this.drag.range, true);
    else if (this.selection) {
      if (s.select(this.selection.range) === this.selection.text) s.select(this.selection.range, true);
      else this.selection = undefined;
    }
    this.last = s;
    const lines = s.toLines();
    let out = '\x1b[?2026h';
    if (this.prev.length !== lines.length || this.prevCols !== s.cols) {
      out += '\x1b[2J';
      this.prev = [];
    }
    lines.forEach((l, i) => {
      if (l !== this.prev[i]) out += `\x1b[${i + 1};1H${l}`;
    });
    out += this.cursor ? `\x1b[${this.cursor.y + 1};${this.cursor.x + 1}H\x1b[?25h` : '\x1b[?25l';
    out += '\x1b[?2026l';
    this.io.write(out);
    this.prev = lines;
    this.prevCols = s.cols;
  }

  private compose(): Screen {
    const cols = Math.max(40, this.io.cols());
    const rows = Math.max(12, this.io.rows());
    const s = new Screen(cols, rows);
    this.cursor = null;
    this.rects = [];
    const reading = this.source ?? (this.prompt ? undefined : this.historyView);
    if (reading) {
      reading.draw(s);
      if (this.sourceError) {
        s.put(0, s.rows - 1, ' '.repeat(s.cols));
        s.put(1, s.rows - 1, truncate(this.sourceError, s.cols - 2), YELLOW);
      }
      return s;
    }
    if (!this.prompt) {
      if (this.trialView) { this.trialView.draw(s); return s; }
      if (this.shareView) { this.shareView.draw(s); return s; }
      if (this.picker) { this.picker.draw(s); return s; }
      if (this.branchView) {
        this.drawBranches(s, this.branchView);
        return s;
      }
      const view = this.api ?? this.settings;
      if (view) {
        view.draw(s);
        return s;
      }
      if (this.quotaDetails && this.quota) {
        this.quota.draw(s);
        return s;
      }
      if (this.mem) {
        this.cursor = this.mem.draw(s);
        return s;
      }
    }
    if (!this.help && !this.prompt && !this.busy && !this.question && !this.panes.length && !this.bottomPane()) {
      this.drawHome(s);
      return s;
    }
    this.drawHeader(s);
    const inputH = this.drawInput(s);
    this.drawFooter(s);
    this.drawBody(s, 2, rows - 3 - inputH);
    if (!this.prompt) this.drawPopup(s);
    return s;
  }

  private drawBranches(s: Screen, branches: GitBranches & { offset: number }): void {
    const { current, local } = branches;
    const limit = s.rows - 5;
    branches.offset = clamp(branches.offset, 0, Math.max(0, local.length - limit));
    s.put(1, 0, '本地 Git 分支', '1;' + GOLD);
    s.put(1, 1, truncate(`当前分支 · ${current ?? '游离 HEAD'}`, s.cols - 2), DIM);
    if (!local.length) s.put(1, 3, '暂无本地分支', DIM);
    local.slice(branches.offset, branches.offset + limit).forEach((name, row) => {
      const selected = name === current;
      s.put(1, row + 3, truncate((selected ? '* ' : '  ') + name, s.cols - 2), selected ? GOLD : '');
    });
    s.put(1, s.rows - 2, '↑↓ 滚动 · Esc 返回', DIM);
    s.put(1, s.rows - 1, '使用 /branch 分支名 切换', DIM);
  }

  private drawHeader(s: Screen): void {
    let x = s.put(1, 0, '✦ unify', `1;${GOLD}`) + 2;
    const graph = this.selectedGraph;
    const answering = graph ? graph.plans.map(role => role.target) : this.selected;
    for (const a of this.all) {
      if (this.installed.get(a.id) === false) continue;
      const known = this.installed.has(a.id);
      const on = answering.includes(a.id);
      // The decider does not answer; it is shown as the diamond that routes the others.
      const deciding = !graph && a.id === this.cfg.decider && !on && this.installed.get(a.id) === true;
      const color = deciding ? GOLD : on ? this.colorOf(a.id) : DIM;
      const start = x;
      x = s.put(x, 0, !known ? SPIN[this.frame % 10] : deciding ? '◆' : on ? '●' : '○', color);
      x = s.put(x + 1, 0, deciding ? `${a.label} 决策` : a.label, color) + 2;
      const pending = this.interactions.find(item => item.request.kind === 'approval' && this.findPane(item.paneId)?.targetId === a.id);
      if (pending) this.rects.push({ id: pending.paneId, x: start, y: 0, w: x - 2 - start, h: 1 });
    }
    if (this.question) {
      s.put(1, 1, '❯', GOLD);
      s.put(3, 1, truncate(this.question.replace(/\s+/g, ' '), s.cols - 4), '1');
    }
  }

  /** Draws the activity line, queued messages and composer above the footer; returns their height. */
  private drawInput(s: Screen, home?: ComposerArea): number {
    const { x, width, bottom } = home ?? { x: 0, width: s.cols, bottom: s.rows - 1 };
    const inner = width - 3;
    // Wrap the input manually so the caret position is known exactly.
    const { chars, caret } = this.ed;
    const lines: Cell[][] = [[]];
    let cx = 0;
    let cy = 0;
    let w = 0;
    chars.forEach((ch, i) => {
      if (i === caret) [cx, cy] = [w, lines.length - 1];
      const cw = ch === '\n' ? 0 : charWidth(ch.codePointAt(0)!);
      if (ch === '\n' || w + cw > inner) {
        lines.push([]);
        w = 0;
      }
      if (ch !== '\n') {
        lines[lines.length - 1].push({ ch, st: '', w: cw });
        w += cw;
      }
      // A caret sitting right after a newline belongs to the new line.
      if (ch === '\n' && i + 1 === caret) [cx, cy] = [0, lines.length - 1];
    });
    if (caret >= chars.length) [cx, cy] = [w, lines.length - 1];
    if (cx >= inner) [cx, cy] = [0, cy + 1];
    while (lines.length <= cy) lines.push([]);

    // Keep room for at least one output row and a two-row request in a short terminal.
    const inputBudget = this.prompt ? s.rows - 11 : s.rows;
    const h = Math.min(Math.max(3, Math.floor(s.rows / 3)), lines.length, inputBudget);
    const first = clamp(cy - h + 1, 0, lines.length - h);
    const queued = this.queue.slice(0, Math.min(3, inputBudget - h));
    const y = bottom - (h + 2);
    const top = y - 1 - queued.length;
    this.inputTop = top;
    const active = this.focus === 'input' && !this.confirm && !this.prompt;
    const st = active && !home ? GOLD : BORDER;

    this.drawActivity(s, top, home?.x);
    const recap = this.recap?.turnId === (this.lastExecution ?? this.lastRun)?.id ? this.recap : undefined;
    const recapLines = recap && !this.prompt ? wrap(toCells(`回顾 · ${recap.text}`, recap.style), s.cols - 2) : [];
    const recapHeight = Math.min(recapLines.length, 3, Math.max(0, top - 5));
    recapLines.slice(0, recapHeight).forEach((line, i) => {
      const row = top - recapHeight + i;
      if (i + 1 === recapHeight && recapHeight < recapLines.length) {
        s.put(1, row, truncate(line.map(cell => cell.ch).join('') + '…', s.cols - 2), recap?.style);
      } else s.putCells(1, row, line, s.cols - 1);
    });
    queued.forEach((q, i) => {
      const more = i === 2 && this.queue.length > 3 ? ` (+${this.queue.length - 3})` : '';
      s.put(1, top + 1 + i, truncate(`↳ 已排队${more}  ${q.replace(/\s+/g, ' ')}`, s.cols - 2), DIM);
    });
    s.put(x, y, '─'.repeat(width), st);
    s.put(x, y + h + 1, '─'.repeat(width), st);
    if (first === 0) s.put(x, y + 1, '❯', active ? GOLD : DIM);
    for (let i = 0; i < h; i++) s.putCells(x + 2, y + 1 + i, lines[first + i], x + width - 1);
    if (chars.length === 0 && !this.prompt) {
      const hint = this.busy
        ? '继续输入会排队，本轮结束后发送…'
        : this.continueFrom
          ? `沿用「${this.continueFrom}」继续追问…（输入 /use 重置）`
          : this.turn === 0
            ? '输入消息…'
            : '继续追问，或输入 /exec 让模型按方案动手';
      s.put(x + 2, y + 1, truncate(hint, inner), DIM);
    }
    if (active) this.cursor = { x: x + 2 + cx, y: y + 1 + (cy - first) };
    return h + 3 + queued.length + recapHeight;
  }

  /** One line above the composer: confirmation, notice, what is running, or key hints. */
  private drawActivity(s: Screen, y: number, homeX?: number): void {
    if (this.prompt) {
      const keys = this.interactions.length > 1 ? 'Ctrl+G 下一项 · ' : '';
      const hint = keys + this.prompt.keyHint;
      s.put(1, y, truncate(hint, s.cols - 2), `1;${YELLOW}`);
      return;
    }
    const first = this.interactions[0];
    if (first) return void s.put(1, y, truncate(first.summary, s.cols - 2), `1;${YELLOW}`);
    if (this.confirm || this.notice) {
      const text = this.confirm?.text ?? this.notice;
      const x = Math.max(1, Math.min(homeX ?? 1, s.cols - textWidth(text) - 1));
      s.put(x, y, truncate(text, s.cols - x - 1), this.confirm ? `1;${YELLOW}` : this.noticeColor);
      return;
    }
    if (this.busy) {
      const done = this.panes.filter((p) => p.status !== 'run').length;
      const stage = this.exec?.status === 'run' ? '实施中' : this.synth?.status === 'run' ? '汇总中' : this.panes.length ? `回答中 ${done}/${this.panes.length}` : '准备中';
      let x = s.put(1, y, SPIN[this.frame % 10], GOLD);
      x = s.put(x + 1, y, stage, '1');
      s.put(x + 1, y, truncate(`${Math.floor(elapsedMs(this.busyTiming) / 1000)}s · Esc 中断${this.queue.length ? ` · ${this.queue.length} 条排队` : ''}`, s.cols - x - 2), DIM);
      return;
    }
    if (homeX !== undefined) return;
    const hints =
      this.focus === 'input'
        ? this.panes.length
          ? [...(this.turn > 1 || this.lastExecution ? ['← 上一轮'] : []), 'Tab 切换面板', 'Ctrl+E 实施',
            `${this.selectionCopyLabel} 复制选区`, 'Ctrl+R 思考', 'Ctrl+N 新对话', '/help 帮助']
          : ['Enter 发送', 'Shift+Enter/Ctrl+J 换行', '/quota 套餐余量', '/ 命令', '@ 文件', '/help 帮助']
        : ['↑↓/滚轮 滚动', 'Enter 放大', 'u 沿此继续', 'b 留题', `${this.answerCopyLabel} 复制`, 'Ctrl+E 按此实施', 'Esc 返回'];
    this.drawKeyHints(s, y, 1, s.cols - 3, hints);
  }

  private drawKeyHints(s: Screen, y: number, x: number, right: number, hints: string[]): void {
    for (const h of hints) {
      if (x + textWidth(h) > right) break;
      const [key, ...rest] = h.split(' ');
      x = s.put(x, y, key, '');
      x = s.put(x, y, ' ' + rest.join(' '), DIM) + 3;
    }
  }

  /** Status line: where we are, who answers, what the session has used. */
  private drawFooter(s: Screen): void {
    const y = s.rows - 1;
    const used = this.tokens.input + this.tokens.output;
    const right = [this.share?.ready ? '手机共享中' : '', used ? `↑${kilo(this.tokens.input)} ↓${kilo(this.tokens.output)}` : '', this.turn > 1 ? `第 ${this.turn} 轮` : ''].filter(Boolean).join(' · ');
    const rx = s.cols - textWidth(right) - 1;
    if (right) s.put(rx, y, right, DIM);
    const home = homedir();
    const branch = this.branch === undefined ? '' : ` (${this.branch ?? '游离 HEAD'})`;
    const where = (this.cwd === home || this.cwd.startsWith(home + '/') ? '~' + this.cwd.slice(home.length) : this.cwd) + branch;
    const graph = this.selectedGraph;
    const mode = answerMode(this.cfg);
    const who = graph ? `模版 · ${graph.name}` : mode !== 'standard' ? routingLabels[mode]
      : this.selected.length ? `${this.selected.join(' + ')}${this.cfg.synthesizer && this.selected.length > 1 ? ` → ${this.cfg.synthesizer}` : ''}` : '';
    const room = (right ? rx : s.cols) - 2;
    const left = textWidth(where) + textWidth(who) + 3 <= room ? where : basename(this.cwd) + branch;
    const x = s.put(1, y, truncate(left, room), DIM);
    if (who && x + 3 + textWidth(who) <= room + 1) s.put(s.put(x, y, ' · ', BORDER), y, who, DIM);
  }

  /** Completion list floating over the body, directly above the activity line. */
  private drawPopup(s: Screen, { x, width } = { x: 0, width: s.cols }): number | undefined {
    const c = this.comp;
    if (!c || this.focus !== 'input' || this.confirm) return;
    const n = Math.min(c.items.length, 8, Math.max(1, this.inputTop - 3));
    const first = clamp(this.compIdx - n + 1, 0, Math.max(0, c.items.length - n));
    const labelW = Math.min(Math.max(...c.items.map((i) => textWidth(i.label))), c.kind === 'file' ? width - 6 : 24);
    const right = x + width;
    const detailX = x + labelW + 5;
    const y0 = this.inputTop - n;
    s.put(x, y0 - 1, '─'.repeat(width), BORDER);
    for (let i = 0; i < n; i++) {
      const item = c.items[first + i];
      const on = first + i === this.compIdx;
      s.put(x, y0 + i, ' '.repeat(width));
      s.put(x + 1, y0 + i, on ? '›' : ' ', GOLD);
      s.put(x + 3, y0 + i, truncate(item.label, labelW), on ? `1;${GOLD}` : '');
      if (item.detail && detailX < right - 2) {
        s.put(detailX, y0 + i, truncate(item.detail, right - detailX - 2), DIM);
      }
    }
    if (c.items.length > n) s.put(right - 12, y0 - 1, ` ${this.compIdx + 1}/${c.items.length} `, DIM);
    return y0 - 1;
  }

  private drawHelp(s: Screen, y: number, h: number): void {
    const keys: [string, string][] = [
      ['Enter', '发送；生成中发送会排队，本轮结束后自动发出'],
      ['Shift+Enter / Alt+Enter / Ctrl+J', '换行'],
      ['Esc', '中断本轮（排队的消息放回输入框）'],
      [this.selectionCopyLabel, '复制所选文字'],
      ['Ctrl+C', '中断本轮或清空输入'],
      ['鼠标', '拖选文字，单击下划线文件路径跳到源码'],
      ['↑ ↓', '多行内移动；到首/末行时翻阅历史'],
      ['← →', '输入为空时切换会话轮次，有文字时移动光标'],
      ['Ctrl+A/E · Alt+←/→ · Ctrl+W · Ctrl+U/K', '行首/行尾 · 按词移动 · 删词 · 删到行首/行尾'],
      ['@', '模糊搜索并引用项目文件'],
      ['Tab', '接受补全；否则在输入框与各面板间切换'],
      ['Ctrl+R · Ctrl+Y · Ctrl+N', '显示思考 · 复制 · 新对话'],
      ['Ctrl+E', '输入为空时：按汇总或聚焦的回答实施'],
    ];
    const rows: [string, string][] = [...keys, ['', ''], ...COMMANDS.map((c): [string, string] => [`/${c.name}`, c.detail])];
    const kw = Math.min(Math.max(...rows.map((r) => textWidth(r[0]))), Math.floor(s.cols / 2));
    s.put(2, y, '快捷键与命令', `1;${GOLD}`);
    rows.slice(0, h - 3).forEach(([key, text], i) => {
      s.put(2, y + 2 + i, truncate(key, kw), '');
      s.put(4 + kw, y + 2 + i, truncate(text, Math.max(0, s.cols - kw - 6)), DIM);
    });
    s.put(2, y + h - 1, '按任意键返回', DIM);
  }

  private drawBody(s: Screen, y: number, h: number): void {
    if (h < 3) return;
    if (this.help && !this.prompt) return this.drawHelp(s, y, h);
    const requested = this.prompt && this.findPane(this.prompt.paneId);
    const bottom = requested && requested.kind !== 'answer' ? requested : this.bottomPane();
    const zoomed = this.zoomId ? this.findPane(this.zoomId) : undefined;
    if (zoomed && (!requested || requested === zoomed)) return this.drawPane(s, 0, y, s.cols, h, zoomed, true);
    if (!this.panes.length) {
      if (bottom) this.drawPane(s, 0, y, s.cols, h, bottom, this.focus === bottom.id);
      return;
    }
    if (h < 12) {
      // Too short to split: show one pane at a time.
      const one = requested ?? this.findPane(this.focus) ?? bottom ?? this.panes[this.activeAnswer];
      return this.drawPane(s, 0, y, s.cols, h, one, this.focus === one.id);
    }
    // Before the synthesis the answers own the screen; afterwards they step
    // back and the converged answer takes the larger share.
    const ah = bottom ? clamp(Math.round(h * 0.4), 5, h - 6) : h;
    const n = this.panes.length;
    if (Math.floor(s.cols / n) < 30) {
      const i = requested?.kind === 'answer' ? this.panes.indexOf(requested) : this.activeAnswer;
      const p = this.panes[i];
      this.drawPane(s, 0, y, s.cols, ah, p, this.focus === p.id, `${i + 1}/${n} · Tab 切换`);
    } else {
      const w = Math.floor(s.cols / n);
      this.panes.forEach((p, i) => {
        this.drawPane(s, i * w, y, i === n - 1 ? s.cols - i * w : w, ah, p, this.focus === p.id);
      });
    }
    if (bottom) this.drawPane(s, 0, y + ah, s.cols, h - ah, bottom, this.focus === bottom.id);
  }

  private drawHome(s: Screen): void {
    const graph = this.selectedGraph;
    const answering = new Set(graph ? graph.plans.map(p => p.target) : this.selected);
    const targets = this.all.filter(a => this.installed.get(a.id) !== false).map(a => {
      const on = answering.has(a.id);
      const known = this.installed.has(a.id);
      const deciding = known && !graph && !on && a.id === this.cfg.decider;
      return { id: a.id, label: deciding ? `${a.label} 决策` : a.label, on, known, deciding };
    }).sort((a, b) => Number(b.on || b.deciding) - Number(a.on || a.deciding));
    const width = Math.min(68, s.cols - 2);
    const x = Math.floor((s.cols - width) / 2);
    const right = x + width;
    const modelRows = Math.max(1, targets.length);
    // Center the title, model list and one-line composer as a group. Longer input expands upward.
    const bottom = Math.min(s.rows - 2, Math.floor((s.rows + modelRows + 8) / 2) - 1);
    const area = { x, width, bottom };
    this.drawInput(s, area);
    const titleY = Math.max(1, this.inputTop - modelRows - 3);
    const listEnd = this.drawPopup(s, area) ?? this.inputTop;
    const visibleRows = Math.max(0, listEnd - titleY - 3);
    if (titleY < listEnd) s.put(x, titleY, 'unify', '1');
    if (visibleRows && !targets.length) s.put(x, titleY + 2, '没有可用的模型', DIM);
    if (visibleRows && targets.length) {
      const overflow = targets.length > visibleRows && visibleRows > 1;
      const shown = targets.slice(0, visibleRows - Number(overflow));
      const nameW = Math.min(Math.max(8, ...shown.map(a => textWidth(a.label))), Math.floor(width / 3));
      const quotaX = x + nameW + 5;
      const quotaW = right - quotaX;
      s.put(x, titleY + 2, '模型', DIM);
      s.put(quotaX, titleY + 2, '套餐余量', DIM);
      shown.forEach((a, i) => {
        const row = titleY + 3 + i;
        const marker = !a.known ? SPIN[this.frame % 10] : a.deciding ? '◆' : a.on ? '●' : '○';
        s.put(x, row, marker, a.on || a.deciding ? GOLD : DIM);
        s.put(x + 2, row, truncate(a.label, nameW), a.on || a.deciding ? '' : DIM);
        const summary = this.quota?.summary(a.id, quotaW) ?? '余量查询中…';
        s.put(quotaX, row, truncate(summary, quotaW), DIM);
      });
      if (overflow) s.put(x, titleY + 3 + shown.length, `另有 ${targets.length - shown.length} 个模型 · /quota`, DIM);
    }
    const settingsLabel = width >= 48 ? ' 设置' : '';
    const settingsX = right - textWidth('/settings' + settingsLabel);
    this.drawKeyHints(s, bottom, x, settingsX - 1, ['Enter 发送', '/ 命令', '@ 文件', 'Ctrl+J 换行']);
    s.put(s.put(settingsX, bottom, '/settings'), bottom, settingsLabel, DIM);
    this.drawFooter(s);
  }

  private drawPane(s: Screen, x: number, y: number, w: number, h: number, p: Pane, focused: boolean, hint = ''): void {
    const responseFocused = this.prompt?.paneId === p.id;
    const item = responseFocused ? this.prompt : this.interactions.find(item => item.paneId === p.id);
    const bst = responseFocused ? YELLOW : focused ? p.color : BORDER;
    const right = x + w - 1;
    const innerW = Math.max(4, w - 4);
    const footY = y + h - 1;
    const cardHeight = Math.min(h - 3, Math.max(2, Math.floor((h - 2) / 2)));
    const card = item && cardHeight >= 2 ? item.draw(s, x + 2, footY, innerW, cardHeight, responseFocused, YELLOW) : undefined;
    this.rects.push({ id: p.id, x, y, w, h, interaction: card && item ? { item, top: card.top } : undefined });
    if (card?.cursor) this.cursor = card.cursor;
    const innerH = (card?.top ?? footY) - y - 1;

    // content
    let body = p.text;
    if (p.error) body += `${body ? '\n\n' : ''}✗ ${p.error}`;
    const key = `${body.length}|${p.reasoning.length}|${innerW}|${this.showReasoning}`;
    if (p.cache?.key !== key) {
      const plain = p.synthesis?.cells;
      const lines = this.showReasoning && p.reasoning.trim() ? [...layout(p.reasoning.trim(), innerW, p.color, true, plain), []] : [];
      if (body) lines.push(...layout(body, innerW, p.color, false, plain));
      p.cache = { key, lines };
    }
    const lines = p.cache.lines;
    p.viewH = innerH;
    p.maxScroll = Math.max(0, lines.length - innerH);
    if (p.follow) p.scroll = p.maxScroll;
    p.scroll = clamp(p.scroll, 0, p.maxScroll);

    // frame
    s.put(x, y, '╭' + '─'.repeat(w - 2) + '╮', bst);
    s.put(x, y + h - 1, '╰' + '─'.repeat(w - 2) + '╯', bst);
    const thumbH = p.maxScroll ? Math.max(1, Math.round((innerH * innerH) / lines.length)) : 0;
    const thumbY = p.maxScroll ? Math.round(((innerH - thumbH) * p.scroll) / p.maxScroll) : 0;
    for (let i = 0; i < h - 2; i++) {
      const onThumb = thumbH > 0 && i >= thumbY && i < thumbY + thumbH;
      s.put(x, y + 1 + i, '│', bst);
      s.put(right, y + 1 + i, onThumb ? '┃' : '│', onThumb ? p.color : bst);
      const line = i < innerH ? lines[p.scroll + i] : undefined;
      if (line) s.putCells(x + 2, y + 1 + i, line, right - 1);
    }
    if (lines.length === 0 && p.status === 'run') {
      s.put(x + 2, y + 1, truncate(p.tool ? `正在使用 ${p.tool}…` : '等待响应…', innerW), DIM, right - 1);
    }

    // title
    const elapsed = secs(elapsedMs(p.timing));
    const icon = p.status === 'run' ? SPIN[this.frame % 10] : p.status === 'ok' ? (p.kind === 'answer' ? '●' : '✦') : '✗';
    const status =
      p.status === 'run'
        ? `${elapsed}${p.tool ? ` · ${p.tool}` : ''}`
        : p.status === 'ok'
          ? `${elapsed} · ${Array.from(p.text).length} 字`
          : `${elapsed} · ${p.status === 'cancelled' ? '已取消' : p.status === 'timed_out' ? '超时' : '失败'}`;
    let tx = s.put(x + 2, y, ' ', '', right);
    tx = s.put(tx, y, icon + ' ', p.status === 'err' ? RED : p.color, right - 1);
    tx = s.put(tx, y, p.title, `1;${p.color}`, right - 1);
    tx = s.put(tx, y, `  ${status} `, DIM, right - 1);
    if (hint && tx + textWidth(hint) + 4 < right) s.put(right - textWidth(hint) - 3, y, ` ${hint} `, DIM, right - 1);

    const pos = p.maxScroll ? ` ${Math.min(lines.length, p.scroll + innerH)}/${lines.length} ` : '';
    const footEnd = right - 1 - textWidth(pos);
    const available = Math.max(1, footEnd - x - 4);
    const quota = this.quota?.summary(p.targetId, available) ?? '余量查询中…';
    s.put(x + 2, footY, ` ${quota} `, DIM, footEnd);
    if (pos) s.put(footEnd, footY, pos, DIM, right - 1);
  }
}

// SGR coordinate reporting, including motion while a mouse button is held.
const MOUSE_ON = '\x1b[?1002h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1006l\x1b[?1002l';

/** Run the full-screen interface until the user quits. */
export async function runTui(cwd: string, signal?: AbortSignal, open?: 'memory'): Promise<number> {
  const out = process.stdout;
  const stdin = process.stdin;
  if (!out.isTTY || !stdin.isTTY) throw new Error('交互界面需要在终端中运行；脚本中请使用 unify ask');

  const cfg = loadConfig(cwd);
  const app = new App(
    {
      cols: () => out.columns ?? 80,
      rows: () => out.rows ?? 24,
      write: (s) => void out.write(s),
      setMouse: (on) => void out.write(on ? MOUSE_ON : MOUSE_OFF),
    },
    cwd,
    cfg,
    Object.values(buildRegistry(cfg)),
  );
  const parser = new KeyParser();
  const restore = () => out.write(MOUSE_OFF + '\x1b[<u\x1b[>4;0m\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l');

  // Request xterm modifyOtherKeys, then prefer kitty's keyboard protocol where supported.
  out.write('\x1b[?1049h\x1b[?7l\x1b[?2004h\x1b[>4;2m\x1b[>1u' + MOUSE_ON);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  process.on('exit', restore);

  return new Promise<number>((resolve) => {
    const onData = (d: string) => parser.feed(d).forEach((k) => app.handleKey(k));
    const onResize = () => app.invalidate();
    let closing = false;
    const quit = async (code = 0) => {
      if (closing) return;
      closing = true;
      stdin.off('data', onData);
      out.off('resize', onResize);
      signal?.removeEventListener('abort', onAbort);
      await app.dispose();
      stdin.setRawMode(false);
      stdin.pause();
      restore();
      process.off('exit', restore);
      resolve(code);
    };
    const onAbort = () => { void quit(130); };
    app.onQuit = () => { void quit(); };
    stdin.on('data', onData);
    out.on('resize', onResize);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    else void app.init(open).catch(() => quit(1));
  });
}
