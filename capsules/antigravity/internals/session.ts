import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import type {
  AgentEvent,
  AgentMode,
  Capabilities,
  PermissionRequest,
  PermissionResponse,
  PersistenceHandle,
  PromptInput,
  ProviderSession,
  RunResult,
  RuntimeInfo,
  SessionConfig,
  TimelineItem,
  ToolDetail,
  ToolStatus,
  TurnOptions,
  Usage,
} from '../../shared/contract.ts'
import { NO_CAPABILITIES } from '../../shared/contract.ts'

export const ANTIGRAVITY_MODES: AgentMode[] = [
  { id: 'plan', label: 'Plan', description: 'Read-only planning mode (--mode plan).' },
  { id: 'accept-edits', label: 'Accept Edits', description: 'Auto-accept file edits (--mode accept-edits).' },
  { id: 'auto', label: 'Auto', description: 'Automatic execution mode (--mode auto).' },
  {
    id: 'full-access',
    label: 'Full Access',
    description: 'Auto-approve all tool permission requests (--dangerously-skip-permissions).',
    unattended: true,
  },
]

export const DEFAULT_ANTIGRAVITY_MODE = 'auto'

export const ANTIGRAVITY_CAPABILITIES: Capabilities = {
  ...NO_CAPABILITIES,
  streaming: true,
  persistence: true,
  modeSwitch: true,
  modelSwitch: true,
  thinkingSwitch: true,
  slashCommands: true,
  structuredOutput: true,
  complete: true,
  planUsage: true,
}

export interface AntigravitySessionOptions {
  binary: string
  args?: string[]
  env?: Record<string, string>
  session: SessionConfig
  sessionId?: string | null
  modeId?: string
  model?: string | null
  effort?: string | null
}

function promptToText(prompt: PromptInput): string {
  if (typeof prompt === 'string') return prompt
  return prompt
    .map((block) => {
      if (block.type === 'text') return block.text
      if (block.type === 'skill') return `/${block.name}`
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function modeToArgs(modeId: string): string[] {
  if (modeId === 'full-access') return ['--dangerously-skip-permissions']
  if (modeId === 'plan' || modeId === 'accept-edits' || modeId === 'auto') {
    return ['--mode', modeId]
  }
  return ['--mode', DEFAULT_ANTIGRAVITY_MODE]
}

// agy stream-json (checked against agy 1.6.0):
//   {"event":"init","conversation_id":…}
//   {"event":"step_update","step_update":{"step_index":n,"state":"ACTIVE"|"DONE","step_type":"agent_response"|"tool"|"user_input",
//     "text_delta"?, "tool_name"?, "tool_info"?:{"parameters","output"}, "usage"?}}
//   {"event":"result","result":{"status":"SUCCESS"|"ERROR","response","error"?,"usage"}}
type Obj = Record<string, unknown>
const num = (v: unknown) => (typeof v === 'number' ? v : undefined)
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

function toUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Obj
  const inputTokens = num(u.input_tokens)
  const outputTokens = num(u.output_tokens)
  if (inputTokens === undefined && outputTokens === undefined) return undefined
  return { inputTokens, outputTokens, cachedInputTokens: num(u.cache_read_tokens) }
}

function toolDetail(name: string, info: Obj): ToolDetail {
  const params = (info.parameters && typeof info.parameters === 'object' ? info.parameters : {}) as Obj
  const output = str(info.output)
  if (name === 'run_command') return { type: 'shell', command: str(params.CommandLine) ?? '', cwd: str(params.Cwd), output }
  if (name === 'read_file' || name === 'view_file') return { type: 'read', filePath: str(params.Path) ?? str(params.AbsolutePath) ?? '', content: output }
  return { type: 'unknown', input: params, output }
}

function toolStatus(state: string): ToolStatus {
  if (state === 'DONE') return 'completed'
  if (state === 'ERROR' || state === 'FAILED') return 'failed'
  if (state === 'CANCELED' || state === 'CANCELLED') return 'canceled'
  return 'running'
}

export class AntigravitySession implements ProviderSession {
  readonly provider = 'antigravity' as const
  readonly capabilities = ANTIGRAVITY_CAPABILITIES
  private readonly binary: string
  private readonly baseArgs: string[]
  private readonly baseEnv: Record<string, string>
  private readonly sessionConfig: SessionConfig
  private readonly listeners = new Set<(event: AgentEvent) => void>()
  private conversationId: string | null
  private modeId: string
  private model: string | null
  private effort: string | null
  private activeChild: ChildProcessByStdio<null, Readable, Readable> | null = null
  private activeTurnPromise: Promise<RunResult> | null = null
  private canceled = false
  private closed = false

  constructor(options: AntigravitySessionOptions) {
    this.binary = options.binary
    this.baseArgs = options.args ?? []
    this.baseEnv = { ...options.env, ...options.session.env }
    this.sessionConfig = options.session
    this.conversationId = options.sessionId ?? null
    this.modeId = options.modeId ?? options.session.modeId ?? DEFAULT_ANTIGRAVITY_MODE
    this.model = options.model ?? options.session.model ?? null
    this.effort = options.effort ?? options.session.thinkingOptionId ?? null
  }

  get id(): string | null {
    return this.conversationId
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      listener(event)
    }
  }

  private emitTimeline(item: TimelineItem, turnId?: string): void {
    this.emit({
      type: 'timeline',
      provider: this.provider,
      item,
      turnId,
      timestamp: new Date().toISOString(),
    })
  }

  async startTurn(prompt: PromptInput, options: TurnOptions = {}): Promise<{ turnId: string }> {
    const turnId = options.clientMessageId ?? randomUUID()
    const runPromise = this.executeTurn(turnId, prompt, options)
    this.activeTurnPromise = runPromise
    void runPromise.finally(() => {
      if (this.activeTurnPromise === runPromise) this.activeTurnPromise = null
    })
    return { turnId }
  }

  async run(prompt: PromptInput, options: TurnOptions = {}): Promise<RunResult> {
    const turnId = options.clientMessageId ?? randomUUID()
    const runPromise = this.executeTurn(turnId, prompt, options)
    this.activeTurnPromise = runPromise
    try {
      return await runPromise
    } finally {
      if (this.activeTurnPromise === runPromise) this.activeTurnPromise = null
    }
  }

  private async executeTurn(turnId: string, prompt: PromptInput, options: TurnOptions = {}): Promise<RunResult> {
    if (this.closed) throw new Error('Antigravity session is closed')
    if (this.activeChild) throw new Error('Antigravity session already has an active turn')

    const text = promptToText(prompt)
    const args = [...this.baseArgs, '--output-format', 'stream-json', ...modeToArgs(this.modeId)]
    if (this.conversationId) args.push('--conversation', this.conversationId)
    if (this.model) args.push('--model', this.model)
    if (this.effort) args.push('--effort', this.effort)
    if (options.outputSchema) args.push('--json-schema', JSON.stringify(options.outputSchema))
    // `--print` takes the prompt as its value: a bare `--print` swallows the next flag as the prompt.
    args.push(`--print=${text}`)

    this.canceled = false

    const timeline: TimelineItem[] = []
    let finalText = ''
    let usage: Usage | undefined
    let errorMessage: string | undefined

    const recordTimeline = (item: TimelineItem) => {
      timeline.push(item)
      this.emitTimeline(item, turnId)
    }

    this.emit({ type: 'turn_started', provider: this.provider, turnId })
    recordTimeline({ type: 'user_message', text, clientMessageId: options.clientMessageId })

    await new Promise<void>((resolve) => {
      const child = spawn(this.binary, args, {
        cwd: this.sessionConfig.cwd,
        env: { ...process.env, ...this.baseEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      this.activeChild = child

      const onAbort = () => {
        this.canceled = true
        child.kill('SIGTERM')
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      const stderrChunks: string[] = []
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => stderrChunks.push(chunk))

      const rl = createInterface({ input: child.stdout })
      const messages = new Map<number, string>()
      let turnIn = 0
      let turnOut = 0
      rl.on('line', (line) => {
        let obj: Obj
        try {
          obj = JSON.parse(line) as Obj
        } catch {
          return // not an event (agy only prints NDJSON on stdout in this mode)
        }
        if (!obj || typeof obj !== 'object') return
        const body = (obj[str(obj.event) ?? ''] ?? {}) as Obj
        const cid = str(obj.conversation_id) || str(body.conversation_id)
        if (cid && cid !== this.conversationId) {
          this.conversationId = cid
          this.emit({ type: 'session_started', provider: this.provider, sessionId: cid })
        }

        if (obj.event === 'step_update') {
          const index = num(body.step_index) ?? -1
          const state = str(body.state) ?? ''
          const stepType = str(body.step_type)
          if (stepType === 'agent_response') {
            const delta = str(body.text_delta)
            if (delta) {
              messages.set(index, (messages.get(index) ?? '') + delta)
              this.emitTimeline({ type: 'assistant_message', text: delta, messageId: `${turnId}:${index}` }, turnId)
            }
            if (state === 'DONE' && messages.has(index)) timeline.push({ type: 'assistant_message', text: messages.get(index)!, messageId: `${turnId}:${index}` })
            finalText = [...messages.values()].join('\n').replace(/\n$/, '') // until `result` gives the authoritative text (kept if interrupted)
          } else if (stepType === 'tool') {
            const name = str(body.tool_name) ?? 'tool'
            const info = (body.tool_info ?? {}) as Obj
            const item: TimelineItem = { type: 'tool_call', callId: `${turnId}:${index}`, name, status: toolStatus(state), detail: toolDetail(name, info), error: str(info.error) }
            if (state === 'DONE' || item.status !== 'running') timeline.push(item)
            this.emitTimeline(item, turnId)
          }
          const stepUsage = toUsage(body.usage)
          if (stepUsage && state === 'DONE') {
            turnIn += (stepUsage.inputTokens ?? 0) + (stepUsage.cachedInputTokens ?? 0)
            turnOut += stepUsage.outputTokens ?? 0
            usage = { ...stepUsage, turnInputTokens: turnIn, turnOutputTokens: turnOut }
            this.emit({ type: 'usage', provider: this.provider, usage, turnId })
          }
          return
        }

        if (obj.event === 'result') {
          const response = str(body.response)
          if (response !== undefined) finalText = response.replace(/\n$/, '')
          if (str(body.status) === 'ERROR') {
            errorMessage = str(body.error) || 'Antigravity CLI error'
            recordTimeline({ type: 'error', message: errorMessage })
          }
          const total = toUsage(body.usage)
          if (total) usage = { ...total, turnInputTokens: turnIn || undefined, turnOutputTokens: turnOut || undefined }
        }
      })

      child.on('error', (err) => {
        options.signal?.removeEventListener('abort', onAbort)
        errorMessage = err.message
        resolve()
      })

      child.on('close', (code) => {
        options.signal?.removeEventListener('abort', onAbort)
        rl.close()
        if (code !== 0 && !this.canceled && !errorMessage) {
          const stderr = stderrChunks.join('').trim()
          errorMessage = stderr || `agy exited with code ${code}`
        }
        resolve()
      })
    })

    this.activeChild = null

    if (this.canceled) {
      this.emit({ type: 'turn_canceled', provider: this.provider, turnId, reason: 'interrupted' })
      return { sessionId: this.conversationId, turnId, status: 'canceled', finalText, usage, timeline }
    }

    if (errorMessage) {
      this.emit({ type: 'turn_failed', provider: this.provider, turnId, error: errorMessage })
      return { sessionId: this.conversationId, turnId, status: 'failed', finalText, error: errorMessage, usage, timeline }
    }

    this.emit({ type: 'turn_completed', provider: this.provider, turnId, usage })
    return { sessionId: this.conversationId, turnId, status: 'completed', finalText, usage, timeline }
  }

  async interrupt(): Promise<void> {
    if (!this.activeChild) return
    this.canceled = true
    this.activeChild.kill('SIGTERM')
    await this.activeTurnPromise?.catch(() => undefined)
  }

  getPendingPermissions(): PermissionRequest[] {
    return []
  }

  async respondToPermission(_requestId: string, _response: PermissionResponse): Promise<void> {
    // Antigravity CLI print mode does not emit interactive permission requests.
  }

  async getRuntimeInfo(): Promise<RuntimeInfo> {
    return {
      provider: this.provider,
      sessionId: this.conversationId,
      model: this.model,
      modeId: this.modeId,
      thinkingOptionId: this.effort,
      fast: false,
    }
  }

  async getModes(): Promise<AgentMode[]> {
    return ANTIGRAVITY_MODES
  }

  async setMode(modeId: string): Promise<void> {
    this.modeId = modeId
    this.emit({ type: 'mode_changed', provider: this.provider, modeId })
  }

  async setModel(model: string | null): Promise<void> {
    this.model = model
    this.emit({ type: 'model_changed', provider: this.provider, model })
  }

  async setThinking(thinkingOptionId: string | null): Promise<void> {
    this.effort = thinkingOptionId
  }

  describePersistence(): PersistenceHandle | null {
    if (!this.conversationId) return null
    return {
      provider: this.provider,
      sessionId: this.conversationId,
      cwd: this.sessionConfig.cwd,
      metadata: {
        modeId: this.modeId,
        model: this.model ?? undefined,
        effort: this.effort ?? undefined,
      },
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await this.interrupt()
    this.listeners.clear()
  }
}
