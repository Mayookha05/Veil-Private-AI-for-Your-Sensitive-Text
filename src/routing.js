// Explainable routing for the Auto (hybrid) route. Pure, so it's unit tested.

/**
 * Gemini Nano's context is about 6,000 tokens. Prompts longer than this budget
 * (roughly 4 characters per token, leaving room for the answer) go to the cloud.
 */
export const ON_DEVICE_CHAR_BUDGET = 14000;

/**
 * Decide where a task should run, and say why, so the UI can explain it.
 * route: the user's choice ('auto' | 'private' | 'deep').
 * Returns { route, reason } where route is what will actually be requested.
 */
export function planRoute(route, prompt, nanoStatus) {
  if (route !== 'auto') return { route, reason: null };
  if (prompt.length > ON_DEVICE_CHAR_BUDGET) {
    return { route: 'deep', reason: `Too long for on-device (${prompt.length.toLocaleString()} characters), so it ran in the cloud.` };
  }
  return { route: 'auto', reason: nanoStatus === 'available' ? null : 'Gemini Nano is not ready on this device, so Firebase fell back to the cloud.' };
}
