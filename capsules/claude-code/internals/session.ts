import { randomUUID } from 'node:crypto'
import {
  forkSession,
  getSessionMessages,
  query,
  type Options,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import type {
  AgentEvent,
  Goal,
  AgentMode,
  ContextWindow,
  Capabilities,
  PermissionRequest,
  PermissionResponse,
  PersistenceHandle,
  PromptInput,
  ProviderSession,
  RunResult,
  RuntimeInfo,
  SessionConfig,
  SlashCommand,
  TimelineItem,
  ToolCallItem,
  TurnOptions,
} from '../../shared/contract.ts'
import { collectRun, deferred, deriveToolDetail, Emitter, nowIso, safeJson } from '../../shared/runtime.ts'
import { contentBlocks, replayMessages, toolDraft, toolFinished, toolStarted, usageFromResult } from './mapping.ts'

/** How often a tool call whose arguments are still streaming gets an update. */
const DRAFT_EVERY_MS = 1000

export const CLAUDE_MODES: AgentMode[] = [
  { id: 'default', label: 'Always ask', description: 'Asks the first time each tool is used.' },
  { id: 'acceptEdits', label: 'Accept edits', description: 'Auto-approves file edits, asks for commands.' },
  { id: 'plan', label: 'Plan', description: 'Read-only analysis; proposes a plan before acting.' },
  { id: 'auto', label: 'Auto', description: 'A classifier reviews permission prompts.' },
  { id: 'bypassPermissions', label: 'Bypass', description: 'Never asks. Use with care.', unattended: true },
]
export const DEFAULT_CLAUDE_MODE = 'default'

export const CLAUDE_CAPABILITIES: Capabilities = {
  goals: true,
  goalPause: false,
  goalBudget: false,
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
  mcpServers: true,
  steer: true,
  slashCommands: true,
  images: true,
  structuredOutput: true,
  rewindConversation: true,
  rewindFiles: true,
  archive: false,
  fork: true,
  compact: true,
  systemPrompt: true,
  planUsage: true,
  complete: true,
  transcribe: true,
}

export interface ClaudeRuntimeOptions {
  binary?: string | null
  settingSources?: Options['settingSources']
  extraOptions?: Partial<Options>
  steerPriority?: 'now' | 'next'
  flagSettings?: () => Record<string, unknown> | undefined
}

/** `lastMessageId`: the newest user message pushed into this turn (initial or steer). Only its `result` ends the turn. */
/** How long interrupt() waits for the CLI to stop on its own before stopping the process. */
const INTERRUPT_GRACE_MS = 10_000

type Turn = { id: string; done: ReturnType<typeof deferred<void>>; interrupted: boolean; schemaKey: string | null; lastMessageId: string }
type GoalCommand = { done: ReturnType<typeof deferred<string>>; reply?: string }

function goalProtocolError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'CLAUDE_GOAL_PROTOCOL' })
}

type PendingPermission = { request: PermissionRequest; resolve: (result: PermissionResult) => void; input: Record<string, unknown> }

/** Push-based async iterable that feeds user messages into one long-lived `query()`. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = []
  private waiter: ((result: IteratorResult<SDKUserMessage>) => void) | null = null
  private ended = false
  push(message: SDKUserMessage): void {
    if (this.waiter) {
      const wake = this.waiter
      this.waiter = null
      wake({ value: message, done: false })
    } else this.items.push(message)
  }
  end(): void {
    this.ended = true
    this.waiter?.({ value: undefined, done: true })
    this.waiter = null
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift()
        if (item) return Promise.resolve({ value: item, done: false })
        if (this.ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => (this.waiter = resolve))
      },
    }
  }
}

export class ClaudeSession implements ProviderSession {
  readonly provider = 'claude'
  readonly capabilities = CLAUDE_CAPABILITIES
  private readonly events = new Emitter<AgentEvent>()
  private readonly permissions = new Map<string, PendingPermission>()
  private readonly tools = new Map<string, { item: ToolCallItem; input: unknown }>()
  private readonly config: SessionConfig
  private readonly runtime: ClaudeRuntimeOptions
  private sessionId: string
  /** True once the native transcript exists on disk (resume instead of sessionId). */
  private materialized: boolean
  private q: Query | null = null
  private input: InputQueue | null = null
  private pump: Promise<void> | null = null
  private turn: Turn | null = null
  private goal: Goal | null = null
  private goalCommand: GoalCommand | null = null
  private goalAck: ReturnType<typeof deferred<void>> | null = null
  private clearingGoal: Promise<void> | null = null
  /** This turn's model calls by message id (Claude repeats one response's usage on each of its parts: count it once). */
  private turnCalls = new Map<string, { input: number; output: number }>()
  private streamedText = false
  /** Tool calls whose arguments are still streaming in, by content block index. */
  private drafts = new Map<number, { id: string; name: string; json: string; sent: number }>()
  private modeId: string
  private model: string | null
  private effort: string | null
  private fast: boolean
  private querySchemaKey: string | null = null
  private closed = false

  constructor(config: SessionConfig, runtime: ClaudeRuntimeOptions, resume?: { sessionId: string }) {
    this.config = config
    this.runtime = runtime
    this.sessionId = resume?.sessionId ?? randomUUID()
    this.materialized = Boolean(resume)
    this.modeId = config.modeId ?? DEFAULT_CLAUDE_MODE
    this.model = config.model ?? null
    this.effort = config.thinkingOptionId ?? null
    this.fast = config.fast ?? false
  }

  get id(): string {
    return this.sessionId
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    return this.events.on(listener)
  }

  // ------------------------------------------------------------ query lifecycle

  private buildOptions(outputSchema: unknown): Options {
    const options: Options = {
      cwd: this.config.cwd,
      includePartialMessages: true,
      permissionMode: this.modeId as Options['permissionMode'],
      allowDangerouslySkipPermissions: true,
      canUseTool: (toolName, input, ctx) => this.canUseTool(toolName, input, ctx),
      systemPrompt: { type: 'preset', preset: 'claude_code', ...(this.config.systemPrompt ? { append: this.config.systemPrompt } : {}) },
      settingSources: this.runtime.settingSources ?? ['user', 'project', 'local'],
      enableFileCheckpointing: true,
      env: { ...process.env, ...this.config.env } as Record<string, string>,
      ...(this.runtime.binary ? { pathToClaudeCodeExecutable: this.runtime.binary } : {}),
      ...(this.model ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort as Options['effort'] } : {}),
      // Flag-tier settings: the host's (e.g. auto-compact windows) plus fast mode (also applied live via applyFlagSettings in setFast()).
      ...this.flagSettings(),
      ...(this.config.mcpServers ? { mcpServers: this.config.mcpServers as Options['mcpServers'] } : {}),
      // Only the servers we pass: no ~/.claude.json / .mcp.json / plugin servers on top (no duplicates).
      ...(this.config.mcp?.exclusive ? { strictMcpConfig: true } : {}),
      ...(this.config.persist === false ? { persistSession: false } : {}),
      ...(outputSchema !== undefined ? { outputFormat: { type: 'json_schema', schema: outputSchema as Record<string, unknown> } } : {}),
      ...(this.materialized ? { resume: this.sessionId } : { sessionId: this.sessionId }),
      ...this.runtime.extraOptions,
      ...(this.config.providerOptions as Partial<Options> | undefined),
    }
    // `settings` and `env` merge across layers (kit sdkOptions, flagSettings, per-session providerOptions)
    // instead of the last spread replacing the rest; fast mode always survives.
    const native = (this.config.providerOptions ?? {}) as Partial<Options>
    const extra = this.runtime.extraOptions ?? {}
    const layers = [this.runtime.flagSettings?.(), extra.settings, native.settings].filter((v): v is Record<string, unknown> => !!v && typeof v === 'object')
    if (layers.length || this.fast) options.settings = Object.assign({}, ...layers, this.fast ? { fastMode: true } : {}) as Options['settings']
    options.env = { ...process.env, ...this.config.env, ...extra.env, ...native.env } as Record<string, string>
    // Readable folders (AgentKit's attachments) merge with any additionalDirectories the host passed.
    if (this.config.readableDirs?.length) options.additionalDirectories = [...new Set([...(options.additionalDirectories ?? []), ...this.config.readableDirs])]
    return options
  }

  private flagSettings(): Pick<Options, 'settings'> | Record<string, never> {
    const settings = { ...(this.runtime.flagSettings?.() ?? {}), ...(this.fast ? { fastMode: true } : {}) }
    return Object.keys(settings).length ? { settings: settings as Options['settings'] } : {}
  }

  /** Start (or restart) the long-lived query. Restart is needed for structured output and after rewind. */
  private async ensureQuery(outputSchema?: unknown): Promise<void> {
    const schemaKey = outputSchema === undefined ? null : safeJson(outputSchema)
    if (this.q && this.querySchemaKey === schemaKey) return
    if (this.q) await this.stopQuery()
    this.input = new InputQueue()
    this.querySchemaKey = schemaKey
    this.q = query({ prompt: this.input, options: this.buildOptions(outputSchema) })
    const q = this.q
    this.pump = this.consume(q)
  }

  private async stopQuery(): Promise<void> {
    const q = this.q
    this.q = null
    this.input?.end()
    this.input = null
    if (q) {
      q.close()
      await this.pump?.catch(() => undefined)
    }
  }

  private async consume(q: Query): Promise<void> {
    try {
      for await (const message of q) this.onMessage(message)
    } catch (error) {
      this.goalCommand?.done.reject(error)
      this.goalAck?.reject(error)
      if (this.q === q && this.turn && !this.closed) this.endTurn({ type: 'turn_failed', provider: 'claude', turnId: this.turn.id, error: error instanceof Error ? error.message : String(error) })
    } finally {
      if (this.q === q) {
        this.goalCommand?.done.reject(goalProtocolError('Claude exited during a goal command'))
        this.goalAck?.reject(goalProtocolError('Claude exited before acknowledging a goal'))
        this.q = null
        this.input = null
        if (this.turn && !this.closed) this.endTurn({ type: 'turn_failed', provider: 'claude', turnId: this.turn.id, error: 'claude process exited' })
      }
    }
  }

  // ------------------------------------------------------------ turns

  async startTurn(prompt: PromptInput, options?: TurnOptions): Promise<{ turnId: string }> {
    if (this.closed) throw new Error('claude session is closed')
    if (this.turn) throw new Error('claude session already has an active turn')
    if (this.goalCommand) throw goalProtocolError('Claude goal command is running')
    await this.ensureQuery(options?.outputSchema)
    if (this.goalCommand || this.turn) throw goalProtocolError('Claude is busy')
    const turnId = randomUUID()
    const messageId = options?.clientMessageId && isUuid(options.clientMessageId) ? options.clientMessageId : randomUUID()
    this.turn = { id: turnId, done: deferred<void>(), interrupted: false, schemaKey: this.querySchemaKey, lastMessageId: messageId }
    this.turnCalls.clear()
    this.streamedText = false
    this.events.emit({ type: 'turn_started', provider: 'claude', turnId })
    this.timeline({ type: 'user_message', text: promptText(prompt), messageId, clientMessageId: options?.clientMessageId }, turnId)
    this.input!.push(toSdkMessage(prompt, messageId))
    this.materialized = true
    return { turnId }
  }

  run(prompt: PromptInput, options?: TurnOptions): Promise<RunResult> {
    return collectRun({
      provider: 'claude',
      prompt,
      options,
      startTurn: (p, o) => this.startTurn(p, o),
      subscribe: (l) => this.subscribe(l),
      interrupt: () => this.interrupt(),
      sessionId: () => this.sessionId,
    })
  }

  private emitGoal(goal: Goal | null, turnId?: string): void {
    this.goal = goal
    this.events.emit({ type: 'goal_updated', provider: 'claude', goal, ...(turnId ? { turnId } : {}) })
  }

  private async goalControl(text: string): Promise<string> {
    if (this.goalCommand) throw goalProtocolError('another Claude goal command is running')
    const command: GoalCommand = { done: deferred<string>() }
    this.goalCommand = command
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await this.ensureQuery(undefined)
      this.input!.push(toSdkMessage(text, randomUUID()))
      this.materialized = true
      return await Promise.race([
        command.done.promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // Discard the query so a late command result cannot consume a subsequent turn.
            void this.stopQuery()
            reject(goalProtocolError('Claude goal command timed out'))
          }, 10_000)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
      if (this.goalCommand === command) this.goalCommand = null
    }
  }

  async setGoal(objective: string): Promise<Goal> {
    if (this.closed || this.turn || this.goalCommand) throw goalProtocolError('Claude is busy')
    await this.ensureQuery(undefined)
    const turnId = randomUUID()
    const messageId = randomUUID()
    const ack = deferred<void>()
    this.goalAck = ack
    this.turn = { id: turnId, done: deferred<void>(), interrupted: false, schemaKey: this.querySchemaKey, lastMessageId: messageId }
    this.streamedText = false
    const goal: Goal = { objective, status: 'active', updatedAt: nowIso() }
    this.events.emit({ type: 'turn_started', provider: 'claude', turnId })
    this.input!.push(toSdkMessage(`/goal ${objective}`, messageId))
    this.materialized = true
    try {
      await ack.promise
      this.emitGoal(goal, turnId)
      return goal
    } finally {
      if (this.goalAck === ack) this.goalAck = null
    }
  }

  async getGoal(): Promise<Goal | null> {
    if (this.turn) return this.goal
    if (!this.materialized && !this.q) return this.goal
    const text = await this.goalControl('/goal')
    const parsed = parseGoalStatus(text)
    if (!parsed) {
      if (this.goal?.status !== 'complete' && this.goal?.status !== 'paused') this.goal = null
      return this.goal
    }
    this.goal = { objective: parsed.objective, status: 'active', ...(parsed.rounds !== undefined ? { rounds: parsed.rounds } : {}), updatedAt: this.goal?.updatedAt ?? nowIso() }
    return this.goal
  }

  async clearGoal(): Promise<void> {
    if (this.clearingGoal) return this.clearingGoal
    const clear = (async () => {
      if (this.turn) await this.interrupt()
      if (this.materialized || this.q) {
        const text = await this.goalControl('/goal clear')
        if (text !== 'No goal set' && !text.startsWith('Goal cleared: ')) throw goalProtocolError(`Unrecognized Claude goal clear reply: ${text}`)
      }
      this.emitGoal(null)
    })()
    this.clearingGoal = clear
    try {
      await clear
    } finally {
      if (this.clearingGoal === clear) this.clearingGoal = null
    }
  }

  private async finishGoalTurn(turn: Turn, event: Extract<AgentEvent, { type: 'turn_completed' | 'turn_failed' }>): Promise<void> {
    try {
      const parsed = parseGoalStatus(await this.goalControl('/goal'))
      if (this.turn !== turn || turn.interrupted) return
      if (parsed && this.goal) {
        const reply = await this.goalControl('/goal clear')
        if (reply !== 'No goal set' && !reply.startsWith('Goal cleared: ')) throw goalProtocolError(`Unrecognized Claude goal clear reply: ${reply}`)
        if (this.turn !== turn || turn.interrupted) return
        this.emitGoal({ ...this.goal, objective: parsed.objective, status: 'paused', reason: event.type === 'turn_failed' ? event.error : 'Claude stopped before the goal was met', ...(parsed.rounds !== undefined ? { rounds: parsed.rounds } : {}), updatedAt: nowIso() }, turn.id)
      } else if (event.type === 'turn_completed' && this.goal) {
        this.emitGoal({ ...this.goal, status: 'complete', updatedAt: nowIso() }, turn.id)
      }
      this.endTurn(event)
    } catch (error) {
      if (this.turn !== turn) return
      if (turn.interrupted) {
        this.endTurn({ type: 'turn_canceled', provider: 'claude', turnId: turn.id, reason: 'interrupted' })
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      if (this.goal) this.emitGoal({ ...this.goal, reason: `Goal state not confirmed: ${message}`, updatedAt: nowIso() }, turn.id)
      this.timeline({ type: 'notice', level: 'warning', message: `Could not confirm Claude goal state: ${message}` }, turn.id)
      this.endTurn(event)
    }
  }

  /** Steer: push a user message into the running turn ('next' by default: delivered at the next safe point). */
  async steer(prompt: PromptInput, options: { expectedTurnId: string }): Promise<{ accepted: boolean }> {
    if (!this.turn || this.turn.id !== options.expectedTurnId || !this.input) return { accepted: false }
    const messageId = randomUUID()
    // 'next' waits for the current step (tool calls finish); 'now' cuts it short. Either way Claude may
    // emit a result for the earlier message, then a new run whose result carries this uuid. Track it so the turn spans both.
    this.turn.lastMessageId = messageId
    this.timeline({ type: 'user_message', text: promptText(prompt), messageId }, this.turn.id)
    this.input.push({ ...toSdkMessage(prompt, messageId), priority: this.runtime.steerPriority ?? 'next' })
    return { accepted: true }
  }

  async interrupt(): Promise<void> {
    const turn = this.turn
    if (!turn) return
    turn.interrupted = true
    for (const id of [...this.permissions.keys()]) await this.respondToPermission(id, { behavior: 'deny', message: 'interrupted' }).catch(() => undefined)
    await this.q?.interrupt().catch(() => undefined)
    await Promise.race([turn.done.promise, new Promise((r) => setTimeout(r, INTERRUPT_GRACE_MS))])
    if (this.turn !== turn) return
    // The CLI ignored the interrupt and is still working. Reporting the turn over while it runs on would put host and
    // CLI out of step (the next prompt lands mid-turn). End the turn first (so the closing stream can't fail it), then
    // stop the process; the next turn starts a fresh one that resumes the same session.
    this.endTurn({ type: 'turn_canceled', provider: 'claude', turnId: turn.id, reason: 'interrupted' })
    await this.stopQuery()
  }

  private endTurn(event: Extract<AgentEvent, { type: 'turn_completed' | 'turn_failed' | 'turn_canceled' }>): void {
    const turn = this.turn
    if (!turn || turn.id !== event.turnId) return
    this.turn = null
    for (const [id, entry] of this.permissions) {
      this.permissions.delete(id)
      entry.resolve({ behavior: 'deny', message: 'turn ended' })
      this.events.emit({ type: 'permission_resolved', provider: 'claude', requestId: id, response: { behavior: 'deny' } })
    }
    this.events.emit(event)
    turn.done.resolve()
  }

  private timeline(item: TimelineItem, turnId = this.turn?.id): void {
    this.events.emit({ type: 'timeline', provider: 'claude', item, turnId, timestamp: nowIso() })
  }

  // ------------------------------------------------------------ SDK messages

  private onMessage(message: SDKMessage): void {
    const m = message as any
    if (m.session_id && m.session_id !== this.sessionId && !m.parent_tool_use_id) {
      this.sessionId = m.session_id
      this.events.emit({ type: 'session_started', provider: 'claude', sessionId: this.sessionId })
    }
    if (m.fast_mode_state !== undefined && !m.parent_tool_use_id) this.observeFastState(m.fast_mode_state, m.fast_mode_disabled_reason)
    if (this.goalCommand) {
      if (m.type === 'assistant' && m.local_command_source) {
        this.goalCommand.reply = contentBlocks(m.message).filter((block: any) => block.type === 'text').map((block: any) => block.text).join('')
      } else if (m.type === 'result') {
        if (m.subtype !== 'success' || m.is_error) this.goalCommand.done.reject(goalProtocolError(`Claude goal command failed: ${m.subtype}`))
        else this.goalCommand.done.resolve(typeof m.result === 'string' ? m.result : this.goalCommand.reply ?? '')
      }
      return
    }
    if (m.type === 'assistant' && m.local_command_source && this.goalAck) {
      const text = contentBlocks(m.message).filter((block: any) => block.type === 'text').map((block: any) => block.text).join('')
      if (text.startsWith('Goal set: ')) this.goalAck.resolve()
      else this.goalAck.reject(goalProtocolError(`Unrecognized Claude goal set reply: ${text}`))
      return
    }
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          if (m.model) this.model = this.model ?? m.model
        } else if (m.subtype === 'compact_boundary') this.timeline({ type: 'compaction', status: 'completed' })
        return
      case 'stream_event': {
        if (m.parent_tool_use_id) return
        const event = m.event
        if (event?.type === 'message_start') {
          this.streamedText = false
          this.drafts.clear()
        }
        // Tool drafts update about once a second while their arguments stream.
        if (event?.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
          const draft = { id: event.content_block.id, name: event.content_block.name, json: '', sent: Date.now() }
          this.drafts.set(event.index, draft)
          this.timeline(toolDraft(draft.id, draft.name, ''))
          return
        }
        if (event?.type === 'content_block_stop') return void this.drafts.delete(event.index)
        if (event?.type !== 'content_block_delta') return
        if (event.delta?.type === 'input_json_delta') {
          const draft = this.drafts.get(event.index)
          if (!draft) return
          draft.json += event.delta.partial_json ?? ''
          if (Date.now() - draft.sent < DRAFT_EVERY_MS) return
          draft.sent = Date.now()
          this.timeline(toolDraft(draft.id, draft.name, draft.json))
          return
        }
        if (event.delta?.type === 'text_delta') {
          this.streamedText = true
          this.timeline({ type: 'assistant_message', text: event.delta.text, messageId: event.message_id })
        } else if (event.delta?.type === 'thinking_delta') {
          this.timeline({ type: 'reasoning', text: event.delta.thinking })
        }
        return
      }
      case 'assistant': {
        this.countCall(m)
        if (m.parent_tool_use_id) return
        for (const block of contentBlocks(m.message)) {
          if (block.type === 'text' && !this.streamedText && block.text) this.timeline({ type: 'assistant_message', text: block.text, messageId: m.uuid })
          if (block.type === 'tool_use') {
            const item = toolStarted(block)
            this.tools.set(block.id, { item, input: block.input })
            this.timeline(item)
            if (item.detail.type === 'todo') this.timeline({ type: 'todo', items: item.detail.items })
          }
        }
        this.streamedText = false
        // Context size after every model call (the result only comes at the end of the turn): lets a long turn be
        // watched while it runs (Vanta's mid-turn lobotomy, the context ring).
        const u = (m.message as any)?.usage
        if (u && this.turn) {
          const used = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0)
          if (used) this.events.emit({ type: 'usage', provider: 'claude', usage: { contextWindowUsedTokens: used }, turnId: this.turn.id })
        }
        return
      }
      case 'user': {
        if (m.parent_tool_use_id) return
        for (const block of contentBlocks(m.message)) {
          if (block.type !== 'tool_result') continue
          const started = this.tools.get(block.tool_use_id)
          this.timeline(toolFinished(started?.item, block, started?.input))
        }
        return
      }
      case 'result': {
        const turn = this.turn
        if (!turn) return
        // A changed or unsupported local command must not leave setGoal waiting forever.
        this.goalAck?.reject(goalProtocolError('Claude returned a result without acknowledging the goal'))
        const covered: string[] = m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : [])
        // A result for an earlier message of a steered turn is intermediate; keep the turn open.
        if (!turn.interrupted && covered.length && !covered.includes(turn.lastMessageId)) return
        if (m.subtype === 'success' && m.structured_output !== undefined) {
          this.timeline({ type: 'assistant_message', text: safeJson(m.structured_output), messageId: `${turn.id}:structured` })
        }
        const usage = { ...usageFromResult(m), ...windowFromModelUsage(m.modelUsage, this.model) }
        this.events.emit({ type: 'usage', provider: 'claude', usage, turnId: turn.id })
        // Exact fill level after this turn (cheap: 'summary' reuses the last response's usage).
        void this.contextWindow().then(
          (w) => w.maxTokens && this.events.emit({ type: 'usage', provider: 'claude', usage: { contextWindowUsedTokens: w.usedTokens ?? undefined, contextWindowMaxTokens: w.maxTokens }, turnId: turn.id }),
          () => undefined,
        )
        if (turn.interrupted) this.endTurn({ type: 'turn_canceled', provider: 'claude', turnId: turn.id, reason: 'interrupted' })
        else {
          const event: Extract<AgentEvent, { type: 'turn_completed' | 'turn_failed' }> = m.subtype === 'success' && !m.is_error
            ? { type: 'turn_completed', provider: 'claude', turnId: turn.id, usage }
            : { type: 'turn_failed', provider: 'claude', turnId: turn.id, error: (m.errors ?? []).join('; ') || m.result || m.subtype }
          if (this.goal?.status === 'active') void this.finishGoalTurn(turn, event)
          else this.endTurn(event)
        }
        return
      }
    }
  }

  // ------------------------------------------------------------ permissions

  private canUseTool(toolName: string, input: Record<string, unknown>, ctx: { signal: AbortSignal; toolUseID?: string; decisionReason?: string; blockedPath?: string }): Promise<PermissionResult> {
    const id = ctx.toolUseID ?? randomUUID()
    const request: PermissionRequest =
      toolName === 'AskUserQuestion'
        ? {
            id,
            provider: 'claude',
            kind: 'question',
            name: toolName,
            input,
            questions: ((input.questions as any[]) ?? []).map((q, index) => ({
              id: q.question ?? String(index),
              header: q.header,
              question: q.question,
              options: q.options,
              multiSelect: q.multiSelect,
              allowOther: true,
            })),
          }
        : {
            id,
            provider: 'claude',
            kind: toolName === 'ExitPlanMode' ? 'plan' : 'tool',
            name: toolName,
            title: toolName,
            description: ctx.decisionReason ?? ctx.blockedPath,
            input,
            detail: deriveToolDetail(toolName, input),
            actions: [
              { id: 'once', label: 'Allow once', behavior: 'allow' },
              { id: 'always', label: 'Always allow', behavior: 'allow' },
              { id: 'deny', label: 'Deny', behavior: 'deny' },
            ],
          }
    return new Promise<PermissionResult>((resolve) => {
      this.permissions.set(id, { request, resolve, input })
      ctx.signal.addEventListener('abort', () => {
        if (!this.permissions.delete(id)) return
        resolve({ behavior: 'deny', message: 'aborted' })
        this.events.emit({ type: 'permission_resolved', provider: 'claude', requestId: id, response: { behavior: 'deny' } })
      })
      this.events.emit({ type: 'permission_requested', provider: 'claude', request, turnId: this.turn?.id })
    })
  }

  getPendingPermissions(): PermissionRequest[] {
    return [...this.permissions.values()].map((entry) => entry.request)
  }

  async respondToPermission(requestId: string, response: PermissionResponse): Promise<void> {
    const entry = this.permissions.get(requestId)
    if (!entry) throw new Error(`no pending claude permission ${requestId}`)
    this.permissions.delete(requestId)
    if (response.behavior === 'deny') {
      entry.resolve({ behavior: 'deny', message: response.message ?? 'User denied this action', interrupt: response.interrupt })
    } else if (entry.request.kind === 'question') {
      const answers: Record<string, string> = {}
      for (const [key, value] of Object.entries(response.answers ?? {})) answers[key] = Array.isArray(value) ? value.join(', ') : value
      entry.resolve({ behavior: 'allow', updatedInput: { ...entry.input, answers } })
    } else {
      entry.resolve({
        behavior: 'allow',
        updatedInput: (response.updatedInput as Record<string, unknown>) ?? entry.input,
        ...(response.actionId === 'always'
          ? { updatedPermissions: [{ type: 'addRules', rules: [{ toolName: entry.request.name }], behavior: 'allow', destination: 'session' }] }
          : {}),
      })
    }
    this.events.emit({ type: 'permission_resolved', provider: 'claude', requestId, response })
  }

  // ------------------------------------------------------------ settings

  async getRuntimeInfo(): Promise<RuntimeInfo> {
    return { provider: 'claude', sessionId: this.sessionId, model: this.model, modeId: this.modeId, thinkingOptionId: this.effort, fast: this.fast }
  }
  async getModes(): Promise<AgentMode[]> {
    return CLAUDE_MODES
  }
  async setMode(modeId: string): Promise<void> {
    if (!CLAUDE_MODES.some((mode) => mode.id === modeId)) throw new Error(`unknown claude mode ${modeId}`)
    this.modeId = modeId
    await this.q?.setPermissionMode(modeId as Options['permissionMode'] & string)
    this.events.emit({ type: 'mode_changed', provider: 'claude', modeId })
  }
  async setModel(model: string | null): Promise<void> {
    this.model = model
    await this.q?.setModel(model ?? undefined)
    this.events.emit({ type: 'model_changed', provider: 'claude', model })
  }
  async setThinking(effort: string | null): Promise<void> {
    this.effort = effort
    await this.q?.applyFlagSettings({ effortLevel: effort as any })
    this.events.emit({ type: 'thinking_changed', provider: 'claude', thinkingOptionId: effort })
  }
  private lastFastState: string | null = null
  /** Claude reports what it is actually serving: 'on' | 'off' | 'cooldown' (+ why it can't). */
  private observeFastState(state: string, reason?: unknown): void {
    if (state === this.lastFastState) return
    this.lastFastState = state
    if (this.fast && state !== 'on') {
      const why = reason ? `: ${typeof reason === 'string' ? reason : safeJson(reason)}` : ''
      this.timeline({ type: 'notice', level: 'warning', message: state === 'cooldown' ? `Fast mode cooling down after a rate limit; using standard speed${why}` : `Fast mode is not active${why}` })
    }
  }

  async setFast(enabled: boolean): Promise<void> {
    this.fast = enabled
    await this.q?.applyFlagSettings({ fastMode: enabled })
    this.events.emit({ type: 'fast_changed', provider: 'claude', enabled })
  }
  async listCommands(): Promise<SlashCommand[]> {
    await this.ensureQuery(undefined)
    const commands = await this.q!.supportedCommands()
    return commands.map((command) => ({ name: command.name, description: command.description, argumentHint: command.argumentHint }))
  }

  describePersistence(): PersistenceHandle {
    return { provider: 'claude', sessionId: this.sessionId, cwd: this.config.cwd, metadata: { modeId: this.modeId, model: this.model, effort: this.effort, fast: this.fast } }
  }

  async *history(): AsyncIterable<TimelineItem> {
    if (!this.materialized) return
    const messages = await getSessionMessages(this.sessionId, { dir: this.config.cwd })
    // The SDK history includes local slash-command envelopes, which are not user prompts.
    const visible = messages.filter((entry: any) => !(entry.type === 'user' && typeof entry.message?.content === 'string' && entry.message.content.startsWith('<command-name>/goal</command-name>')))
    yield* replayMessages(visible as any)
  }

  async rewind(input: { messageId: string; scope: 'conversation' | 'files' | 'both' }): Promise<void> {
    await this.interrupt()
    if (input.scope !== 'conversation') {
      await this.ensureQuery(undefined)
      const result: any = await this.q!.rewindFiles(input.messageId)
      if (result && result.canRewind === false) throw new Error(`claude cannot rewind files: ${result.error ?? 'no checkpoint'}`)
    }
    if (input.scope === 'files') return
    const messages = await getSessionMessages(this.sessionId, { dir: this.config.cwd })
    const index = messages.findIndex((message) => message.uuid === input.messageId)
    if (index < 0) throw new Error(`claude message ${input.messageId} not found in transcript`)
    await this.stopQuery()
    if (index === 0) {
      this.sessionId = randomUUID()
      this.materialized = false
    } else {
      const forked = await forkSession(this.sessionId, { dir: this.config.cwd, upToMessageId: messages[index - 1].uuid })
      this.sessionId = forked.sessionId
      this.materialized = true
    }
    this.events.emit({ type: 'session_started', provider: 'claude', sessionId: this.sessionId })
  }

  async fork(input: { beforeMessageId?: string }): Promise<PersistenceHandle> {
    if (!this.materialized) throw new Error('claude session has no messages to fork yet')
    let upToMessageId: string | undefined
    if (input.beforeMessageId) {
      const messages = await getSessionMessages(this.sessionId, { dir: this.config.cwd })
      const index = messages.findIndex((message) => message.uuid === input.beforeMessageId)
      if (index < 0) throw new Error(`claude message ${input.beforeMessageId} not found in transcript`)
      if (index === 0) throw new Error('nothing before the first message to fork; open a new session instead')
      upToMessageId = messages[index - 1].uuid
    }
    const forked = await forkSession(this.sessionId, { dir: this.config.cwd, ...(upToMessageId ? { upToMessageId } : {}) })
    const handle = { ...this.describePersistence(), sessionId: forked.sessionId }
    const branch = new ClaudeSession(this.config, this.runtime, { sessionId: forked.sessionId })
    try {
      if (await branch.getGoal()) await branch.clearGoal()
    } finally {
      await branch.close()
    }
    return handle
  }

  /** Claude compacts through its built-in `/compact [instructions]` command. */
  async compact(input: { instructions?: string }): Promise<void> {
    const result = await this.run(`/compact${input.instructions ? ` ${input.instructions}` : ''}`)
    if (result.status !== 'completed') throw new Error(`claude compact ${result.status}: ${result.error ?? ''}`)
  }

  /** Claude's own accounting (same numbers as `/context`), so 1M-context variants report 1M. */
  /** Sum this turn's real usage per model call, subagents included, and report it (exact, live; the result only comes at the end). */
  private countCall(m: any): void {
    const u = m.message?.usage
    const id = m.message?.id
    if (!u || !id || !this.turn) return
    const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
    const prev = this.turnCalls.get(id)
    // Parts of one response may carry a growing output count: keep the largest.
    this.turnCalls.set(id, { input: Math.max(input, prev?.input ?? 0), output: Math.max(u.output_tokens ?? 0, prev?.output ?? 0) })
    let turnInputTokens = 0
    let turnOutputTokens = 0
    for (const c of this.turnCalls.values()) {
      turnInputTokens += c.input
      turnOutputTokens += c.output
    }
    this.events.emit({ type: 'usage', provider: 'claude', usage: { turnInputTokens, turnOutputTokens }, turnId: this.turn.id })
  }

  async contextWindow(): Promise<ContextWindow> {
    // Read from the query that is running (a structured-output turn has its own); only start one when there is none.
    if (!this.q) await this.ensureQuery(undefined)
    const usage: any = await this.q!.getContextUsage({ detail: 'summary' })
    if (this.model && usage?.maxTokens) knownWindows.set(this.model, usage.maxTokens)
    return { usedTokens: usage?.totalTokens ?? null, maxTokens: usage?.maxTokens ?? null }
  }

  async close(): Promise<void> {
    if (this.closed) return
    await this.interrupt().catch(() => undefined)
    this.closed = true
    await this.stopQuery()
    this.events.clear()
  }
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

function promptText(prompt: PromptInput): string {
  return typeof prompt === 'string' ? prompt : prompt.map((b) => (b.type === 'text' ? b.text : '[image]')).join('\n')
}

function toSdkMessage(prompt: PromptInput, uuid: string): SDKUserMessage {
  const content =
    typeof prompt === 'string'
      ? prompt
      : prompt.flatMap((block): any[] =>
          block.type === 'text'
            ? [{ type: 'text' as const, text: block.text }]
            : block.type === 'image'
              ? [{ type: 'image' as const, source: { type: 'base64' as const, media_type: block.mimeType as any, data: block.data } }]
              : [],
        )
  return { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid: uuid as any }
}

/** Result messages carry `modelUsage[model].contextWindow`. Prefer the session's model, else the largest entry. */
function windowFromModelUsage(modelUsage: Record<string, any> | undefined, model: string | null): { contextWindowMaxTokens?: number } {
  const entries = Object.entries(modelUsage ?? {}).filter(([, u]) => typeof u?.contextWindow === 'number')
  if (!entries.length) return {}
  const own = model ? entries.find(([id]) => id === model || id.includes(model)) : undefined
  const pick = own ?? entries.sort((a, b) => (b[1].outputTokens ?? 0) - (a[1].outputTokens ?? 0))[0]
  return { contextWindowMaxTokens: pick[1].contextWindow }
}

/** Learned per model from live sessions so the catalog can show it (Claude's model list has no window field). */
const knownWindows = new Map<string, number>()
export function knownContextWindow(model: string): number | undefined {
  return knownWindows.get(model)
}

function parseGoalStatus(text: string): { objective: string; rounds?: number } | null {
  if (text === 'No goal set. Usage: `/goal <condition>`' || text === 'No goal set') return null
  const match = /^Goal active: ([\s\S]+) \((not yet evaluated|[0-9]+ turns?)\)(?:\nLast check: [\s\S]*)?$/.exec(text)
  if (!match) throw goalProtocolError(`Unrecognized Claude goal status reply: ${text}`)
  return { objective: match[1], ...(match[2] === 'not yet evaluated' ? { rounds: 0 } : { rounds: Number.parseInt(match[2], 10) }) }
}
