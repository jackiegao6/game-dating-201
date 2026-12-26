//! 公开个人档案：由已提交战绩及稳定用户关联计算，未知旧数据不猜测。
use protocol::{GameKind, MatchRecord, PersonalMatchResult, PersonalOutcome, PlayerArchiveProfile, PlayerGameStats};
use rusqlite::{Connection, OptionalExtension};

const PAGE_SIZE: usize = 20;
const FORM_SIZE: usize = 8;

pub(crate) struct PlayerArchive {
    pub profile: PlayerArchiveProfile,
    pub matches: Vec<MatchRecord>,
    pub results: Vec<PersonalMatchResult>,
    pub has_more: bool,
}

fn outcome(record: &MatchRecord, name: &str, delta: Option<i64>) -> PersonalOutcome {
    use PersonalOutcome::*;
    match record.game {
        GameKind::Fighter if matches!(record.winner_label.as_deref(),Some("朱砂队" | "青墨队")) => match delta {
            Some(30) => Win,
            Some(10) => Loss,
            _ => Unknown,
        },
        GameKind::Gomoku | GameKind::Tank | GameKind::Fighter => match &record.winner {
            Some(w) if w.eq_ignore_ascii_case(name) => Win,
            Some(w) if record.players.iter().any(|p|p.eq_ignore_ascii_case(w)) => Loss,
            Some(_) => Unknown,
            None if record.winner_label.is_none() => Draw,
            None => Unknown,
        },
        // 画猜的 winner 只有一个显示名，但并列第一都奖励 30 分。
        GameKind::DrawGuess => match delta {
            Some(30) => Win,
            Some(20 | 10 | 5) => Loss,
            None if record.winner.as_ref().is_some_and(|w|w.eq_ignore_ascii_case(name)) => Win,
            _ => Unknown,
        },
        // 阵营胜负可通过历史奖励与阵营胜方确认，不需要公开私人身份。
        GameKind::Undercover => match (record.winner_label.as_deref(), delta) {
            (Some("平民阵营" | "卧底阵营"), Some(30)) => Win,
            (Some("平民阵营" | "卧底阵营"), Some(10)) => Loss,
            _ => Unknown,
        },
    }
}

fn empty_stats(game: GameKind) -> PlayerGameStats {
    PlayerGameStats { game, played:0, wins:0, losses:0, draws:0, unknown:0, recorded_points:0, missing_points:0 }
}

pub(crate) fn archive(db: &Connection, nickname: &str, filter: Option<GameKind>, page: u32) -> Result<PlayerArchive, String> {
    let account: Option<(String,i64)> = db.query_row("SELECT nickname, points FROM users WHERE nickname=?1", [nickname], |r|Ok((r.get(0)?,r.get(1)?)))
        .optional().map_err(|e| format!("读取玩家档案失败: {e}"))?;
    let canonical = account.as_ref().map(|(name,_)|name.clone()).unwrap_or_else(||nickname.to_string());
    let mut stats: Vec<_> = GameKind::ALL.into_iter().map(empty_stats).collect();
    let mut recent_form = Vec::new();
    let mut matches = Vec::new();
    let mut results = Vec::new();
    let mut has_more = false;
    let mut filtered_count = 0u64;
    let skip = u64::from(page) * PAGE_SIZE as u64;
    // 合并同一局的参战者行（旧档案可能同名重复），保证一局只计一次。
    // 只加载该账户的历史，逐行聚合；内存只留当前页和最近表现。
    let mut stmt = db.prepare(
        "SELECT m.record_json, MIN(p.nickname),
                CASE WHEN COUNT(p.points_delta)=COUNT(*) THEN SUM(p.points_delta) ELSE NULL END
         FROM match_players p JOIN matches m ON m.seq=p.match_seq
         WHERE p.user_id=(SELECT id FROM users WHERE nickname=?1)
            OR (p.user_id IS NULL AND p.nickname=?1 COLLATE NOCASE)
         GROUP BY m.seq ORDER BY m.ended_at DESC,m.seq DESC"
    ).map_err(|e| format!("准备档案查询失败: {e}"))?;
    let rows = stmt.query_map([nickname],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<i64>>(2)?)))
        .map_err(|e|format!("查询档案失败: {e}"))?;
    for row in rows {
        let (json,name,delta)=row.map_err(|e|format!("读取档案战绩失败: {e}"))?;
        let record: MatchRecord=serde_json::from_str(&json).map_err(|e|format!("解析档案战绩失败: {e}"))?;
        let result=PersonalMatchResult {game: record.game, outcome: outcome(&record,&name,delta), points:delta};
        let s=stats.iter_mut().find(|s|s.game==record.game).expect("all games included");
        s.played+=1;
        match result.outcome {
            PersonalOutcome::Win => s.wins+=1,
            PersonalOutcome::Loss => s.losses+=1,
            PersonalOutcome::Draw => s.draws+=1,
            PersonalOutcome::Unknown => s.unknown+=1,
        }
        if let Some(points)=delta {
            s.recorded_points=s.recorded_points.checked_add(points).ok_or_else(||"档案积分超出范围".to_string())?;
        } else { s.missing_points+=1; }
        if recent_form.len()<FORM_SIZE { recent_form.push(result.clone()); }
        if filter.is_none_or(|g|g==record.game) {
            if filtered_count >= skip && matches.len() < PAGE_SIZE {
                matches.push(record);
                results.push(result);
            } else if filtered_count >= skip {
                has_more=true;
            }
            filtered_count+=1;
        }
    }
    Ok(PlayerArchive {
        profile:PlayerArchiveProfile {nickname:canonical,account_points:account.map(|(_,p)|p),games:stats,recent_form},
        matches,results,has_more,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rec(game: GameKind, winner: Option<&str>, label: Option<&str>) -> MatchRecord {
        MatchRecord {ts:1,game,room:"ABC234".into(),players:vec!["Alice".into(),"Bob".into()],winner:winner.map(str::to_string),
            winner_label:label.map(str::to_string),points:vec![],detail:None}
    }
    #[test]
    fn game_outcomes_use_authoritative_rules_and_unknown_legacy_is_not_a_loss() {
        use PersonalOutcome::*;
        assert_eq!(outcome(&rec(GameKind::Gomoku,Some("Alice"),None),"alice",None),Win);
        assert_eq!(outcome(&rec(GameKind::Gomoku,Some("Bob"),None),"Alice",None),Loss);
        assert_eq!(outcome(&rec(GameKind::Tank,None,None),"Alice",Some(15)),Draw);
        assert_eq!(outcome(&rec(GameKind::Tank,Some("missing"),None),"Alice",None),Unknown);
        assert_eq!(outcome(&rec(GameKind::DrawGuess,Some("Bob"),None),"Alice",Some(30)),Win,"并列第一");
        assert_eq!(outcome(&rec(GameKind::DrawGuess,Some("Bob"),None),"Alice",Some(20)),Loss);
        assert_eq!(outcome(&rec(GameKind::DrawGuess,Some("Bob"),None),"Alice",None),Unknown);
        assert_eq!(outcome(&rec(GameKind::Undercover,None,Some("平民阵营")),"Alice",Some(30)),Win);
        assert_eq!(outcome(&rec(GameKind::Undercover,None,Some("卧底阵营")),"Alice",Some(10)),Loss);
        assert_eq!(outcome(&rec(GameKind::Undercover,None,Some("卧底阵营")),"Alice",None),Unknown);
    }
}
