// @ts-check
// The response describes the running binary, not the static web directory.
import { gameConfig } from './game-catalog.js';

/** @param {string|null|undefined} kind */
export async function gameCompatibilityError(kind) {
  const g=gameConfig(kind);
  if (!g || !g.min_runtime_version) return '';
  try {
    const response=await fetch('/api/capabilities',{cache:'no-store',signal:AbortSignal.timeout(3000)});
    if(response.status===404||!response.headers.get('content-type')?.includes('application/json'))
      return '服务端版本过旧，支持'+g.title+'的新版尚未启动。请重新编译并重启服务。';
    if(!response.ok)return '无法确认服务端版本，请检查连接后重试。';
    const caps=await response.json();
    const version=Array.isArray(caps.game_versions)
      ? caps.game_versions.find(x=>x.game===kind)?.rules_version
      : (kind==='fighter'?caps.fighter_rules:undefined);
    if(!Array.isArray(caps.games)||!caps.games.includes(kind)||typeof version!=='number'||version<g.min_runtime_version)
      return '服务端版本过旧，请重新编译并重启服务后体验'+g.title+'。';
    return '';
  }catch{
    return '无法确认服务端版本，请检查连接后重试。';
  }
}
