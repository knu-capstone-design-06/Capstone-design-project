/** touch-interaction-pilot-v1: observation context, not a Jev decision or a diagnosis. */
export interface InteractionFeatures {
  schema_version: 'touch-interaction-pilot-v1';
  visit_id: string;
  window_sequence: number;
  outside_tap_ratio: number | null;
  outside_nearest_distance_mean_px: number | null;
  outside_nearest_distance_sample_count: number;
  pointer_cancel_count: number;
  pointer_interrupted_count: number;
  scroll_event_count: number;
  category_change_count: number;
  options_open_count: number;
  options_close_count: number;
  screen_transition_count: number;
  screen_revisit_count: number | null;
  cart_change_count: number;
  selection_change_count: number | null;
  ui_settings_change_count: number;
  voice_state_change_count: number;
  since_last_input_ms: number | null;
  order_busy_ms: number | null;
  options_open: boolean | null;
  order_busy: boolean;
  voice_enabled: boolean | null;
  microphone_active: boolean | null;
  voice_processing: boolean | null;
  /** Optional additive pilot context. Absent on older producers; never assume false/zero. */
  voice_phase?: 'idle' | 'listening' | 'processing' | 'speaking' | null;
  voice_speaking?: boolean | null;
  voice_busy?: boolean | null;
  voice_busy_ms?: number | null;
  since_last_input_excluding_system_busy_ms?: number | null;
  voice_auto_off: 'silence' | 'idle' | null;
  /**
   * Optional additive pilot context: one id per utterance the order screen handled itself in this session (not sent to the
   * voice API: to the review screen, confirm, back to the menu). The list only grows; absent or empty when there are none.
   */
  voice_command_ids?: string[];
  ui_settings: {
    large_text: boolean; large_button: boolean; simple_screen: boolean;
    step_guide: boolean; low_screen: boolean; high_contrast: boolean;
  };
}
