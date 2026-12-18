import {
  getNimiShell,
  waitForNimiShell,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiShellElement,
} from '@nimiplatform/app-shell'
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

const GUEST_STASH_STORAGE_KEY = 'calino-nimi-guest-stash-v1'
const WORKSPACE_OWNER_STORAGE_KEY = 'calino-nimi-workspace-owner-v1'

export type WorkspaceOwner = 'guest' | 'nimi-account'

export type NimiSyncState =
  | 'guest-local'
  | 'hydrating'
  | 'needs-guest-decision'
  | 'confirmed'
  | 'syncing'
  | 'dirty'
  | 'disconnected-unsynced'
  | 'error'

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

export interface PendingGuestDecision {
  readonly viewKey: string
  readonly guestEventCount: number
  readonly guestCalendarCount: number
  readonly remoteBackup: CalinoBackupPayload | null
}

export interface NimiSyncSnapshot {
  readonly nimiMode: boolean
  readonly connected: boolean
  readonly workspaceOwner: WorkspaceOwner
  readonly syncState: NimiSyncState
  readonly accountLabel: string | null
  readonly viewKey: string | null
  readonly revision: number
  readonly lastConfirmedAt: string | null
  readonly remoteSummary: CalinoBackupSummary | null
  readonly dirty: boolean
  readonly lastError: string | null
  readonly pendingGuestDecision: PendingGuestDecision | null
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

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as {
    code?: unknown
    reasonCode?: unknown
    status?: unknown
    message?: unknown
  }
  const combined =
    `${String(record.code ?? '')} ${String(record.reasonCode ?? '')} ${String(record.message ?? '')}`.toLowerCase()
  return (
    record.status === 404 ||
    combined.includes('not-found') ||
    combined.includes('not_found') ||
    combined.includes('not found') ||
    combined.includes('enoent') ||
    combined.includes('missing')
  )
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
    if (isNotFoundError(error)) return null
    throw error
  }

  if (isValidBackupPayload(doc.value)) {
    return doc.value
  }

  if (isValidBackupPointer(doc.value)) {
    const pointer = doc.value
    const { text, bytes } = await readAssetText(storage.assets, pointer.assetPath)
    const actualSha = await computePrefixedSha256(bytes)
    if (actualSha !== pointer.assetSha256) {
      throw new Error(
        `Nimi PC calendar backup integrity check failed: expected ${pointer.assetSha256}, got ${actualSha}`
      )
    }
    const parsed = JSON.parse(text) as unknown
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

// ── Workspace snapshot / isolation helpers ─────────────────────────────────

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

export function hasNonEmptyGuestWorkspace(data: CalinoBackupData): boolean {
  if (data.events.length > 0) return true
  if (data.categories.length > 0) return true
  if (data.calendars.length > 1) return true
  if (data.calendars.length === 1 && data.calendars[0].id !== DEFAULT_LOCAL_CALENDAR.id) {
    return true
  }
  return false
}

export function mergeCalendarData(
  remote: CalinoBackupData,
  guest: CalinoBackupData
): CalinoBackupData {
  const calendarMap = new Map<string, Calendar>()
  for (const cal of remote.calendars) calendarMap.set(cal.id, { ...cal })
  for (const cal of guest.calendars) {
    if (!calendarMap.has(cal.id)) {
      calendarMap.set(cal.id, { ...cal, isDefault: false })
    }
  }
  const calendars = [...calendarMap.values()]
  if (calendars.length === 0) {
    calendars.push({ ...DEFAULT_LOCAL_CALENDAR })
  } else if (!calendars.some((c) => c.isDefault)) {
    calendars[0] = { ...calendars[0], isDefault: true }
  }

  const eventMap = new Map<string, CalendarEvent>()
  for (const ev of remote.events) eventMap.set(ev.id, { ...ev })
  for (const ev of guest.events) {
    if (!eventMap.has(ev.id)) {
      eventMap.set(ev.id, { ...ev })
    }
  }

  const categoryMap = new Map<string, Category>()
  for (const cat of remote.categories) categoryMap.set(cat.name, { ...cat })
  for (const cat of guest.categories) {
    if (!categoryMap.has(cat.name)) categoryMap.set(cat.name, { ...cat })
  }

  const ruleMap = new Map<string, AutoCategoryRule>()
  for (const rule of remote.autoCategoryRules) ruleMap.set(rule.id, { ...rule })
  for (const rule of guest.autoCategoryRules) {
    if (!ruleMap.has(rule.id)) ruleMap.set(rule.id, { ...rule })
  }

  return {
    calendars,
    events: [...eventMap.values()],
    categories: [...categoryMap.values()],
    autoCategoryRules: [...ruleMap.values()],
  }
}

function readStoredOwner(): WorkspaceOwner {
  if (typeof window === 'undefined') return 'guest'
  try {
    return window.localStorage.getItem(WORKSPACE_OWNER_STORAGE_KEY) === 'nimi-account'
      ? 'nimi-account'
      : 'guest'
  } catch {
    return 'guest'
  }
}

function writeStoredOwner(owner: WorkspaceOwner): void {
  if (typeof window === 'undefined') return
  try {
    if (owner === 'nimi-account') {
      window.localStorage.setItem(WORKSPACE_OWNER_STORAGE_KEY, 'nimi-account')
    } else {
      window.localStorage.removeItem(WORKSPACE_OWNER_STORAGE_KEY)
    }
  } catch {
    // Ignore storage failures.
  }
}

function saveGuestStash(data: CalinoBackupData): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(GUEST_STASH_STORAGE_KEY, JSON.stringify(data))
  } catch {
    // Ignore quota errors.
  }
}

function readAndClearGuestStash(): CalinoBackupData | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(GUEST_STASH_STORAGE_KEY)
    window.localStorage.removeItem(GUEST_STASH_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<CalinoBackupData>
    if (Array.isArray(parsed.calendars) && Array.isArray(parsed.events)) {
      return {
        calendars: parsed.calendars,
        events: parsed.events,
        categories: Array.isArray(parsed.categories) ? parsed.categories : [],
        autoCategoryRules: Array.isArray(parsed.autoCategoryRules) ? parsed.autoCategoryRules : [],
      }
    }
    return null
  } catch {
    return null
  }
}

function clearGuestStash(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(GUEST_STASH_STORAGE_KEY)
  } catch {
    // Ignore storage failures.
  }
}

function resolveAccountLabel(snapshot: NimiAppSessionSnapshot | null): string | null {
  if (!snapshot) return null
  if (snapshot.identity.status === 'signed-in' && snapshot.identity.user) {
    return snapshot.identity.user.displayName || snapshot.identity.user.handle || null
  }
  return null
}

// ── Session & Sync Controller ──────────────────────────────────────────────

export class NimiCalendarSyncController {
  private readonly listeners = new Set<SnapshotListener>()
  private readonly clientId = randomClientId()
  private started = false
  private shell: NimiShellElement | null = null
  private activeScope: NimiAppScope | null = null
  private activeViewKey: string | null = null
  private inMemoryGuestStash: CalinoBackupData | null = null
  private suppressDirtyTracking = false
  private unsubCalendarStore: (() => void) | null = null
  private cleanupShellListeners: (() => void) | null = null
  private state: NimiSyncSnapshot

  constructor() {
    this.state = {
      nimiMode: isNimiRuntimeBuild(),
      connected: false,
      workspaceOwner: readStoredOwner(),
      syncState: 'guest-local',
      accountLabel: null,
      viewKey: null,
      revision: 0,
      lastConfirmedAt: null,
      remoteSummary: null,
      dirty: false,
      lastError: null,
      pendingGuestDecision: null,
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
    this.suppressDirtyTracking = true
    try {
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
    } finally {
      this.suppressDirtyTracking = false
    }
  }

  private resetToGuestWorkspace(): void {
    const stashed = readAndClearGuestStash() ?? this.inMemoryGuestStash
    this.inMemoryGuestStash = null
    const nextData: CalinoBackupData = stashed ?? {
      calendars: [{ ...DEFAULT_LOCAL_CALENDAR }],
      events: [],
      categories: [],
      autoCategoryRules: [],
    }
    this.applyCalendarData(nextData)
    writeStoredOwner('guest')
  }

  /**
   * Passive startup: observes `<nimi-shell>` without ever calling
   * `requireNimiRuntime({ silent: false })` or opening Nimi Center.
   */
  start(): void {
    if (this.started) return
    this.started = true
    const nimiMode = isNimiRuntimeBuild()
    this.setState({ nimiMode })
    if (!nimiMode) return

    this.unsubCalendarStore = useCalendarStore.subscribe((next, prev) => {
      if (this.suppressDirtyTracking) return
      const changed =
        next.events !== prev.events ||
        next.calendars !== prev.calendars ||
        next.categories !== prev.categories ||
        next.autoCategoryRules !== prev.autoCategoryRules
      if (!changed) return

      if (this.state.workspaceOwner === 'nimi-account') {
        this.setState({
          dirty: true,
          syncState: this.state.connected ? 'dirty' : 'disconnected-unsynced',
        })
      }
    })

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
        // Running standalone outside Nimi Shell — stay silently in Guest Preview.
      })
  }

  stop(): void {
    this.started = false
    this.unsubCalendarStore?.()
    this.unsubCalendarStore = null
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

    const onScopeChange = (event: Event) => {
      const detail = (
        event as CustomEvent<{ readonly scope: NimiAppScope | null; readonly viewKey: string | null }>
      ).detail
      if (detail?.scope && !detail.scope.signal.aborted) {
        void this.handleScopeConnected(detail.scope, detail.viewKey ?? detail.scope.viewKey)
      } else {
        this.handleScopeLost({
          purgeAuthenticatedState:
            !detail?.viewKey || shell.snapshot?.identity?.status !== 'signed-in',
        })
      }
    }

    const onRevoked = () => {
      this.handleScopeLost({ purgeAuthenticatedState: true })
    }

    const onDisconnected = (event: Event) => {
      const detail = (
        event as CustomEvent<{ readonly manual: boolean; readonly retained: boolean }>
      ).detail
      this.handleScopeLost({
        purgeAuthenticatedState: detail ? !detail.retained : false,
      })
    }

    const onStateChange = (event: Event) => {
      const detail = (event as CustomEvent<{ readonly snapshot: NimiAppSessionSnapshot }>).detail
      const label = resolveAccountLabel(detail?.snapshot ?? shell.snapshot ?? null)
      if (label !== this.state.accountLabel) {
        this.setState({ accountLabel: label })
      }
      if (detail?.snapshot?.identity?.status === 'signed-out') {
        this.handleScopeLost({ purgeAuthenticatedState: true })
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

    // Passive hydration ONLY if the host already connected a scope before mount.
    this.setState({ accountLabel: resolveAccountLabel(shell.snapshot ?? null) })
    if (shell.scope && !shell.scope.signal.aborted) {
      void this.handleScopeConnected(shell.scope, shell.scope.viewKey)
    }
  }

  async handleScopeConnected(scope: NimiAppScope, viewKey: string): Promise<void> {
    const previousViewKey = this.activeViewKey
    const isAccountSwitch =
      previousViewKey !== null &&
      previousViewKey !== viewKey &&
      this.state.workspaceOwner === 'nimi-account'

    this.activeScope = scope
    this.activeViewKey = viewKey
    this.setState({
      connected: true,
      viewKey,
      accountLabel: resolveAccountLabel(this.shell?.snapshot ?? null),
      syncState: 'hydrating',
      lastError: null,
    })

    if (isAccountSwitch) {
      this.resetToGuestWorkspace()
    }

    let remoteBackup: CalinoBackupPayload | null
    try {
      remoteBackup = await readCalinoBackup(scope.client.storage)
    } catch (error) {
      this.setState({
        syncState: 'error',
        lastError: error instanceof Error ? error.message : String(error),
      })
      return
    }

    // Abort if scope changed or revoked while hydrating.
    if (this.activeScope !== scope || scope.signal.aborted) return

    const currentData = captureCurrentCalendarData()
    const owner = this.state.workspaceOwner

    if (owner === 'guest' && hasNonEmptyGuestWorkspace(currentData)) {
      // Strict guest-draft isolation: NEVER silently merge guest events into Nimi account!
      this.setState({
        syncState: 'needs-guest-decision',
        remoteSummary: remoteBackup ? remoteBackup.summary : null,
        revision: remoteBackup?.revision ?? 0,
        lastConfirmedAt: remoteBackup?.updatedAt ?? null,
        pendingGuestDecision: {
          viewKey,
          guestEventCount: currentData.events.length,
          guestCalendarCount: currentData.calendars.length,
          remoteBackup,
        },
      })
      return
    }

    if (owner === 'guest') {
      // Guest workspace is empty: safe to switch to authenticated Nimi account workspace.
      writeStoredOwner('nimi-account')
      if (remoteBackup) {
        this.applyCalendarData(remoteBackup.data)
        this.setState({
          workspaceOwner: 'nimi-account',
          syncState: 'confirmed',
          revision: remoteBackup.revision,
          lastConfirmedAt: remoteBackup.updatedAt,
          remoteSummary: remoteBackup.summary,
          dirty: false,
          pendingGuestDecision: null,
        })
      } else {
        this.setState({
          workspaceOwner: 'nimi-account',
          syncState: 'dirty',
          revision: 0,
          lastConfirmedAt: null,
          remoteSummary: null,
          dirty: false,
          pendingGuestDecision: null,
        })
      }
      return
    }

    // Already in nimi-account mode (e.g. reconnect on same viewKey).
    this.setState({
      syncState: this.state.dirty ? 'dirty' : remoteBackup ? 'confirmed' : 'dirty',
      revision: Math.max(this.state.revision, remoteBackup?.revision ?? 0),
      lastConfirmedAt: remoteBackup?.updatedAt ?? this.state.lastConfirmedAt,
      remoteSummary: remoteBackup?.summary ?? this.state.remoteSummary,
      pendingGuestDecision: null,
    })
  }

  handleScopeLost(options: { readonly purgeAuthenticatedState: boolean }): void {
    abortAllNimiPlannerStreams()
    this.activeScope = null

    if (options.purgeAuthenticatedState) {
      this.activeViewKey = null
      if (this.state.workspaceOwner === 'nimi-account') {
        this.resetToGuestWorkspace()
      }
      this.setState({
        connected: false,
        workspaceOwner: 'guest',
        syncState: 'guest-local',
        accountLabel: null,
        viewKey: null,
        revision: 0,
        lastConfirmedAt: null,
        remoteSummary: null,
        dirty: false,
        lastError: null,
        pendingGuestDecision: null,
      })
      return
    }

    this.setState({
      connected: false,
      pendingGuestDecision: null,
      syncState:
        this.state.workspaceOwner === 'nimi-account' ? 'disconnected-unsynced' : 'guest-local',
    })
  }

  // ── Explicit guest isolation resolutions ─────────────────────────────────

  async importGuestIntoNimiAccount(): Promise<boolean> {
    const decision = this.state.pendingGuestDecision
    const scope = this.activeScope
    if (!decision || !scope || scope.signal.aborted) return false

    const guestData = captureCurrentCalendarData()
    const mergedData = decision.remoteBackup
      ? mergeCalendarData(decision.remoteBackup.data, guestData)
      : guestData

    this.applyCalendarData(mergedData)
    writeStoredOwner('nimi-account')
    clearGuestStash()
    this.inMemoryGuestStash = null
    this.setState({
      workspaceOwner: 'nimi-account',
      pendingGuestDecision: null,
      revision: decision.remoteBackup?.revision ?? 0,
    })

    return this.backupToNimiPc()
  }

  loadRemoteBackupAndStashGuest(): void {
    const decision = this.state.pendingGuestDecision
    if (!decision) return

    const guestData = captureCurrentCalendarData()
    saveGuestStash(guestData)
    this.inMemoryGuestStash = guestData
    writeStoredOwner('nimi-account')

    if (decision.remoteBackup) {
      this.applyCalendarData(decision.remoteBackup.data)
      this.setState({
        workspaceOwner: 'nimi-account',
        syncState: 'confirmed',
        revision: decision.remoteBackup.revision,
        lastConfirmedAt: decision.remoteBackup.updatedAt,
        remoteSummary: decision.remoteBackup.summary,
        dirty: false,
        pendingGuestDecision: null,
      })
    } else {
      this.applyCalendarData({
        calendars: [{ ...DEFAULT_LOCAL_CALENDAR }],
        events: [],
        categories: [],
        autoCategoryRules: [],
      })
      this.setState({
        workspaceOwner: 'nimi-account',
        syncState: 'dirty',
        revision: 0,
        lastConfirmedAt: null,
        remoteSummary: null,
        dirty: false,
        pendingGuestDecision: null,
      })
    }
  }

  keepGuestLocalWithoutSync(): void {
    this.setState({
      workspaceOwner: 'guest',
      syncState: 'guest-local',
      pendingGuestDecision: null,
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
    this.activeScope = scope
    this.activeViewKey = scope.viewKey

    // If non-empty guest events exist and user clicked Back up explicitly, prompt
    // first if a remote backup exists so we never blindly overwrite remote data.
    if (this.state.workspaceOwner === 'guest' && !this.state.pendingGuestDecision) {
      try {
        const existingRemote = await readCalinoBackup(scope.client.storage)
        const localData = captureCurrentCalendarData()
        if (existingRemote && hasNonEmptyGuestWorkspace(localData)) {
          this.setState({
            connected: true,
            viewKey: scope.viewKey,
            syncState: 'needs-guest-decision',
            remoteSummary: existingRemote.summary,
            revision: existingRemote.revision,
            lastConfirmedAt: existingRemote.updatedAt,
            pendingGuestDecision: {
              viewKey: scope.viewKey,
              guestEventCount: localData.events.length,
              guestCalendarCount: localData.calendars.length,
              remoteBackup: existingRemote,
            },
          })
          return false
        }
      } catch (error) {
        this.setState({
          syncState: 'error',
          lastError: error instanceof Error ? error.message : String(error),
        })
        return false
      }
    }

    this.setState({
      connected: true,
      viewKey: scope.viewKey,
      syncState: 'syncing',
      lastError: null,
      pendingGuestDecision: null,
    })

    const data = captureCurrentCalendarData()
    const summary = summarizeCalendarData(data)
    const now = new Date().toISOString()
    const nextRevision = this.state.revision + 1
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
      writeStoredOwner('nimi-account')
      clearGuestStash()
      this.inMemoryGuestStash = null
      this.setState({
        workspaceOwner: 'nimi-account',
        syncState: 'confirmed',
        revision: nextRevision,
        lastConfirmedAt: now,
        remoteSummary: summary,
        dirty: false,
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
    this.setState({ connected: true, viewKey: scope.viewKey, syncState: 'hydrating', lastError: null })

    try {
      const remote = await readCalinoBackup(scope.client.storage)
      if (!remote) {
        this.setState({
          syncState: this.state.workspaceOwner === 'nimi-account' ? 'dirty' : 'guest-local',
          remoteSummary: null,
        })
        return 'empty'
      }
      if (this.state.workspaceOwner === 'guest') {
        const localData = captureCurrentCalendarData()
        if (hasNonEmptyGuestWorkspace(localData)) {
          saveGuestStash(localData)
          this.inMemoryGuestStash = localData
        }
      }
      this.applyCalendarData(remote.data)
      writeStoredOwner('nimi-account')
      this.setState({
        workspaceOwner: 'nimi-account',
        syncState: 'confirmed',
        revision: remote.revision,
        lastConfirmedAt: remote.updatedAt,
        remoteSummary: remote.summary,
        dirty: false,
        lastError: null,
        pendingGuestDecision: null,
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
