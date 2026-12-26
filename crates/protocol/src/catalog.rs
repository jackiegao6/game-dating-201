//! Canonical game catalog and select-field descriptors.
//! Game engines remain authoritative; this catalog describes their public controls.
use super::*;

pub(super) struct Metadata {
    pub title: &'static str,
    pub min_players: usize,
    pub max_players: usize,
    pub max_active_players: usize,
    pub party_order: u8,
    pub profile_rate: &'static str,
    pub profile_icon: &'static str,
    pub rules_version: u32,
    pub min_runtime_version: u32,
}

pub(super) fn metadata(kind: GameKind) -> Metadata {
    let (title, min_players, max_players, max_active_players, party_order, profile_rate, profile_icon, rules_version, min_runtime_version) =
        match kind {
            GameKind::Gomoku => ("五子棋", 2, 8, 2, 0, "对弈胜率", "●", 1, 0),
            GameKind::DrawGuess => ("你画我猜", 3, 8, 8, 1, "第一名率", "✎", 1, 0),
            GameKind::Tank => ("坦克大战", 2, TANK_MAX_PLAYERS, TANK_MAX_PLAYERS, 3, "对局胜率", "◇", 1, 0),
            GameKind::Undercover => ("谁是卧底", UNDERCOVER_MIN_PLAYERS, UNDERCOVER_MAX_PLAYERS, UNDERCOVER_MAX_PLAYERS, 2, "阵营胜率", "?", 1, 0),
            GameKind::Fighter => ("纸上擂台", 2, FIGHTER_MAX_PLAYERS, FIGHTER_MAX_PLAYERS, 4, "对局胜率", "✦", FIGHTER_RULES_VERSION, 2),
        };
    Metadata { title, min_players, max_players, max_active_players, party_order, profile_rate, profile_icon, rules_version, min_runtime_version }
}

pub(super) fn capabilities() -> ServerCapabilities {
    ServerCapabilities {
        games: GameKind::ALL.to_vec(),
        fighter_rules: GameKind::Fighter.version(),
        party: true,
        catalog_version: GAME_CONFIG_VERSION,
        game_versions: GameKind::ALL.into_iter().map(|game| GameCapability { game, rules_version: game.version() }).collect(),
    }
}

impl GameKind {
    fn version(self) -> u32 { metadata(self).rules_version }
}

pub(super) fn configuration() -> GameConfiguration {
    GameConfiguration {
        version: GAME_CONFIG_VERSION,
        games: GameKind::ALL.into_iter().map(entry).collect(),
        fighter_arenas: arenas(),
    }
}

fn entry(kind: GameKind) -> GameCatalogEntry {
    let m = metadata(kind);
    let count = format!("{}–{} 人", m.min_players, m.max_active_players);
    let description = match kind {
        GameKind::Gomoku => format!("{} 人对弈，支持观战，{}×{}", m.max_active_players, GOMOKU_SIZE, GOMOKU_SIZE),
        GameKind::DrawGuess => format!("{count}，每轮 {} 秒，轮数可设", DRAW_GUESS_DRAW_MS / 1000),
        GameKind::Tank => format!("{count}实时对战，每人 {TANK_LIVES} 条命"),
        GameKind::Undercover => format!("{count}，轮流描述 + 投票"),
        GameKind::Fighter => format!("{count}同屏实时格斗"),
    };
    GameCatalogEntry {
        kind, title:m.title.into(), min_players:m.min_players,max_players:m.max_players,
        max_active_players:m.max_active_players,party_order:m.party_order,
        description, profile_rate:m.profile_rate.into(), profile_icon:m.profile_icon.into(),
        rules_version:m.rules_version, min_runtime_version:m.min_runtime_version,
        create_time:(kind==GameKind::Gomoku).then_some(TimeControl {total_secs:GOMOKU_DEFAULT_TOTAL_SECS, move_secs:GOMOKU_DEFAULT_MOVE_SECS}),
        rules:rules(kind),
    }
}

fn choice(value: impl ToString, label: impl Into<String>) -> GameRuleChoice {
    let value=value.to_string();
    GameRuleChoice {wire_value:value.clone(),value,label:label.into()}
}
fn mapped(value:&str, wire:&str, label:impl Into<String>) -> GameRuleChoice {
    GameRuleChoice {value:value.into(),wire_value:wire.into(),label:label.into()}
}
fn seconds(n:u32)->String{
    if n==0 {"不限".into()} else if n>=60 && n%60==0 {format!("{} 分钟",n/60)} else {format!("{n} 秒")}
}
fn time_choices(values:&[u32])->Vec<GameRuleChoice>{
    let mut values=values.to_vec();values.sort_unstable();values.dedup();
    values.into_iter().map(|n|choice(n,seconds(n))).collect()
}
fn spec(id:&str,label:&str,hint:&str,view_field:&str,default:impl ToString,choices:Vec<GameRuleChoice>,action:GameAction,bindings:&[(&str,&str)])->GameRuleSpec {
    GameRuleSpec {id:id.into(),label:label.into(),hint:hint.into(),view_field:view_field.into(),default_value:default.to_string(),
        require_present:false,when:None,current_format:RuleCurrentFormat::None,choices,action,
        bindings:bindings.iter().map(|(target,source)|RuleBinding{action_field:(*target).into(),view_field:(*source).into()}).collect()}
}
impl GameRuleSpec {
    fn present(mut self)->Self{self.require_present=true;self}
    fn when(mut self,view:&str,value:&str)->Self{self.when=Some(RuleVisibility{view_field:view.into(),equals:value.into()});self}
    fn current(mut self,format:RuleCurrentFormat)->Self{self.current_format=format;self}
}

fn arenas()->Vec<FighterArenaInfo>{
    [FighterArena::Dojo,FighterArena::Bamboo,FighterArena::Rain,FighterArena::Rooftop].into_iter().map(|id|{
        let rule=match id{
            FighterArena::Dojo=>"标准擂台 · 无地形影响".into(),
            FighterArena::Bamboo=>"踩绿色弹台跳跃，会跳得更高".into(),
            FighterArena::Rain=>"蓝色积水区会降低地面移动速度".into(),
            FighterArena::Rooftop=>format!("空中受到横风影响，每 {} 秒换向",FIGHTER_WIND_FLIP_MS/1000),
        };
        FighterArenaInfo{id,title:id.title().into(),rule}
    }).collect()
}
fn arena_key(id:FighterArena)->&'static str{
    match id{FighterArena::Dojo=>"dojo",FighterArena::Bamboo=>"bamboo",FighterArena::Rain=>"rain",FighterArena::Rooftop=>"rooftop"}
}
fn rules(kind:GameKind)->Vec<GameRuleSpec>{
    use GameAction::*;
    use RuleCurrentFormat::*;
    let time=||SetTimeControl{total_secs:GOMOKU_DEFAULT_TOTAL_SECS,move_secs:GOMOKU_DEFAULT_MOVE_SECS};
    let time_bind=&[("total_secs","total_secs"),("move_secs","move_secs")];
    let tank=||SetTankRules{mode:TankMode::Elimination,kill_target:TANK_KILL_TARGET_DEFAULT,map:0};
    let tank_bind=&[("mode","mode"),("kill_target","kill_target"),("map","map_setting")];
    let fighter=||SetFighterMode{mode:FighterMode::Solo,team_pattern:0};
    let fighter_bind=&[("mode","mode"),("team_pattern","team_pattern")];
    match kind {
        GameKind::Gomoku=>vec![
            spec("gm-set-total","总限时","每方累计思考时间","total_secs",GOMOKU_DEFAULT_TOTAL_SECS,time_choices(&[0,300,GOMOKU_DEFAULT_TOTAL_SECS,900,1800]),time(),time_bind).current(Seconds),
            spec("gm-set-move","每步限时","单次落子的时间上限","move_secs",GOMOKU_DEFAULT_MOVE_SECS,time_choices(&[0,15,GOMOKU_DEFAULT_MOVE_SECS,60]),time(),time_bind).current(Seconds),
        ],
        GameKind::DrawGuess=>vec![
            spec("dg-mode","猜词规则","宽松模式适合朋友娱乐","loose_matching",false,vec![mapped("exact","false","精确（同词 / 常见别名）"),mapped("loose","true","宽松（包含答案也算）")],SetGuessMode{loose:false},&[("loose","loose_matching")]),
            spec("dg-rounds","每局轮数","每局的绘画轮数","rounds_setting",DRAW_GUESS_DEFAULT_ROUNDS,(0..=DRAW_GUESS_MAX_ROUNDS).map(|n|choice(n,if n==0{"每人画一次（按人数）".into()}else{format!("{n} 轮")})).collect(),SetRounds{rounds:DRAW_GUESS_DEFAULT_ROUNDS},&[("rounds","rounds_setting")]),
            spec("dg-level","词库难度","选词的难度范围","word_level","mixed",vec![choice("simple","简单（两字词）"),choice("mixed","标准（全部词库）"),choice("hard","进阶（三字 / 四字）")],SetWordLevel{level:WordLevel::Mixed},&[("level","word_level")]),
        ],
        GameKind::Tank=>vec![
            spec("tk-mode","胜负模式","选择对局获胜条件","mode","elimination",vec![choice("elimination",format!("每人 {TANK_LIVES} 条命淘汰")),choice("kills","先到 N 杀（无限重生）")],tank(),tank_bind),
            spec("tk-kills","击杀目标","先达到目标者获胜","kill_target",TANK_KILL_TARGET_DEFAULT,[3,5,7,10,15,TANK_KILL_TARGET_MAX].into_iter().map(|n|choice(n,format!("先到 {n} 杀"))).collect(),tank(),tank_bind).when("mode","kills").current(KillTarget),
            spec("tk-map","地图","下一局使用的场地","map_setting",0,(0..=TANK_MAPS).map(|n|choice(n,if n==0{"随机地图".into()}else{format!("地图 {n}")})).collect(),tank(),tank_bind),
        ],
        GameKind::Undercover=>vec![
            spec("uc-vote-mode","投票方式","盲投隐藏他人的实时票型","blind_vote",false,vec![mapped("public","false","公开实时票型"),mapped("blind","true","盲投（全部投完再亮票）")],SetUndercoverRules{blind_vote:false},&[("blind_vote","blind_vote")]),
            spec("uc-runoff-mode","平票处理","加赛再平票时无人淘汰","runoff_enabled",false,vec![mapped("off","false","无人淘汰"),mapped("on","true",format!("一次加赛（{} 秒）",UNDERCOVER_RUNOFF_MS/1000))],SetUndercoverRunoff{enabled:false},&[("enabled","runoff_enabled")]).present(),
        ],
        GameKind::Fighter=>vec![
            spec("fg-mode","对战模式","组队时队友免伤，按整队剩余生命值判胜","mode","solo",vec![choice("solo",format!("自由乱斗（{}–{} 人）",kind.min_players(),kind.max_active_players())),choice("teams","2v2 组队（4 人）")],fighter(),fighter_bind).present(),
            spec("fg-team-pattern","队友分组","按房间玩家席顺序分队，可在选角区查看实际队友","team_pattern",0,vec![choice(0,"P1 + P3 对 P2 + P4"),choice(1,"P1 + P2 对 P3 + P4"),choice(2,"P1 + P4 对 P2 + P3")],fighter(),fighter_bind).when("mode","teams"),
            spec("fg-arena","场地","下一局生效，地形影响所有参战者","arena","dojo",arenas().into_iter().map(|a|choice(arena_key(a.id),format!("{} · {}",a.title,a.rule))).collect(),SetFighterArena{arena:FighterArena::Dojo},&[("arena","arena")]).present(),
            spec("fg-secs","对局限时","到点按剩余生命值判胜","secs",FIGHTER_DEFAULT_SECS,time_choices(&[FIGHTER_MIN_SECS,60,FIGHTER_DEFAULT_SECS,120,FIGHTER_MAX_SECS]),SetFighterRules{secs:FIGHTER_DEFAULT_SECS},&[("secs","secs")]).current(Seconds),
        ],
    }
}

#[cfg(test)]
mod tests{
    use super::*;
    use std::collections::BTreeSet;
    #[test]
    fn catalog_matches_game_limits_and_capabilities(){
        let cfg=configuration();let caps=capabilities();assert_eq!(cfg.version,caps.catalog_version);
        assert_eq!(cfg.games.iter().map(|x|x.kind).collect::<Vec<_>>(),caps.games);
        let mut order=BTreeSet::new();let mut ids=BTreeSet::new();
        for e in &cfg.games{
            assert_eq!(e.title,e.kind.title());assert_eq!(e.min_players,e.kind.min_players());
            assert_eq!(e.max_players,e.kind.max_players());assert_eq!(e.max_active_players,e.kind.max_active_players());
            assert!(e.min_players<=e.max_active_players&&e.max_active_players<=e.max_players);
            assert!(order.insert(e.party_order));assert!(e.rules_version>=e.min_runtime_version);
            for rule in &e.rules{
                assert!(ids.insert(rule.id.clone()));assert!(!rule.choices.is_empty());
                assert!(rule.choices.iter().any(|c|c.wire_value==rule.default_value));
                assert!(rule.bindings.iter().any(|b|b.view_field==rule.view_field));
            }
        }
        assert!(GameKind::Gomoku.party_eligible(2));assert!(!GameKind::Gomoku.party_eligible(3));
    }
}
