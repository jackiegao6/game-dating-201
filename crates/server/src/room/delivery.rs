//! 连接撤销、非阻塞广播、实时帧与画布同步。
use std::time::Instant;
use protocol::ServerMsg;
use super::{Room, OutMsg};

impl Room {
    /// 凭证轮换后撤销旧连接，但保留座位与离线重连窗口。
    pub fn revoke_stale_connections(&mut self) -> bool {
        let Some(store)=&self.store else{return false};
        let mut changed=false;
        for slot in &mut self.players{
            if slot.conn.is_some()&&!store.is_epoch_current(&slot.user_id,slot.auth_epoch){
                if let Some(old)=slot.conn.take(){old.out.close(4002);}
                slot.ready=false;
                slot.offline_since=Some(Instant::now());
                changed=true;
            }
        }
        changed
    }

    /// 对每个在线玩家发送按人裁剪的全量快照。必须在持有房间锁时调用（只用 try_send）。
    /// 队列已满（慢客户端）或已关闭的连接直接被踢下线：丢弃连接句柄并标记离线，
    /// 由客户端自动重连带 token 恢复后拿最新全量快照，避免状态永久落后。
    pub fn broadcast(&mut self, now_ms: u64) {
        self.realtime_state_dirty=false;
        self.revoke_stale_connections();
        if self.game.phase_label() == "playing" { self.clear_ready(); }
        // 先结算刚结束的一局（加积分 / 写战绩 / 写日志），让随后的快照带上最新积分与日志
        self.settle_if_needed(now_ms);
        let rev = self.game.strokes_rev();
        let mut kicked = Vec::new();
        for i in 0..self.players.len() {
            let Some(conn) = self.players[i].conn.as_ref() else { continue };
            // 只有本地画布落后（或新连接从未同步）的收件人，快照里才带完整 strokes；
            // 其余人拿到轻量快照（strokes 为空 + strokes_complete=false），避免每次猜词/聊天重发整幅画。
            let include = conn.synced_strokes_rev != Some(rev);
            let pid = self.players[i].id.clone();
            let state = self.state_for(&pid, now_ms, include);
            if conn.out.0.try_send(OutMsg::Msg(ServerMsg::RoomState { state })).is_err() {
                kicked.push(i);
            } else if include {
                if let Some(c) = self.players[i].conn.as_mut() {
                    c.synced_strokes_rev = Some(rev);
                }
            }
        }
        for i in kicked.into_iter().rev() {
            self.players[i].conn = None;
            self.players[i].ready = false;
            self.players[i].offline_since = Some(Instant::now());
        }
    }

    /// 发送给除 `except` 之外的所有在线玩家（画笔增量用）。
    ///
    /// 和 `broadcast` 同一套策略：慢客户端（队列满）或已断开的连接不静默丢弃增量——
    /// 直接踢下线，它重连后会拿到带完整 `strokes` 的全量快照，不会永久少一笔。
    /// 返回被踢下线的玩家人数。
    pub fn send_others(&mut self, except: &str, msg: ServerMsg) -> usize {
        self.revoke_stale_connections();
        let rev = self.game.strokes_rev();
        let mut kicked = Vec::new();
        for i in 0..self.players.len() {
            if self.players[i].id == except {
                continue;
            }
            let Some(conn) = self.players[i].conn.as_ref() else { continue };
            if conn.out.0.try_send(OutMsg::Msg(msg.clone())).is_err() {
                kicked.push(i);
            } else if let Some(c) = self.players[i].conn.as_mut() {
                // 增量已送达：对方本地画布已包含这笔，与当前版本一致
                c.synced_strokes_rev = Some(rev);
            }
        }
        let n = kicked.len();
        for i in kicked.into_iter().rev() {
            self.players[i].conn = None;
            self.players[i].ready = false;
            self.players[i].offline_since = Some(Instant::now());
        }
        n
    }

    /// Serialize the same public realtime frame once, then share its immutable bytes.
    /// Keep FIFO/delta delivery and the existing slow-client policy: tank wall
    /// destruction and hit events cannot be silently dropped or conflated.
    pub fn send_realtime(&mut self, msg: ServerMsg) -> crate::performance::TickWork {
        self.revoke_stale_connections();
        let mut stats=crate::performance::TickWork::default();
        if !self.has_online() { return stats; }
        let encode_start=Instant::now();
        let Ok(text)=serde_json::to_string(&msg) else { return stats };
        let bytes=axum::extract::ws::Utf8Bytes::from(text);
        stats.encoded_frames=1;
        stats.encode_us=encode_start.elapsed().as_micros() as u64;
        let mut kicked=Vec::new();
        for (i,slot) in self.players.iter().enumerate() {
            let Some(conn)=slot.conn.as_ref() else{continue};
            if conn.out.0.try_send(OutMsg::Realtime(bytes.clone())).is_err(){kicked.push(i);}
            else{stats.frame_recipients+=1;}
        }
        stats.slow_disconnects=kicked.len() as u64;
        for i in kicked.into_iter().rev(){
            self.players[i].conn=None;
            self.players[i].ready=false;
            self.players[i].offline_since=Some(Instant::now());
        }
        stats
    }

    /// 标记某玩家连接已同步当前笔画版本（画手本人发出 draw 被接受后，其本地即新版本）。
    pub fn mark_strokes_synced(&mut self, pid: &str) {
        let rev = self.game.strokes_rev();
        if let Some(p) = self.players.iter_mut().find(|p| p.id == pid) {
            if let Some(c) = p.conn.as_mut() {
                c.synced_strokes_rev = Some(rev);
            }
        }
    }

    /// 只给 `pid` 发一份含完整笔画的快照（不广播给其他人），用于 `Sync` 请求
    /// 或画手 draw 被拒后让其本地画布回滚到服务端状态。
    pub fn send_full_state(&mut self, pid: &str, now_ms: u64) {
        self.revoke_stale_connections();
        let rev = self.game.strokes_rev();
        let state = self.state_for(pid, now_ms, true);
        let Some(slot) = self.players.iter_mut().find(|p| p.id == pid) else { return };
        let Some(conn) = slot.conn.as_ref() else { return };
        if conn.out.0.try_send(OutMsg::Msg(ServerMsg::RoomState { state })).is_ok() {
            if let Some(c) = slot.conn.as_mut() {
                c.synced_strokes_rev = Some(rev);
            }
        } else {
            slot.conn = None;
            slot.ready = false;
            slot.offline_since = Some(Instant::now());
        }
    }
}
