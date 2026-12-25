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


/** Keep the same visible row when a bounded list changes. Follow new chat
 * messages only if the reader was already near the bottom.
 * @param {HTMLElement} el @param {string} html
 * @param {{followBottom?:boolean}} [options] @returns {boolean} */
export function setAnchoredMarkup(el,html,{followBottom=false}={}){
  // Crucially, a duplicate snapshot never measures layout or touches scrollTop.
  if(markup.get(el)===html)return false;
  const top=el.scrollTop;
  const atEnd=el.scrollHeight-el.clientHeight-top<=40;
  const follow=followBottom&&atEnd;
  // On a capped chat/feed buffer the first row can fall off. Track the first
  // visible surviving row and the pixel offset, not only its old array index.
  const edge=el.getBoundingClientRect().top;
  const anchor=top>0&&!follow?[...el.children].find(row=>row.getBoundingClientRect().bottom>edge+1):undefined;
  const key=anchor?.textContent;
  const offset=anchor?anchor.getBoundingClientRect().top-edge:0;
  setMarkup(el,html);
  if(follow)el.scrollTop=el.scrollHeight;
  else if(anchor){
    const next=[...el.children].find(row=>row.textContent===key);
    if(next)el.scrollTop+=next.getBoundingClientRect().top-el.getBoundingClientRect().top-offset;
    else el.scrollTop=top;
  }else el.scrollTop=top;
  return true;
}
