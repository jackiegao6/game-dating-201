// @ts-check
// Keep stable DOM nodes when a snapshot has not changed their content.
// Do not use setMarkup for containers that another component replaces wholesale.
const markup = new WeakMap();
/** @param {Element} el @param {string} html @returns {boolean} */
export function setMarkup(el,html) {
  if(markup.get(el)===html)return false;
  el.innerHTML=html;
  markup.set(el,html);
  return true;
}
/** @param {Element} el @param {string} text */
export function setText(el,text){if(el.textContent!==text)el.textContent=text;}
