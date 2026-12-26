export function realtimeBlocked() {
  return document.hidden || !!document.querySelector('dialog[open]');
}

/**
 * Owns animation, resize and global input resources for one game mount.
 * Gameplay-specific drawing and key/touch mappings stay in the game module.
 */
export function createRealtimeRuntime({ draw, running, observe, resize, onKeyDown, onKeyUp, release, heartbeat, onVisibilityChange }) {
  let raf = 0, destroyed = false, frameStart = 0, frameCount = 0, fps = null;
  function resetRate(){frameStart=0;frameCount=0;fps=null;}
  function schedule() {
    if (!raf && !destroyed && !realtimeBlocked()) raf = requestAnimationFrame(frame);
  }
  function frame(time) {
    raf = 0;
    if (destroyed || realtimeBlocked()) return;
    draw(time);
    if (running()) {
      if(!frameStart){frameStart=time;frameCount=0;}
      frameCount++;
      if(time-frameStart>=750){fps=(frameCount-1)*1000/(time-frameStart);frameStart=time;frameCount=1;}
      schedule();
    }else resetRate();
  }
  function refreshActivity() {
    if (realtimeBlocked()) {
      release();
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      resetRate();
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
  function visibilityChanged(){onVisibilityChange?.();refreshActivity();}
  document.addEventListener('visibilitychange', visibilityChanged);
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
    document.removeEventListener('visibilitychange', visibilityChanged);
  }
  function stats(){const paused=realtimeBlocked(),active=!!running();return {running:active,paused,fps:active&&!paused?fps:null};}
  return { schedule, destroy, stats };
}
