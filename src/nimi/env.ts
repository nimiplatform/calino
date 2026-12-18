import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  type NimiRequireRuntimeBlockedResult,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeResult,
  type NimiShellElement,
} from '@nimiplatform/app-shell'
import i18n from '@/lib/i18n'

export const PLANNER_SLOT_ID = 'planner' as const

export { isNimiConnectionRequiredResult, isNimiSlotReady, NIMI_CONNECTION_REQUIRED_REASON_CODE }

export type RequireRuntimeFn = (
  options?: NimiRequireRuntimeOptions
) => Promise<NimiRequireRuntimeResult>

let customRequireRuntime: RequireRuntimeFn | null = null

/** Test seam to inject a mock `requireNimiRuntime` without touching DOM globals. */
export function setRequireRuntimeOverride(fn: RequireRuntimeFn | null): void {
  customRequireRuntime = fn
}

export function isNimiRuntimeBuild(): boolean {
  if (
    typeof globalThis !== 'undefined' &&
    Boolean(
      (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__
    )
  ) {
    return true
  }
  if (typeof document !== 'undefined' && document.querySelector('nimi-shell') !== null) {
    return true
  }
  return import.meta.env?.VITE_NIMI_MODE === '1'
}

export function isZhLocale(): boolean {
  const lang = (i18n.language || 'en').toLowerCase()
  return lang.startsWith('zh')
}

export function getActiveNimiShell(): NimiShellElement | null {
  return getNimiShell()
}

export function isPlannerSlotReady(shell: NimiShellElement | null = getActiveNimiShell()): boolean {
  return isNimiSlotReady(shell?.getSlotState(PLANNER_SLOT_ID))
}

export async function guardNimiRuntime(
  options: NimiRequireRuntimeOptions
): Promise<NimiRequireRuntimeResult> {
  const fn = customRequireRuntime ?? requireNimiRuntime
  return fn(options)
}

export function isBlockedNimiResult(
  result: NimiRequireRuntimeResult
): result is NimiRequireRuntimeBlockedResult {
  return !result.ok && isNimiConnectionRequiredResult(result)
}
