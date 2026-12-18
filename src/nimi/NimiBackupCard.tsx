import type { JSX } from 'react'
import { useState } from 'react'
import { showToast } from '@/lib/toast'
import settingsStyles from '@/features/settings/components/Settings.module.css'
import { isZhLocale } from './env'
import { nimiCalendarSync } from './storage-sync'
import { useNimiSync } from './useNimiSync'
import styles from './NimiBackupCard.module.css'

interface NimiBackupCardProps {
  variant: 'sidebar' | 'settings'
}

function formatSyncStatusLine(
  syncState: ReturnType<typeof useNimiSync>['syncState'],
  lastConfirmedAt: string | null,
  eventCount: number | null,
  zh: boolean
): { text: string; tone: 'normal' | 'warning' | 'error' } {
  switch (syncState) {
    case 'confirmed': {
      const timeLabel = lastConfirmedAt
        ? new Date(lastConfirmedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : ''
      const countPart = eventCount !== null ? (zh ? ` · ${eventCount} 条日程` : ` · ${eventCount} events`) : ''
      return {
        text: zh
          ? `已备份至 Nimi PC${timeLabel ? `（${timeLabel}）` : ''}${countPart}`
          : `Backed up to Nimi PC${timeLabel ? ` (${timeLabel})` : ''}${countPart}`,
        tone: 'normal',
      }
    }
    case 'syncing':
      return { text: zh ? '正在备份至 Nimi PC…' : 'Backing up to Nimi PC…', tone: 'normal' }
    case 'hydrating':
      return { text: zh ? '正在读取 Nimi PC 备份…' : 'Checking Nimi PC backup…', tone: 'normal' }
    case 'dirty':
      return {
        text: zh ? '本地有未备份到 Nimi PC 的更改' : 'Local changes not yet backed up to Nimi PC',
        tone: 'warning',
      }
    case 'disconnected-unsynced':
      return {
        text: zh
          ? '已断开 Nimi PC — 改动仅保存在本地，尚未备份'
          : 'Disconnected — local changes are not saved to Nimi PC',
        tone: 'warning',
      }
    case 'needs-guest-decision':
      return {
        text: zh ? '等待确认是否导入本地访客日程' : 'Waiting for guest-calendar import choice',
        tone: 'warning',
      }
    case 'error':
      return {
        text: zh ? 'Nimi PC 备份出错，请重试' : 'Nimi PC backup error — please retry',
        tone: 'error',
      }
    case 'guest-local':
    default:
      return {
        text: zh
          ? '访客本地模式（未同步至 Nimi PC）'
          : 'Guest Preview (local browser only — not synced)',
        tone: 'normal',
      }
  }
}

export function NimiBackupCard({ variant }: NimiBackupCardProps): JSX.Element | null {
  const sync = useNimiSync()
  const [busyAction, setBusyAction] = useState<'backup' | 'restore' | null>(null)
  const zh = isZhLocale()

  if (!sync.nimiMode) return null

  const status = formatSyncStatusLine(
    sync.syncState,
    sync.lastConfirmedAt,
    sync.remoteSummary?.eventCount ?? null,
    zh
  )

  const handleBackup = async (): Promise<void> => {
    setBusyAction('backup')
    try {
      const ok = await nimiCalendarSync.backupToNimiPc()
      if (ok) {
        showToast(zh ? '已将日历备份到 Nimi PC' : 'Calendar backed up to Nimi PC')
      }
    } finally {
      setBusyAction(null)
    }
  }

  const handleRestore = async (): Promise<void> => {
    setBusyAction('restore')
    try {
      const res = await nimiCalendarSync.restoreFromNimiPc()
      if (res === 'restored') {
        showToast(zh ? '已从 Nimi PC 恢复日历备份' : 'Calendar restored from Nimi PC backup')
      } else if (res === 'empty') {
        showToast(zh ? 'Nimi PC 上尚无日历备份' : 'No calendar backup found on Nimi PC yet')
      }
    } finally {
      setBusyAction(null)
    }
  }

  const busy = busyAction !== null || sync.syncState === 'syncing' || sync.syncState === 'hydrating'

  if (variant === 'settings') {
    return (
      <div className={settingsStyles.group} data-component="nimi-pc-backup-settings">
        <div className={settingsStyles.groupLabel}>
          {zh ? 'Nimi PC 日历备份与同步' : 'Nimi PC Calendar Backup & Sync'}
        </div>
        <div className={`${settingsStyles.actionRow} ${settingsStyles.actionRowStacked}`}>
          <div className={settingsStyles.rowInfo}>
            <div className={settingsStyles.rowLabel}>
              {zh ? 'Nimi PC 托管备份' : 'Nimi PC Managed Backup'}
            </div>
            <div className={settingsStyles.rowDesc}>
              {status.text}
              {sync.lastError ? ` (${sync.lastError})` : ''}
            </div>
          </div>
          <div className={`${settingsStyles.rowControl} ${settingsStyles.rowControlGroup}`}>
            <button
              type="button"
              className={settingsStyles.actionBtn}
              onClick={() => void handleBackup()}
              disabled={busy}
              data-action="nimi-backup-save"
            >
              {busyAction === 'backup'
                ? zh
                  ? '备份中…'
                  : 'Saving…'
                : zh
                  ? '立即备份到 Nimi PC'
                  : 'Back up to Nimi PC'}
            </button>
            <button
              type="button"
              className={settingsStyles.actionBtn}
              onClick={() => void handleRestore()}
              disabled={busy}
              data-action="nimi-backup-restore"
            >
              {busyAction === 'restore'
                ? zh
                  ? '恢复中…'
                  : 'Restoring…'
                : zh
                  ? '从 Nimi PC 恢复'
                  : 'Restore from Nimi PC'}
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.sidebarCard} data-component="nimi-pc-backup-card">
      <div className={styles.sidebarHeader}>
        <span className={styles.sidebarTitle}>
          {zh ? 'Nimi PC 备份' : 'Nimi PC Backup'}
        </span>
      </div>
      <div
        className={`${styles.statusText} ${
          status.tone === 'warning'
            ? styles.statusWarning
            : status.tone === 'error'
              ? styles.statusError
              : ''
        }`}
        data-testid="nimi-backup-status"
      >
        {status.text}
      </div>
      <div className={styles.sidebarActions}>
        <button
          type="button"
          className={`${styles.compactBtn} ${styles.compactBtnPrimary}`}
          onClick={() => void handleBackup()}
          disabled={busy}
          data-testid="nimi-backup-save-btn"
        >
          {busyAction === 'backup'
            ? zh
              ? '备份中…'
              : 'Saving…'
            : zh
              ? '备份'
              : 'Back up'}
        </button>
        <button
          type="button"
          className={styles.compactBtn}
          onClick={() => void handleRestore()}
          disabled={busy}
          data-testid="nimi-backup-restore-btn"
        >
          {busyAction === 'restore'
            ? zh
              ? '恢复中…'
              : 'Loading…'
            : zh
              ? '恢复'
              : 'Restore'}
        </button>
      </div>
    </div>
  )
}
