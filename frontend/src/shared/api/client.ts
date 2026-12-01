import type {
  ConnectivityResponse,
  FeatureWindowRequest,
  FeatureWindowResponse,
  HealthResponse,
  SessionCreateResponse,
  Cart,
  CartItemCreateRequest,
  CartItemQuantityUpdateRequest,
  Order,
  OrderCreateRequest,
  ProductList,
  SupportReactionRequest,
} from './types.ts';

const ORDER_REQUEST_TIMEOUT_MS = 15_000;

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfterSeconds: number | null;

  constructor(status: number, body: unknown, retryAfterSeconds: number | null = null) {
    const detail = typeof body === 'object' && body !== null && 'detail' in body
      ? body.detail
      : undefined;
    super(typeof detail === 'string' ? detail : `API 요청 실패 (${status})`);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * backend 주소를 실행 환경에서 전달합니다. 서버 요청은 backend로만 보냅니다.
 * 예외는 하나입니다: `VITE_AI_ENGINE_URL`을 주면 주문 기능이 터치 창을 같은 키오스크 PC의 AI 엔진(실시간 실행기의 터치 입구)에
 * 한 방향으로도 보냅니다(features/order/engineTouchSender.ts). 그 답은 읽지 않습니다.
 */
export function createBackendApi(baseUrl: string, fetcher: typeof fetch = fetch) {
  const base = baseUrl.replace(/\/+$/, '');

  async function request<T>(path: string, init: RequestInit): Promise<T> {
    const response = await fetcher(`${base}${path}`, init);
    const header = response.headers.get('Retry-After');
    const seconds = header === null || !header.trim() ? NaN : Number(header);
    const retryAfterSeconds = Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
    const text = await response.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      if (!response.ok) throw new ApiError(response.status, text, retryAfterSeconds);
      throw new Error('서버가 올바른 JSON 응답을 반환하지 않았습니다.');
    }
    if (!response.ok) {
      throw new ApiError(response.status, body, retryAfterSeconds);
    }
    return body as T;
  }

  function orderRequest<T>(path: string, init: RequestInit): Promise<T> {
    const timeout = AbortSignal.timeout(ORDER_REQUEST_TIMEOUT_MS);
    return request(path, {
      ...init, credentials: 'same-origin',
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
  }

  function sessionPath(sessionId: string): string {
    if (!sessionId.trim()) throw new Error('세션 ID가 필요합니다.');
    return `/api/v1/sessions/${encodeURIComponent(sessionId)}`;
  }

  function mutation<T>(path: string, method: string, body: unknown, key: string, signal?: AbortSignal): Promise<T> {
    if (!key.trim()) throw new Error('중복 방지 키가 필요합니다.');
    return orderRequest(path, {
      method, signal,
      headers: body === undefined ? { 'Idempotency-Key': key }
        : { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  return {
    getBackendHealth(signal?: AbortSignal): Promise<HealthResponse> {
      return request('/health', { method: 'GET', signal });
    },
    getConnectivity(signal?: AbortSignal): Promise<ConnectivityResponse> {
      return request('/api/v1/connectivity', { method: 'GET', signal });
    },
    createSession(signal?: AbortSignal): Promise<SessionCreateResponse> {
      return orderRequest('/api/v1/sessions', { method: 'POST', signal });
    },
    getProducts(signal?: AbortSignal): Promise<ProductList> {
      return orderRequest('/api/v1/products', { method: 'GET', signal });
    },
    getCart(sessionId: string, signal?: AbortSignal): Promise<Cart> {
      return orderRequest(`${sessionPath(sessionId)}/cart`, { method: 'GET', signal });
    },
    addCartItem(sessionId: string, body: CartItemCreateRequest, key: string, signal?: AbortSignal): Promise<Cart> {
      return mutation(`${sessionPath(sessionId)}/cart/items`, 'POST', body, key, signal);
    },
    updateCartItem(sessionId: string, itemId: string, body: CartItemQuantityUpdateRequest, key: string, signal?: AbortSignal): Promise<Cart> {
      return mutation(`${sessionPath(sessionId)}/cart/items/${encodeURIComponent(itemId)}`, 'PATCH', body, key, signal);
    },
    deleteCartItem(sessionId: string, itemId: string, version: number, key: string, signal?: AbortSignal): Promise<Cart> {
      return mutation(`${sessionPath(sessionId)}/cart/items/${encodeURIComponent(itemId)}?expected_version=${version}`, 'DELETE', undefined, key, signal);
    },
    createOrder(sessionId: string, body: OrderCreateRequest, key: string, signal?: AbortSignal): Promise<Order> {
      return mutation(`${sessionPath(sessionId)}/orders`, 'POST', body, key, signal);
    },
    sendFeatureWindow(
      sessionId: string,
      features: FeatureWindowRequest,
      signal?: AbortSignal,
    ): Promise<FeatureWindowResponse> {
      if (!sessionId.trim()) throw new Error('세션 ID가 필요합니다.');
      return request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(features),
        signal,
      });
    },
    /**
     * 손님이 지원 묻기에 한 대답을 알립니다(시연 스위치). 응답 본문은 없습니다(204). 부르는 쪽은 기다리지 않습니다.
     * 세션의 다른 요청과 같은 시간 제한(ORDER_REQUEST_TIMEOUT_MS)을 둬, 답이 오지 않는 요청이 그 세션의 다음 대답을 막지 않게 합니다.
     */
    sendSupportReaction(sessionId: string, body: SupportReactionRequest, signal?: AbortSignal): Promise<unknown> {
      return orderRequest(`${sessionPath(sessionId)}/support-reactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    },
  };
}
