import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import {
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiAppScope,
  type NimiRequireRuntimeResult,
  type NimiShellElement,
  type NimiShellSlotState,
} from '@nimiplatform/app-shell'
import type { NimiLocalAppTextTurnEvent } from '@nimiplatform/sdk/app'
import { useCalendarStore } from '@/store/calendarStore'
import { isPlannerSlotReady, setRequireRuntimeOverride } from '../env'
import {
  abortAllNimiPlannerStreams,
  buildCalendarEventFromDraft,
  computeBusyHours,
  detectScheduleConflicts,
  extractJsonObject,
  findConflictsForDraft,
  parseScheduleDraftJson,
  streamParseScheduleEvent,
  streamScheduleDigest,
} from '../planner'
import { NimiAssistantDrawer } from '../NimiAssistantDrawer'
import { NimiBackupCard } from '../NimiBackupCard'
import { nimiCalendarSync } from '../storage-sync'
import type { CalendarEvent } from '@/types'

function createFakeStream(
  events: readonly NimiLocalAppTextTurnEvent[],
  options: { delayMs?: number; onCancel?: () => void } = {}
) {
  let cancelled = false
  return {
    cancel: vi.fn(async () => {
      cancelled = true
      options.onCancel?.()
    }),
    async *[Symbol.asyncIterator]() {
      for (const ev of events) {
        if (options.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs))
        }
        if (cancelled) return
        yield ev
      }
    },
  }
}

function createFakeScope(
  streamTurn: ReturnType<typeof vi.fn>,
  abortController = new AbortController()
): NimiAppScope {
  return {
    viewKey: 'view-test-1',
    signal: abortController.signal,
    features: {} as NimiAppScope['features'],
    client: {
      ai: {
        text: {
          streamTurn,
        },
      },
    } as unknown as NimiAppScope['client'],
  }
}

describe('Nimi AI Schedule Planner', () => {
  beforeEach(() => {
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
      currentDate: '2026-12-18',
    })
  })

  afterEach(() => {
    abortAllNimiPlannerStreams()
    setRequireRuntimeOverride(null)
  })

  it('extracts and parses structured Chinese schedule JSON with recurrence and reminder', () => {
    const raw = [
      '```json',
      JSON.stringify({
        title: '和产品评审Nimi生态路线图',
        date: '2026-12-19',
        startTime: '15:00',
        endTime: '16:30',
        isAllDay: false,
        location: '3楼会议室',
        description: '对齐 Q1 发布计划',
        reminderMinutes: 15,
        eventType: 'event',
        recurrence: {
          frequency: 'weekly',
          interval: 1,
          byWeekday: [6],
          count: 4,
        },
      }),
      '```',
    ].join('\n')

    expect(extractJsonObject(raw)).toContain('和产品评审Nimi生态路线图')
    const draft = parseScheduleDraftJson(raw)
    expect(draft.title).toBe('和产品评审Nimi生态路线图')
    expect(draft.date).toBe('2026-12-19')
    expect(draft.startTime).toBe('15:00')
    expect(draft.endTime).toBe('16:30')
    expect(draft.reminderMinutes).toBe(15)
    expect(draft.recurrence).toEqual({
      frequency: 'weekly',
      interval: 1,
      byWeekday: [6],
      count: 4,
    })

    const event = buildCalendarEventFromDraft(draft, 'default')
    expect(event.title).toBe('和产品评审Nimi生态路线图')
    expect(event.rruleString).toContain('FREQ=WEEKLY')
    expect(event.reminders).toHaveLength(1)
    expect(event.reminders?.[0].minutesBefore).toBe(15)
    expect(event.isAllDay).toBe(false)
  })

  it('detects overlapping timed events and computes merged busy hours accurately', () => {
    const events: CalendarEvent[] = [
      {
        id: 'e1',
        calendarId: 'default',
        title: 'Standup',
        start: '2026-12-19T09:00:00Z',
        end: '2026-12-19T10:00:00Z',
        isAllDay: false,
      },
      {
        id: 'e2',
        calendarId: 'default',
        title: 'Design Review',
        start: '2026-12-19T09:30:00Z',
        end: '2026-12-19T11:00:00Z',
        isAllDay: false,
      },
      {
        id: 'e3',
        calendarId: 'default',
        title: 'Company Holiday',
        start: '2026-12-19T00:00:00',
        end: '2026-12-19T00:00:00',
        isAllDay: true,
      },
    ]

    const conflicts = detectScheduleConflicts(events)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].overlapMinutes).toBe(30)
    expect(computeBusyHours(events)).toBe(2)

    const draft = parseScheduleDraftJson(
      JSON.stringify({
        title: 'Overlap Check',
        date: '2026-12-19',
        startTime: '09:45',
        endTime: '10:15',
        isAllDay: false,
      })
    )
    const collisions = findConflictsForDraft(draft, [
      {
        id: 'local-1',
        calendarId: 'default',
        title: 'Existing Morning Sync',
        start: '2026-12-19T09:30:00',
        end: '2026-12-19T10:30:00',
        isAllDay: false,
      },
    ])
    expect(collisions.map((c) => c.id)).toEqual(['local-1'])
  })

  it('returns connection-required cleanly without throwing when requireNimiRuntime blocks', async () => {
    const requireMock = vi.fn(
      async (): Promise<NimiRequireRuntimeResult> => ({
        ok: false,
        reason: 'disconnected',
        reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
        prompted: true,
        slotId: 'planner',
      })
    )
    setRequireRuntimeOverride(requireMock)

    const result = await streamParseScheduleEvent({
      prompt: '明天下午3点评审路线图',
      referenceDate: new Date('2026-12-18T10:00:00'),
      timezone: 'Asia/Shanghai',
    })

    expect(requireMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ai', slotId: 'planner' })
    )
    expect(result).toEqual({
      status: 'connection-required',
      reason: 'disconnected',
      prompted: true,
    })
  })

  it('streams quick-add turn via scope.client.ai.text.streamTurn and handles cancellation', async () => {
    const streamTurn = vi.fn(async () =>
      createFakeStream(
        [
          { type: 'delta', text: '{"title":"Focus', traceId: 't1', sequence: '1', itemIndex: 0 },
          { type: 'delta', text: '","date":"2026-12-19"}', traceId: 't1', sequence: '2', itemIndex: 0 },
          { type: 'completed', finishReason: 'stop', traceId: 't1', sequence: '3' },
        ],
        { delayMs: 25 }
      )
    )
    const scope = createFakeScope(streamTurn)
    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const abortController = new AbortController()
    const promise = streamParseScheduleEvent({
      prompt: 'Focus tomorrow',
      referenceDate: new Date('2026-12-18T10:00:00'),
      timezone: 'UTC',
      signal: abortController.signal,
    })

    setTimeout(() => abortController.abort(), 10)
    const result = await promise
    expect(result.status).toBe('cancelled')
  })

  it('streams schedule digest markdown and reports terminal failure events cleanly', async () => {
    const deltas: string[] = []
    const streamTurn = vi.fn(async () =>
      createFakeStream([
        { type: 'delta', text: '## Busy Blocks\n', traceId: 't2', sequence: '1', itemIndex: 0 },
        { type: 'delta', text: '- 14:00 Deep Work\n', traceId: 't2', sequence: '2', itemIndex: 0 },
        { type: 'completed', finishReason: 'stop', traceId: 't2', sequence: '3' },
      ])
    )
    const scope = createFakeScope(streamTurn)
    setRequireRuntimeOverride(async () => ({ ok: true, scope }))

    const okResult = await streamScheduleDigest({
      scope: 'week',
      rangeLabel: '2026-12-14 ~ 2026-12-20',
      timezone: 'UTC',
      events: [],
      calendars: [],
      conflicts: [],
      onDelta: (delta) => deltas.push(delta),
    })

    expect(okResult.status).toBe('completed')
    if (okResult.status === 'completed') {
      expect(okResult.data).toContain('## Busy Blocks')
      expect(deltas.length).toBe(2)
    }

    const failingTurn = vi.fn(async () =>
      createFakeStream([
        {
          type: 'failed',
          reasonCode: 'MODEL_UNAVAILABLE',
          actionHint: 'Select another model in Nimi Center',
          traceId: 't3',
          sequence: '1',
        },
      ])
    )
    setRequireRuntimeOverride(async () => ({ ok: true, scope: createFakeScope(failingTurn) }))
    const errResult = await streamScheduleDigest({
      scope: 'day',
      rangeLabel: '2026-12-18',
      timezone: 'UTC',
      events: [],
      calendars: [],
      conflicts: [],
    })
    expect(errResult.status).toBe('error')
    if (errResult.status === 'error') {
      expect(errResult.message).toContain('MODEL_UNAVAILABLE')
    }
  })

  it('renders NimiAssistantDrawer with planner model pill and creates confirmed event in store', async () => {
    const payload = JSON.stringify({
      title: 'Nimi 生态路线图评审',
      date: '2026-12-19',
      startTime: '15:00',
      endTime: '16:30',
      isAllDay: false,
      reminderMinutes: 15,
      description: '产品评审',
    })
    const streamTurn = vi.fn(async () =>
      createFakeStream([
        { type: 'delta', text: payload, traceId: 't-ui', sequence: '1', itemIndex: 0 },
        { type: 'completed', finishReason: 'stop', traceId: 't-ui', sequence: '2' },
      ])
    )
    setRequireRuntimeOverride(async () => ({ ok: true, scope: createFakeScope(streamTurn) }))

    const onClose = vi.fn()
    const { container } = render(<NimiAssistantDrawer isOpen onClose={onClose} />)

    const pill = container.querySelector('nimi-model-pill')
    expect(pill).not.toBeNull()
    expect(pill?.getAttribute('slot-id')).toBe('planner')

    fireEvent.change(screen.getByTestId('nimi-quick-add-input'), {
      target: { value: '明天下午3点到4点半和产品评审Nimi生态路线图，提醒提前15分钟' },
    })
    fireEvent.click(screen.getByTestId('nimi-quick-add-parse'))

    await waitFor(() => {
      expect(screen.getByTestId('nimi-quick-add-preview')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByTestId('nimi-quick-add-confirm'))

    const storedEvents = useCalendarStore.getState().events
    expect(storedEvents).toHaveLength(1)
    expect(storedEvents[0].title).toBe('Nimi 生态路线图评审')
    expect(storedEvents[0].reminders?.[0].minutesBefore).toBe(15)
  })

  it('does not add any event when declining an AI schedule suggestion via Discard or closing drawer', async () => {
    const payload = JSON.stringify({
      title: 'Unconfirmed AI Suggestion',
      date: '2026-12-20',
      startTime: '14:00',
      endTime: '15:00',
      isAllDay: false,
    })
    const streamTurn = vi.fn(async () =>
      createFakeStream([
        { type: 'delta', text: payload, traceId: 't-decline', sequence: '1', itemIndex: 0 },
        { type: 'completed', finishReason: 'stop', traceId: 't-decline', sequence: '2' },
      ])
    )
    setRequireRuntimeOverride(async () => ({ ok: true, scope: createFakeScope(streamTurn) }))

    const onClose = vi.fn()
    render(<NimiAssistantDrawer isOpen onClose={onClose} />)

    fireEvent.change(screen.getByTestId('nimi-quick-add-input'), {
      target: { value: 'Tomorrow 2pm-3pm Unconfirmed AI Suggestion' },
    })
    fireEvent.click(screen.getByTestId('nimi-quick-add-parse'))

    await waitFor(() => {
      expect(screen.getByTestId('nimi-quick-add-preview')).toBeInTheDocument()
    })

    // Before confirmation, nothing is written to the calendar store.
    expect(useCalendarStore.getState().events).toHaveLength(0)

    // Declining via Discard removes the preview and adds zero events.
    fireEvent.click(screen.getByTestId('nimi-quick-add-discard'))
    expect(screen.queryByTestId('nimi-quick-add-preview')).not.toBeInTheDocument()
    expect(useCalendarStore.getState().events).toHaveLength(0)

    // Re-parse and close the drawer without confirming -> still zero events added.
    fireEvent.click(screen.getByTestId('nimi-quick-add-parse'))
    await waitFor(() => {
      expect(screen.getByTestId('nimi-quick-add-preview')).toBeInTheDocument()
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(useCalendarStore.getState().events).toHaveLength(0)
  })

  it('clears in-drawer AI digest when switching Nimi account viewKey or signing out, while preserving on transient disconnect', async () => {
    const digestTurn = vi.fn(async () =>
      createFakeStream([
        { type: 'delta', text: '## Alice Weekly Plan\n- 10:00 Secret Review', traceId: 't-dig', sequence: '1', itemIndex: 0 },
        { type: 'completed', finishReason: 'stop', traceId: 't-dig', sequence: '2' },
      ])
    )
    const aliceScope: NimiAppScope = {
      viewKey: 'acct-alice-drawer',
      signal: new AbortController().signal,
      features: {} as NimiAppScope['features'],
      client: {
        ai: { text: { streamTurn: digestTurn } },
        storage: {
          readJson: vi.fn(async () => {
            throw Object.assign(new Error('not-found'), { code: 'not-found' })
          }),
          assets: {} as NimiAppScope['client']['storage']['assets'],
        },
      } as unknown as NimiAppScope['client'],
    }
    setRequireRuntimeOverride(async () => ({ ok: true, scope: aliceScope }))
    await nimiCalendarSync.handleScopeConnected(aliceScope, 'acct-alice-drawer')

    render(<NimiAssistantDrawer isOpen onClose={vi.fn()} />)
    fireEvent.click(screen.getByTestId('nimi-tab-digest'))
    fireEvent.click(screen.getByTestId('nimi-digest-generate'))

    await waitFor(() => {
      expect(screen.getByTestId('nimi-digest-output')).toHaveTextContent('Alice Weekly Plan')
    })

    // Transient disconnect keeps viewKey intact -> digest output stays visible.
    nimiCalendarSync.handleScopeLost({ clearPrivateCache: false, clearRestoredWorkspace: false })
    expect(screen.getByTestId('nimi-digest-output')).toHaveTextContent('Alice Weekly Plan')

    // Explicit sign-out clears viewKey -> Alice's digest output is purged from the drawer.
    nimiCalendarSync.handleScopeLost({ clearPrivateCache: true, clearRestoredWorkspace: true })
    await waitFor(() => {
      expect(screen.queryByTestId('nimi-digest-output')).not.toBeInTheDocument()
    })
  })

  it('checks planner slot readiness via official isNimiSlotReady helper', () => {
    const makeShell = (slot: NimiShellSlotState | null): NimiShellElement =>
      ({ getSlotState: vi.fn(() => slot) }) as unknown as NimiShellElement

    expect(isPlannerSlotReady(null)).toBe(false)
    expect(isPlannerSlotReady(makeShell(null))).toBe(false)
    expect(
      isPlannerSlotReady(
        makeShell({
          slotId: 'planner',
          capabilityContract: 'text.generate',
          label: 'AI Schedule Assistant',
          modelName: '',
          source: 'unset',
          posture: 'unset',
          ready: false,
        })
      )
    ).toBe(false)
    expect(
      isPlannerSlotReady(
        makeShell({
          slotId: 'planner',
          capabilityContract: 'text.generate',
          label: 'AI Schedule Assistant',
          modelName: 'llama3.2',
          source: 'local',
          posture: 'local-configured',
          ready: true,
        })
      )
    ).toBe(true)
  })

  it('renders NimiBackupCard in Settings without Guest Preview badges and returns quietly on connection-required', async () => {
    const requireMock = vi.fn(
      async (): Promise<NimiRequireRuntimeResult> => ({
        ok: false,
        reason: 'disconnected',
        reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
        prompted: true,
      })
    )
    setRequireRuntimeOverride(requireMock)

    const { container } = render(<NimiBackupCard />)
    expect(container.textContent).not.toMatch(/Guest Preview|Not connected|Connected to Nimi/i)

    const saveBtn = container.querySelector('[data-action="nimi-backup-save"]') as HTMLButtonElement
    expect(saveBtn).not.toBeNull()
    fireEvent.click(saveBtn)

    await waitFor(() => {
      expect(requireMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'storage' }))
    })
    expect(screen.getByTestId('nimi-backup-description').textContent).not.toMatch(/failed|error/i)
  })
})
