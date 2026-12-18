import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NimiAppScope, NimiShellElement } from '@nimiplatform/app-shell'
import { useCalendarStore } from '@/store/calendarStore'
import type { CalendarEvent } from '@/types'
import { setRequireRuntimeOverride } from '../env'
import {
  CALINO_BACKUP_ASSET_PATH,
  CALINO_BACKUP_JSON_PATH,
  INLINE_JSON_LIMIT_BYTES,
  NimiCalendarSyncController,
  computePrefixedSha256,
  readCalinoBackup,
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
          if (!item) throw new Error('NOT_FOUND')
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
          if (!item) throw new Error('NOT_FOUND')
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
  dispatchScope: (scope: NimiAppScope | null, viewKey: string | null) => void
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
    dispatchScope(scope, viewKey) {
      ;(el as { scope: NimiAppScope | null }).scope = scope
      ;(el as { snapshot: unknown }).snapshot = scope
        ? { identity: { status: 'signed-in', user: { displayName: 'Alice' } } }
        : { identity: { status: 'signed-out' } }
      el.dispatchEvent(new CustomEvent('nimi:scope-change', { detail: { scope, viewKey } }))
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

describe('Nimi PC Calendar Backup & Guest Isolation', () => {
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
    setRequireRuntimeOverride(null)
  })

  it('starts silently in Guest Preview without calling requireNimiRuntime or openCenter', () => {
    const requireSpy = vi.fn()
    setRequireRuntimeOverride(requireSpy)

    const { shell, openCenter } = createFakeShellElement()
    const controller = new NimiCalendarSyncController()
    controller.attachShell(shell)

    expect(requireSpy).not.toHaveBeenCalled()
    expect(openCenter).not.toHaveBeenCalled()
    expect(controller.getSnapshot().workspaceOwner).toBe('guest')
    expect(controller.getSnapshot().syncState).toBe('guest-local')
    controller.stop()
  })

  it('enforces strict guest isolation on connect, prompts explicitly, and purges authenticated state on revocation', async () => {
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

    // Populate a guest local event before connecting.
    useCalendarStore.getState().addEvent(makeEvent('guest-ev-1', 'Guest Local Draft'))

    const scope: NimiAppScope = {
      viewKey: 'acct-alice',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: mem.storage } as unknown as NimiAppScope['client'],
    }
    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const { shell, dispatchScope, dispatchRevoked } = createFakeShellElement()
    const controller = new NimiCalendarSyncController()
    controller.attachShell(shell)

    // Connect account while guest draft exists.
    dispatchScope(scope, 'acct-alice')
    await vi.waitFor(() => {
      expect(controller.getSnapshot().syncState).toBe('needs-guest-decision')
    })

    // Strict isolation: neither remote nor guest data was silently merged or overwritten.
    expect(controller.getSnapshot().pendingGuestDecision?.guestEventCount).toBe(1)
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['guest-ev-1'])

    // User explicitly chooses to load Nimi PC backup & stash guest draft separately.
    controller.loadRemoteBackupAndStashGuest()
    expect(controller.getSnapshot().workspaceOwner).toBe('nimi-account')
    expect(controller.getSnapshot().syncState).toBe('confirmed')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['remote-ev-1'])

    // Revocation must purge authenticated account events and restore isolated guest draft!
    dispatchRevoked()
    expect(controller.getSnapshot().connected).toBe(false)
    expect(controller.getSnapshot().workspaceOwner).toBe('guest')
    expect(controller.getSnapshot().syncState).toBe('guest-local')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['guest-ev-1'])
    controller.stop()
  })

  it('imports guest events explicitly into Nimi PC backup when user confirms import', async () => {
    const mem = createInMemoryRuntimeStorage()
    useCalendarStore.getState().addEvent(makeEvent('guest-ev-2', 'Guest Planning'))

    const scope: NimiAppScope = {
      viewKey: 'acct-bob',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: { storage: mem.storage } as unknown as NimiAppScope['client'],
    }
    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const { shell, dispatchScope } = createFakeShellElement()
    const controller = new NimiCalendarSyncController()
    controller.attachShell(shell)

    dispatchScope(scope, 'acct-bob')
    await vi.waitFor(() => {
      expect(controller.getSnapshot().pendingGuestDecision).not.toBeNull()
    })

    const ok = await controller.importGuestIntoNimiAccount()
    expect(ok).toBe(true)
    expect(controller.getSnapshot().workspaceOwner).toBe('nimi-account')
    expect(controller.getSnapshot().syncState).toBe('confirmed')
    const saved = await readCalinoBackup(mem.storage)
    expect(saved?.data.events.map((e) => e.id)).toEqual(['guest-ev-2'])
    controller.stop()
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
