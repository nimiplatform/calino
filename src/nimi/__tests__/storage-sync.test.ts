import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiAppScope,
  type NimiRequireRuntimeResult,
  type NimiScopeChangeReason,
  type NimiShellElement,
} from '@nimiplatform/app-shell'
import type { NimiLocalAppTextTurnEvent } from '@nimiplatform/sdk/app'
import { useCalendarStore } from '@/store/calendarStore'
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
  shouldClearPrivateAccountCache,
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

function createFakeShellElement(): {
  shell: NimiShellElement
  openCenter: ReturnType<typeof vi.fn>
  dispatchScope: (
    scope: NimiAppScope | null,
    viewKey: string | null,
    options?: { readonly retained?: boolean; readonly reason?: NimiScopeChangeReason }
  ) => void
  dispatchRevoked: () => void
} {
  const el = document.createElement('div') as unknown as NimiShellElement & {
    scope: NimiAppScope | null
    snapshot: { identity: { status: string; user?: { displayName: string } } }
    openCenter: ReturnType<typeof vi.fn>
  }
  const openCenter = vi.fn()
  Object.defineProperty(el, 'ready', { value: true, configurable: true })
  Object.defineProperty(el, 'scope', { value: null, writable: true, configurable: true })
  Object.defineProperty(el, 'snapshot', {
    value: { identity: { status: 'signed-out' } },
    writable: true,
    configurable: true,
  })
  el.openCenter = openCenter

  return {
    shell: el,
    openCenter,
    dispatchScope(scope, viewKey, options = {}) {
      ;(el as { scope: NimiAppScope | null }).scope = scope
      if (scope) {
        ;(el as { snapshot: unknown }).snapshot = {
          identity: { status: 'signed-in', user: { displayName: 'Alice' } },
        }
      } else if (options.retained === false || options.reason === 'signed-out') {
        ;(el as { snapshot: unknown }).snapshot = { identity: { status: 'signed-out' } }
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
    dispatchRevoked() {
      ;(el as { scope: NimiAppScope | null }).scope = null
      ;(el as { snapshot: unknown }).snapshot = { identity: { status: 'signed-out' } }
      el.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode: 'REVOKED' } }))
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
  beforeEach(() => {
    window.localStorage.clear()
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
    expect(shouldClearPrivateAccountCache({ retained: true, reason: 'signed-out' })).toBe(false)
    expect(shouldClearPrivateAccountCache({ reason: 'transient-disconnect' })).toBe(false)
    expect(shouldClearPrivateAccountCache({})).toBe(false)
    expect(shouldClearPrivateAccountCache({ retained: false, reason: 'signed-out' })).toBe(true)
    expect(shouldClearPrivateAccountCache({ retained: false, reason: 'revoked' })).toBe(true)
    expect(shouldClearPrivateAccountCache({ reason: 'revoked' })).toBe(true)
    expect(shouldClearPrivateAccountCache({ reason: 'manual-disconnect' })).toBe(true)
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
})
