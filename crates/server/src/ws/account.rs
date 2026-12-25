//! 账号相关的 WS 请求：登录、PIN 变更以及房间入口所需的身份解析。
use protocol::{sanitize_name, ServerMsg};
use crate::auth::AuthError;
use crate::state::{now_ms, AppState};
use crate::store::{Store, UserRow};
use super::{err, RequestCtx};

pub(super) fn auth_err(e:AuthError)->ServerMsg{
    if let AuthError::Store(ref detail)=e{tracing::error!("账号存储失败: {detail}");}
    err(e.code(),e.message())
}

async fn pin_job(state:&AppState, job:impl FnOnce(&Store)->Result<UserRow,AuthError>+Send+'static)->Result<UserRow,AuthError>{
    let permit=state.auth_permits.clone().try_acquire_owned().map_err(|_|AuthError::Busy)?;
    let store=state.store.clone();
    tokio::task::spawn_blocking(move||{let _permit=permit;job(&store)}).await
        .map_err(|_|AuthError::Store("PIN worker 异常".into()))?
}

/// 解析用户身份：优先用 `user_token`（浏览器缓存的登录凭证）；否则按昵称查找或创建（昵称全局唯一）。
/// 带有效 user_token 时忽略客户端传来的昵称（以账户昵称为准）。
pub(super) fn resolve_user(state: &AppState, user_token: Option<&str>, name: &str) -> Result<UserRow, ServerMsg> {
    if let Some(t) = user_token.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(u) = state.store.user_by_token(t) {
            return Ok(u);
        }
    }
    let Some(clean) = sanitize_name(name) else {
        return Err(err("bad_name", "昵称不能为空"));
    };
    state.store.login_nickname(&clean, now_ms()).map_err(auth_err)
}

pub(super) async fn login(req: RequestCtx<'_>, nickname: Option<String>, token: Option<String>, pin: Option<String>) {
    let RequestCtx { state, out, .. } = req;
    let user = if let Some(u)=token.as_deref().map(str::trim).filter(|t|!t.is_empty()).and_then(|t|state.store.user_by_token(t)){
        Ok(u)
    } else if let Some(name)=nickname.as_deref().and_then(sanitize_name){
        if let Some(pin)=pin {
            let now=now_ms();
            pin_job(state,move|store|store.login_with_pin(&name,&pin,now)).await
        } else { state.store.login_nickname(&name,now_ms()) }
    } else {
        out.send(err("unknown_user","用户不存在或凭证失效，请重新输入昵称"));return;
    };
    match user{
        Ok(u) if state.store.is_epoch_current(&u.id,u.auth_epoch)=>out.send(ServerMsg::LoggedIn{user:u.profile(),token:u.token}),
        Ok(_)=>out.send(auth_err(AuthError::InvalidToken)),
        Err(e)=>out.send(auth_err(e)),
    }
}

pub(super) async fn set_pin(req: RequestCtx<'_>, token: String, current_pin: Option<String>, new_pin: Option<String>, disable: bool) {
    let RequestCtx { state, out, session, .. } = req;
    if session.is_some(){out.send(err("wrong_phase","请先返回大厅再修改账号 PIN"));return;}
    let now=now_ms();
    let result=pin_job(state,move|store|store.set_account_pin(&token,current_pin.as_deref(),new_pin.as_deref(),disable,now)).await;
    match result {
        Ok(user)=>{
            // Revoke existing game sockets but keep their seats for authenticated recovery.
            for (_,arc) in state.room_list().await{
                let mut room=arc.lock().await;
                if room.revoke_stale_connections(){room.broadcast(now_ms());}
            }
            if state.store.is_epoch_current(&user.id,user.auth_epoch){
                out.send(ServerMsg::AccountPinChanged{user:user.profile(),token:user.token});
            } else { out.send(auth_err(AuthError::InvalidToken)); }
        }
        Err(e)=>out.send(auth_err(e)),
    }
}
