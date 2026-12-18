import {
  getNimiShell,
  waitForNimiShell,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiScopeChangeReason,
  type NimiShellElement,
} from '@nimiplatform/app-shell'
import { isNimiStorageNotFoundError } from '@nimiplatform/sdk/app'
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts'
import { DEFAULT_CALENDAR_COLOR } from '@/config'
import { useCalendarStore } from '@/store/calendarStore'
import type { Calendar, CalendarEvent } from '@/types'
import type { AutoCategoryRule, Category } from '@/types/categories'
import {
  guardNimiRuntime,
  isBlockedNimiResult,
  isNimiRuntimeBuild,
  isZhLocale,
} from './env'
import { abortAllNimiPlannerStreams } from './planner'

export const CALINO_BACKUP_JSON_PATH = 'calino/v1/backup.json'
export const CALINO_BACKUP_ASSET_PATH = 'calino/v1/backup-payload.json'
/** Keep direct JSON writes comfortably under Runtime's 256 KiB single-doc limit. */
export const INLINE_JSON_LIMIT_BYTES = 200 * 1024

export type NimiSyncState = 'idle' | 'hydrating' | 'confirmed' | 'syncing' | 'error'

export interface CalinoBackupData {
  readonly calendars: Calendar[]
  readonly events: CalendarEvent[]
  readonly categories: Category[]
  readonly autoCategoryRules: AutoCategoryRule[]
}

export interface CalinoBackupSummary {
  readonly eventCount: number
  readonly calendarCount: number
  readonly categoryCount: number
}

export interface CalinoBackupPayload {
  readonly format: 'calino.nimi-backup/v1'
  readonly schemaVersion: 1
  readonly revision: number
  readonly updatedAt: string
  readonly clientId: string
  readonly summary: CalinoBackupSummary
  readonly data: CalinoBackupData
}

interface CalinoBackupPointer {
  readonly format: 'calino.nimi-backup-pointer/v1'
  readonly schemaVersion: 1
  readonly revision: number
  readonly updatedAt: string
  readonly clientId: string
  readonly summary: CalinoBackupSummary
  readonly assetPath: string
  readonly assetSha256: string
  readonly sizeBytes: number
}

export interface NimiSyncSnapshot {
  readonly nimiMode: boolean
  readonly connected: boolean
  readonly syncState: NimiSyncState
  readonly accountLabel: string | null
  readonly viewKey: string | null
  readonly revision: number
  readonly lastConfirmedAt: string | null
  readonly remoteSummary: CalinoBackupSummary | null
  readonly lastError: string | null
}

export interface NimiScopeChangeDetail {
  readonly scope: NimiAppScope | null
  readonly viewKey?: string | null
  readonly retained?: boolean
  readonly reason?: NimiScopeChangeReason
}

type RuntimeStorage = NimiAppScope['client']['storage']
type SnapshotListener = (snapshot: NimiSyncSnapshot) => void

const DEFAULT_LOCAL_CALENDAR: Calendar = {
  id: 'default',
  name: 'Offline calendar',
  color: DEFAULT_CALENDAR_COLOR,
  isVisible: true,
  isDefault: true,
  showTasksInViews: true,
}

function randomClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `calino-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
}

export async function computePrefixedSha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer)
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
  return `sha256:${hex}`
}

async function readAssetText(
  assets: RuntimeStorage['assets'],
  relativePath: string
): Promise<{ text: string; bytes: Uint8Array }> {
  const readResult = await assets.read({ relativePath })
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of readResult.body) {
    chunks.push(chunk)
    total += chunk.byteLength
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { text: new TextDecoder().decode(merged), bytes: merged }
}

function isValidBackupPayload(value: unknown): value is CalinoBackupPayload {
  if (!value || typeof value !== 'object') return false
  const obj = value as Partial<CalinoBackupPayload>
  return (
    obj.format === 'calino.nimi-backup/v1' &&
    obj.schemaVersion === 1 &&
    typeof obj.revision === 'number' &&
    typeof obj.updatedAt === 'string' &&
    Boolean(obj.data) &&
    Array.isArray(obj.data?.calendars) &&
    Array.isArray(obj.data?.events)
  )
}

function isValidBackupPointer(value: unknown): value is CalinoBackupPointer {
  if (!value || typeof value !== 'object') return false
  const obj = value as Partial<CalinoBackupPointer>
  return (
    obj.format === 'calino.nimi-backup-pointer/v1' &&
    obj.schemaVersion === 1 &&
    typeof obj.assetPath === 'string' &&
    typeof obj.assetSha256 === 'string'
  )
}

export async function readCalinoBackup(
  storage: Pick<RuntimeStorage, 'readJson' | 'assets'>
): Promise<CalinoBackupPayload | null> {
  let doc: { readonly value: unknown }
  try {
    doc = await storage.readJson(CALINO_BACKUP_JSON_PATH)
  } catch (error) {
    if (isNimiStorageNotFoundError(error)) return null
    throw error
  }

  if (isValidBackupPayload(doc.value)) {
    return doc.value
  }

  if (isValidBackupPointer(doc.value)) {
    const pointer = doc.value
    let assetResult: { text: string; bytes: Uint8Array }
    try {
      assetResult = await readAssetText(storage.assets, pointer.assetPath)
    } catch (error) {
      if (isNimiStorageNotFoundError(error)) return null
      throw error
    }
    const actualSha = await computePrefixedSha256(assetResult.bytes)
    if (actualSha !== pointer.assetSha256) {
      throw new Error(
        `Nimi PC calendar backup integrity check failed: expected ${pointer.assetSha256}, got ${actualSha}`
      )
    }
    const parsed = JSON.parse(assetResult.text) as unknown
    if (!isValidBackupPayload(parsed)) {
      throw new Error('Corrupted Nimi PC calendar backup asset payload.')
    }
    return parsed
  }

  return null
}

export async function writeCalinoBackup(
  storage: Pick<RuntimeStorage, 'writeJson' | 'assets'>,
  payload: CalinoBackupPayload
): Promise<{ readonly storedVia: 'json' | 'assets'; readonly sizeBytes: number }> {
  const serialized = JSON.stringify(payload)
  const bytes = new TextEncoder().encode(serialized)

  if (bytes.byteLength <= INLINE_JSON_LIMIT_BYTES) {
    await storage.writeJson(
      CALINO_BACKUP_JSON_PATH,
      JSON.parse(serialized) as NimiJsonValue
    )
    return { storedVia: 'json', sizeBytes: bytes.byteLength }
  }

  // Large calendars spill into Runtime assets with SHA-256 pointer manifest in JSON storage.
  const sha256 = await computePrefixedSha256(bytes)
  const record = await storage.assets.write({
    relativePath: CALINO_BACKUP_ASSET_PATH,
    body: bytes,
    mediaType: 'application/json',
    overwrite: true,
  })
  if (record.sha256 !== sha256) {
    throw new Error(
      `Nimi PC backup asset verification failed: expected ${sha256}, got ${record.sha256}`
    )
  }
  const pointer: CalinoBackupPointer = {
    format: 'calino.nimi-backup-pointer/v1',
    schemaVersion: 1,
    revision: payload.revision,
    updatedAt: payload.updatedAt,
    clientId: payload.clientId,
    summary: payload.summary,
    assetPath: CALINO_BACKUP_ASSET_PATH,
    assetSha256: sha256,
    sizeBytes: bytes.byteLength,
  }
  await storage.writeJson(CALINO_BACKUP_JSON_PATH, pointer as unknown as NimiJsonValue)
  return { storedVia: 'assets', sizeBytes: bytes.byteLength }
}

// ── Local calendar snapshot helpers ────────────────────────────────────────

export function captureCurrentCalendarData(): CalinoBackupData {
  const state = useCalendarStore.getState()
  return {
    calendars: state.calendars.map((c) => ({ ...c })),
    events: state.events.map((event) => ({
      ...event,
      ...(event.attachments
        ? {
            attachments: event.attachments.map((att) => ({
              ...att,
              href: att.href.startsWith('data:') ? '' : att.href,
            })),
          }
        : {}),
    })),
    categories: state.categories.map((cat) => ({ ...cat })),
    autoCategoryRules: state.autoCategoryRules.map((rule) => ({
      ...rule,
      keywords: [...rule.keywords],
    })),
  }
}

export function summarizeCalendarData(data: CalinoBackupData): CalinoBackupSummary {
  return {
    eventCount: data.events.length,
    calendarCount: data.calendars.length,
    categoryCount: data.categories.length,
  }
}

/**
 * Determines whether a `nimi:scope-change` disconnect event represents an
 * explicit sign-out / revocation / manual disconnect whose private in-memory
 * backup metadata cache should be cleared, vs. a transient disconnect where
 * session metadata and user work must stay intact.
 */
export function shouldClearPrivateAccountCache(
  detail?: Pick<NimiScopeChangeDetail, 'retained' | 'reason'>
): boolean {
  if (!detail) return false
  if (detail.reason === 'transient-disconnect') return false
  if (detail.retained === true) return false
  return (
    detail.retained === false ||
    detail.reason === 'signed-out' ||
    detail.reason === 'revoked' ||
    detail.reason === 'manual-disconnect' ||
    detail.reason === 'session-changed'
  )
}

function resolveAccountLabel(snapshot: NimiAppSessionSnapshot | null): string | null {
  if (!snapshot) return null
  if (snapshot.identity.status === 'signed-in' && snapshot.identity.user) {
    return snapshot.identity.user.displayName || snapshot.identity.user.handle || null
  }
  return null
}

// ── On-demand Backup & Passive Shell Observer ──────────────────────────────

export class NimiCalendarSyncController {
  private readonly listeners = new Set<SnapshotListener>()
  private readonly clientId = randomClientId()
  private started = false
  private shell: NimiShellElement | null = null
  private activeScope: NimiAppScope | null = null
  private activeViewKey: string | null = null
  private cleanupShellListeners: (() => void) | null = null
  private state: NimiSyncSnapshot

  constructor() {
    this.state = {
      nimiMode: isNimiRuntimeBuild(),
      connected: false,
      syncState: 'idle',
      accountLabel: null,
      viewKey: null,
      revision: 0,
      lastConfirmedAt: null,
      remoteSummary: null,
      lastError: null,
    }
  }

  getSnapshot(): NimiSyncSnapshot {
    return this.state
  }

  subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private setState(patch: Partial<NimiSyncSnapshot>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) {
      try {
        listener(this.state)
      } catch {
        // Ignore subscriber error.
      }
    }
  }

  private applyCalendarData(data: CalinoBackupData): void {
    const calendars =
      data.calendars.length > 0 ? data.calendars : [{ ...DEFAULT_LOCAL_CALENDAR }]
    useCalendarStore.setState({
      calendars,
      events: data.events,
      categories: data.categories,
      autoCategoryRules: data.autoCategoryRules,
      selectedCategoryIds: [],
      brokenEvents: [],
      duplicateUidIssues: [],
      selectedEventId: null,
      previewEventId: null,
      previewPosition: null,
    })
    useCalendarStore.getState().bumpVersion()
  }

  /**
   * Passive startup: observes `<nimi-shell>` without ever calling
   * `requireNimiRuntime`, opening Nimi Center, popping modals, or mutating
   * the user's local calendar workspace.
   */
  start(): void {
    if (this.started) return
    this.started = true
    const nimiMode = isNimiRuntimeBuild()
    this.setState({ nimiMode })
    if (!nimiMode) return

    const existingShell = getNimiShell()
    if (existingShell) {
      this.attachShell(existingShell)
      return
    }

    void waitForNimiShell({ timeoutMs: 15_000 })
      .then((shell) => {
        if (!this.started) return
        this.attachShell(shell)
      })
      .catch(() => {
        // Running standalone outside Nimi Shell — stay silently local.
      })
  }

  stop(): void {
    this.started = false
    this.cleanupShellListeners?.()
    this.cleanupShellListeners = null
    this.shell = null
    this.activeScope = null
    this.activeViewKey = null
  }

  /** Test seam & internal helper to bind a `<nimi-shell>` instance. */
  attachShell(shell: NimiShellElement): void {
    if (this.shell === shell) return
    this.cleanupShellListeners?.()
    this.shell = shell

    const onScopeChange = (event: Event): void => {
      const detail = (event as CustomEvent<NimiScopeChangeDetail>).detail
      if (detail?.scope && !detail.scope.signal.aborted) {
        void this.handleScopeConnected(detail.scope, detail.viewKey ?? detail.scope.viewKey)
      } else {
        this.handleScopeLost({
          clearPrivateCache: shouldClearPrivateAccountCache(detail),
        })
      }
    }

    const onRevoked = (): void => {
      this.handleScopeLost({ clearPrivateCache: true })
    }

    const onDisconnected = (event: Event): void => {
      const detail = (
        event as CustomEvent<{ readonly manual?: boolean; readonly retained?: boolean }>
      ).detail
      this.handleScopeLost({
        clearPrivateCache: detail ? detail.retained === false : false,
      })
    }

    const onStateChange = (event: Event): void => {
      const detail = (event as CustomEvent<{ readonly snapshot: NimiAppSessionSnapshot }>).detail
      const label = resolveAccountLabel(detail?.snapshot ?? shell.snapshot ?? null)
      if (label !== this.state.accountLabel) {
        this.setState({ accountLabel: label })
      }
      if (detail?.snapshot?.identity?.status === 'signed-out') {
        this.handleScopeLost({ clearPrivateCache: true })
      }
    }

    shell.addEventListener('nimi:scope-change', onScopeChange)
    shell.addEventListener('nimi:revoked', onRevoked)
    shell.addEventListener('nimi:disconnected', onDisconnected)
    shell.addEventListener('nimi:state-change', onStateChange)

    this.cleanupShellListeners = () => {
      shell.removeEventListener('nimi:scope-change', onScopeChange)
      shell.removeEventListener('nimi:revoked', onRevoked)
      shell.removeEventListener('nimi:disconnected', onDisconnected)
      shell.removeEventListener('nimi:state-change', onStateChange)
    }

    // Passive metadata refresh ONLY if the host already connected a scope before mount.
    this.setState({ accountLabel: resolveAccountLabel(shell.snapshot ?? null) })
    if (shell.scope && !shell.scope.signal.aborted) {
      void this.handleScopeConnected(shell.scope, shell.scope.viewKey)
    }
  }

  /**
   * Passively records the connected scope and refreshes remote backup metadata
   * without ever overwriting the user's local calendar or popping dialogs.
   */
  async handleScopeConnected(scope: NimiAppScope, viewKey: string): Promise<void> {
    const previousViewKey = this.activeViewKey
    const isAccountSwitch = previousViewKey !== null && previousViewKey !== viewKey

    this.activeScope = scope
    this.activeViewKey = viewKey
    this.setState({
      connected: true,
      viewKey,
      accountLabel: resolveAccountLabel(this.shell?.snapshot ?? null),
      lastError: null,
      ...(isAccountSwitch
        ? {
            syncState: 'idle',
            revision: 0,
            lastConfirmedAt: null,
            remoteSummary: null,
          }
        : {}),
    })

    let remoteBackup: CalinoBackupPayload | null
    try {
      remoteBackup = await readCalinoBackup(scope.client.storage)
    } catch {
      // Passive metadata probe must never disrupt the user's calendar with an error banner.
      return
    }

    if (this.activeScope !== scope || scope.signal.aborted) return

    if (remoteBackup) {
      this.setState({
        syncState: 'confirmed',
        revision: remoteBackup.revision,
        lastConfirmedAt: remoteBackup.updatedAt,
        remoteSummary: remoteBackup.summary,
      })
    } else {
      this.setState({
        syncState: 'idle',
        revision: 0,
        lastConfirmedAt: null,
        remoteSummary: null,
      })
    }
  }

  /**
   * Handles scope loss safely:
   * - Always aborts in-flight AI planner streams.
   * - NEVER wipes active calendar events or local schedule data.
   * - Only clears in-memory private Nimi PC backup metadata cache on explicit
   *   sign-out / revocation (`clearPrivateCache: true`).
   */
  handleScopeLost(options: { readonly clearPrivateCache: boolean }): void {
    abortAllNimiPlannerStreams()
    this.activeScope = null

    if (options.clearPrivateCache) {
      this.activeViewKey = null
      this.setState({
        connected: false,
        syncState: 'idle',
        accountLabel: null,
        viewKey: null,
        revision: 0,
        lastConfirmedAt: null,
        remoteSummary: null,
        lastError: null,
      })
      return
    }

    this.setState({
      connected: false,
      syncState: this.state.lastConfirmedAt ? 'confirmed' : 'idle',
    })
  }

  // ── Explicit user-initiated Backup & Restore ─────────────────────────────

  async backupToNimiPc(): Promise<boolean> {
    const guard = await guardNimiRuntime({
      feature: isZhLocale() ? 'Nimi PC 日历备份' : 'Nimi PC Calendar Backup',
      action: 'storage',
    })
    if (!guard.ok) {
      if (isBlockedNimiResult(guard)) {
        return false
      }
      this.setState({
        syncState: 'error',
        lastError: isZhLocale() ? 'Nimi Runtime 当前不可用。' : 'Nimi Runtime is unavailable.',
      })
      return false
    }

    const { scope } = guard
    const sameAccount = this.activeViewKey === scope.viewKey
    this.activeScope = scope
    this.activeViewKey = scope.viewKey

    this.setState({
      connected: true,
      viewKey: scope.viewKey,
      syncState: 'syncing',
      lastError: null,
    })

    let baseRevision = sameAccount ? this.state.revision : 0
    if (baseRevision === 0) {
      try {
        const existingRemote = await readCalinoBackup(scope.client.storage)
        baseRevision = existingRemote?.revision ?? 0
      } catch (error) {
        this.setState({
          syncState: 'error',
          lastError: error instanceof Error ? error.message : String(error),
        })
        return false
      }
    }

    const data = captureCurrentCalendarData()
    const summary = summarizeCalendarData(data)
    const now = new Date().toISOString()
    const nextRevision = baseRevision + 1
    const payload: CalinoBackupPayload = {
      format: 'calino.nimi-backup/v1',
      schemaVersion: 1,
      revision: nextRevision,
      updatedAt: now,
      clientId: this.clientId,
      summary,
      data,
    }

    try {
      await writeCalinoBackup(scope.client.storage, payload)
      this.setState({
        syncState: 'confirmed',
        revision: nextRevision,
        lastConfirmedAt: now,
        remoteSummary: summary,
        lastError: null,
      })
      return true
    } catch (error) {
      this.setState({
        syncState: 'error',
        lastError: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  async restoreFromNimiPc(): Promise<'restored' | 'empty' | 'blocked' | 'error'> {
    const guard = await guardNimiRuntime({
      feature: isZhLocale() ? '从 Nimi PC 恢复日历' : 'Restore Calendar from Nimi PC',
      action: 'storage',
    })
    if (!guard.ok) {
      if (isBlockedNimiResult(guard)) {
        return 'blocked'
      }
      this.setState({
        syncState: 'error',
        lastError: isZhLocale() ? 'Nimi Runtime 当前不可用。' : 'Nimi Runtime is unavailable.',
      })
      return 'error'
    }

    const { scope } = guard
    this.activeScope = scope
    this.activeViewKey = scope.viewKey
    this.setState({
      connected: true,
      viewKey: scope.viewKey,
      syncState: 'hydrating',
      lastError: null,
    })

    try {
      const remote = await readCalinoBackup(scope.client.storage)
      if (!remote) {
        this.setState({
          syncState: 'idle',
          revision: 0,
          lastConfirmedAt: null,
          remoteSummary: null,
          lastError: null,
        })
        return 'empty'
      }
      this.applyCalendarData(remote.data)
      this.setState({
        syncState: 'confirmed',
        revision: remote.revision,
        lastConfirmedAt: remote.updatedAt,
        remoteSummary: remote.summary,
        lastError: null,
      })
      return 'restored'
    } catch (error) {
      this.setState({
        syncState: 'error',
        lastError: error instanceof Error ? error.message : String(error),
      })
      return 'error'
    }
  }
}

export const nimiCalendarSync = new NimiCalendarSyncController()
