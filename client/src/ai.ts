import { WorkspaceApiError as ApiError } from './workspace-api'
import type { AiKind, AiProblem, AiSettings, ModState } from './types'

export const aiProblemText: Record<AiProblem, string> = { 'no-money': 'Нет денег на счёте', 'bad-key': 'Ключ не работает', broken: 'Не отвечает: проверьте модель и адрес' }

const AI_KINDS: Record<Exclude<AiKind, 'custom'>, string> = { claude: 'Claude', openai: 'OpenAI', deepseek: 'DeepSeek' }

export function aiProviderName(provider: { kind: AiKind; baseUrl?: string }): string {
  if (provider.kind !== 'custom') return AI_KINDS[provider.kind]
  try { return new URL(provider.baseUrl ?? '').hostname } catch { return 'Свой адрес' }
}

/* То же, что сервер рассказывает о моде в списке: чтобы пометка обновилась сразу, без повторного запроса. */
export function aiModState(settings: AiSettings): ModState {
  const enabled = settings.providers.filter((item) => item.enabled)
  const problem = enabled.find((item) => item.problem)?.problem ?? null
  return { connected: enabled.length > 0, providers: enabled.length, problem, status: problem ? 'error' : 'active' }
}

/* Отказ пробного запроса объясняют словами самого провайдера — без них не понять, что поправить. */
export function errorWithDetail(reason: unknown, fallback: string): string {
  if (!(reason instanceof ApiError)) return fallback
  const detail = (reason.details as { provider?: string } | undefined)?.provider
  return detail ? `${reason.message} Ответ провайдера: ${detail}` : reason.message
}
