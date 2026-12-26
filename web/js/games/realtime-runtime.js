export function realtimeBlocked() {
  return document.hidden || !!document.querySelector('dialog[open]');
}

/**
 * Owns animation, resize and global input resources for one game mount.
 * Gameplay-specific drawing and key/touch mappings stay in the game module.
 */
export function createRealtimeRuntime({ draw, running, observe, resize, onKeyDown, onKeyUp, release, heartbeat }) {
  let raf = 0, destroyed = false;
  function schedule() {
    if (!raf && !destroyed && !realtimeBlocked()) raf = requestAnimationFrame(frame);
  }
  function frame(time) {
    raf = 0;
    if (destroyed || realtimeBlocked()) return;
    draw(time);
    if (running()) schedule();
  }
  function refreshActivity() {
    if (realtimeBlocked()) {
      release();
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    } else schedule();
  }

  const ro = new ResizeObserver(() => { if (resize()) schedule(); });
  ro.observe(observe);
  // Native modal state is independent of game state. Resume from the latest
  // received frame after closing a dialog rather than painting behind it.
  const modalObserver = new MutationObserver(records => {
    if (records.some(record => record.target instanceof HTMLDialogElement)) refreshActivity();
  });
  modalObserver.observe(document.body, {subtree:true, attributes:true, attributeFilter:['open']});
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', release);
  document.addEventListener('visibilitychange', refreshActivity);
  const interval = heartbeat ? setInterval(heartbeat, 200) : null;
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    release();
    if (raf) cancelAnimationFrame(raf);
    if (interval !== null) clearInterval(interval);
    ro.disconnect();
    modalObserver.disconnect();
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', release);
    document.removeEventListener('visibilitychange', refreshActivity);
  }
  return { schedule, destroy };
}
