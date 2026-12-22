import type { JSX } from 'react'
import { useState } from 'react'
import { showToast } from '@/lib/toast'
import settingsStyles from '@/features/settings/components/Settings.module.css'
import { isZhLocale } from './env'
import { nimiCalendarSync } from './storage-sync'
import { useNimiSync } from './useNimiSync'

function formatBackupDescription(
  sync: ReturnType<typeof useNimiSync>,
  zh: boolean
): string {
  if (sync.syncState === 'syncing') {
    return zh ? '正在备份至 Nimi PC…' : 'Backing up to Nimi PC…'
  }
  if (sync.syncState === 'hydrating') {
    return zh ? '正在读取 Nimi PC 备份…' : 'Reading backup from Nimi PC…'
  }
  if (sync.syncState === 'error') {
    const base = zh ? 'Nimi PC 备份操作失败，请重试。' : 'Nimi PC backup request failed — please retry.'
    return sync.lastError ? `${base} (${sync.lastError})` : base
  }
  if (sync.lastConfirmedAt) {
    const timeLabel = new Date(sync.lastConfirmedAt).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    })
    const eventCount = sync.remoteSummary?.eventCount ?? null
    const countPart =
      eventCount !== null ? (zh ? ` · ${eventCount} 条日程` : ` · ${eventCount} events`) : ''
    return zh
      ? `最近备份于 ${timeLabel}${countPart}`
      : `Last backup at ${timeLabel}${countPart}`
  }
  return zh
    ? '按需将本地日历、事件与分类快照备份至你的 Nimi PC，或从已保存的备份恢复。'
    : 'Save a snapshot of your local calendars, events, and categories to your Nimi PC, or restore a saved backup on demand.'
}

export function NimiBackupCard(): JSX.Element | null {
  const sync = useNimiSync()
  const [busyAction, setBusyAction] = useState<'backup' | 'restore' | null>(null)
  const zh = isZhLocale()

  if (!sync.nimiMode) return null

  const description = formatBackupDescription(sync, zh)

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

  return (
    <div className={settingsStyles.group} data-component="nimi-pc-backup-settings">
      <div className={settingsStyles.groupLabel}>
        {zh ? 'Nimi PC 日历备份' : 'Nimi PC Calendar Backup'}
      </div>
      <div className={`${settingsStyles.actionRow} ${settingsStyles.actionRowStacked}`}>
        <div className={settingsStyles.rowInfo}>
          <div className={settingsStyles.rowLabel}>
            {zh ? 'Nimi PC 备份与恢复' : 'Nimi PC Backup & Restore'}
          </div>
          <div className={settingsStyles.rowDesc} data-testid="nimi-backup-description">
            {description}
          </div>
          <div className={settingsStyles.rowDesc}>
            {zh
              ? '如果无法确认账号，恢复的日历及后续修改只在本次会话中保留。请在关闭前备份到 Nimi PC。'
              : 'If Calino can’t identify your account, restored calendars and edits last only for this session. Back up to Nimi PC before closing.'}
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
                ? '备份到 Nimi PC'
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
