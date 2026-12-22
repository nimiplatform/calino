import type { JSX } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useCalendarStore } from '@/store/calendarStore'
import { useSettingsStore } from '@/store/settingsStore'
import { homeTimezone } from '@/lib/homeTimezone'
import { showToast } from '@/lib/toast'
import { isZhLocale, PLANNER_SLOT_ID } from './env'
import { nimiCalendarSync } from './storage-sync'
import {
  buildCalendarEventFromDraft,
  computeBusyHours,
  detectScheduleConflicts,
  findConflictsForDraft,
  resolveDigestRange,
  streamParseScheduleEvent,
  streamScheduleDigest,
  type DigestScope,
  type ParsedScheduleDraft,
} from './planner'
import styles from './NimiAssistantDrawer.module.css'

interface NimiAssistantDrawerProps {
  isOpen: boolean
  onClose: () => void
}

type AssistantTab = 'quick-add' | 'digest'

const QUICK_ADD_EXAMPLES_ZH = [
  '明天下午3点到4点半和产品评审Nimi生态路线图，提醒提前15分钟',
  '每周一上午9:30到10:00团队站会，地点3楼会议室',
]

const QUICK_ADD_EXAMPLES_EN = [
  'Tomorrow 3pm-4:30pm Product roadmap review, remind 15m before',
  'Every Monday 9:30am-10am Team standup at Room B',
]

export function NimiAssistantDrawer({
  isOpen,
  onClose,
}: NimiAssistantDrawerProps): JSX.Element | null {
  const zh = isZhLocale()
  const [activeTab, setActiveTab] = useState<AssistantTab>('quick-add')

  // Quick-add state
  const [prompt, setPrompt] = useState('')
  const [parsing, setParsing] = useState(false)
  const [rawStreamPreview, setRawStreamPreview] = useState('')
  const [draft, setDraft] = useState<ParsedScheduleDraft | null>(null)
  const [parseError, setParseError] = useState<string | null>(null)
  const [targetCalendarId, setTargetCalendarId] = useState<string>('')
  const parseAbortRef = useRef<AbortController | null>(null)

  // Digest state
  const [digestScope, setDigestScope] = useState<DigestScope>('week')
  const [digestStreaming, setDigestStreaming] = useState(false)
  const [digestMarkdown, setDigestMarkdown] = useState('')
  const [digestError, setDigestError] = useState<string | null>(null)
  const digestAbortRef = useRef<AbortController | null>(null)

  const currentDate = useCalendarStore((s) => s.currentDate)
  const calendars = useCalendarStore((s) => s.calendars)
  const rangeExpansionVersion = useCalendarStore((s) => s.rangeExpansionVersion)
  const addEvent = useCalendarStore((s) => s.addEvent)
  const setCurrentDate = useCalendarStore((s) => s.setCurrentDate)
  const setPendingEventPrefill = useCalendarStore((s) => s.setPendingEventPrefill)
  const openModal = useCalendarStore((s) => s.openModal)

  const defaultDuration = useSettingsStore((s) => s.defaultDuration)
  const defaultReminderMinutes = useSettingsStore((s) => s.defaultReminderMinutes)
  const firstDayOfWeek = useSettingsStore((s) => s.firstDayOfWeek)

  const writableCalendars = useMemo(
    () => calendars.filter((cal) => !cal.readOnly),
    [calendars]
  )

  const effectiveCalendarId = useMemo(() => {
    if (targetCalendarId && writableCalendars.some((c) => c.id === targetCalendarId)) {
      return targetCalendarId
    }
    return writableCalendars.find((c) => c.isDefault)?.id ?? writableCalendars[0]?.id ?? 'default'
  }, [targetCalendarId, writableCalendars])

  const digestRange = useMemo(
    () => resolveDigestRange(currentDate, digestScope, firstDayOfWeek),
    [currentDate, digestScope, firstDayOfWeek]
  )

  const rangeEvents = useMemo(() => {
    void rangeExpansionVersion
    return useCalendarStore.getState().getEventsForDateRange(digestRange.start, digestRange.end)
  }, [digestRange.start, digestRange.end, rangeExpansionVersion])

  const rangeConflicts = useMemo(() => detectScheduleConflicts(rangeEvents), [rangeEvents])
  const busyHours = useMemo(() => computeBusyHours(rangeEvents), [rangeEvents])

  const draftConflicts = useMemo(() => {
    if (!draft) return []
    void rangeExpansionVersion
    const dayEvents = useCalendarStore.getState().getEventsForDateRange(draft.date, draft.endDate)
    return findConflictsForDraft(draft, dayEvents)
  }, [draft, rangeExpansionVersion])

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, onClose])

  useEffect(() => {
    let lastViewKey = nimiCalendarSync.getSnapshot().viewKey
    return nimiCalendarSync.subscribe((snapshot) => {
      const nextViewKey = snapshot.viewKey
      if (lastViewKey !== null && nextViewKey !== lastViewKey) {
        parseAbortRef.current?.abort()
        digestAbortRef.current?.abort()
        setParsing(false)
        setDraft(null)
        setRawStreamPreview('')
        setParseError(null)
        setDigestStreaming(false)
        setDigestMarkdown('')
        setDigestError(null)
      }
      lastViewKey = nextViewKey
    })
  }, [])

  useEffect(() => {
    return () => {
      parseAbortRef.current?.abort()
      digestAbortRef.current?.abort()
    }
  }, [])

  if (!isOpen) return null

  const handleParse = async (): Promise<void> => {
    const trimmed = prompt.trim()
    if (!trimmed || parsing) return

    parseAbortRef.current?.abort()
    const controller = new AbortController()
    parseAbortRef.current = controller

    setParsing(true)
    setParseError(null)
    setRawStreamPreview('')
    setDraft(null)

    const result = await streamParseScheduleEvent({
      prompt: trimmed,
      referenceDate: new Date(),
      timezone: homeTimezone(),
      defaultDurationMinutes: defaultDuration,
      defaultReminderMinutes,
      signal: controller.signal,
      onDelta: (_delta, full) => setRawStreamPreview(full),
    })

    setParsing(false)
    if (result.status === 'connection-required' || result.status === 'cancelled') {
      // Nimi Center already opened contextually when connection-required; never show redundant error toasts.
      return
    }
    if (result.status === 'error') {
      setParseError(result.message)
      return
    }
    setDraft(result.data)
  }

  const handleCancelParse = (): void => {
    parseAbortRef.current?.abort()
    setParsing(false)
  }

  const handleConfirmCreate = (): void => {
    if (!draft || !draft.title.trim()) return
    const event = buildCalendarEventFromDraft(draft, effectiveCalendarId)
    addEvent(event)
    setCurrentDate(draft.date)
    showToast(
      zh ? `已添加日程「${event.title}」` : `Added "${event.title}" to calendar`
    )
    setDraft(null)
    setPrompt('')
    setRawStreamPreview('')
  }

  const handleDiscardDraft = (): void => {
    setDraft(null)
    setRawStreamPreview('')
    setParseError(null)
  }

  const handleEditInModal = (): void => {
    if (!draft) return
    setPendingEventPrefill({
      title: draft.title,
      location: draft.location || undefined,
      description: draft.description || undefined,
      start: draft.isAllDay ? draft.date : `${draft.date}T${draft.startTime}`,
      end: draft.isAllDay ? draft.endDate : `${draft.endDate}T${draft.endTime}`,
      allDay: draft.isAllDay,
      kind: draft.eventType,
    })
    openModal(draft.date, draft.endDate, undefined, draft.eventType, undefined, undefined, effectiveCalendarId)
    onClose()
  }

  const handleGenerateDigest = async (): Promise<void> => {
    if (digestStreaming) return
    digestAbortRef.current?.abort()
    const controller = new AbortController()
    digestAbortRef.current = controller

    setDigestStreaming(true)
    setDigestError(null)
    setDigestMarkdown('')

    const result = await streamScheduleDigest({
      scope: digestScope,
      rangeLabel: digestRange.label,
      timezone: homeTimezone(),
      events: rangeEvents,
      calendars,
      conflicts: rangeConflicts,
      signal: controller.signal,
      onDelta: (_delta, full) => setDigestMarkdown(full),
    })

    setDigestStreaming(false)
    if (result.status === 'connection-required' || result.status === 'cancelled') {
      return
    }
    if (result.status === 'error') {
      setDigestError(result.message)
    }
  }

  const handleCancelDigest = (): void => {
    digestAbortRef.current?.abort()
    setDigestStreaming(false)
  }

  const examples = zh ? QUICK_ADD_EXAMPLES_ZH : QUICK_ADD_EXAMPLES_EN

  return (
    <div
      className={styles.backdrop}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      data-component="nimi-assistant-backdrop"
    >
      <aside
        className={styles.drawer}
        role="dialog"
        aria-modal="true"
        aria-label={zh ? 'Nimi AI 日程助手' : 'Nimi AI Schedule Assistant'}
        data-component="nimi-assistant-drawer"
      >
        <div className={styles.header}>
          <div className={styles.headerLeft}>
            <div className={styles.titleRow}>
              <h2 className={styles.title}>
                {zh ? 'AI 日程助手' : 'AI Schedule Assistant'}
              </h2>
            </div>
            <div className={styles.modelPillRow}>
              <nimi-model-pill slot-id={PLANNER_SLOT_ID} />
            </div>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label={zh ? '关闭 AI 日程助手' : 'Close AI Schedule Assistant'}
          >
            ×
          </button>
        </div>

        <div className={styles.tabs} role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'quick-add'}
            className={`${styles.tab} ${activeTab === 'quick-add' ? styles.tabActive : ''}`}
            onClick={() => setActiveTab('quick-add')}
            data-testid="nimi-tab-quick-add"
          >
            {zh ? '自然语言速建' : 'Quick Add'}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'digest'}
            className={`${styles.tab} ${activeTab === 'digest' ? styles.tabActive : ''}`}
            onClick={() => setActiveTab('digest')}
            data-testid="nimi-tab-digest"
          >
            {zh ? '日程规划与摘要' : 'Plan & Digest'}
          </button>
        </div>

        <div className={styles.body}>
          {activeTab === 'quick-add' ? (
            <>
              <div>
                <label className={styles.label} htmlFor="nimi-quick-add-input">
                  {zh ? '用自然语言描述日程' : 'Describe your event in natural language'}
                </label>
                <textarea
                  id="nimi-quick-add-input"
                  className={styles.textarea}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault()
                      void handleParse()
                    }
                  }}
                  placeholder={
                    zh
                      ? '例如：明天下午3点到4点半和产品评审Nimi生态路线图，提醒提前15分钟'
                      : 'e.g. Tomorrow 3pm-4:30pm Product roadmap review, remind 15m before'
                  }
                  data-testid="nimi-quick-add-input"
                />
              </div>

              <div className={styles.examples}>
                {examples.map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    className={styles.exampleChip}
                    onClick={() => setPrompt(sample)}
                  >
                    {sample}
                  </button>
                ))}
              </div>

              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={() => void handleParse()}
                  disabled={parsing || !prompt.trim()}
                  data-testid="nimi-quick-add-parse"
                >
                  {parsing
                    ? zh
                      ? 'AI 解析中…'
                      : 'Parsing…'
                    : zh
                      ? 'AI 解析日程'
                      : 'Parse with AI'}
                </button>
                {parsing && (
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={handleCancelParse}
                    data-testid="nimi-quick-add-cancel"
                  >
                    {zh ? '取消' : 'Cancel'}
                  </button>
                )}
              </div>

              {parsing && rawStreamPreview && (
                <div className={styles.streamHint} aria-live="polite">
                  {rawStreamPreview}
                </div>
              )}

              {parseError && (
                <div className={styles.errorBox} role="alert">
                  {parseError}
                </div>
              )}

              {draft && (
                <div className={styles.previewCard} data-testid="nimi-quick-add-preview">
                  <div className={styles.previewHeader}>
                    <span className={styles.previewBadge}>
                      {zh ? '确认日程预览' : 'Confirm Event Preview'}
                    </span>
                    {draft.recurrence && (
                      <span className={styles.metaPill}>
                        {zh ? '重复：' : 'Repeats: '}
                        {draft.recurrence.frequency}
                        {draft.recurrence.interval > 1 ? ` ×${draft.recurrence.interval}` : ''}
                      </span>
                    )}
                  </div>

                  <div className={styles.fieldFull}>
                    <label className={styles.label} htmlFor="nimi-draft-title">
                      {zh ? '标题' : 'Title'}
                    </label>
                    <input
                      id="nimi-draft-title"
                      className={styles.input}
                      value={draft.title}
                      onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                    />
                  </div>

                  <div className={styles.fieldGrid}>
                    <div className={styles.fieldFull}>
                      <label className={styles.label} htmlFor="nimi-draft-date">
                        {zh ? '开始日期' : 'Start Date'}
                      </label>
                      <input
                        id="nimi-draft-date"
                        type="date"
                        className={styles.input}
                        value={draft.date}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            date: e.target.value,
                            endDate: draft.endDate < e.target.value ? e.target.value : draft.endDate,
                          })
                        }
                      />
                    </div>
                    <div className={styles.fieldFull}>
                      <label className={styles.label} htmlFor="nimi-draft-end-date">
                        {zh ? '结束日期' : 'End Date'}
                      </label>
                      <input
                        id="nimi-draft-end-date"
                        type="date"
                        className={styles.input}
                        value={draft.endDate}
                        onChange={(e) => setDraft({ ...draft, endDate: e.target.value })}
                      />
                    </div>
                  </div>

                  <label className={styles.checkboxRow}>
                    <input
                      type="checkbox"
                      checked={draft.isAllDay}
                      onChange={(e) => setDraft({ ...draft, isAllDay: e.target.checked })}
                    />
                    {zh ? '全天事件' : 'All-day event'}
                  </label>

                  {!draft.isAllDay && (
                    <div className={styles.fieldGrid}>
                      <div className={styles.fieldFull}>
                        <label className={styles.label} htmlFor="nimi-draft-start">
                          {zh ? '开始时间' : 'Start Time'}
                        </label>
                        <input
                          id="nimi-draft-start"
                          type="time"
                          className={styles.input}
                          value={draft.startTime}
                          onChange={(e) => setDraft({ ...draft, startTime: e.target.value })}
                        />
                      </div>
                      <div className={styles.fieldFull}>
                        <label className={styles.label} htmlFor="nimi-draft-end">
                          {zh ? '结束时间' : 'End Time'}
                        </label>
                        <input
                          id="nimi-draft-end"
                          type="time"
                          className={styles.input}
                          value={draft.endTime}
                          onChange={(e) => setDraft({ ...draft, endTime: e.target.value })}
                        />
                      </div>
                    </div>
                  )}

                  <div className={styles.fieldGrid}>
                    <div className={styles.fieldFull}>
                      <label className={styles.label} htmlFor="nimi-draft-calendar">
                        {zh ? '目标日历' : 'Calendar'}
                      </label>
                      <select
                        id="nimi-draft-calendar"
                        className={styles.select}
                        value={effectiveCalendarId}
                        onChange={(e) => setTargetCalendarId(e.target.value)}
                      >
                        {writableCalendars.map((cal) => (
                          <option key={cal.id} value={cal.id}>
                            {cal.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className={styles.fieldFull}>
                      <label className={styles.label} htmlFor="nimi-draft-reminder">
                        {zh ? '提前提醒（分钟）' : 'Reminder (min)'}
                      </label>
                      <input
                        id="nimi-draft-reminder"
                        type="number"
                        min={0}
                        max={40320}
                        className={styles.input}
                        value={draft.reminderMinutes ?? ''}
                        placeholder={zh ? '无' : 'None'}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            reminderMinutes:
                              e.target.value === '' ? null : Math.max(0, Number(e.target.value)),
                          })
                        }
                      />
                    </div>
                  </div>

                  <div className={styles.fieldFull}>
                    <label className={styles.label} htmlFor="nimi-draft-location">
                      {zh ? '地点' : 'Location'}
                    </label>
                    <input
                      id="nimi-draft-location"
                      className={styles.input}
                      value={draft.location}
                      onChange={(e) => setDraft({ ...draft, location: e.target.value })}
                      placeholder={zh ? '可选' : 'Optional'}
                    />
                  </div>

                  <div className={styles.fieldFull}>
                    <label className={styles.label} htmlFor="nimi-draft-notes">
                      {zh ? '备注' : 'Notes'}
                    </label>
                    <textarea
                      id="nimi-draft-notes"
                      className={styles.textarea}
                      style={{ minHeight: 60 }}
                      value={draft.description}
                      onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                      placeholder={zh ? '可选备注' : 'Optional notes'}
                    />
                  </div>

                  {draftConflicts.length > 0 && (
                    <div className={styles.warningBox} role="status">
                      {zh
                        ? `⚠️ 与现有日程时间重叠：${draftConflicts.map((e) => e.title).join('、')}`
                        : `⚠️ Overlaps existing event(s): ${draftConflicts.map((e) => e.title).join(', ')}`}
                    </div>
                  )}

                  <div className={styles.actionRow}>
                    <button
                      type="button"
                      className={styles.primaryBtn}
                      onClick={handleConfirmCreate}
                      disabled={!draft.title.trim()}
                      data-testid="nimi-quick-add-confirm"
                    >
                      {zh ? '确认添加到日历' : 'Confirm & Add Event'}
                    </button>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      onClick={handleEditInModal}
                    >
                      {zh ? '完整表单编辑' : 'Edit in Form'}
                    </button>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      onClick={handleDiscardDraft}
                      data-testid="nimi-quick-add-discard"
                    >
                      {zh ? '放弃建议' : 'Discard'}
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <div className={styles.scopeBar}>
                <div className={styles.scopeToggle} role="group" aria-label={zh ? '摘要范围' : 'Digest scope'}>
                  <button
                    type="button"
                    className={`${styles.scopeBtn} ${digestScope === 'day' ? styles.scopeBtnActive : ''}`}
                    onClick={() => setDigestScope('day')}
                  >
                    {zh ? '当日' : 'Day'}
                  </button>
                  <button
                    type="button"
                    className={`${styles.scopeBtn} ${digestScope === 'week' ? styles.scopeBtnActive : ''}`}
                    onClick={() => setDigestScope('week')}
                  >
                    {zh ? '本周' : 'Week'}
                  </button>
                </div>
                <span className={styles.rangeLabel}>{digestRange.label}</span>
              </div>

              <div className={styles.statsGrid}>
                <div className={styles.statCard}>
                  <div className={styles.statValue}>{rangeEvents.length}</div>
                  <div className={styles.statLabel}>{zh ? '日程数' : 'Events'}</div>
                </div>
                <div className={styles.statCard}>
                  <div className={styles.statValue}>{busyHours}h</div>
                  <div className={styles.statLabel}>{zh ? '忙碌时长' : 'Busy Time'}</div>
                </div>
                <div className={styles.statCard}>
                  <div className={styles.statValue}>{rangeConflicts.length}</div>
                  <div className={styles.statLabel}>{zh ? '时间冲突' : 'Conflicts'}</div>
                </div>
              </div>

              {rangeConflicts.length > 0 && (
                <div className={styles.warningBox}>
                  {zh ? '检测到时间冲突：' : 'Detected overlaps:'}
                  <div className={styles.metaPills} style={{ marginTop: 6 }}>
                    {rangeConflicts.map((c, idx) => (
                      <span key={`${c.first.id}-${c.second.id}-${idx}`} className={styles.metaPill}>
                        {c.first.title} ↔ {c.second.title} ({c.overlapMinutes}m)
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={() => void handleGenerateDigest()}
                  disabled={digestStreaming}
                  data-testid="nimi-digest-generate"
                >
                  {digestStreaming
                    ? zh
                      ? '正在流式生成规划…'
                      : 'Streaming plan…'
                    : zh
                      ? '生成 AI 日程规划与专注建议'
                      : 'Generate AI Plan & Focus Blocks'}
                </button>
                {digestStreaming && (
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={handleCancelDigest}
                    data-testid="nimi-digest-cancel"
                  >
                    {zh ? '取消' : 'Cancel'}
                  </button>
                )}
              </div>

              {digestError && (
                <div className={styles.errorBox} role="alert">
                  {digestError}
                </div>
              )}

              {digestMarkdown && (
                <div className={styles.digestOutput} data-testid="nimi-digest-output">
                  <Markdown remarkPlugins={[remarkGfm]}>{digestMarkdown}</Markdown>
                </div>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  )
}
