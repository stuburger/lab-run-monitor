// What is highlighted across the workflow, the timeline and the event log
// (decisions.md O17, O19). Hovering a bar or an event line names one attempt,
// `step#attempt`; hovering a workflow step names the step, which lights up
// every attempt of it.

/** Whether `highlight` covers this attempt. */
export function lightsAttempt(
  highlight: string | null,
  stepId: string,
  attempt: number,
): boolean {
  return highlight === stepId || highlight === `${stepId}#${attempt}`
}

/** Whether `highlight` covers this step (the step itself or any attempt of it). */
export function lightsStep(highlight: string | null, stepId: string): boolean {
  return (
    highlight !== null &&
    (highlight === stepId || highlight.startsWith(`${stepId}#`))
  )
}
