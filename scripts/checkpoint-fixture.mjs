/** Scripted summary for deterministic Purr tests; no real-model claim. */
export function checkpointFixture(detail = 'The task is in progress; continue from the recorded state.') {
  return ['GOAL', 'COMPLETED', 'PENDING', 'CURRENT_STATE', 'NEXT_STEP', 'FILES', 'CHECKS', 'DECISIONS']
    .map((section) => `## ${section}\n${section === 'CURRENT_STATE' ? detail : '(none recorded)'}`).join('\n\n')
}
