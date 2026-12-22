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
import { safeLocalStorage } from '@/lib/storage'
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
export const CALINO_WORKSPACE_OWNER_KEY = 'calino-nimi-workspace-owner'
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
 * explicit sign-out / revocation / manual disconnect / session change whose
 * private in-memory backup metadata cache should be cleared, vs. a transient
 * disconnect where session metadata and user work must stay intact.
 *
 * Explicit `signed-out` and `revoked` always clear private caches regardless of
 * `retained`.
 */
export function shouldClearPrivateAccountCache(
  detail?: Pick<NimiScopeChangeDetail, 'retained' | 'reason'>
): boolean {
  if (!detail) return false
  if (detail.reason === 'signed-out' || detail.reason === 'revoked') return true
  if (detail.retained === true || detail.reason === 'transient-disconnect') return false
  return (
    detail.retained === false ||
    detail.reason === 'manual-disconnect' ||
    detail.reason === 'session-changed'
  )
}

/**
 * Determines whether a disconnect reason represents an identity boundary change
 * (`signed-out`, `revoked`, or `session-changed`) where an account-restored
 * calendar workspace must be isolated/cleared so private events cannot leak to
 * a subsequent guest or different Nimi account.
 */
export function shouldIsolateRestoredWorkspace(
  detail?: Pick<NimiScopeChangeDetail, 'retained' | 'reason'>
): boolean {
  if (!detail) return false
  if (detail.reason === 'signed-out' || detail.reason === 'revoked') return true
  if (detail.reason === 'session-changed' && detail.retained !== true) return true
  return false
}

const REVOCATION_REASON_CODES = new Set([
  'RUNTIME_CLIENT_SOURCE_PAUSED',
  'RUNTIME_CLIENT_NOT_ADMITTED',
  'SOURCE_NOT_ALLOWED',
  'RUNTIME_CLIENT_CONTEXT_INVALID',
  'PRIMARY_RUNTIME_BINDING_CHANGED',
  'RUNTIME_CLIENT_SOURCE_CHANGED',
])

function resolveAccountLabel(snapshot: NimiAppSessionSnapshot | null): string | null {
  if (!snapshot) return null
  if (snapshot.identity.status === 'signed-in' && snapshot.identity.user) {
    return snapshot.identity.user.displayName || snapshot.identity.user.handle || null
  }
  return null
}

/**
 * Resolves the stable view key for a live Nimi scope across Hosted Web and
 * Desktop (`managed-web`):
 * 1. Explicit `explicitViewKey` (e.g. `nimi:scope-change` `detail.viewKey`)
 * 2. Matching `shell.snapshot.webView.viewKey` when `webView.scope === scope`
 *    or `!webView.scope` (never bleeding a stale `webView` bound to a different
 *    scope or a signed-out snapshot)
 * 3. Fallback to `scope.viewKey` (Desktop `managed-web` or standalone scopes)
 */
export function resolveViewKey(
  scope: NimiAppScope,
  explicitViewKey?: string | null,
  shellOverride?: NimiShellElement | null
): string {
  const explicit = explicitViewKey?.trim()
  if (explicit) return explicit

  const shell = shellOverride !== undefined ? shellOverride : getNimiShell()
  const snapshot = shell?.snapshot ?? null
  const webView = snapshot?.webView ?? null
  const webViewKey = webView?.viewKey?.trim()
  if (
    webViewKey &&
    snapshot?.identity?.status !== 'signed-out' &&
    (!webView?.scope || webView.scope === scope)
  ) {
    return webViewKey
  }

  return scope.viewKey
}

/**
 * Resolves the persisted workspace owner identifier stored in
 * `CALINO_WORKSPACE_OWNER_KEY` for cross-reload account isolation.
 * Prefers the durable `snapshot.identity.user.accountId` (`account:<id>`) when
 * signed in, because Hosted Web `web-1-1` and Desktop `connection-1` counters
 * reset across full page reloads. Falls back to `viewKey` when `accountId` is
 * unavailable.
 */
export function resolveWorkspaceOwnerKey(
  viewKey: string,
  snapshot?: NimiAppSessionSnapshot | null
): string {
  const accountId =
    snapshot?.identity?.status === 'signed-in'
      ? snapshot.identity.user?.accountId?.trim()
      : undefined
  if (accountId) {
    return `account:${accountId}`
  }
  return viewKey
}

// ── On-demand Backup & Passive Shell Observer ──────────────────────────────

export class NimiCalendarSyncController {
  private readonly listeners = new Set<SnapshotListener>()
  private readonly clientId = randomClientId()
  private started = false
  private shell: NimiShellElement | null = null
  private activeScope: NimiAppScope | null = null
  private activeViewKey: string | null = null
  private activeOwnerKey: string | null = null
  private restoredWorkspaceOwner: string | null = null
  private scopeEpoch = 0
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

  private resolveCurrentShell(): NimiShellElement | null {
    return this.shell ?? getNimiShell()
  }

  private evaluateScopeBoundary(
    viewKey: string,
    ownerKey: string
  ): {
    readonly isWorkspaceOwnerMismatch: boolean
    readonly isAccountSwitch: boolean
    readonly sameAccount: boolean
  } {
    const workspaceOwner = this.readWorkspaceOwner()
    const isWorkspaceOwnerMismatch = workspaceOwner !== null && workspaceOwner !== ownerKey
    const sameVerifiedAccount =
      this.activeOwnerKey !== null &&
      this.activeOwnerKey === ownerKey &&
      ownerKey.startsWith('account:')
    const isAccountSwitch =
      isWorkspaceOwnerMismatch ||
      (this.activeOwnerKey !== null && this.activeOwnerKey !== ownerKey) ||
      (!sameVerifiedAccount && this.activeViewKey !== null && this.activeViewKey !== viewKey)
    const sameAccount = !isAccountSwitch && (sameVerifiedAccount || this.activeViewKey === viewKey)
    return { isWorkspaceOwnerMismatch, isAccountSwitch, sameAccount }
  }

  private readWorkspaceOwner(): string | null {
    if (this.restoredWorkspaceOwner) return this.restoredWorkspaceOwner
    const raw = safeLocalStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)?.trim()
    return raw ? raw : null
  }

  private setWorkspaceOwner(ownerKey: string | null): void {
    this.restoredWorkspaceOwner = ownerKey
    if (ownerKey) {
      safeLocalStorage.setItem(CALINO_WORKSPACE_OWNER_KEY, ownerKey)
    } else {
      safeLocalStorage.removeItem(CALINO_WORKSPACE_OWNER_KEY)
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

  private clearRestoredWorkspace(): void {
    this.setWorkspaceOwner(null)
    this.applyCalendarData({
      calendars: [{ ...DEFAULT_LOCAL_CALENDAR }],
      events: [],
      categories: [],
      autoCategoryRules: [],
    })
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
    this.activeOwnerKey = null
  }

  /** Test seam & internal helper to bind a `<nimi-shell>` instance. */
  attachShell(shell: NimiShellElement): void {
    if (this.shell === shell) return
    this.cleanupShellListeners?.()
    this.shell = shell

    const onScopeChange = (event: Event): void => {
      const detail = (event as CustomEvent<NimiScopeChangeDetail>).detail
      if (detail?.scope && !detail.scope.signal.aborted) {
        void this.handleScopeConnected(
          detail.scope,
          resolveViewKey(detail.scope, detail.viewKey, shell)
        )
      } else {
        this.handleScopeLost({
          clearPrivateCache: shouldClearPrivateAccountCache(detail),
          clearRestoredWorkspace: shouldIsolateRestoredWorkspace(detail),
        })
      }
    }

    const onRevoked = (): void => {
      this.handleScopeLost({ clearPrivateCache: true, clearRestoredWorkspace: true })
    }

    const onDisconnected = (event: Event): void => {
      const detail = (
        event as CustomEvent<{ readonly manual?: boolean; readonly retained?: boolean }>
      ).detail
      const manual = Boolean(detail?.manual)
      const retained = detail?.retained ?? !manual
      this.handleScopeLost({
        clearPrivateCache: !retained,
        clearRestoredWorkspace: false,
      })
    }

    const onStateChange = (event: Event): void => {
      const detail = (event as CustomEvent<{ readonly snapshot?: NimiAppSessionSnapshot }>).detail
      const snapshot = detail?.snapshot ?? shell.snapshot ?? null
      const isSignedOut = snapshot?.identity?.status === 'signed-out'
      const isRevoked =
        Boolean(snapshot?.pendingRevocation) ||
        REVOCATION_REASON_CODES.has(snapshot?.issue?.reasonCode ?? '')

      if (isSignedOut || isRevoked) {
        const hasSessionOrRestoredState =
          this.activeScope !== null ||
          this.activeViewKey !== null ||
          this.activeOwnerKey !== null ||
          this.state.connected ||
          this.state.viewKey !== null ||
          this.state.revision > 0 ||
          this.state.lastConfirmedAt !== null ||
          this.state.remoteSummary !== null ||
          this.state.lastError !== null ||
          this.state.syncState !== 'idle' ||
          this.readWorkspaceOwner() !== null
        if (hasSessionOrRestoredState) {
          this.handleScopeLost({ clearPrivateCache: true, clearRestoredWorkspace: true })
        }
      } else {
        const signedInAccountId =
          snapshot?.identity?.status === 'signed-in'
            ? snapshot.identity.user?.accountId?.trim()
            : undefined
        if (signedInAccountId) {
          const expectedOwner = `account:${signedInAccountId}`
          const workspaceOwner = this.readWorkspaceOwner()
          if (
            (workspaceOwner !== null && workspaceOwner !== expectedOwner) ||
            (this.activeOwnerKey !== null && this.activeOwnerKey !== expectedOwner)
          ) {
            this.handleScopeLost({ clearPrivateCache: true, clearRestoredWorkspace: true })
          }
        }
      }

      const label = isSignedOut || isRevoked ? null : resolveAccountLabel(snapshot)
      if (label !== this.state.accountLabel) {
        this.setState({ accountLabel: label })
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
    if (shell.scope && !shell.scope.signal.aborted && !shell.snapshot?.pendingRevocation) {
      void this.handleScopeConnected(shell.scope, resolveViewKey(shell.scope, undefined, shell))
    }
  }

  /**
   * Passively records the connected scope and refreshes remote backup metadata
   * without ever overwriting the user's local calendar or popping dialogs.
   * On cross-account `viewKey` / `accountId` switch, aborts in-flight AI streams,
   * clears previous account backup metadata, and isolates any calendar workspace
   * that was restored from a different account.
   */
  async handleScopeConnected(scope: NimiAppScope, viewKey?: string): Promise<void> {
    const activeShell = this.resolveCurrentShell()
    const resolvedViewKey = resolveViewKey(scope, viewKey, activeShell)
    const snapshot = activeShell?.snapshot ?? null
    const ownerKey = resolveWorkspaceOwnerKey(resolvedViewKey, snapshot)
    const { isWorkspaceOwnerMismatch, isAccountSwitch } = this.evaluateScopeBoundary(
      resolvedViewKey,
      ownerKey
    )

    if (isAccountSwitch) {
      abortAllNimiPlannerStreams()
      if (isWorkspaceOwnerMismatch) {
        this.clearRestoredWorkspace()
      }
    }

    const epoch = ++this.scopeEpoch
    this.activeScope = scope
    this.activeViewKey = resolvedViewKey
    this.activeOwnerKey = ownerKey
    this.setState({
      connected: true,
      viewKey: resolvedViewKey,
      accountLabel: resolveAccountLabel(snapshot),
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

    if (this.scopeEpoch !== epoch || this.activeScope !== scope || scope.signal.aborted) return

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
   * - NEVER wipes pure local/guest calendar events on disconnect or sign-out.
   * - Clears in-memory private Nimi PC backup metadata cache on explicit
   *   sign-out / revocation / non-retained disconnect (`clearPrivateCache: true`).
   * - Isolates and clears calendar data explicitly restored from a signed-out
   *   or revoked account (`clearRestoredWorkspace: true`), while preserving it
   *   across transient disconnects (`retained: true`).
   */
  handleScopeLost(options: {
    readonly clearPrivateCache: boolean
    readonly clearRestoredWorkspace?: boolean
  }): void {
    this.scopeEpoch += 1
    abortAllNimiPlannerStreams()
    this.activeScope = null

    if (options.clearRestoredWorkspace && this.readWorkspaceOwner() !== null) {
      this.clearRestoredWorkspace()
    }

    if (options.clearPrivateCache) {
      this.activeViewKey = null
      this.activeOwnerKey = null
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
    const activeShell = this.resolveCurrentShell()
    const viewKey = resolveViewKey(scope, undefined, activeShell)
    const ownerKey = resolveWorkspaceOwnerKey(viewKey, activeShell?.snapshot ?? null)
    const { isWorkspaceOwnerMismatch, isAccountSwitch, sameAccount } = this.evaluateScopeBoundary(
      viewKey,
      ownerKey
    )
    if (isAccountSwitch) {
      abortAllNimiPlannerStreams()
      if (isWorkspaceOwnerMismatch) {
        this.clearRestoredWorkspace()
      }
    }
    const epoch = ++this.scopeEpoch
    this.activeScope = scope
    this.activeViewKey = viewKey
    this.activeOwnerKey = ownerKey

    this.setState({
      connected: true,
      viewKey,
      syncState: 'syncing',
      lastError: null,
      ...(isAccountSwitch
        ? {
            revision: 0,
            lastConfirmedAt: null,
            remoteSummary: null,
          }
        : {}),
    })

    let baseRevision = sameAccount ? this.state.revision : 0
    if (baseRevision === 0) {
      try {
        const existingRemote = await readCalinoBackup(scope.client.storage)
        baseRevision = existingRemote?.revision ?? 0
      } catch (error) {
        if (this.scopeEpoch !== epoch || scope.signal.aborted) return false
        this.setState({
          syncState: 'error',
          lastError: error instanceof Error ? error.message : String(error),
        })
        return false
      }
    }

    if (this.scopeEpoch !== epoch || scope.signal.aborted) return false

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
      if (this.scopeEpoch !== epoch || scope.signal.aborted) return false
      this.setState({
        syncState: 'confirmed',
        revision: nextRevision,
        lastConfirmedAt: now,
        remoteSummary: summary,
        lastError: null,
      })
      return true
    } catch (error) {
      if (this.scopeEpoch !== epoch || scope.signal.aborted) return false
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
    const activeShell = this.resolveCurrentShell()
    const viewKey = resolveViewKey(scope, undefined, activeShell)
    const ownerKey = resolveWorkspaceOwnerKey(viewKey, activeShell?.snapshot ?? null)
    const { isWorkspaceOwnerMismatch, isAccountSwitch } = this.evaluateScopeBoundary(
      viewKey,
      ownerKey
    )
    if (isAccountSwitch) {
      abortAllNimiPlannerStreams()
      if (isWorkspaceOwnerMismatch) {
        this.clearRestoredWorkspace()
      }
    }
    const epoch = ++this.scopeEpoch
    this.activeScope = scope
    this.activeViewKey = viewKey
    this.activeOwnerKey = ownerKey
    this.setState({
      connected: true,
      viewKey,
      syncState: 'hydrating',
      lastError: null,
      ...(isAccountSwitch
        ? {
            revision: 0,
            lastConfirmedAt: null,
            remoteSummary: null,
          }
        : {}),
    })

    try {
      const remote = await readCalinoBackup(scope.client.storage)
      if (this.scopeEpoch !== epoch || scope.signal.aborted) return 'blocked'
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
      this.setWorkspaceOwner(ownerKey)
      this.setState({
        syncState: 'confirmed',
        revision: remote.revision,
        lastConfirmedAt: remote.updatedAt,
        remoteSummary: remote.summary,
        lastError: null,
      })
      return 'restored'
    } catch (error) {
      if (this.scopeEpoch !== epoch || scope.signal.aborted) return 'blocked'
      this.setState({
        syncState: 'error',
        lastError: error instanceof Error ? error.message : String(error),
      })
      return 'error'
    }
  }
}

export const nimiCalendarSync = new NimiCalendarSyncController()
