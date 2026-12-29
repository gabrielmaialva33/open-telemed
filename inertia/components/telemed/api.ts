/** `status` is 0 when no response arrived: offline, connection dropped or timeout. */
export class TelemedRequestError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
  }
}

const REQUEST_TIMEOUT_MS = 20_000

export async function telemedRequest<T>(
  url: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST'
): Promise<T> {
  const csrf = document.cookie
    .split('; ')
    .find((item) => item.startsWith('XSRF-TOKEN='))
    ?.slice('XSRF-TOKEN='.length)
  const response = await fetch(url, {
    method,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    credentials: 'same-origin',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      ...(csrf ? { 'X-XSRF-TOKEN': decodeURIComponent(csrf) } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).catch(() => {
    throw new TelemedRequestError('Sem conexão com o servidor. Verifique sua internet.', 0)
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok)
    throw new TelemedRequestError(
      result.message ||
        result.errors?.[0]?.message ||
        'Não foi possível concluir. Tente novamente.',
      response.status
    )
  return result as T
}
