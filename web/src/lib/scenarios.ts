// The runs the debug view can start (decisions.md P7). Each is a step that
// fails once, on attempt 1; one per instrument the README names.

export interface Scenario {
  /** Value of the picker; also the step that fails, except 'default' and 'clean'. */
  id: string
  label: string
  /** Sent as fail_step. Undefined leaves the simulator's FAIL_STEP in charge. */
  failStep: string | undefined
}

export const SCENARIOS: readonly Scenario[] = [
  {
    id: 'default',
    label: 'Simulator default (FAIL_STEP)',
    failStep: undefined,
  },
  { id: 'clean', label: 'Clean run', failStep: '' },
  {
    id: 'warm_reagent_plate',
    label: 'Incubator fails (retryable)',
    failStep: 'warm_reagent_plate',
  },
  {
    id: 'fill_buffer_plate',
    label: 'Liquid handler fails (retryable)',
    failStep: 'fill_buffer_plate',
  },
  {
    id: 'read_plate',
    label: 'Plate reader fails (not retryable)',
    failStep: 'read_plate',
  },
]
