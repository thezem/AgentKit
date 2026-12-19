/**
 * Antigravity capsule: drives the locally signed-in `agy` CLI in print mode
 * (`--print --output-format stream-json`). No API key; uses whatever `agy login` stored.
 *
 *   import { createAntigravityClient } from './capsules/antigravity/index.ts'
 *   const antigravity = createAntigravityClient()
 *   const session = await antigravity.createSession({ cwd: process.cwd() })
 *   const result = await session.run('hello')
 */
import type {
  AgentModel,
  CompleteOptions,
  CompleteResult,
  PersistenceHandle,
  PlanUsage,
  UsageWindow,
  ProviderCatalog,
  ProviderClient,
  ProviderSession,
  SessionConfig,
} from '../shared/contract.ts'
import { completeViaSession, findBinary, runCapture } from '../shared/runtime.ts'
import { ANTIGRAVITY_CAPABILITIES, ANTIGRAVITY_MODES, AntigravitySession, DEFAULT_ANTIGRAVITY_MODE } from './internals/session.ts'

export interface AntigravityCapsuleConfig {
  /** Path to the `agy` binary. Default: `agy` on PATH. */
  binary?: string
  /** Extra args passed before `--print`. */
  args?: string[]
  /** Extra env passed to the `agy` subprocess. */
  env?: Record<string, string>
}

export { ANTIGRAVITY_CAPABILITIES, ANTIGRAVITY_MODES, DEFAULT_ANTIGRAVITY_MODE }
export type { AntigravitySession }

function parseModelsOutput(stdout: string): AgentModel[] {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('Available') && !line.startsWith('MODEL'))

  const models: AgentModel[] = []
  for (const line of lines) {
    const [first, ...rest] = line.split(/\s{2,}|\t+/)
    const id = first?.replace(/^\*\s*/, '').trim()
    if (!id) continue
    const label = rest[0]?.trim() || id
    models.push({
      provider: 'antigravity',
      id,
      label,
      isDefault: first.startsWith('*') || undefined,
      // agy lists one model per effort (gemini-helium-low/high/...), so the model id already picks the effort:
      // no separate effort options, or the UI shows the effort twice.
      thinkingOptions: [],
    })
  }
  return models
}

/** `agy usage` prints one tab-separated row per quota: `Gemini Models	Weekly Limit Remaining	81%	2026-12-25T21:22:15Z`. */
export function parseUsageOutput(stdout: string): UsageWindow[] {
  const windows: UsageWindow[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const [group, label, pct, resets] = line.split('\t').map((c) => c?.trim())
    const remaining = pct?.match(/^(\d+(?:\.\d+)?)%$/)
    if (!group || !label || !remaining) continue
    const windowMinutes = /week/i.test(label) ? 7 * 24 * 60 : /day|daily/i.test(label) ? 24 * 60 : /(\d+)\s*h/i.test(label) ? Number(/(\d+)\s*h/i.exec(label)![1]) * 60 : null
    windows.push({
      id: `${group}:${label}`.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
      label: `${group} · ${label.replace(/\s*remaining$/i, '')}`,
      usedPercent: 100 - Number(remaining[1]),
      resetsAt: resets && !Number.isNaN(Date.parse(resets)) ? resets : null,
      windowMinutes,
    })
  }
  return windows
}

export function createAntigravityClient(config: AntigravityCapsuleConfig = {}): ProviderClient {
  let binaryPromise: Promise<string | null> | null = null
  const binary = () => (binaryPromise ??= findBinary('agy', config.binary))
  const live = new Set<AntigravitySession>()

  async function requireBinary(): Promise<string> {
    const bin = await binary()
    if (!bin) throw new Error('agy CLI not found on PATH (install Antigravity CLI, then run `agy login`)')
    return bin
  }

  return {
    provider: 'antigravity',
    label: 'Antigravity',
    capabilities: ANTIGRAVITY_CAPABILITIES,

    async isAvailable() {
      const bin = await binary()
      if (!bin) return false
      const probe = await runCapture(bin, ['--help'])
      return probe.code === 0
    },

    async fetchCatalog(): Promise<ProviderCatalog> {
      const bin = await requireBinary()
      const result = await runCapture(bin, ['models'])
      const models = result.code === 0 ? parseModelsOutput(result.stdout) : []
      return {
        models,
        modes: ANTIGRAVITY_MODES,
        defaultModeId: DEFAULT_ANTIGRAVITY_MODE,
      }
    },

    async planUsage(): Promise<PlanUsage> {
      const bin = await requireBinary()
      const result = await runCapture(bin, ['usage'])
      const windows = result.code === 0 ? parseUsageOutput(result.stdout) : []
      return { provider: 'antigravity', plan: null, available: windows.length > 0, windows, raw: result.stdout }
    },

    async complete(prompt: string, options: CompleteOptions = {}): Promise<CompleteResult> {
      return completeViaSession((session) => this.createSession(session), prompt, options, { modeId: 'plan' })
    },

    async createSession(session: SessionConfig): Promise<ProviderSession> {
      const bin = await requireBinary()
      const created = new AntigravitySession({
        binary: bin,
        args: config.args,
        env: config.env,
        session,
        modeId: session.modeId ?? DEFAULT_ANTIGRAVITY_MODE,
        model: session.model ?? null,
        effort: session.thinkingOptionId ?? null,
      })
      live.add(created)
      return created
    },

    async resumeSession(handle: PersistenceHandle, overrides: Partial<SessionConfig> = {}): Promise<ProviderSession> {
      const bin = await requireBinary()
      const meta = (handle.metadata ?? {}) as { modeId?: string; model?: string; effort?: string }
      const session: SessionConfig = { cwd: handle.cwd, ...overrides }
      const resumed = new AntigravitySession({
        binary: bin,
        args: config.args,
        env: config.env,
        session,
        sessionId: handle.sessionId,
        modeId: overrides.modeId ?? meta.modeId ?? DEFAULT_ANTIGRAVITY_MODE,
        model: overrides.model ?? meta.model ?? null,
        effort: overrides.thinkingOptionId ?? meta.effort ?? null,
      })
      live.add(resumed)
      return resumed
    },

    async shutdown() {
      await Promise.all([...live].map((s) => s.close()))
      live.clear()
    },
  }
}
