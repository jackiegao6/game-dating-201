//! 你画我猜词库：共 5000 个常用词，按字数平均分配（两字 1667 / 三字 1667 / 四字 1666）。
//!
//! 词表以纯文本存放（每行一个词），编译期通过 `include_str!` 嵌进二进制，首次使用时解析一次。
//! 增删词只需改 `words_data/len*.txt`，不用动 Rust 代码；`words_data` 的长度与唯一性由单测守护。

use std::collections::HashMap;
use std::sync::LazyLock;

const LEN2: &str = include_str!("words_data/len2.txt");
const LEN3: &str = include_str!("words_data/len3.txt");
const LEN4: &str = include_str!("words_data/len4.txt");

/// 全部词条（去重由测试保证，保持文件顺序：两字 → 三字 → 四字）。
pub static WORDS: LazyLock<Vec<&'static str>> = LazyLock::new(|| {
    LEN2.lines()
        .chain(LEN3.lines())
        .chain(LEN4.lines())
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect()
});

/// 同义词 / 别名分组：同一组里的词视为同一个答案（比较时统一归到组内第一个词的写法）。
/// 组内第一个词是标准写法，必须在词库 `WORDS` 里；其余成员可以是词库词（如「马铃薯」本身
/// 也在词库里）或词库外的常见叫法。只收语义确实等价的叫法（含少量游戏里约定俗成的近义）。
pub static ALIAS_GROUPS: &[&[&str]] = &[
    &["土豆", "马铃薯", "洋芋"],
    &["西红柿", "番茄"],
    &["圣女果", "小番茄", "樱桃番茄"],
    &["菠萝", "凤梨"],
    &["猕猴桃", "奇异果"],
    &["卷心菜", "包菜", "圆白菜", "洋白菜", "甘蓝"],
    &["花菜", "菜花"],
    &["红薯", "地瓜", "番薯"],
    &["玉米", "苞米"],
    &["花生", "落花生"],
    &["自行车", "单车", "脚踏车"],
    &["摩托车", "机车"],
    &["出租车", "的士", "计程车"],
    &["公交车", "巴士", "公共汽车"],
    &["卡车", "货车"],
    &["冰淇淋", "冰激凌", "冰淇凌"],
    &["熊猫", "大熊猫"],
    &["汉堡", "汉堡包"],
    &["冰箱", "电冰箱"],
    &["电视", "电视机"],
    &["风扇", "电风扇", "电扇"],
    &["橡皮", "橡皮擦"],
    &["文具盒", "铅笔盒"],
    &["麦克风", "话筒"],
    &["卫生间", "洗手间", "厕所"],
    &["泳衣", "游泳衣"],
    &["薯条", "炸薯条"],
    &["方便面", "泡面"],
    &["台球", "桌球"],
    &["扑克", "扑克牌"],
    &["麻将", "麻将牌"],
    &["中秋", "中秋节"],
    &["端午", "端午节"],
    &["元宵", "元宵节"],
    &["清明", "清明节"],
    &["国庆", "国庆节"],
    &["重阳", "重阳节"],
    &["墨镜", "太阳镜"],
    &["相机", "照相机"],
    &["汽车", "小汽车"],
    &["充电宝", "移动电源"],
    &["热水袋", "暖水袋"],
    &["黄瓜", "青瓜"],
];

/// 别名 → 标准写法（组内第一个词）。
pub static ALIAS_MAP: LazyLock<HashMap<&'static str, &'static str>> = LazyLock::new(|| {
    let mut map = HashMap::new();
    for group in ALIAS_GROUPS {
        let canonical = group[0];
        for &member in group.iter() {
            map.insert(member, canonical);
        }
    }
    map
});

/// 把归一化后的词映射为标准写法：命中别名组返回组内标准词，否则原样返回。
pub fn canonical(normalized: &str) -> &str {
    ALIAS_MAP.get(normalized).copied().unwrap_or(normalized)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn wordbank_has_5000_unique_words_equally_split_by_length() {
        let words = &*WORDS;
        assert_eq!(words.len(), 5000, "词库总数应为 100 × 50");
        let mut seen = HashSet::new();
        let mut by_len = [0usize; 5];
        for w in words {
            assert!(seen.insert(*w), "重复词: {w}");
            let n = w.chars().count();
            assert!((2..=4).contains(&n), "词长不合适: {w}");
            assert!(w.chars().all(|c| c.is_ascii() == false && !c.is_whitespace()), "非法字符: {w}");
            by_len[n] += 1;
        }
        assert_eq!(by_len[2], 1667, "两字词数量");
        assert_eq!(by_len[3], 1667, "三字词数量");
        assert_eq!(by_len[4], 1666, "四字词数量");
        // 三种字数平均分配：任意两类相差不超过 1
        let max = by_len[2].max(by_len[3]).max(by_len[4]);
        let min = by_len[2].min(by_len[3]).min(by_len[4]);
        assert!(max - min <= 1, "字数分布应平均: {by_len:?}");
    }

    #[test]
    fn alias_groups_are_clean_and_bidirectional() {
        let words: HashSet<&str> = WORDS.iter().copied().collect();
        let mut seen: HashSet<&str> = HashSet::new();
        for group in ALIAS_GROUPS {
            assert!(group.len() >= 2, "别名组至少两个词: {group:?}");
            assert!(words.contains(group[0]), "别名组标准词不在词库里: {}", group[0]);
            for &member in group.iter() {
                assert!(seen.insert(member), "同一别名出现在多个组里: {member}");
                assert_eq!(canonical(member), group[0], "{member} 应归一到 {}", group[0]);
            }
        }
        // 双向等价：库内互为别名的两个词，归一化后相等
        assert_eq!(canonical("马铃薯"), canonical("土豆"));
        assert_eq!(canonical("冰激凌"), canonical("冰淇淋"));
        assert_eq!(canonical("大熊猫"), canonical("熊猫"));
        assert_eq!(canonical("不存在的词"), "不存在的词");
    }
}
