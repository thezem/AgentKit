/**
 * Codex capsule: drives the locally signed-in `codex` CLI through `codex app-server`
 * (JSON-RPC over stdio). No API key; uses whatever `codex login` stored.
 *
 *   import { createCodexClient } from './capsules/codex/index.ts'
 *   const codex = createCodexClient()
 *   const session = await codex.createSession({ cwd: process.cwd() })
 *   const result = await session.run('hello')
 */
import type {
  NativeSkill,
  CompleteOptions,
  CompleteResult,
  PlanUsage,
  AgentModel,
  PersistenceHandle,
  ProviderCatalog,
  ProviderClient,
  ProviderSession,
  SessionConfig,
  SessionSummary,
  TimelineItem,
} from '../shared/contract.ts'
import { completeViaSession, findBinary, runCapture } from '../shared/runtime.ts'
import { codexPlanUsage, mapCodexItem } from './internals/items.ts'
import { CodexRpc } from './internals/rpc.ts'
import { CODEX_CAPABILITIES, CODEX_MODES, CodexSession, DEFAULT_CODEX_MODE, knownContextWindow, threadParams } from './internals/session.ts'

export interface CodexCapsuleConfig {
  /** Path to the codex binary. Default: `codex` on PATH. */
  binary?: string
  /** Extra args before `app-server`, e.g. ['-c', 'model_reasoning_summary=detailed']. */
  args?: string[]
  /** Extra env for the app-server (e.g. CODEX_HOME). */
  env?: Record<string, string>
  /** Per-request timeout for JSON-RPC calls. Default 120s. */
  requestTimeoutMs?: number
}

export { CODEX_CAPABILITIES, CODEX_MODES }
export type { CodexSession }

function fastInfo(tiers: Array<{ id: string; name: string; description?: string }> | undefined) {
  const fast = tiers?.find((tier) => tier.name.toLowerCase() === 'fast' || tier.id === 'fast')
  return fast ? { supportsFastMode: true, fastModeDescription: fast.description } : { supportsFastMode: false }
}

export function createCodexClient(config: CodexCapsuleConfig = {}): ProviderClient {
  let binaryPromise: Promise<string | null> | null = null
  const binary = () => (binaryPromise ??= findBinary('codex', config.binary))
  const live = new Set<CodexRpc>()

  async function connect(cwd: string, env?: Record<string, string>): Promise<CodexRpc> {
    const bin = await binary()
    if (!bin) throw new Error('codex CLI not found on PATH (npm i -g @openai/codex, then `codex login`)')
    const rpc = new CodexRpc(bin, config.args ?? [], { cwd, env: { ...config.env, ...env } })
    live.add(rpc)
    void rpc.exited.then(() => live.delete(rpc))
    await rpc.request('initialize', {
      clientInfo: { name: 'agentkit', title: 'AgentKit', version: '0.2.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    rpc.notify('initialized', {})
    return rpc
  }

  async function withRpc<T>(cwd: string, fn: (rpc: CodexRpc) => Promise<T>): Promise<T> {
    const rpc = await connect(cwd)
    try {
      return await fn(rpc)
    } finally {
      await rpc.dispose()
    }
  }

  return {
    provider: 'codex',
    label: 'Codex',
    capabilities: CODEX_CAPABILITIES,

    async isAvailable() {
      const bin = await binary()
      if (!bin) return false
      const probe = await runCapture(bin, ['--version'])
      return probe.code === 0
    },

    async fetchCatalog(options = {}): Promise<ProviderCatalog> {
      return withRpc(options.cwd ?? process.cwd(), async (rpc) => {
        const response = await rpc.request('model/list', {})
        const models: AgentModel[] = (response.data ?? [])
          .filter((model: any) => !model.hidden)
          .map((model: any) => ({
            provider: 'codex',
            id: model.model ?? model.id,
            label: model.displayName ?? model.id,
            description: model.description,
            contextWindowMaxTokens: knownContextWindow(model.model ?? model.id),
            isDefault: model.isDefault,
            defaultThinkingOptionId: model.defaultReasoningEffort ?? undefined,
            ...fastInfo(model.serviceTiers),
            thinkingOptions: (model.supportedReasoningEfforts ?? []).map((option: any) => ({
              id: option.reasoningEffort,
              label: option.reasoningEffort,
              description: option.description,
              isDefault: option.reasoningEffort === model.defaultReasoningEffort,
            })),
          }))
        return { models, modes: CODEX_MODES, defaultModeId: DEFAULT_CODEX_MODE }
      })
    },

    async planUsage(): Promise<PlanUsage> {
      return withRpc(process.cwd(), async (rpc) => codexPlanUsage(await rpc.request('account/rateLimits/read', {})))
    },

    /** Ephemeral read-only thread on its own app-server; any escalation is denied. Codex can't switch its tools off, so it may still run read-only commands. */
    async complete(prompt: string, options: CompleteOptions = {}): Promise<CompleteResult> {
      return completeViaSession((session) => this.createSession(session), prompt, options, { modeId: 'read-only' })
    },

    async createSession(session: SessionConfig): Promise<ProviderSession> {
      const modeId = session.modeId ?? DEFAULT_CODEX_MODE
      const rpc = await connect(session.cwd, session.env)
      try {
        const started = await rpc.request('thread/start', threadParams(session, modeId))
        const created = new CodexSession(rpc, started.thread.id, session, {
          modeId,
          model: session.model ?? started.model ?? null,
          effort: session.thinkingOptionId ?? started.reasoningEffort ?? null,
          fast: session.fast,
        })
        created.sideChannel = () => connect(session.cwd, session.env)
        return created
      } catch (error) {
        await rpc.dispose()
        throw error
      }
    },

    async resumeSession(handle: PersistenceHandle, overrides: Partial<SessionConfig> = {}): Promise<ProviderSession> {
      const meta = (handle.metadata ?? {}) as { modeId?: string; model?: string; effort?: string; fast?: boolean }
      const session: SessionConfig = { cwd: handle.cwd, ...overrides }
      const modeId = overrides.modeId ?? meta.modeId ?? DEFAULT_CODEX_MODE
      const rpc = await connect(session.cwd, session.env)
      try {
        // Goal methods accept an unloaded thread. Pause before resume so Codex cannot start a hidden turn.
        if (CODEX_CAPABILITIES.goals) {
          const existing = await rpc.request('thread/goal/get', { threadId: handle.sessionId })
          if (existing.goal?.status === 'active') {
            await rpc.request('thread/goal/set', { threadId: handle.sessionId, origin: 'user', status: 'paused' })
          }
        }
        const resumed = await rpc.request('thread/resume', {
          threadId: handle.sessionId,
          excludeTurns: true,
          ...threadParams({ ...session, model: overrides.model ?? meta.model, thinkingOptionId: overrides.thinkingOptionId ?? meta.effort }, modeId),
        })
        const resumedSession = new CodexSession(rpc, resumed.thread.id, session, {
          modeId,
          model: overrides.model ?? resumed.model ?? meta.model ?? null,
          effort: overrides.thinkingOptionId ?? meta.effort ?? resumed.reasoningEffort ?? null,
          fast: overrides.fast ?? meta.fast,
        })
        resumedSession.sideChannel = () => connect(session.cwd, session.env)
        return resumedSession
      } catch (error) {
        await rpc.dispose()
        throw error
      }
    },

    async listSessions(options = {}): Promise<SessionSummary[]> {
      return withRpc(options.cwd ?? process.cwd(), async (rpc) => {
        const response = await rpc.request('thread/list', {
          limit: options.limit ?? 50,
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.query ? { searchTerm: options.query } : {}),
        })
        return (response.data ?? []).map((thread: any) => ({
          provider: 'codex',
          sessionId: thread.id,
          cwd: thread.cwd,
          title: thread.name ?? thread.preview ?? null,
          updatedAt: new Date((thread.updatedAt ?? thread.createdAt) * 1000),
        }))
      })
    },

    /** Codex's own view: nested, system and plugin skills included; `enabled: false` when turned off in config. */
    async listSkills(options: { cwd: string }): Promise<NativeSkill[]> {
      return withRpc(options.cwd, async (rpc) => {
        const response = await rpc.request('skills/list', { cwds: [options.cwd] })
        return (response.data ?? []).flatMap((entry: any) =>
          (entry.skills ?? []).map((skill: any) => ({
            name: skill.name,
            description: skill.description ?? skill.shortDescription ?? '',
            path: skill.path,
            scope: skill.scope === 'repo' ? 'project' : skill.scope === 'system' ? 'system' : skill.pluginId ? 'plugin' : 'user',
            enabled: skill.enabled !== false,
          })),
        )
      })
    },

    async readHistory(handle: PersistenceHandle): Promise<TimelineItem[]> {
      return withRpc(handle.cwd, async (rpc) => {
        const { thread } = await rpc.request('thread/read', { threadId: handle.sessionId, includeTurns: true })
        return (thread.turns ?? []).flatMap((turn: any) => (turn.items ?? []).map((item: any) => mapCodexItem(item)).filter(Boolean) as TimelineItem[])
      })
    },

    async archiveSession(handle: PersistenceHandle): Promise<void> {
      await withRpc(handle.cwd, (rpc) => rpc.request('thread/archive', { threadId: handle.sessionId }))
    },

    async shutdown() {
      await Promise.all([...live].map((rpc) => rpc.dispose()))
      live.clear()
    },
  }
}
