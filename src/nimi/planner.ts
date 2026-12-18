import type {
  NimiLocalAppTextMessage,
  NimiLocalAppTextTurnEvent,
  NimiLocalAppTextTurnInput,
} from '@nimiplatform/sdk/app'
import type { NimiRequireRuntimeReason } from '@nimiplatform/app-shell'
import { addDays, addMinutes, format, isValid, parseISO, startOfWeek } from 'date-fns'
import { z } from 'zod'
import { buildRRuleString } from '@/lib/recurrence'
import { toEventInstant } from '@/lib/datetime'
import { homeTimezone } from '@/lib/homeTimezone'
import { createUuid } from '@/lib/uuid'
import type { Calendar, CalendarEvent, RecurrenceRule, Reminder } from '@/types'
import {
  guardNimiRuntime,
  isBlockedNimiResult,
  isZhLocale,
  PLANNER_SLOT_ID,
} from './env'

// ── Active stream cancellation registry ────────────────────────────────────

const activeStreams = new Map<string, () => void>()

export function abortAllNimiPlannerStreams(): void {
  const cancellers = [...activeStreams.values()]
  activeStreams.clear()
  for (const cancel of cancellers) {
    try {
      cancel()
    } catch {
      // Best-effort cancellation during teardown/revocation.
    }
  }
}

export function getActiveNimiPlannerStreamCount(): number {
  return activeStreams.size
}

// ── Structured quick-add draft schema ──────────────────────────────────────

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/

const RecurrenceDraftSchema = z
  .object({
    frequency: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
    interval: z.number().int().min(1).max(365).optional(),
    byWeekday: z.array(z.number().int().min(0).max(6)).optional(),
    count: z.number().int().min(1).max(999).optional(),
    endDate: z.string().regex(DATE_PATTERN).nullable().optional(),
  })
  .nullable()
  .optional()

const RawScheduleDraftSchema = z.object({
  title: z.string().trim().min(1),
  date: z.string().regex(DATE_PATTERN),
  endDate: z.string().regex(DATE_PATTERN).nullable().optional(),
  startTime: z.string().regex(TIME_PATTERN).nullable().optional(),
  endTime: z.string().regex(TIME_PATTERN).nullable().optional(),
  isAllDay: z.boolean().optional(),
  location: z.string().trim().nullable().optional(),
  description: z.string().trim().nullable().optional(),
  reminderMinutes: z.number().int().min(0).max(40320).nullable().optional(),
  eventType: z.enum(['event', 'task']).optional(),
  recurrence: RecurrenceDraftSchema,
})

export interface ScheduleRecurrenceDraft {
  frequency: 'daily' | 'weekly' | 'monthly' | 'yearly'
  interval: number
  byWeekday?: number[]
  count?: number
  endDate?: string
}

export interface ParsedScheduleDraft {
  title: string
  date: string
  endDate: string
  startTime: string
  endTime: string
  isAllDay: boolean
  location: string
  description: string
  reminderMinutes: number | null
  eventType: 'event' | 'task'
  recurrence: ScheduleRecurrenceDraft | null
}

export interface ScheduleConflict {
  readonly first: CalendarEvent
  readonly second: CalendarEvent
  readonly overlapMinutes: number
}

export type NimiPlannerStreamResult<T> =
  | { readonly status: 'completed'; readonly data: T; readonly rawText: string }
  | {
      readonly status: 'connection-required'
      readonly reason: NimiRequireRuntimeReason
      readonly prompted: boolean
    }
  | { readonly status: 'cancelled'; readonly partialText: string }
  | { readonly status: 'error'; readonly message: string; readonly partialText: string }

// ── JSON extraction & normalization ────────────────────────────────────────

/**
 * Extracts the first balanced JSON object from raw model output (handles
 * markdown fences, leading commentary, or trailing notes).
 */
export function extractJsonObject(rawText: string): string | null {
  const trimmed = rawText.trim()
  if (!trimmed) return null

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/iu)
  const candidate = fenced ? fenced[1].trim() : trimmed

  const firstBrace = candidate.indexOf('{')
  if (firstBrace === -1) return null

  let depth = 0
  let inString = false
  let escaped = false
  for (let i = firstBrace; i < candidate.length; i += 1) {
    const ch = candidate[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return candidate.slice(firstBrace, i + 1)
      }
    }
  }
  return null
}

function addMinutesToDateAndTime(
  dateStr: string,
  timeStr: string,
  durationMinutes: number
): { date: string; time: string } {
  const base = parseISO(`${dateStr}T${timeStr}:00`)
  if (!isValid(base)) {
    return { date: dateStr, time: timeStr }
  }
  const shifted = addMinutes(base, Math.max(15, durationMinutes))
  return {
    date: format(shifted, 'yyyy-MM-dd'),
    time: format(shifted, 'HH:mm'),
  }
}

export function parseScheduleDraftJson(
  rawText: string,
  options: {
    readonly defaultDurationMinutes?: number
    readonly defaultReminderMinutes?: number | null
  } = {}
): ParsedScheduleDraft {
  const jsonText = extractJsonObject(rawText)
  if (!jsonText) {
    throw new Error(
      isZhLocale()
        ? 'AI 返回内容中未找到有效的日程 JSON，请尝试补充时间或重新解析。'
        : 'Could not find a structured event JSON object in the AI response.'
    )
  }

  let parsedUnknown: unknown
  try {
    parsedUnknown = JSON.parse(jsonText)
  } catch {
    throw new Error(
      isZhLocale()
        ? 'AI 返回的日程 JSON 格式不完整，请重试。'
        : 'AI returned malformed event JSON. Please try again.'
    )
  }

  const parsed = RawScheduleDraftSchema.safeParse(parsedUnknown)
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]
    throw new Error(
      isZhLocale()
        ? `解析结果缺少有效字段（${firstIssue?.path.join('.') || 'format'}）。`
        : `Parsed event is missing a valid field (${firstIssue?.path.join('.') || 'format'}).`
    )
  }

  const data = parsed.data
  const startDay = parseISO(data.date)
  if (!isValid(startDay)) {
    throw new Error(`Invalid start date: ${data.date}`)
  }

  const isAllDay = Boolean(data.isAllDay || (!data.startTime && !data.endTime))
  const defaultDuration = options.defaultDurationMinutes ?? 60
  let endDate = data.endDate && data.endDate >= data.date ? data.endDate : data.date
  let startTime = data.startTime ?? '09:00'
  let endTime = data.endTime ?? ''

  if (!isAllDay) {
    if (!endTime || (endDate === data.date && endTime <= startTime)) {
      const computed = addMinutesToDateAndTime(data.date, startTime, defaultDuration)
      endDate = computed.date
      endTime = computed.time
    }
  } else {
    startTime = '00:00'
    endTime = '00:00'
  }

  const recurrence: ScheduleRecurrenceDraft | null = data.recurrence
    ? {
        frequency: data.recurrence.frequency,
        interval: data.recurrence.interval ?? 1,
        ...(data.recurrence.byWeekday && data.recurrence.byWeekday.length > 0
          ? { byWeekday: [...new Set(data.recurrence.byWeekday)].sort((a, b) => a - b) }
          : {}),
        ...(data.recurrence.count ? { count: data.recurrence.count } : {}),
        ...(data.recurrence.endDate ? { endDate: data.recurrence.endDate } : {}),
      }
    : null

  const reminderMinutes =
    data.reminderMinutes !== undefined
      ? data.reminderMinutes
      : (options.defaultReminderMinutes ?? null)

  return {
    title: data.title,
    date: data.date,
    endDate,
    startTime,
    endTime,
    isAllDay,
    location: data.location ?? '',
    description: data.description ?? '',
    reminderMinutes,
    eventType: data.eventType ?? 'event',
    recurrence,
  }
}

export function buildCalendarEventFromDraft(
  draft: ParsedScheduleDraft,
  calendarId: string
): CalendarEvent {
  const isTask = draft.eventType === 'task'
  const zone = homeTimezone()

  const start = draft.isAllDay
    ? `${draft.date}T00:00:00`
    : toEventInstant(`${draft.date}T${draft.startTime}:00`, zone).toISOString()
  const end = draft.isAllDay
    ? `${draft.endDate}T00:00:00`
    : toEventInstant(`${draft.endDate}T${draft.endTime}:00`, zone).toISOString()

  const recurrence: RecurrenceRule | undefined = draft.recurrence
    ? {
        frequency: draft.recurrence.frequency,
        interval: draft.recurrence.interval,
        byWeekday: draft.recurrence.byWeekday,
        count: draft.recurrence.count,
        endDate: draft.recurrence.endDate ? `${draft.recurrence.endDate}T23:59:59` : undefined,
        isAllDay: draft.isAllDay,
      }
    : undefined

  const reminders: Reminder[] | undefined =
    !isTask && draft.reminderMinutes !== null && draft.reminderMinutes >= 0
      ? [
          {
            id: createUuid(),
            minutesBefore: draft.reminderMinutes,
            method: 'popup',
          },
        ]
      : undefined

  const dueDate = isTask
    ? draft.isAllDay
      ? draft.date
      : `${draft.date}T${draft.startTime}:00`
    : undefined

  return {
    id: createUuid(),
    calendarId,
    title: draft.title.trim(),
    description: draft.description.trim() || undefined,
    location: draft.location.trim() || undefined,
    start,
    end,
    isAllDay: draft.isAllDay,
    timezone: !draft.isAllDay && recurrence ? zone : undefined,
    recurrence,
    rruleString: recurrence ? buildRRuleString(recurrence) : undefined,
    reminders,
    type: draft.eventType,
    dueDate,
    completed: isTask ? false : undefined,
  }
}

// ── Deterministic conflict & summary helpers ───────────────────────────────

interface TimedInterval {
  readonly event: CalendarEvent
  readonly startMs: number
  readonly endMs: number
}

function toTimedIntervals(events: readonly CalendarEvent[]): TimedInterval[] {
  const result: TimedInterval[] = []
  for (const event of events) {
    if (event.isAllDay || event.type === 'journal' || event.transparency === 'transparent') {
      continue
    }
    const startMs = toEventInstant(event.start, event.timezone).getTime()
    const endMs = toEventInstant(event.end, event.timezone).getTime()
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue
    result.push({ event, startMs, endMs })
  }
  result.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  return result
}

export function detectScheduleConflicts(events: readonly CalendarEvent[]): ScheduleConflict[] {
  const intervals = toTimedIntervals(events)
  const conflicts: ScheduleConflict[] = []
  for (let i = 0; i < intervals.length; i += 1) {
    const a = intervals[i]
    for (let j = i + 1; j < intervals.length; j += 1) {
      const b = intervals[j]
      if (b.startMs >= a.endMs) break
      const overlapMs = Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs)
      if (overlapMs > 0) {
        conflicts.push({
          first: a.event,
          second: b.event,
          overlapMinutes: Math.max(1, Math.round(overlapMs / 60_000)),
        })
      }
    }
  }
  return conflicts
}

export function findConflictsForDraft(
  draft: ParsedScheduleDraft,
  existingEvents: readonly CalendarEvent[]
): CalendarEvent[] {
  if (draft.isAllDay) return []
  const zone = homeTimezone()
  const draftStartMs = toEventInstant(`${draft.date}T${draft.startTime}:00`, zone).getTime()
  const draftEndMs = toEventInstant(`${draft.endDate}T${draft.endTime}:00`, zone).getTime()
  if (!Number.isFinite(draftStartMs) || !Number.isFinite(draftEndMs) || draftEndMs <= draftStartMs) {
    return []
  }
  const intervals = toTimedIntervals(existingEvents)
  return intervals
    .filter((entry) => entry.startMs < draftEndMs && draftStartMs < entry.endMs)
    .map((entry) => entry.event)
}

export function computeBusyHours(events: readonly CalendarEvent[]): number {
  const intervals = toTimedIntervals(events)
  if (intervals.length === 0) return 0
  // Merge overlapping intervals so double-booked time is not double-counted.
  const merged: Array<{ startMs: number; endMs: number }> = []
  for (const item of intervals) {
    const last = merged[merged.length - 1]
    if (!last || item.startMs > last.endMs) {
      merged.push({ startMs: item.startMs, endMs: item.endMs })
    } else if (item.endMs > last.endMs) {
      last.endMs = item.endMs
    }
  }
  const totalMs = merged.reduce((sum, seg) => sum + (seg.endMs - seg.startMs), 0)
  return Math.round((totalMs / 3_600_000) * 10) / 10
}

// ── Shared streaming helper ────────────────────────────────────────────────

async function runPlannerTextStream(input: {
  readonly feature: string
  readonly messages: readonly NimiLocalAppTextMessage[]
  readonly temperature?: number
  readonly maxTokens?: number
  readonly signal?: AbortSignal
  readonly onDelta?: (delta: string, fullText: string) => void
}): Promise<NimiPlannerStreamResult<string>> {
  const guard = await guardNimiRuntime({
    feature: input.feature,
    action: 'ai',
    slotId: PLANNER_SLOT_ID,
  })
  if (!guard.ok) {
    if (isBlockedNimiResult(guard)) {
      return {
        status: 'connection-required',
        reason: guard.reason,
        prompted: guard.prompted,
      }
    }
    return {
      status: 'error',
      message: isZhLocale() ? 'Nimi Runtime 当前不可用。' : 'Nimi Runtime is currently unavailable.',
      partialText: '',
    }
  }

  const { scope } = guard
  if (scope.signal.aborted || input.signal?.aborted) {
    return { status: 'cancelled', partialText: '' }
  }

  const streamKey = createUuid()
  let cancelled = false
  let cancelUnderlying: (() => Promise<void>) | null = null
  const triggerCancel = () => {
    cancelled = true
    void cancelUnderlying?.().catch(() => undefined)
  }

  activeStreams.set(streamKey, triggerCancel)
  const onAbort = () => triggerCancel()
  scope.signal.addEventListener('abort', onAbort, { once: true })
  input.signal?.addEventListener('abort', onAbort, { once: true })

  let fullText = ''
  let sawTerminal = false

  const turnInput: NimiLocalAppTextTurnInput = {
    selection: { slotId: PLANNER_SLOT_ID },
    messages: input.messages,
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
  }

  try {
    const stream = await scope.client.ai.text.streamTurn(turnInput)
    cancelUnderlying = () => stream.cancel()

    if (cancelled || scope.signal.aborted || input.signal?.aborted) {
      await stream.cancel().catch(() => undefined)
      return { status: 'cancelled', partialText: fullText }
    }

    for await (const event of stream as AsyncIterable<NimiLocalAppTextTurnEvent>) {
      if (cancelled || scope.signal.aborted || input.signal?.aborted) {
        await stream.cancel().catch(() => undefined)
        return { status: 'cancelled', partialText: fullText }
      }
      if (event.type === 'delta') {
        fullText += event.text
        input.onDelta?.(event.text, fullText)
      } else if (event.type === 'completed') {
        sawTerminal = true
        break
      } else if (event.type === 'failed') {
        sawTerminal = true
        const msg = event.actionHint
          ? `${event.reasonCode}: ${event.actionHint}`
          : `Nimi AI failed (${event.reasonCode})`
        return { status: 'error', message: msg, partialText: fullText }
      }
    }

    if (cancelled || scope.signal.aborted || input.signal?.aborted) {
      return { status: 'cancelled', partialText: fullText }
    }
    if (!sawTerminal && !fullText.trim()) {
      return {
        status: 'error',
        message: isZhLocale()
          ? 'AI 流提前结束，未返回结果。'
          : 'AI stream ended before returning a response.',
        partialText: fullText,
      }
    }
    return { status: 'completed', data: fullText, rawText: fullText }
  } catch (error) {
    if (cancelled || scope.signal.aborted || input.signal?.aborted) {
      return { status: 'cancelled', partialText: fullText }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { status: 'error', message, partialText: fullText }
  } finally {
    scope.signal.removeEventListener('abort', onAbort)
    input.signal?.removeEventListener('abort', onAbort)
    activeStreams.delete(streamKey)
  }
}

// ── Feature 1: Natural Language Quick-Add ──────────────────────────────────

export interface ParseScheduleEventOptions {
  readonly prompt: string
  readonly referenceDate: Date
  readonly timezone: string
  readonly defaultDurationMinutes?: number
  readonly defaultReminderMinutes?: number | null
  readonly signal?: AbortSignal
  readonly onDelta?: (delta: string, fullText: string) => void
}

export async function streamParseScheduleEvent(
  options: ParseScheduleEventOptions
): Promise<NimiPlannerStreamResult<ParsedScheduleDraft>> {
  const refDate = format(options.referenceDate, 'yyyy-MM-dd')
  const refTime = format(options.referenceDate, 'HH:mm')
  const refWeekday = format(options.referenceDate, 'EEEE')
  const defaultDuration = options.defaultDurationMinutes ?? 60

  const systemPrompt = [
    'You are Calino AI Schedule Assistant. Convert the user natural-language calendar request into ONE strict JSON object and nothing else.',
    `Reference now: ${refDate} (${refWeekday}) ${refTime}, timezone: ${options.timezone}.`,
    `Default timed duration if end time is omitted: ${defaultDuration} minutes.`,
    'Return ONLY valid JSON with these keys:',
    '{',
    '  "title": string (concise event title in user language),',
    '  "date": "YYYY-MM-DD",',
    '  "endDate": "YYYY-MM-DD" | null,',
    '  "startTime": "HH:mm" (24h) | null,',
    '  "endTime": "HH:mm" (24h) | null,',
    '  "isAllDay": boolean,',
    '  "location": string | null,',
    '  "description": string | null (extra notes or participants),',
    '  "reminderMinutes": integer minutes before start (e.g. 15, 30, 60) | null,',
    '  "eventType": "event" | "task",',
    '  "recurrence": { "frequency": "daily"|"weekly"|"monthly"|"yearly", "interval": number, "byWeekday": number[] (0=Sun..6=Sat), "count": number?, "endDate": "YYYY-MM-DD"? } | null',
    '}',
    'Rules: resolve relative dates like today/tomorrow/next Monday/明天/下周三 accurately against Reference now. Output JSON only without commentary.',
  ].join('\n')

  const result = await runPlannerTextStream({
    feature: isZhLocale() ? 'AI 自然语言创建日程' : 'AI Quick-Add Schedule Parser',
    messages: [
      { role: 'system', text: systemPrompt },
      { role: 'user', text: options.prompt.trim() },
    ],
    temperature: 0.1,
    maxTokens: 512,
    signal: options.signal,
    onDelta: options.onDelta,
  })

  if (result.status !== 'completed') {
    return result
  }

  try {
    const draft = parseScheduleDraftJson(result.data, {
      defaultDurationMinutes: defaultDuration,
      defaultReminderMinutes: options.defaultReminderMinutes,
    })
    return { status: 'completed', data: draft, rawText: result.rawText }
  } catch (error) {
    return {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
      partialText: result.rawText,
    }
  }
}

// ── Feature 2: AI Day/Week Planner & Digest ────────────────────────────────

export type DigestScope = 'day' | 'week'

export function resolveDigestRange(
  anchorDateStr: string,
  scope: DigestScope,
  firstDayOfWeek: number
): { start: string; end: string; label: string } {
  const anchor = parseISO(anchorDateStr)
  if (scope === 'day') {
    const dayStr = format(anchor, 'yyyy-MM-dd')
    return { start: dayStr, end: dayStr, label: dayStr }
  }
  const weekStart = startOfWeek(anchor, {
    weekStartsOn: (firstDayOfWeek % 7) as 0 | 1 | 2 | 3 | 4 | 5 | 6,
  })
  const weekEnd = addDays(weekStart, 6)
  const start = format(weekStart, 'yyyy-MM-dd')
  const end = format(weekEnd, 'yyyy-MM-dd')
  return { start, end, label: `${start} ~ ${end}` }
}

export interface StreamScheduleDigestOptions {
  readonly scope: DigestScope
  readonly rangeLabel: string
  readonly timezone: string
  readonly events: readonly CalendarEvent[]
  readonly calendars: readonly Calendar[]
  readonly conflicts: readonly ScheduleConflict[]
  readonly signal?: AbortSignal
  readonly onDelta?: (delta: string, fullText: string) => void
}

function serializeEventForPrompt(
  event: CalendarEvent,
  calendarMap: Map<string, string>
): string {
  const calName = calendarMap.get(event.calendarId) ?? 'Calendar'
  const kind = event.type === 'task' ? '[Task]' : event.isAllDay ? '[All-day]' : '[Timed]'
  const timeRange = event.isAllDay
    ? event.start.slice(0, 10)
    : `${event.start} -> ${event.end}`
  const loc = event.location ? ` @ ${event.location}` : ''
  return `- ${kind} ${event.title} (${timeRange}, ${calName}${loc})`
}

export async function streamScheduleDigest(
  options: StreamScheduleDigestOptions
): Promise<NimiPlannerStreamResult<string>> {
  const zh = isZhLocale()
  const calendarMap = new Map(options.calendars.map((c) => [c.id, c.name]))
  const eventLines =
    options.events.length > 0
      ? options.events.slice(0, 80).map((e) => serializeEventForPrompt(e, calendarMap)).join('\n')
      : '(No scheduled events in this period)'
  const conflictLines =
    options.conflicts.length > 0
      ? options.conflicts
          .map(
            (c) =>
              `- Overlap (${c.overlapMinutes}m): "${c.first.title}" (${c.first.start}..${c.first.end}) <-> "${c.second.title}" (${c.second.start}..${c.second.end})`
          )
          .join('\n')
      : '(No overlapping timed events detected)'

  const systemPrompt = zh
    ? [
        '你是 Calino 的 AI 日程规划助手。请基于用户的真实日历事件，输出简洁、结构化的 Markdown 规划摘要。',
        '必须包含以下三个小节：',
        '1. **忙碌时段概览**：按天概括关键会议/事项与负载分布。',
        '2. **冲突与风险提示**：明确指出已检测到的时间重叠或背靠背紧凑时段，并给出可行调整建议（若无冲突则说明日程无重叠）。',
        '3. **推荐专注时间块（Focus Blocks）**：结合空闲缝隙给出 2-4 个具体的深度学习/工作时段建议。',
        '只依据提供的事件，不要编造不存在的会议。语言简洁直接。',
      ].join('\n')
    : [
        'You are Calino AI Schedule Assistant. Produce a concise, actionable Markdown schedule digest grounded strictly in the provided events.',
        'Include these three sections:',
        '1. **Busy Blocks Overview**: Summarize key commitments and load distribution.',
        '2. **Conflicts & Tight Transitions**: Highlight detected overlaps or back-to-back pressure with concrete resolution suggestions (or confirm no conflicts).',
        '3. **Suggested Focus Blocks**: Recommend 2-4 concrete deep-work windows in the open gaps.',
        'Never invent events that are not listed. Keep it crisp and scannable.',
      ].join('\n')

  const userPrompt = [
    `Scope: ${options.scope === 'day' ? 'Single Day' : '7-Day Week'} (${options.rangeLabel})`,
    `Timezone: ${options.timezone}`,
    `Total scheduled items: ${options.events.length}, busy hours: ${computeBusyHours(options.events)}h`,
    '',
    'Events:',
    eventLines,
    '',
    'Detected Conflicts:',
    conflictLines,
  ].join('\n')

  return runPlannerTextStream({
    feature: zh ? 'AI 日程规划与摘要' : 'AI Schedule Planner & Digest',
    messages: [
      { role: 'system', text: systemPrompt },
      { role: 'user', text: userPrompt },
    ],
    temperature: 0.3,
    maxTokens: 900,
    signal: options.signal,
    onDelta: options.onDelta,
  })
}
