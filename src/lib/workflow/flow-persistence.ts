import type { FlowState, FlowEvent, FlowControl } from "./state.js";

/** Run/control persistence only, never scheduling. A backend is selected for
 * the entire run; task ownership cannot independently switch backend. */
export interface FlowPersistence {
  readonly atomicStateEvents: boolean;
  load(): Promise<FlowState | null>;
  save(state: FlowState, events?: readonly FlowEvent[]): Promise<void>;
  append(event: FlowEvent): Promise<void>;
  events(): Promise<FlowEvent[]>;
  control(): Promise<FlowControl | null>;
  request(action: FlowControl["action"]): Promise<FlowControl>;
  /** An expected record fences acknowledgement of an observed request.
   * Omission is an explicit operator clear of the current request. */
  clear(expected?: FlowControl | null): Promise<void>;
}
