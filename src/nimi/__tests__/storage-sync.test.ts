import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiAppScope,
  type NimiRequireRuntimeResult,
  type NimiScopeChangeReason,
  type NimiShellElement,
} from '@nimiplatform/app-shell'
import type { NimiLocalAppTextTurnEvent } from '@nimiplatform/sdk/app'
import { CALINO_WORKSPACE_OWNER_KEY, useCalendarStore } from '@/store/calendarStore'
import { createLocalStorageMock } from '@/test/storageMock'
import type { CalendarEvent } from '@/types'
import { setRequireRuntimeOverride } from '../env'
import { abortAllNimiPlannerStreams, streamParseScheduleEvent } from '../planner'
import {
  CALINO_BACKUP_ASSET_PATH,
  CALINO_BACKUP_JSON_PATH,
  INLINE_JSON_LIMIT_BYTES,
  NimiCalendarSyncController,
  computePrefixedSha256,
  readCalinoBackup,
  resolveViewKey,
  resolveWorkspaceOwnerKey,
  shouldClearPrivateAccountCache,
  shouldIsolateRestoredWorkspace,
  writeCalinoBackup,
  type CalinoBackupPayload,
} from '../storage-sync'

function createInMemoryRuntimeStorage() {
  const jsonDocs = new Map<string, unknown>()
  const assets = new Map<string, { bytes: Uint8Array; sha256: string }>()

  return {
    jsonDocs,
    assetsMap: assets,
    storage: {
      readJson: vi.fn(async (relativePath: string) => {
        if (!jsonDocs.has(relativePath)) {
          const err = new Error('not-found') as Error & { code?: string }
          err.name = 'BridgeError'
          err.code = 'not-found'
          throw err
        }
        const value = jsonDocs.get(relativePath)
        return { value, sizeBytes: JSON.stringify(value).length }
      }),
      writeJson: vi.fn(async (relativePath: string, value: unknown) => {
        jsonDocs.set(relativePath, value)
        return { value, sizeBytes: JSON.stringify(value).length }
      }),
      removeJson: vi.fn(async (relativePath: string) => ({
        removed: jsonDocs.delete(relativePath),
      })),
      assets: {
        stat: vi.fn(async (relativePath: string) => {
          const item = assets.get(relativePath)
          if (!item) {
            const err = new Error('not-found') as Error & { code?: string }
            err.code = 'not-found'
            throw err
          }
          return {
            relativePath,
            sizeBytes: item.bytes.byteLength,
            sha256: item.sha256,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
        }),
        list: vi.fn(async () => ({ assets: [], nextCursor: '' })),
        write: vi.fn(async (input: { relativePath: string; body: Uint8Array }) => {
          const bytes = new Uint8Array(input.body)
          const sha256 = await computePrefixedSha256(bytes)
          assets.set(input.relativePath, { bytes, sha256 })
          return {
            relativePath: input.relativePath,
            sizeBytes: bytes.byteLength,
            sha256,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
        }),
        read: vi.fn(async (input: { relativePath: string }) => {
          const item = assets.get(input.relativePath)
          if (!item) {
            const err = new Error('not-found') as Error & { code?: string }
            err.code = 'not-found'
            throw err
          }
          return {
            asset: {
              relativePath: input.relativePath,
              sizeBytes: item.bytes.byteLength,
              sha256: item.sha256,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            range: { offset: 0, length: item.bytes.byteLength, totalSize: item.bytes.byteLength },
            body: {
              async *[Symbol.asyncIterator]() {
                yield item.bytes
              },
            },
          }
        }),
        remove: vi.fn(async (relativePath: string) => ({
          removed: assets.delete(relativePath),
        })),
        move: vi.fn(),
        adoptArtifact: vi.fn(),
      },
    } as unknown as NimiAppScope['client']['storage'],
  }
}

interface FakeShellSnapshot {
  readonly identity: {
    readonly status: 'checking' | 'signed-out' | 'unavailable' | 'signed-in'
    readonly user?: { readonly displayName: string; readonly accountId?: string }
    readonly signal?: AbortSignal
  }
  readonly runtime?: { readonly status: string; readonly scope?: NimiAppScope }
  readonly revoked?: boolean
  readonly issue?: { readonly reasonCode: string; readonly message?: string } | null
  readonly view?: { readonly viewKey: string; readonly scope: NimiAppScope | null } | null
}

function createFakeShellElement(): {
  shell: NimiShellElement
  openCenter: ReturnType<typeof vi.fn>
  setState: (scope: NimiAppScope | null, snapshot: FakeShellSnapshot) => void
  dispatchScope: (
    scope: NimiAppScope | null,
    viewKey: string | null,
    options?: {
      readonly retained?: boolean
      readonly reason?: NimiScopeChangeReason
      readonly view?: { readonly viewKey: string; readonly scope: NimiAppScope | null } | null
      readonly displayName?: string
      readonly accountId?: string
    }
  ) => void
  dispatchStateChange: (snapshot?: FakeShellSnapshot) => void
  dispatchDisconnected: (detail?: { readonly manual?: boolean; readonly retained?: boolean }) => void
  dispatchRevoked: (options?: {
    readonly keepSignedIn?: boolean
    readonly revoked?: boolean
    readonly reasonCode?: string
  }) => void
} {
  const el = document.createElement('div') as unknown as NimiShellElement & {
    scope: NimiAppScope | null
    snapshot: FakeShellSnapshot
    openCenter: ReturnType<typeof vi.fn>
  }
  const openCenter = vi.fn()
  Object.defineProperty(el, 'ready', { value: true, configurable: true })
  Object.defineProperty(el, 'scope', { value: null, writable: true, configurable: true })
  Object.defineProperty(el, 'snapshot', {
    value: { identity: { status: 'signed-out' }, view: null },
    writable: true,
    configurable: true,
  })
  el.openCenter = openCenter

  return {
    shell: el,
    openCenter,
    setState(scope, snapshot) {
      ;(el as { scope: NimiAppScope | null }).scope = scope
      ;(el as { snapshot: FakeShellSnapshot }).snapshot = snapshot
    },
    dispatchScope(scope, viewKey, options = {}) {
      ;(el as { scope: NimiAppScope | null }).scope = scope
      if (scope) {
        const user = {
          displayName: options.displayName ?? 'Alice',
          ...(options.accountId ? { accountId: options.accountId } : {}),
        }
        ;(el as { snapshot: FakeShellSnapshot }).snapshot = {
          identity: { status: 'signed-in', user },
          runtime: { status: 'connected', scope },
          revoked: false,
          issue: null,
          view: options.view ?? { viewKey: scope.viewKey, scope },
        }
      } else if (options.reason === 'manual-disconnect') {
        ;(el as { snapshot: FakeShellSnapshot }).snapshot = {
          ...(el.snapshot ?? { identity: { status: 'signed-in', user: { displayName: 'Alice' } } }),
          runtime: { status: 'disconnected' },
          view: null,
        }
      } else if (options.retained === true) {
        ;(el as { snapshot: FakeShellSnapshot }).snapshot = {
          ...(el.snapshot ?? { identity: { status: 'signed-in', user: { displayName: 'Alice' } } }),
          runtime: { status: 'recovering' },
          view:
            options.view !== undefined
              ? options.view
              : viewKey
                ? { viewKey, scope: null }
                : null,
        }
      } else if (options.retained === false || options.reason === 'signed-out') {
        ;(el as { snapshot: FakeShellSnapshot }).snapshot = {
          identity: { status: 'signed-out' },
          runtime: { status: 'disconnected' },
          revoked: false,
          issue: null,
          view: null,
        }
      }
      el.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope,
            viewKey,
            ...(options.retained !== undefined ? { retained: options.retained } : {}),
            ...(options.reason !== undefined ? { reason: options.reason } : {}),
          },
        })
      )
    },
    dispatchStateChange(snapshot) {
      if (snapshot) {
        ;(el as { snapshot: FakeShellSnapshot }).snapshot = snapshot
      }
      el.dispatchEvent(
        new CustomEvent('nimi:state-change', {
          detail: { snapshot: el.snapshot },
        })
      )
    },
    dispatchDisconnected(detail = { manual: false, retained: true }) {
      ;(el as { scope: NimiAppScope | null }).scope = null
      el.dispatchEvent(new CustomEvent('nimi:disconnected', { detail }))
    },
    dispatchRevoked(options = {}) {
      ;(el as { scope: NimiAppScope | null }).scope = null
      const reasonCode = options.reasonCode ?? 'RUNTIME_CLIENT_SOURCE_PAUSED'
      ;(el as { snapshot: FakeShellSnapshot }).snapshot = {
        identity: options.keepSignedIn
          ? (el.snapshot?.identity ?? { status: 'signed-in', user: { displayName: 'Alice' } })
          : { status: 'signed-out' },
        runtime: { status: 'disconnected' },
        revoked: options.revoked ?? false,
        issue: { reasonCode, message: 'Revoked' },
        view: null,
      }
      el.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode } }))
    },
  }
}

function makeEvent(id: string, title: string): CalendarEvent {
  return {
    id,
    calendarId: 'default',
    title,
    start: '2026-12-19T10:00:00Z',
    end: '2026-12-19T11:00:00Z',
    isAllDay: false,
  }
}

function createSlowPlannerScope(): { scope: NimiAppScope; cancelSpy: ReturnType<typeof vi.fn> } {
  const cancelSpy = vi.fn(async () => undefined)
  const streamTurn = vi.fn(async () => ({
    cancel: cancelSpy,
    async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppTextTurnEvent> {
      await new Promise((resolve) => setTimeout(resolve, 200))
      yield { type: 'delta', text: '{"title":"Late","date":"2026-12-19"}', traceId: 't', sequence: '1', itemIndex: 0 }
      yield { type: 'completed', finishReason: 'stop', traceId: 't', sequence: '2' }
    },
  }))
  const scope: NimiAppScope = {
    viewKey: 'acct-alice',
    signal: new AbortController().signal,
    features: {} as NimiAppScope['features'],
    client: {
      ai: { text: { streamTurn } },
    } as unknown as NimiAppScope['client'],
  }
  return { scope, cancelSpy }
}

describe('Nimi PC Calendar Backup & Scope Safety', () => {
  const localStorageMock = createLocalStorageMock()

  beforeEach(() => {
    localStorageMock.reset()
    localStorageMock.install()
    window.localStorage.clear()
    useCalendarStore.persist.setOptions({ name: 'calino-storage' })
    setRequireRuntimeOverride(null)
    useCalendarStore.setState({
      events: [],
      calendars: [
        {
          id: 'default',
          name: 'Offline calendar',
          color: '#4285F4',
          isVisible: true,
          isDefault: true,
          showTasksInViews: true,
        },
      ],
      categories: [],
      autoCategoryRules: [],
    })
  })

  afterEach(() => {
    abortAllNimiPlannerStreams()
    setRequireRuntimeOverride(null)
    localStorageMock.reset()
  })

  it('starts passively without calling requireNimiRuntime, openCenter, or mutating local events', () => {
    const requireSpy = vi.fn()
    setRequireRuntimeOverride(requireSpy)
    useCalendarStore.getState().addEvent(makeEvent('local-1', 'Morning Standup'))

    const { shell, openCenter } = createFakeShellElement()
    const controller = new NimiCalendarSyncController()
    controller.attachShell(shell)

    expect(requireSpy).not.toHaveBeenCalled()
    expect(openCenter).not.toHaveBeenCalled()
    expect(controller.getSnapshot().connected).toBe(false)
    expect(controller.getSnapshot().syncState).toBe('idle')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['local-1'])
    controller.stop()
  })

  it('preserves local calendar on connect and performs backup/restore only on explicit user action', async () => {
    const mem = createInMemoryRuntimeStorage()
    const remotePayload: CalinoBackupPayload = {
      format: 'calino.nimi-backup/v1',
      schemaVersion: 1,
      revision: 3,
      updatedAt: '2026-12-18T00:00:00.000Z',
      clientId: 'pc-1',
      summary: { eventCount: 1, calendarCount: 1, categoryCount: 0 },
      data: {
        calendars: useCalendarStore.getState().calendars,
        events: [makeEvent('remote-ev-1', 'Account Meeting')],
        categories: [],
        autoCategoryRules: [],
      },
    }
    mem.jsonDocs.set(CALINO_BACKUP_JSON_PATH, remotePayload)
    useCalendarStore.getState().addEvent(makeEvent('local-ev-1', 'Local Draft'))

    const scope: NimiAppScope = {
      viewKey: 'acct-alice',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: mem.storage } as unknown as NimiAppScope['client'],
    }
    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const { shell, dispatchScope } = createFakeShellElement()
    const controller = new NimiCalendarSyncController()
    controller.attachShell(shell)

    // Connecting passively caches backup metadata without overwriting local events or opening dialogs.
    dispatchScope(scope, 'acct-alice', { retained: true, reason: 'connected' })
    await vi.waitFor(() => {
      expect(controller.getSnapshot().revision).toBe(3)
    })
    expect(controller.getSnapshot().remoteSummary?.eventCount).toBe(1)
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['local-ev-1'])

    // Explicit user restore applies remote backup into the calendar store.
    const restored = await controller.restoreFromNimiPc()
    expect(restored).toBe('restored')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['remote-ev-1'])

    // Explicit user backup writes current calendar with next revision.
    useCalendarStore.getState().addEvent(makeEvent('local-ev-2', 'Added After Restore'))
    const backedUp = await controller.backupToNimiPc()
    expect(backedUp).toBe(true)
    expect(controller.getSnapshot().revision).toBe(4)
    const saved = await readCalinoBackup(mem.storage)
    expect(saved?.data.events.map((e) => e.id)).toEqual(['remote-ev-1', 'local-ev-2'])

    controller.stop()
  })

  it('preserves active calendar events and retained metadata on transient disconnect while aborting AI streams', async () => {
    const mem = createInMemoryRuntimeStorage()
    const remotePayload: CalinoBackupPayload = {
      format: 'calino.nimi-backup/v1',
      schemaVersion: 1,
      revision: 2,
      updatedAt: '2026-12-18T08:00:00.000Z',
      clientId: 'pc-1',
      summary: { eventCount: 1, calendarCount: 1, categoryCount: 0 },
      data: {
        calendars: useCalendarStore.getState().calendars,
        events: [makeEvent('ev-keep-1', 'Team Sync')],
        categories: [],
        autoCategoryRules: [],
      },
    }
    mem.jsonDocs.set(CALINO_BACKUP_JSON_PATH, remotePayload)
    useCalendarStore.getState().addEvent(makeEvent('ev-keep-1', 'Team Sync'))

    const scope: NimiAppScope = {
      viewKey: 'acct-alice',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: mem.storage } as unknown as NimiAppScope['client'],
    }
    const { shell, dispatchScope } = createFakeShellElement()
    const controller = new NimiCalendarSyncController()
    controller.attachShell(shell)

    dispatchScope(scope, 'acct-alice', { retained: true, reason: 'connected' })
    await vi.waitFor(() => {
      expect(controller.getSnapshot().revision).toBe(2)
    })

    // Start an in-flight AI stream.
    const slow = createSlowPlannerScope()
    setRequireRuntimeOverride(async () => ({ ok: true, scope: slow.scope }))
    const streamPromise = streamParseScheduleEvent({
      prompt: 'Lunch tomorrow at noon',
      referenceDate: new Date('2026-12-18T10:00:00'),
      timezone: 'UTC',
    })
    await vi.waitFor(() => {
      expect(slow.scope.client.ai.text.streamTurn).toHaveBeenCalledTimes(1)
    })

    // Transient disconnect: abort in-flight streams, preserve local calendar & retained metadata.
    dispatchScope(null, 'acct-alice', { retained: true, reason: 'transient-disconnect' })

    const streamResult = await streamPromise
    expect(streamResult.status).toBe('cancelled')
    expect(slow.cancelSpy).toHaveBeenCalled()
    expect(controller.getSnapshot().connected).toBe(false)
    expect(controller.getSnapshot().viewKey).toBe('acct-alice')
    expect(controller.getSnapshot().revision).toBe(2)
    expect(controller.getSnapshot().remoteSummary?.eventCount).toBe(1)
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['ev-keep-1'])

    controller.stop()
  })

  it('clears only private backup metadata cache on explicit sign-out or revocation without wiping active events', async () => {
    const mem = createInMemoryRuntimeStorage()
    const remotePayload: CalinoBackupPayload = {
      format: 'calino.nimi-backup/v1',
      schemaVersion: 1,
      revision: 5,
      updatedAt: '2026-12-18T09:00:00.000Z',
      clientId: 'pc-1',
      summary: { eventCount: 2, calendarCount: 1, categoryCount: 0 },
      data: {
        calendars: useCalendarStore.getState().calendars,
        events: [makeEvent('ev-1', 'Planning'), makeEvent('ev-2', 'Review')],
        categories: [],
        autoCategoryRules: [],
      },
    }
    mem.jsonDocs.set(CALINO_BACKUP_JSON_PATH, remotePayload)
    useCalendarStore.getState().addEvent(makeEvent('ev-1', 'Planning'))

    const scope: NimiAppScope = {
      viewKey: 'acct-alice',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: mem.storage } as unknown as NimiAppScope['client'],
    }
    const { shell, dispatchScope, dispatchRevoked } = createFakeShellElement()
    const controller = new NimiCalendarSyncController()
    controller.attachShell(shell)

    dispatchScope(scope, 'acct-alice', { retained: true, reason: 'connected' })
    await vi.waitFor(() => {
      expect(controller.getSnapshot().revision).toBe(5)
    })

    // Explicit sign-out clears private backup metadata cache, never active calendar events.
    dispatchScope(null, null, { retained: false, reason: 'signed-out' })
    expect(controller.getSnapshot().connected).toBe(false)
    expect(controller.getSnapshot().viewKey).toBeNull()
    expect(controller.getSnapshot().accountLabel).toBeNull()
    expect(controller.getSnapshot().revision).toBe(0)
    expect(controller.getSnapshot().lastConfirmedAt).toBeNull()
    expect(controller.getSnapshot().remoteSummary).toBeNull()
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['ev-1'])

    // Reconnect and test nimi:revoked as well.
    dispatchScope(scope, 'acct-alice', { retained: true, reason: 'connected' })
    await vi.waitFor(() => {
      expect(controller.getSnapshot().revision).toBe(5)
    })
    dispatchRevoked()
    expect(controller.getSnapshot().connected).toBe(false)
    expect(controller.getSnapshot().revision).toBe(0)
    expect(controller.getSnapshot().remoteSummary).toBeNull()
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['ev-1'])

    controller.stop()
  })

  it('classifies transient vs explicit disconnect reasons accurately', () => {
    expect(shouldClearPrivateAccountCache({ retained: true, reason: 'transient-disconnect' })).toBe(
      false
    )
    expect(shouldClearPrivateAccountCache({ retained: true })).toBe(false)
    expect(shouldClearPrivateAccountCache({ reason: 'transient-disconnect' })).toBe(false)
    expect(shouldClearPrivateAccountCache({})).toBe(false)
    // Explicit signed-out and revoked always clear private account caches regardless of retained flag.
    expect(shouldClearPrivateAccountCache({ retained: true, reason: 'signed-out' })).toBe(true)
    expect(shouldClearPrivateAccountCache({ retained: true, reason: 'revoked' })).toBe(true)
    expect(shouldClearPrivateAccountCache({ retained: false, reason: 'signed-out' })).toBe(true)
    expect(shouldClearPrivateAccountCache({ retained: false, reason: 'revoked' })).toBe(true)
    expect(shouldClearPrivateAccountCache({ reason: 'revoked' })).toBe(true)
    expect(shouldClearPrivateAccountCache({ reason: 'manual-disconnect' })).toBe(true)
    expect(shouldClearPrivateAccountCache({ reason: 'session-changed' })).toBe(true)

    expect(shouldIsolateRestoredWorkspace({ retained: true, reason: 'transient-disconnect' })).toBe(
      false
    )
    expect(shouldIsolateRestoredWorkspace({ retained: false, reason: 'manual-disconnect' })).toBe(
      false
    )
    expect(shouldIsolateRestoredWorkspace({ retained: false, reason: 'signed-out' })).toBe(true)
    expect(shouldIsolateRestoredWorkspace({ retained: true, reason: 'signed-out' })).toBe(true)
    expect(shouldIsolateRestoredWorkspace({ retained: false, reason: 'revoked' })).toBe(true)
    expect(shouldIsolateRestoredWorkspace({ retained: false, reason: 'session-changed' })).toBe(
      true
    )
  })

  it('isolates restored calendars cleanly across cross-account viewKey switch, sign-out, and reload', async () => {
    const aliceMem = createInMemoryRuntimeStorage()
    const bobMem = createInMemoryRuntimeStorage()

    const aliceBackup: CalinoBackupPayload = {
      format: 'calino.nimi-backup/v1',
      schemaVersion: 1,
      revision: 4,
      updatedAt: '2026-12-18T10:00:00.000Z',
      clientId: 'pc-alice',
      summary: { eventCount: 1, calendarCount: 1, categoryCount: 0 },
      data: {
        calendars: useCalendarStore.getState().calendars,
        events: [makeEvent('alice-secret-1', 'Alice Private Roadmap')],
        categories: [],
        autoCategoryRules: [],
      },
    }
    const bobBackup: CalinoBackupPayload = {
      format: 'calino.nimi-backup/v1',
      schemaVersion: 1,
      revision: 7,
      updatedAt: '2026-12-18T11:00:00.000Z',
      clientId: 'pc-bob',
      summary: { eventCount: 1, calendarCount: 1, categoryCount: 0 },
      data: {
        calendars: useCalendarStore.getState().calendars,
        events: [makeEvent('bob-event-1', 'Bob Design Critique')],
        categories: [],
        autoCategoryRules: [],
      },
    }
    aliceMem.jsonDocs.set(CALINO_BACKUP_JSON_PATH, aliceBackup)
    bobMem.jsonDocs.set(CALINO_BACKUP_JSON_PATH, bobBackup)

    const aliceScope: NimiAppScope = {
      viewKey: 'acct-alice',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: aliceMem.storage } as unknown as NimiAppScope['client'],
    }
    const bobScope: NimiAppScope = {
      viewKey: 'acct-bob',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: bobMem.storage } as unknown as NimiAppScope['client'],
    }

    const { shell, dispatchScope } = createFakeShellElement()
    const controller = new NimiCalendarSyncController()
    controller.attachShell(shell)

    // 1. Alice connects and explicitly restores Alice's private backup.
    dispatchScope(aliceScope, 'acct-alice', { retained: true, reason: 'connected' })
    setRequireRuntimeOverride(async () => ({ ok: true, scope: aliceScope }))
    await expect(controller.restoreFromNimiPc()).resolves.toBe('restored')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['alice-secret-1'])
    expect(window.localStorage.getItem('calino-storage')).not.toContain('alice-secret-1')

    // 2. Transient disconnect preserves Alice's restored calendar & retained metadata.
    dispatchScope(null, 'acct-alice', { retained: true, reason: 'transient-disconnect' })
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['alice-secret-1'])
    expect(controller.getSnapshot().viewKey).toBe('acct-alice')

    // 3. Start an in-flight Alice AI stream, then switch directly to Bob's account.
    const slow = createSlowPlannerScope()
    setRequireRuntimeOverride(async () => ({ ok: true, scope: slow.scope }))
    const streamPromise = streamParseScheduleEvent({
      prompt: 'Alice lunch',
      referenceDate: new Date('2026-12-18T10:00:00'),
      timezone: 'UTC',
    })
    await vi.waitFor(() => {
      expect(slow.scope.client.ai.text.streamTurn).toHaveBeenCalledTimes(1)
    })

    dispatchScope(bobScope, 'acct-bob', { retained: false, reason: 'connected' })

    // In-flight Alice AI stream is aborted, Alice's restored calendar is scrubbed, Bob's metadata loads.
    const streamRes = await streamPromise
    expect(streamRes.status).toBe('cancelled')
    expect(slow.cancelSpy).toHaveBeenCalled()
    expect(useCalendarStore.getState().events).toEqual([])
    expect(window.localStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)).toBeNull()
    await vi.waitFor(() => {
      expect(controller.getSnapshot().revision).toBe(7)
    })
    expect(controller.getSnapshot().viewKey).toBe('acct-bob')

    // 4. Bob explicitly restores Bob's backup, then explicitly signs out -> Bob's restored calendar is scrubbed.
    setRequireRuntimeOverride(async () => ({ ok: true, scope: bobScope }))
    await expect(controller.restoreFromNimiPc()).resolves.toBe('restored')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['bob-event-1'])

    dispatchScope(null, null, { retained: false, reason: 'signed-out' })
    expect(useCalendarStore.getState().events).toEqual([])
    expect(controller.getSnapshot().viewKey).toBeNull()
    expect(controller.getSnapshot().revision).toBe(0)
    expect(window.localStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)).toBeNull()

    // 5. Simulated reload: localStorage still marks workspace as Alice's, fresh controller connects as Bob -> isolated!
    useCalendarStore.getState().addEvent(makeEvent('alice-stale-1', 'Alice Stale After Reload'))
    window.localStorage.setItem(CALINO_WORKSPACE_OWNER_KEY, 'acct-alice')
    const reloadedController = new NimiCalendarSyncController()
    const reloadedShell = createFakeShellElement()
    reloadedController.attachShell(reloadedShell.shell)
    reloadedShell.dispatchScope(bobScope, 'acct-bob', { retained: false, reason: 'connected' })
    expect(useCalendarStore.getState().events).toEqual([])
    expect(window.localStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)).toBe('acct-alice')
    expect(window.localStorage.getItem('calino-storage')).toContain('alice-stale-1')

    controller.stop()
    reloadedController.stop()
  })

  it.each([
    ['signed out', { identity: { status: 'signed-out' }, revoked: false }],
    ['revoked', { identity: { status: 'signed-in', user: { displayName: 'Alice', accountId: 'a' } }, revoked: true }],
    ['different account', { identity: { status: 'signed-in', user: { displayName: 'Bob', accountId: 'b' } }, revoked: false }],
  ] as const)('isolates a restored calendar on late attach when %s', (_, snapshot) => {
    useCalendarStore.getState().addEvent(makeEvent('private', 'Restored event'))
    window.localStorage.setItem(CALINO_WORKSPACE_OWNER_KEY, 'account:a')
    const fake = createFakeShellElement()
    fake.setState(null, { ...snapshot, view: null, runtime: { status: 'disconnected' } })
    const controller = new NimiCalendarSyncController()
    controller.attachShell(fake.shell)
    expect(useCalendarStore.getState().events).toEqual([])
    expect(window.localStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)).toBe('account:a')
    expect(window.localStorage.getItem('calino-storage')).toContain('Restored event')
    controller.stop()
  })

  it('does not erase an unowned local calendar or the same account on late attach', () => {
    useCalendarStore.getState().addEvent(makeEvent('local', 'Local event'))
    const fake = createFakeShellElement()
    const controller = new NimiCalendarSyncController()
    controller.attachShell(fake.shell)
    expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['local'])
    controller.stop()
    window.localStorage.setItem(CALINO_WORKSPACE_OWNER_KEY, 'account:a')
    fake.setState(null, {
      identity: { status: 'signed-in', user: { displayName: 'Alice', accountId: 'a' } },
      runtime: { status: 'disconnected' },
      view: null,
      revoked: false,
    })
    controller.attachShell(fake.shell)
    expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['local'])
    controller.stop()
  })

  it('retains an unidentified Desktop calendar only for the same live identity', async () => {
    const pc = createInMemoryRuntimeStorage()
    pc.jsonDocs.set(CALINO_BACKUP_JSON_PATH, {
      format: 'calino.nimi-backup/v1',
      schemaVersion: 1,
      revision: 1,
      updatedAt: '2026-12-20T12:00:00Z',
      clientId: 'pc',
      summary: { eventCount: 1, calendarCount: 1, categoryCount: 0 },
      data: {
        calendars: useCalendarStore.getState().calendars,
        events: [makeEvent('private', 'Private calendar')],
        categories: [],
        autoCategoryRules: [],
      },
    } satisfies CalinoBackupPayload)
    const scope: NimiAppScope = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: pc.storage } as unknown as NimiAppScope['client'],
    }
    const fake = createFakeShellElement()
    const identity = {
      status: 'signed-in' as const,
      user: { displayName: 'Same name' },
      signal: new AbortController().signal,
    }
    useCalendarStore.getState().addEvent(makeEvent('local', 'Local draft'))
    const local = localStorage.getItem('calino-storage')
    fake.setState(scope, { identity, view: { scope, viewKey: scope.viewKey } })
    const controller = new NimiCalendarSyncController()
    controller.attachShell(fake.shell)
    setRequireRuntimeOverride(async () => ({ ok: true, scope }))
    await expect(controller.restoreFromNimiPc()).resolves.toBe('restored')
    useCalendarStore.getState().addEvent(makeEvent('edit', 'Private edit'))
    expect(localStorage.getItem('calino-storage')).toBe(local)
    expect(localStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)).toBeNull()
    fake.dispatchScope(null, null, { reason: 'transient-disconnect', retained: true })
    const next = { ...scope, viewKey: 'connection-2', signal: new AbortController().signal }
    fake.setState(next, { identity, view: { scope: next, viewKey: next.viewKey } })
    await controller.handleScopeConnected(next)
    expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['private', 'edit'])
    controller.stop()

    const reopened = createFakeShellElement()
    const otherPc = createInMemoryRuntimeStorage()
    const other = {
      ...scope,
      client: { storage: otherPc.storage } as unknown as NimiAppScope['client'],
    }
    reopened.setState(other, {
      identity: { ...identity, signal: new AbortController().signal },
      view: { scope: other, viewKey: 'connection-1' },
    })
    const second = new NimiCalendarSyncController()
    second.attachShell(reopened.shell)
    expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['local'])
    setRequireRuntimeOverride(async () => ({ ok: true, scope: other }))
    await expect(second.backupToNimiPc()).resolves.toBe(true)
    const backup = await readCalinoBackup(otherPc.storage)
    expect(backup?.data.events.map((event) => event.id)).toEqual(['local'])
    second.stop()
  })

  it('does not reopen or overwrite a legacy calendar marked with the same Desktop counter', () => {
    useCalendarStore.getState().addEvent(makeEvent('old', 'Private event'))
    localStorage.setItem(CALINO_WORKSPACE_OWNER_KEY, 'connection-1')
    const original = localStorage.getItem('calino-storage')
    const fake = createFakeShellElement()
    fake.setState(null, {
      identity: { status: 'signed-in', user: { displayName: 'Ada' } },
      view: { scope: null, viewKey: 'connection-1' },
    })
    const controller = new NimiCalendarSyncController()
    controller.attachShell(fake.shell)
    expect(useCalendarStore.getState().events).toEqual([])
    useCalendarStore.getState().addEvent(makeEvent('local', 'New local event'))
    expect(localStorage.getItem('calino-storage')).toBe(original)
    controller.stop()
  })

  it('uses isNimiStorageNotFoundError for missing backups and re-throws non-not-found errors', async () => {
    const notFoundVariants: unknown[] = [
      Object.assign(new Error('not-found'), { code: 'not-found' }),
      Object.assign(new Error('missing'), { reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND' }),
      Object.assign(new Error('missing'), {
        reasonCode: 'ELECTRON_STANDARD_STORAGE_JSON_NOT_FOUND',
      }),
      Object.assign(new Error('grpc not found'), { grpcCode: 5 }),
    ]

    for (const err of notFoundVariants) {
      const storage = {
        readJson: vi.fn(async () => {
          throw err
        }),
        assets: {} as NimiAppScope['client']['storage']['assets'],
      }
      await expect(readCalinoBackup(storage)).resolves.toBeNull()
    }

    const permissionError = Object.assign(new Error('Permission denied'), {
      reasonCode: 'APP_STORAGE_PERMISSION_DENIED',
    })
    const failingStorage = {
      readJson: vi.fn(async () => {
        throw permissionError
      }),
      assets: {} as NimiAppScope['client']['storage']['assets'],
    }
    await expect(readCalinoBackup(failingStorage)).rejects.toThrow('Permission denied')
  })

  it('returns quietly without error state when requireNimiRuntime returns connection-required', async () => {
    const requireMock = vi.fn(
      async (): Promise<NimiRequireRuntimeResult> => ({
        ok: false,
        reason: 'disconnected',
        reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
        prompted: true,
      })
    )
    setRequireRuntimeOverride(requireMock)

    const controller = new NimiCalendarSyncController()
    const backupOk = await controller.backupToNimiPc()
    expect(backupOk).toBe(false)
    expect(controller.getSnapshot().syncState).toBe('idle')
    expect(controller.getSnapshot().lastError).toBeNull()

    const restoreRes = await controller.restoreFromNimiPc()
    expect(restoreRes).toBe('blocked')
    expect(controller.getSnapshot().syncState).toBe('idle')
    expect(controller.getSnapshot().lastError).toBeNull()

    expect(requireMock).toHaveBeenCalledTimes(2)
    expect(requireMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'storage' }))
  })

  it('spills large backups (>200 KiB) into storage.assets with SHA-256 verification', async () => {
    const mem = createInMemoryRuntimeStorage()
    const largeNotes = 'x'.repeat(INLINE_JSON_LIMIT_BYTES + 20_000)
    const payload: CalinoBackupPayload = {
      format: 'calino.nimi-backup/v1',
      schemaVersion: 1,
      revision: 1,
      updatedAt: '2026-12-18T12:00:00.000Z',
      clientId: 'client-big',
      summary: { eventCount: 1, calendarCount: 1, categoryCount: 0 },
      data: {
        calendars: useCalendarStore.getState().calendars,
        events: [{ ...makeEvent('big-1', 'Large Notes Event'), description: largeNotes }],
        categories: [],
        autoCategoryRules: [],
      },
    }

    const writeRes = await writeCalinoBackup(mem.storage, payload)
    expect(writeRes.storedVia).toBe('assets')
    expect(mem.assetsMap.has(CALINO_BACKUP_ASSET_PATH)).toBe(true)

    const restored = await readCalinoBackup(mem.storage)
    expect(restored?.data.events[0].description?.length).toBe(largeNotes.length)

    // Corrupting the asset bytes must fail closed on SHA-256 verification.
    const storedAsset = mem.assetsMap.get(CALINO_BACKUP_ASSET_PATH)!
    storedAsset.bytes = new TextEncoder().encode('{"tampered":true}')
    await expect(readCalinoBackup(mem.storage)).rejects.toThrow(/integrity check failed/i)
  })

  it('resolves Hosted Web view.viewKey vs Desktop scope.viewKey consistently without stale bleed', () => {
    const aliceScope1: NimiAppScope = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: {} as NimiAppScope['client'],
    }
    const bobScope1: NimiAppScope = {
      viewKey: 'connection-2',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: {} as NimiAppScope['client'],
    }

    const fake = createFakeShellElement()
    // 1. Explicit viewKey always wins.
    fake.setState(aliceScope1, {
      identity: { status: 'signed-in', user: { displayName: 'Alice' } },
      view: { viewKey: 'web-1-1', scope: aliceScope1 },
    })
    expect(resolveViewKey(aliceScope1, 'explicit-key', fake.shell)).toBe('explicit-key')

    // 2. Hosted Web matching view.scope === scope prefers view.viewKey.
    expect(resolveViewKey(aliceScope1, undefined, fake.shell)).toBe('web-1-1')

    // 3. Stale view bound to another scope never bleeds into a different live scope.
    expect(resolveViewKey(bobScope1, undefined, fake.shell)).toBe('connection-2')

    // 4. Retained view with null scope still resolves view.viewKey while signed-in.
    fake.setState(aliceScope1, {
      identity: { status: 'signed-in', user: { displayName: 'Alice' } },
      view: { viewKey: 'web-1-1', scope: null },
    })
    expect(resolveViewKey(aliceScope1, undefined, fake.shell)).toBe('web-1-1')

    // 5. Desktop (managed-web) where view is null falls back to scope.viewKey.
    fake.setState(aliceScope1, {
      identity: { status: 'signed-in', user: { displayName: 'Alice' } },
      view: null,
    })
    expect(resolveViewKey(aliceScope1, undefined, fake.shell)).toBe('connection-1')

    // 6. Signed-out snapshot ignores any stale view.
    fake.setState(null, {
      identity: { status: 'signed-out' },
      view: { viewKey: 'web-1-1', scope: null },
    })
    expect(resolveViewKey(bobScope1, undefined, fake.shell)).toBe('connection-2')

    // 7. Only an authenticated account ID can address a persistent workspace.
    expect(
      resolveWorkspaceOwnerKey('web-1-1', {
        webView: null,
        pendingRevocation: false,
        identity: {
          status: 'signed-in',
          user: { displayName: 'Alice', accountId: 'acct-uuid-1' },
          viewKey: 'identity-1',
          signal: new AbortController().signal,
        },
        runtime: { status: 'disconnected' },
        busy: 'none',
        issue: null,
        revoked: false,
        view: null,
      })
    ).toBe('account:acct-uuid-1')
    expect(resolveWorkspaceOwnerKey('web-1-1', null)).toBe('session:web-1-1')
  })

  it('preserves Hosted Web restored calendar across pre-connected attachShell, restore, transient disconnect, reconnect (connection-1 -> connection-2), and backup', async () => {
    const mem = createInMemoryRuntimeStorage()
    const remotePayload: CalinoBackupPayload = {
      format: 'calino.nimi-backup/v1',
      schemaVersion: 1,
      revision: 6,
      updatedAt: '2026-12-19T08:00:00.000Z',
      clientId: 'pc-hosted-web',
      summary: { eventCount: 2, calendarCount: 1, categoryCount: 0 },
      data: {
        calendars: useCalendarStore.getState().calendars,
        events: [
          makeEvent('hw-ev-1', 'Hosted Web Standup'),
          makeEvent('hw-ev-2', 'Hosted Web Design Review'),
        ],
        categories: [],
        autoCategoryRules: [],
      },
    }
    mem.jsonDocs.set(CALINO_BACKUP_JSON_PATH, remotePayload)

    const conn1Scope: NimiAppScope = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: mem.storage } as unknown as NimiAppScope['client'],
    }
    const conn2Scope: NimiAppScope = {
      viewKey: 'connection-2',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: mem.storage } as unknown as NimiAppScope['client'],
    }

    const fake = createFakeShellElement()
    // Pre-connected Hosted Web shell before attachShell: scope.viewKey is 'connection-1', view.viewKey is 'web-1-1'.
    fake.setState(conn1Scope, {
      revoked: false,
      identity: { status: 'signed-in', user: { displayName: 'Alice' } },
      runtime: { status: 'connected', scope: conn1Scope },
      view: { viewKey: 'web-1-1', scope: conn1Scope },
    })

    const controller = new NimiCalendarSyncController()
    controller.attachShell(fake.shell)

    // Pre-connected attachShell must resolve stable 'web-1-1', NOT 'connection-1'.
    await vi.waitFor(() => {
      expect(controller.getSnapshot().revision).toBe(6)
    })
    expect(controller.getSnapshot().viewKey).toBe('web-1-1')

    // A view counter without a durable account ID stays in memory.
    setRequireRuntimeOverride(async () => ({ ok: true, scope: conn1Scope }))
    await expect(controller.restoreFromNimiPc()).resolves.toBe('restored')
    expect(controller.getSnapshot().viewKey).toBe('web-1-1')
    expect(window.localStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)).toBeNull()
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['hw-ev-1', 'hw-ev-2'])

    // Retained transient disconnect keeps restored events and viewKey 'web-1-1'.
    fake.dispatchScope(null, 'web-1-1', {
      retained: true,
      reason: 'transient-disconnect',
      view: { viewKey: 'web-1-1', scope: null },
    })
    expect(controller.getSnapshot().connected).toBe(false)
    expect(controller.getSnapshot().viewKey).toBe('web-1-1')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['hw-ev-1', 'hw-ev-2'])

    // Reconnect under new per-connection scope ('connection-2') on the same Hosted Web view ('web-1-1').
    fake.dispatchScope(conn2Scope, 'web-1-1', {
      retained: true,
      reason: 'connected',
      view: { viewKey: 'web-1-1', scope: conn2Scope },
    })
    await vi.waitFor(() => {
      expect(controller.getSnapshot().connected).toBe(true)
    })
    expect(controller.getSnapshot().viewKey).toBe('web-1-1')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['hw-ev-1', 'hw-ev-2'])

    // User adds an event after reconnect and clicks Backup -> MUST NOT wipe restored calendar!
    useCalendarStore.getState().addEvent(makeEvent('hw-ev-3', 'Added After Reconnect'))
    setRequireRuntimeOverride(async () => ({ ok: true, scope: conn2Scope }))
    await expect(controller.backupToNimiPc()).resolves.toBe(true)

    expect(controller.getSnapshot().viewKey).toBe('web-1-1')
    expect(controller.getSnapshot().revision).toBe(7)
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual([
      'hw-ev-1',
      'hw-ev-2',
      'hw-ev-3',
    ])
    const saved = await readCalinoBackup(mem.storage)
    expect(saved?.revision).toBe(7)
    expect(saved?.data.events.map((e) => e.id)).toEqual(['hw-ev-1', 'hw-ev-2', 'hw-ev-3'])

    controller.stop()
  })

  it('clears Hosted Web restored workspace and isolates backups across web-1-1 -> web-2-1 account switch and cross-reload accountId change', async () => {
    const aliceMem = createInMemoryRuntimeStorage()
    const bobMem = createInMemoryRuntimeStorage()

    const aliceBackup: CalinoBackupPayload = {
      format: 'calino.nimi-backup/v1',
      schemaVersion: 1,
      revision: 3,
      updatedAt: '2026-12-19T09:00:00.000Z',
      clientId: 'pc-alice',
      summary: { eventCount: 1, calendarCount: 1, categoryCount: 0 },
      data: {
        calendars: useCalendarStore.getState().calendars,
        events: [makeEvent('alice-hw-1', 'Alice Hosted Web Private')],
        categories: [],
        autoCategoryRules: [],
      },
    }
    aliceMem.jsonDocs.set(CALINO_BACKUP_JSON_PATH, aliceBackup)

    const aliceScope: NimiAppScope = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: aliceMem.storage } as unknown as NimiAppScope['client'],
    }
    const bobScope: NimiAppScope = {
      viewKey: 'connection-2',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: bobMem.storage } as unknown as NimiAppScope['client'],
    }

    const fake = createFakeShellElement()
    const controller = new NimiCalendarSyncController()
    controller.attachShell(fake.shell)

    // 1. Alice connects on web-1-1 and restores Alice's calendar.
    fake.dispatchScope(aliceScope, 'web-1-1', {
      retained: false,
      reason: 'connected',
      view: { viewKey: 'web-1-1', scope: aliceScope },
    })
    setRequireRuntimeOverride(async () => ({ ok: true, scope: aliceScope }))
    await expect(controller.restoreFromNimiPc()).resolves.toBe('restored')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['alice-hw-1'])

    // 2. Switch to Bob on web-2-1 -> Alice's restored workspace must be wiped and NEVER backed up to Bob.
    fake.dispatchScope(bobScope, 'web-2-1', {
      retained: false,
      reason: 'connected',
      displayName: 'Bob',
      view: { viewKey: 'web-2-1', scope: bobScope },
    })
    expect(useCalendarStore.getState().events).toEqual([])
    expect(window.localStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)).toBeNull()
    expect(controller.getSnapshot().viewKey).toBe('web-2-1')

    useCalendarStore.getState().addEvent(makeEvent('bob-hw-1', 'Bob Fresh Event'))
    setRequireRuntimeOverride(async () => ({ ok: true, scope: bobScope }))
    await expect(controller.backupToNimiPc()).resolves.toBe(true)
    const bobSaved = await readCalinoBackup(bobMem.storage)
    expect(bobSaved?.revision).toBe(1)
    expect(bobSaved?.data.events.map((e) => e.id)).toEqual(['bob-hw-1'])
    controller.stop()

    // 3. Cross-reload isolation with accountId even when fresh page loads reuse 'web-1-1' and 'connection-1'.
    const reload1Shell = createFakeShellElement()
    const reload1Controller = new NimiCalendarSyncController()
    reload1Controller.attachShell(reload1Shell.shell)
    reload1Shell.dispatchScope(aliceScope, 'web-1-1', {
      retained: false,
      reason: 'connected',
      displayName: 'Alice',
      accountId: 'user-alice',
      view: { viewKey: 'web-1-1', scope: aliceScope },
    })
    setRequireRuntimeOverride(async () => ({ ok: true, scope: aliceScope }))
    await expect(reload1Controller.restoreFromNimiPc()).resolves.toBe('restored')
    expect(window.localStorage.getItem('calino-storage:account:user-alice')).toContain('alice-hw-1')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['alice-hw-1'])
    reload1Controller.stop()

    // Fresh page load where Bob signs in and also gets counter 'web-1-1' / 'connection-1'.
    const bobReloadScope: NimiAppScope = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: bobMem.storage } as unknown as NimiAppScope['client'],
    }
    const reload2Shell = createFakeShellElement()
    const reload2Controller = new NimiCalendarSyncController()
    reload2Controller.attachShell(reload2Shell.shell)
    reload2Shell.dispatchScope(bobReloadScope, 'web-1-1', {
      retained: false,
      reason: 'connected',
      displayName: 'Bob',
      accountId: 'user-bob',
      view: { viewKey: 'web-1-1', scope: bobReloadScope },
    })
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['bob-hw-1'])
    expect(window.localStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)).toBeNull()
    reload2Controller.stop()
    reload1Controller.attachShell(reload1Shell.shell)
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['alice-hw-1'])
    reload1Controller.stop()
  })

  it('clears restored workspace and stale lastError/lastConfirmedAt on nimi:state-change-only explicit signed-out after manual-disconnect or revoked', async () => {
    const mem = createInMemoryRuntimeStorage()
    const aliceBackup: CalinoBackupPayload = {
      format: 'calino.nimi-backup/v1',
      schemaVersion: 1,
      revision: 2,
      updatedAt: '2026-12-19T10:00:00.000Z',
      clientId: 'pc-alice',
      summary: { eventCount: 1, calendarCount: 1, categoryCount: 0 },
      data: {
        calendars: useCalendarStore.getState().calendars,
        events: [makeEvent('alice-priv-1', 'Alice Private Event')],
        categories: [],
        autoCategoryRules: [],
      },
    }
    mem.jsonDocs.set(CALINO_BACKUP_JSON_PATH, aliceBackup)

    const aliceScope: NimiAppScope = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: mem.storage } as unknown as NimiAppScope['client'],
    }

    const fake = createFakeShellElement()
    const controller = new NimiCalendarSyncController()
    controller.attachShell(fake.shell)

    // Scenario A: manual-disconnect -> backup error -> nimi:state-change-only explicit signed-out.
    fake.dispatchScope(aliceScope, 'web-1-1', {
      retained: false,
      reason: 'connected',
      displayName: 'Alice',
      accountId: 'user-alice',
      view: { viewKey: 'web-1-1', scope: aliceScope },
    })
    setRequireRuntimeOverride(async () => ({ ok: true, scope: aliceScope }))
    await expect(controller.restoreFromNimiPc()).resolves.toBe('restored')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['alice-priv-1'])
    expect(controller.getSnapshot().lastConfirmedAt).toBe('2026-12-19T10:00:00.000Z')

    // Manual disconnect keeps restored workspace while still signed in.
    fake.dispatchScope(null, null, { retained: false, reason: 'manual-disconnect' })
    fake.dispatchDisconnected({ manual: true, retained: false })
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['alice-priv-1'])
    expect(window.localStorage.getItem('calino-storage:account:user-alice')).toContain('alice-priv-1')

    // Trigger a stale backup error while disconnected (e.g. non-connection-required failure).
    setRequireRuntimeOverride(
      async () =>
        ({
          ok: false,
          reason: 'unavailable',
          reasonCode: 'UNEXPECTED_ERROR',
          prompted: false,
        }) as unknown as NimiRequireRuntimeResult
    )
    await expect(controller.backupToNimiPc()).resolves.toBe(false)
    expect(controller.getSnapshot().syncState).toBe('error')
    expect(controller.getSnapshot().lastError).not.toBeNull()

    // Explicit sign-out emits ONLY nimi:state-change (no nimi:scope-change because scope/viewKey are already null).
    fake.setState(null, {
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      revoked: false,
      issue: null,
      view: null,
    })
    fake.dispatchStateChange()

    expect(useCalendarStore.getState().events).toEqual([])
    expect(window.localStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)).toBeNull()
    expect(controller.getSnapshot().syncState).toBe('idle')
    expect(controller.getSnapshot().lastError).toBeNull()
    expect(controller.getSnapshot().lastConfirmedAt).toBeNull()
    expect(controller.getSnapshot().viewKey).toBeNull()

    // Scenario B: revoked -> stale error -> nimi:state-change-only explicit signed-out.
    fake.dispatchScope(aliceScope, 'web-1-2', {
      retained: false,
      reason: 'connected',
      displayName: 'Alice',
      accountId: 'user-alice',
      view: { viewKey: 'web-1-2', scope: aliceScope },
    })
    setRequireRuntimeOverride(async () => ({ ok: true, scope: aliceScope }))
    await expect(controller.restoreFromNimiPc()).resolves.toBe('restored')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['alice-priv-1'])

    // Revocation while signed-in clears restored workspace & metadata.
    fake.dispatchRevoked({ keepSignedIn: true, revoked: true })
    expect(useCalendarStore.getState().events).toEqual([])
    expect(controller.getSnapshot().lastConfirmedAt).toBeNull()

    // Suppose a stale backup error occurs while revoked before explicit sign-out.
    setRequireRuntimeOverride(
      async () =>
        ({
          ok: false,
          reason: 'revoked',
          reasonCode: 'REVOKED_ERROR',
          prompted: false,
        }) as unknown as NimiRequireRuntimeResult
    )
    await expect(controller.backupToNimiPc()).resolves.toBe(false)
    expect(controller.getSnapshot().syncState).toBe('error')
    expect(controller.getSnapshot().lastError).not.toBeNull()

    // Explicit sign-out via nimi:state-change-only must clear stale lastError & return to idle.
    fake.dispatchStateChange({
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      revoked: false,
      issue: null,
      view: null,
    })
    expect(controller.getSnapshot().syncState).toBe('idle')
    expect(controller.getSnapshot().lastError).toBeNull()
    expect(controller.getSnapshot().lastConfirmedAt).toBeNull()
    expect(controller.getSnapshot().viewKey).toBeNull()
    expect(window.localStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)).toBeNull()

    // Scenario C: nimi:state-change-only revocation (revoked / revocation reasonCode) clears restored workspace & lastConfirmedAt.
    fake.dispatchScope(aliceScope, 'web-1-3', {
      retained: false,
      reason: 'connected',
      displayName: 'Alice',
      accountId: 'user-alice',
      view: { viewKey: 'web-1-3', scope: aliceScope },
    })
    setRequireRuntimeOverride(async () => ({ ok: true, scope: aliceScope }))
    await expect(controller.restoreFromNimiPc()).resolves.toBe('restored')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['alice-priv-1'])
    expect(controller.getSnapshot().lastConfirmedAt).toBe('2026-12-19T10:00:00.000Z')

    fake.dispatchStateChange({
      identity: { status: 'signed-in', user: { displayName: 'Alice', accountId: 'user-alice' } },
      runtime: { status: 'disconnected' },
      revoked: true,
      issue: { reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED', message: 'Paused' },
      view: null,
    })
    expect(useCalendarStore.getState().events).toEqual([])
    expect(controller.getSnapshot().lastConfirmedAt).toBeNull()
    expect(controller.getSnapshot().viewKey).toBeNull()
    expect(controller.getSnapshot().accountLabel).toBeNull()
    expect(window.localStorage.getItem(CALINO_WORKSPACE_OWNER_KEY)).toBeNull()

    controller.stop()
  })
})
