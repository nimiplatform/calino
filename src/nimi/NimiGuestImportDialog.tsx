import type { JSX } from 'react'
import { useState } from 'react'
import { showToast } from '@/lib/toast'
import { isZhLocale } from './env'
import { nimiCalendarSync } from './storage-sync'
import { useNimiSync } from './useNimiSync'
import styles from './NimiBackupCard.module.css'

export function NimiGuestImportDialog(): JSX.Element | null {
  const sync = useNimiSync()
  const [importing, setImporting] = useState(false)
  const decision = sync.pendingGuestDecision
  const zh = isZhLocale()

  if (!decision) return null

  const hasRemote = decision.remoteBackup !== null
  const remoteEvents = decision.remoteBackup?.summary.eventCount ?? 0

  const handleImport = async (): Promise<void> => {
    setImporting(true)
    try {
      const ok = await nimiCalendarSync.importGuestIntoNimiAccount()
      if (ok) {
        showToast(
          zh ? '已导入访客日程并备份至 Nimi PC' : 'Guest events imported and backed up to Nimi PC'
        )
      }
    } finally {
      setImporting(false)
    }
  }

  const handleLoadRemote = (): void => {
    nimiCalendarSync.loadRemoteBackupAndStashGuest()
    showToast(
      hasRemote
        ? zh
          ? '已载入 Nimi PC 日历（访客草稿已隔离保存）'
          : 'Loaded Nimi PC backup (guest draft kept isolated)'
        : zh
          ? '已切换到全新的 Nimi 账号日历（访客草稿已隔离保存）'
          : 'Switched to clean Nimi account workspace (guest draft kept isolated)'
    )
  }

  return (
    <div className={styles.dialogBackdrop} data-component="nimi-guest-import-dialog">
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="nimi-guest-import-title"
      >
        <h2 id="nimi-guest-import-title" className={styles.dialogTitle}>
          {zh ? '发现本地访客日程' : 'Local Guest Calendar Detected'}
        </h2>
        <p className={styles.dialogBody}>
          {zh
            ? '为保护你的账号隐私与数据边界，Calino 不会静默合并访客日程与 Nimi PC 账号数据。请选择处理方式：'
            : 'To keep guest and account calendars strictly isolated, Calino never merges guest data silently. Choose how to proceed:'}
        </p>

        <div className={styles.dialogSummary}>
          <span>
            {zh
              ? `• 当前本地访客日程：${decision.guestEventCount} 条事件，${decision.guestCalendarCount} 个日历`
              : `• Local guest workspace: ${decision.guestEventCount} event(s), ${decision.guestCalendarCount} calendar(s)`}
          </span>
          <span>
            {hasRemote
              ? zh
                ? `• Nimi PC 账号备份：${remoteEvents} 条事件`
                : `• Nimi PC account backup: ${remoteEvents} event(s)`
              : zh
                ? '• Nimi PC 账号备份：暂无备份'
                : '• Nimi PC account backup: No backup yet'}
          </span>
        </div>

        <div className={styles.dialogActions}>
          <button
            type="button"
            className={styles.dialogPrimaryBtn}
            onClick={() => void handleImport()}
            disabled={importing}
            data-testid="nimi-guest-import-confirm"
          >
            {importing
              ? zh
                ? '正在导入并备份…'
                : 'Importing & Backing Up…'
              : hasRemote
                ? zh
                  ? '合并导入访客日程并备份到 Nimi PC'
                  : 'Import & Merge Guest Events into Nimi PC'
                : zh
                  ? '将访客日程导入并备份到 Nimi PC'
                  : 'Import Guest Events to Nimi PC'}
          </button>

          <button
            type="button"
            className={styles.dialogSecondaryBtn}
            onClick={handleLoadRemote}
            disabled={importing}
            data-testid="nimi-guest-load-remote"
          >
            {hasRemote
              ? zh
                ? '仅载入 Nimi PC 备份（隔离保留访客草稿）'
                : 'Load Nimi PC Backup (Keep Guest Draft Isolated)'
              : zh
                ? '使用空白账号日历（隔离保留访客草稿）'
                : 'Start Fresh Nimi Workspace (Keep Guest Draft Isolated)'}
          </button>

          <button
            type="button"
            className={styles.dialogGhostBtn}
            onClick={() => nimiCalendarSync.keepGuestLocalWithoutSync()}
            disabled={importing}
            data-testid="nimi-guest-keep-local"
          >
            {zh ? '暂不同步，继续本地访客模式' : 'Not now — stay in local guest mode'}
          </button>
        </div>
      </div>
    </div>
  )
}
