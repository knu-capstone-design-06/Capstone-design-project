/** contract/frontend-backend.openapi.yaml (0.4.0; order operations remain a team-review draft) */
export interface HealthResponse {
  status: 'ok';
  service: 'backend';
}

export interface ConnectivityResponse {
  backend: 'ok';
  ai_engine: 'ok' | 'unreachable';
}

export interface SessionCreateResponse {
  session_id: string;
  started_at: string;
}

/** 모든 값은 0 이상의 정수. dwell_ms 단위는 밀리초. */
export interface TouchFeatures {
  tap_count: number;
  miss_tap_count: number;
  repeat_tap_count: number;
  back_count: number;
  dwell_ms: number;
  /** Optional versioned interaction observations. Existing five-field clients remain valid. */
  interaction?: import('./interactionTypes.ts').InteractionFeatures | null;
  /** Optional pilot block beside interaction (touch-scene-signals-pilot-v1), sent with the same pilot flag. */
  scene_signals?: SceneSignals | null;
}

/** touch-scene-signals-pilot-v1: what the backend's scene rows read of this window. null = not observable or not known. */
export interface SceneSignals {
  schema_version: 'touch-scene-signals-pilot-v1';
  near_miss_fix_count: number | null;
  zoom_attempt_count: number | null;
  /** Whether the order screen could show an ask when it built the window (its own gate, OrderPage canOfferSupport). */
  can_offer: boolean | null;
}

export interface VisionFeatures {
  face_detected: boolean;
  face_size_ratio?: number | null;
  assistive_device?: boolean | null;
  confidence: number;
}

export interface FeatureWindowRequest {
  screen_id: string;
  /** ISO 8601 date-time */
  window_start: string;
  /** ISO 8601 date-time */
  window_end: string;
  touch: TouchFeatures;
  /** 카메라 측정이 없으면 null. */
  vision?: VisionFeatures | null;
}

/** 각 상태 점수의 범위는 0~1. 합계가 1일 필요는 없음. */
export interface StateScores {
  normal: number;
  touch_difficulty: number;
  navigation_difficulty: number;
  visual_difficulty: number;
  hesitation: number;
}

/** 서버 지원 프리셋. none은 현재 화면 유지이며 수동 낮은 화면(lowScreen)은 로컬 설정이다. */
export type UIPreset =
  | 'none'
  | 'large_text'
  | 'large_button'
  | 'simple_screen'
  | 'step_guide'
  | 'voice_guide';

export interface SupportDecision {
  preset: UIPreset;
  requires_confirmation: boolean;
  decided_by: 'rule_placeholder' | 'jev';
  // 아래 다섯 값은 backend 시연 스위치(DECISION_SEND_SUPPORT)를 켰을 때만 오는 규칙표 결정의 선택 필드입니다. 값이 없으면 빠집니다.
  /** 규칙표의 지원 이름. 예: highlight_next_action, remaining_steps_notice, wait_hold_timer */
  name?: string;
  /** 규칙표 결정의 ID. 유지되는 결정은 매 응답에 같은 값으로 옵니다. */
  decision_id?: string;
  /** 주문이 끝나기 전까지 남은 화면 수(0 이상의 정수) */
  steps_left?: number;
  /** 지원이 가리키는 대상(data-log-target). 예: cart-add, cart:*:decrease, cart_progress */
  target_id?: string;
  /** 안내 문구 ID. 예: steps_left_notice */
  message_id?: string;
}

export interface FeatureWindowResponse {
  session_id: string;
  ai_available: boolean;
  states?: StateScores | null;
  model_version?: string | null;
  support: SupportDecision;
}

/**
 * 손님이 지원 묻기에 한 대답입니다(시연 스위치, POST /api/v1/sessions/{session_id}/support-reactions, 응답 204).
 * accept·refuse·revert는 backend 규칙표의 react()로 가고, answered는 2-2 창의 대답으로 그 결정의 붙잡음만 끝냅니다.
 */
export type SupportReaction = 'accept' | 'refuse' | 'revert' | 'answered';
export interface SupportReactionRequest {
  /** 대답한 결정의 ID입니다. 되돌림처럼 붙잡은 결정이 없으면 null일 수 있습니다. */
  decision_id: string | null;
  /** 묻기의 결정 이름: voice_order, lower_screen, large_text, large_button, continue_or_new_order */
  support: string;
  reaction: SupportReaction;
}

export interface ErrorResponse {
  detail: string;
}

export type ProductCategory = 'coffee' | 'drink' | 'food';
export type Temperature = 'iced' | 'hot' | null;

export interface Product {
  product_id: string;
  name: string;
  category: ProductCategory;
  description: string;
  unit_price: number;
  available: boolean;
  temperatures: Exclude<Temperature, null>[];
}

export interface ProductList {
  currency: 'KRW';
  products: Product[];
}

export interface CartItem {
  item_id: string;
  product_id: string;
  name: string;
  temperature: Temperature;
  quantity: number;
  unit_price: number;
  line_amount: number;
}

export interface Cart {
  session_id: string;
  version: number;
  currency: 'KRW';
  items: CartItem[];
  total_quantity: number;
  total_amount: number;
  updated_at: string;
}

export interface CartItemCreateRequest {
  product_id: string;
  temperature: Temperature;
  quantity: number;
  expected_version: number;
}

export interface CartItemQuantityUpdateRequest {
  quantity: number;
  expected_version: number;
}

export interface OrderCreateRequest {
  expected_version: number;
}

export interface Order {
  order_id: string;
  order_number: string;
  session_id: string;
  status: 'simulated';
  currency: 'KRW';
  items: CartItem[];
  total_quantity: number;
  total_amount: number;
  created_at: string;
}

export interface OrderApiError {
  code: 'session_not_found' | 'product_not_found' | 'cart_item_not_found'
    | 'session_expired' | 'cart_version_conflict'
    | 'product_unavailable' | 'price_changed' | 'quantity_limit_exceeded'
    | 'empty_cart' | 'idempotency_key_reused'
    | 'invalid_request' | 'invalid_option' | 'service_unavailable';
  detail: string;
  cart: Cart | null;
}
