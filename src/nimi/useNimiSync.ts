import { useLayoutEffect, useSyncExternalStore } from 'react'
import { nimiCalendarSync, type NimiSyncSnapshot } from './storage-sync'

const subscribe = (listener: () => void): (() => void) => nimiCalendarSync.subscribe(listener)
const getSnapshot = (): NimiSyncSnapshot => nimiCalendarSync.getSnapshot()

export function useNimiSync(): NimiSyncSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useStartNimiSync(): void {
  useLayoutEffect(() => {
    nimiCalendarSync.start()
  }, [])
}
