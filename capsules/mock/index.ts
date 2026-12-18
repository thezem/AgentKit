/**
 * Mock capsule: a deterministic fake provider with every capability switched on.
 * Build and test harness UIs without spending tokens or needing any CLI.
 *
 * Prompt directives (anywhere in the text):
 *   [tool]      run a fake shell tool that needs permission
 *   [ask]       ask a structured question
 *   [fail]      end the turn with turn_failed
 *   [slow]      stream slowly (good for testing interrupt)
 *   [compact]   auto-compact halfway through the reply, mid-turn (like a long Claude run)
 * Anything else is echoed back word by word.
 */
import { randomUUID } from 'node:crypto'
import { appendTimeline } from '../shared/timeline.ts'
import { setTimeout as delay } from 'node:timers/promises'
import type {
  AgentEvent,
  Goal,
  CompleteOptions,
  CompleteResult,
  PlanUsage,
  AgentMode,
  Capabilities,
  PermissionRequest,
  PermissionResponse,
  PersistenceHandle,
  PromptInput,
  ProviderClient,
  ProviderSession,
  RunResult,
  RuntimeInfo,
  SessionConfig,
  TimelineItem,
  TurnOptions,
} from '../shared/contract.ts'
import { collectRun, deferred, Emitter, nowIso, promptToText } from '../shared/runtime.ts'

export const MOCK_CAPABILITIES: Capabilities = {
  goals: true,
  goalPause: true,
  goalBudget: true,
  streaming: true,
  reasoningStream: true,
  toolDetail: true,
  permissions: true,
  questions: true,
  persistence: true,
  sessionListing: true,
  history: true,
  modeSwitch: true,
  modelSwitch: true,
  thinkingSwitch: true,
  fastMode: true,
  mcpServers: false,
  steer: true,
  slashCommands: true,
  images: true,
  structuredOutput: true,
  rewindConversation: true,
  rewindFiles: false,
  archive: true,
  fork: true,
  compact: true,
  systemPrompt: true,
  planUsage: true,
  complete: true,
  transcribe: false,
}

const MODES: AgentMode[] = [
  { id: 'ask', label: 'Ask' },
  { id: 'auto', label: 'Auto', unattended: true },
]

export interface MockCapsuleConfig {
  /** Delay between streamed words. Default 15ms. */
  tokenDelayMs?: number
}

const MOCK_WINDOW = 200_000
const store = new Map<string, { cwd: string; title: string | null; updatedAt: Date; timeline: TimelineItem[]; goal?: Goal | null }>()

class MockSession implements ProviderSession {
  readonly provider = 'mock'
  readonly capabilities = MOCK_CAPABILITIES
  readonly id: string
  private readonly events = new Emitter<AgentEvent>()
  private readonly config: SessionConfig
  private readonly delayMs: number
  private turn: { id: string; abort: AbortController; done: ReturnType<typeof deferred<void>> } | null = null
  private pending = new Map<string, { request: PermissionRequest; resolve: (r: PermissionResponse) => void }>()
  private modeId: string
  private model: string | null
  private thinking: string | null
  private fast: boolean
  private goalEpoch = 0

  constructor(id: string, config: SessionConfig, delayMs: number) {
    this.id = id
    this.config = config
    this.delayMs = delayMs
    this.modeId = config.modeId ?? 'ask'
    this.model = config.model ?? 'mock-1'
    this.thinking = config.thinkingOptionId ?? null
    this.fast = config.fast ?? false
    if (!store.has(id)) store.set(id, { cwd: config.cwd, title: config.title ?? null, updatedAt: new Date(), timeline: [] })
  }

  subscribe(listener: (event: AgentEvent) => void) {
    return this.events.on(listener)
  }

  private emitItem(item: TimelineItem, turnId: string) {
    store.get(this.id)!.timeline.push(item)
    this.events.emit({ type: 'timeline', provider: 'mock', item, turnId, timestamp: nowIso() })
  }

  async startTurn(prompt: PromptInput, options?: TurnOptions) {
    if (this.turn) throw new Error('mock session already has an active turn')
    const turn = { id: randomUUID(), abort: new AbortController(), done: deferred<void>() }
    this.turn = turn
    this.events.emit({ type: 'turn_started', provider: 'mock', turnId: turn.id })
    void this.play(promptToText(prompt), turn, options).finally(() => turn.done.resolve())
    return { turnId: turn.id }
  }

  private async play(text: string, turn: NonNullable<MockSession['turn']>, options?: TurnOptions) {
    const signal = turn.abort.signal
    const end = (event: AgentEvent) => {
      if (this.turn !== turn) return
      this.turn = null
      this.events.emit(event)
    }
    try {
      this.emitItem({ type: 'user_message', text, messageId: randomUUID(), clientMessageId: options?.clientMessageId }, turn.id)
      this.emitItem({ type: 'reasoning', text: `Thinking about "${text.slice(0, 40)}"` }, turn.id)
      if (text.includes('[tool]')) {
        const callId = randomUUID()
        const detail = { type: 'shell' as const, command: 'echo hello', cwd: this.config.cwd }
        this.emitItem({ type: 'tool_call', callId, name: 'shell', status: 'running', detail }, turn.id)
        const answer = this.modeId === 'auto' ? { behavior: 'allow' as const } : await this.ask({ id: callId, provider: 'mock', kind: 'tool', name: 'shell', title: 'Run: echo hello', detail, actions: [{ id: 'once', label: 'Allow', behavior: 'allow' }, { id: 'deny', label: 'Deny', behavior: 'deny' }] }, turn.id, signal)
        this.emitItem(
          answer.behavior === 'allow'
            ? { type: 'tool_call', callId, name: 'shell', status: 'completed', detail: { ...detail, output: 'hello\n', exitCode: 0 } }
            : { type: 'tool_call', callId, name: 'shell', status: 'failed', detail, error: 'denied by user' },
          turn.id,
        )
      }
      if (text.includes('[ask]')) {
        const answer = await this.ask({ id: randomUUID(), provider: 'mock', kind: 'question', name: 'question', questions: [{ id: 'color', question: 'Pick a color', options: [{ label: 'red' }, { label: 'blue' }] }] }, turn.id, signal)
        const color = answer.behavior === 'allow' ? String(answer.answers?.color ?? 'none') : 'none'
        this.emitItem({ type: 'assistant_message', text: `You picked ${color}. `, messageId: turn.id }, turn.id)
      }
      if (text.includes('[fail]')) {
        end({ type: 'turn_failed', provider: 'mock', turnId: turn.id, error: 'mock failure requested' })
        return
      }
      const reply = process.env.VANTA_SCHEDULE_TEST === '1' && text.includes('[mock-quiet]') ? '[quiet] Nothing needs attention.' : options?.outputSchema !== undefined ? JSON.stringify({ ok: true }) : `echo: ${text.replace(/<skill-invoked name="([^"]*)"[^>]*>[\s\S]*?<\/skill-invoked>/g, '$$$1').replace(/\[(tool|ask|slow|compact)\]/g, '').trim()}`
      const wait = text.includes('[slow]') ? 250 : this.fast ? Math.max(1, this.delayMs / 3) : this.delayMs
      const words = reply.split(/(?<= )/)
      for (const [n, word] of words.entries()) {
        await delay(wait, undefined, { signal })
        if (text.includes('[compact]') && n === Math.floor(words.length / 2)) {
          this.events.emit({ type: 'timeline', provider: 'mock', item: { type: 'compaction', status: 'completed' }, timestamp: new Date().toISOString() })
        }
        this.emitItem({ type: 'assistant_message', text: word, messageId: turn.id }, turn.id)
      }
      store.get(this.id)!.updatedAt = new Date()
      this.used += text.length + reply.length
      end({ type: 'turn_completed', provider: 'mock', turnId: turn.id, usage: { inputTokens: text.length, outputTokens: reply.length, totalCostUsd: 0, contextWindowUsedTokens: this.used, contextWindowMaxTokens: MOCK_WINDOW } })
    } catch {
      end({ type: 'turn_canceled', provider: 'mock', turnId: turn.id, reason: 'interrupted' })
    }
  }

  private ask(request: PermissionRequest, turnId: string, signal: AbortSignal): Promise<PermissionResponse> {
    return new Promise((resolve, reject) => {
      this.pending.set(request.id, { request, resolve })
      signal.addEventListener('abort', () => {
        this.pending.delete(request.id)
        reject(new Error('aborted'))
      })
      this.events.emit({ type: 'permission_requested', provider: 'mock', request, turnId })
    })
  }

  run(prompt: PromptInput, options?: TurnOptions): Promise<RunResult> {
    return collectRun({ provider: 'mock', prompt, options, startTurn: (p, o) => this.startTurn(p, o), subscribe: (l) => this.subscribe(l), interrupt: () => this.interrupt(), sessionId: () => this.id })
  }

  async steer(prompt: PromptInput, options: { expectedTurnId: string }) {
    if (this.turn?.id !== options.expectedTurnId) return { accepted: false }
    this.emitItem({ type: 'user_message', text: promptToText(prompt), messageId: randomUUID() }, this.turn.id)
    return { accepted: true }
  }

  private updateGoal(goal: Goal | null, turnId?: string) {
    store.get(this.id)!.goal = goal
    this.events.emit({ type: 'goal_updated', provider: 'mock', goal, ...(turnId ? { turnId } : {}) })
  }
  async getGoal(): Promise<Goal | null> { return store.get(this.id)?.goal ?? null }
  async restoreGoal(goal: Goal): Promise<void> { this.goalEpoch++; this.updateGoal({ ...goal, status: goal.status === 'active' ? 'paused' : goal.status, updatedAt: nowIso() }) }
  async setGoal(objective: string, options?: { tokenBudget?: number }): Promise<Goal> {
    const goal: Goal = { objective, status: 'active', rounds: 0, tokensUsed: 0, ...(options?.tokenBudget !== undefined ? { tokenBudget: options.tokenBudget } : {}), updatedAt: nowIso() }
    this.updateGoal(goal)
    this.runGoal(++this.goalEpoch)
    return goal
  }
  async clearGoal(): Promise<void> { this.goalEpoch++; this.updateGoal(null) }
  async pauseGoal(): Promise<Goal> {
    const goal = await this.getGoal()
    if (!goal) throw new Error('no goal')
    this.goalEpoch++
    const paused: Goal = { ...goal, status: 'paused', updatedAt: nowIso() }
    this.updateGoal(paused)
    return paused
  }
  async resumeGoal(): Promise<Goal> {
    const goal = await this.getGoal()
    if (!goal || goal.status !== 'paused') throw new Error('no paused goal')
    const resumed: Goal = { ...goal, status: 'active', updatedAt: nowIso() }
    this.updateGoal(resumed)
    this.runGoal(++this.goalEpoch)
    return resumed
  }
  private runGoal(epoch: number): void {
    void (async () => {
      while (epoch === this.goalEpoch) {
        const goal = await this.getGoal()
        if (!goal || goal.status !== 'active') return
        const { turnId } = await this.startTurn(`Goal: ${goal.objective} [slow]`)
        const running = this.turn
        if (running) await running.done.promise
        if (epoch !== this.goalEpoch) return
        const rounds = (goal.rounds ?? 0) + 1
        const tokensUsed = (goal.tokensUsed ?? 0) + goal.objective.length + 20
        const status: Goal['status'] = goal.tokenBudget !== undefined && tokensUsed >= goal.tokenBudget ? 'limited' : rounds >= (goal.objective.includes('[goal-stall]') ? 3 : 2) ? (goal.objective.includes('[goal-stall]') ? 'blocked' : 'complete') : 'active'
        this.updateGoal({ ...goal, rounds, tokensUsed, status, ...(status === 'blocked' ? { reason: 'mock goal stalled' } : {}), updatedAt: nowIso() }, turnId)
      }
    })().catch(() => undefined)
  }

  async interrupt() {
    const turn = this.turn
    if (!turn) return
    turn.abort.abort()
    await turn.done.promise
  }

  getPendingPermissions() {
    return [...this.pending.values()].map((p) => p.request)
  }
  async respondToPermission(requestId: string, response: PermissionResponse) {
    const entry = this.pending.get(requestId)
    if (!entry) throw new Error(`no pending mock permission ${requestId}`)
    this.pending.delete(requestId)
    this.events.emit({ type: 'permission_resolved', provider: 'mock', requestId, response })
    entry.resolve(response)
  }
  async getRuntimeInfo(): Promise<RuntimeInfo> {
    return { provider: 'mock', sessionId: this.id, model: this.model, modeId: this.modeId, thinkingOptionId: this.thinking, fast: this.fast }
  }
  async getModes() {
    return MODES
  }
  async setMode(modeId: string) {
    this.modeId = modeId
    this.events.emit({ type: 'mode_changed', provider: 'mock', modeId })
  }
  async setModel(model: string | null) {
    this.model = model
    this.events.emit({ type: 'model_changed', provider: 'mock', model })
  }
  async setThinking(id: string | null) {
    this.thinking = id
    this.events.emit({ type: 'thinking_changed', provider: 'mock', thinkingOptionId: id })
  }
  async setFast(enabled: boolean) {
    this.fast = enabled
    this.events.emit({ type: 'fast_changed', provider: 'mock', enabled })
  }
  async listCommands() {
    return [{ name: 'compact', description: 'Pretend to compact', kind: 'command' as const }]
  }
  describePersistence(): PersistenceHandle {
    return { provider: 'mock', sessionId: this.id, cwd: this.config.cwd }
  }
  /** Contract: history yields whole items, so merge the stored deltas. */
  async *history() {
    const whole: TimelineItem[] = []
    for (const item of store.get(this.id)?.timeline ?? []) appendTimeline(whole, item)
    yield* whole
  }
  async rewind(input: { messageId: string; scope: 'conversation' | 'files' | 'both' }) {
    const entry = store.get(this.id)!
    const index = entry.timeline.findIndex((item) => item.type === 'user_message' && item.messageId === input.messageId)
    if (index < 0) throw new Error('message not found')
    entry.timeline.splice(index)
  }
  private used = 0
  async contextWindow() {
    return { usedTokens: this.used, maxTokens: MOCK_WINDOW }
  }
  async fork(input: { beforeMessageId?: string }) {
    const entry = store.get(this.id)!
    let timeline = entry.timeline.slice()
    if (input.beforeMessageId) {
      const index = timeline.findIndex((item) => item.type === 'user_message' && item.messageId === input.beforeMessageId)
      if (index < 0) throw new Error('message not found')
      if (index === 0) throw new Error('nothing before the first message to fork; open a new session instead')
      timeline = timeline.slice(0, index)
    }
    const id = randomUUID()
    store.set(id, { ...entry, goal: null, timeline: structuredClone(timeline), updatedAt: new Date() })
    return { provider: 'mock', sessionId: id, cwd: this.config.cwd }
  }
  async compact(input: { instructions?: string }) {
    const entry = store.get(this.id)!
    // Keep the user's words (that's what a summary must preserve), drop everything else.
    const kept = entry.timeline.filter((item) => item.type === 'user_message')
    entry.timeline = [{ type: 'notice', level: 'info', message: `compacted${input.instructions ? `: ${input.instructions}` : ''}` }, ...kept]
    this.events.emit({ type: 'timeline', provider: 'mock', item: { type: 'compaction', status: 'completed' }, timestamp: new Date().toISOString() })
  }
  async close() {
    this.goalEpoch++
    await this.interrupt()
    this.events.clear()
  }
}

export function createMockClient(config: MockCapsuleConfig = {}): ProviderClient {
  const delayMs = config.tokenDelayMs ?? 15
  return {
    provider: 'mock',
    label: 'Mock',
    capabilities: MOCK_CAPABILITIES,
    async isAvailable() {
      return true
    },
    async fetchCatalog() {
      return {
        models: [
          { provider: 'mock', id: 'mock-1', label: 'Mock 1', isDefault: true, contextWindowMaxTokens: MOCK_WINDOW, supportsFastMode: true, fastModeDescription: '3x faster streaming', thinkingOptions: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }] },
          { provider: 'mock', id: 'mock-2', label: 'Mock 2' },
        ],
        modes: MODES,
        defaultModeId: 'ask',
      }
    },
    async planUsage(): Promise<PlanUsage> {
      return {
        provider: 'mock',
        plan: 'mock',
        available: true,
        windows: [
          { id: 'five_hour', label: '5-hour', usedPercent: 12, resetsAt: new Date(Date.now() + 3 * 3600_000).toISOString(), windowMinutes: 300 },
          { id: 'seven_day', label: 'Weekly', usedPercent: 40, resetsAt: new Date(Date.now() + 4 * 86400_000).toISOString(), windowMinutes: 10080 },
        ],
      }
    },

    /** Echoes the prompt (`mock: <prompt>`); never creates a session. */
    async complete(prompt: string, options: CompleteOptions = {}): Promise<CompleteResult> {
      if (options.signal?.aborted) throw new Error('aborted')
      return { text: `mock: ${prompt}`, usage: { inputTokens: prompt.length, outputTokens: prompt.length + 6 }, model: options.model ?? 'mock-1' }
    },

    async createSession(session: SessionConfig) {
      return new MockSession(randomUUID(), session, delayMs)
    },
    async resumeSession(handle: PersistenceHandle, overrides = {}) {
      // Mock memory is per-process: a handle from a dead process resumes as an empty conversation.
      return new MockSession(handle.sessionId, { cwd: handle.cwd, ...overrides }, delayMs)
    },
    async listSessions(options = {}) {
      return [...store.entries()]
        .filter(([, s]) => !options.cwd || s.cwd === options.cwd)
        .map(([sessionId, s]) => ({ provider: 'mock', sessionId, cwd: s.cwd, title: s.title, updatedAt: s.updatedAt }))
    },
    async archiveSession(handle: PersistenceHandle) {
      store.delete(handle.sessionId)
    },
    async shutdown() {},
  }
}
