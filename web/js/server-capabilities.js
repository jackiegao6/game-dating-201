// @ts-check
// An old server can serve new static assets but reject their WebSocket messages.
// The capabilities endpoint belongs to the running binary, not the asset folder.
export async function fighterCompatibilityError(){
  try{
    const response=await fetch('/api/capabilities',{cache:'no-store',signal:AbortSignal.timeout(3000)});
    if(response.status===404||!response.headers.get('content-type')?.includes('application/json'))
      return '服务端版本过旧，支持纸上擂台的新版尚未启动。请重新编译并重启服务。';
    if(!response.ok)return '无法确认服务端版本，请检查连接后重试。';
    const caps=await response.json();
    if(!Array.isArray(caps.games)||!caps.games.includes('fighter')||typeof caps.fighter_rules!=='number'||caps.fighter_rules<2)
      return '服务端版本过旧，请重新编译并重启服务后体验纸上擂台。';
    return '';
  }catch{
    return '无法确认服务端版本，请检查连接后重试。';
  }
}
