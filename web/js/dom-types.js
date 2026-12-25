// @ts-check
// Narrow DOM types at the template boundary instead of casting every caller.
/** @template {HTMLElement} T
 * @param {string} id @param {{new():T}} type @returns {T|null} */
export function findElement(id,type) {
  const el = document.getElementById(id);
  return el instanceof type ? el : null;
}
/** @template {HTMLElement} T
 * @param {string} id @param {{new():T}} type @returns {T} */
export function requireElement(id,type) {
  const el = findElement(id,type);
  if (!el) throw new Error('Missing or mismatched UI element: '+id);
  return el;
}
