//! Optional lightweight account protection. PIN is never persisted in plaintext.
//! OWASP minimum Argon2id parameters; use OS randomness, per-account throttling,
//! and an explicit error path instead of silently falling back to nickname login.
use argon2::{Algorithm,Argon2,Params,Version,password_hash::{PasswordHash,PasswordHasher,PasswordVerifier,SaltString}};

pub const PIN_MIN: usize=6;
pub const PIN_MAX: usize=12;
pub const MAX_FAILURES: u32=5;
pub const LOCK_MS: u64=5*60*1000;

#[derive(Debug)]
pub enum AuthError { PinRequired, BadPin, Locked, InvalidPin, InvalidToken, PinNotSet, Busy, Store(String) }

impl AuthError {
    pub fn code(&self)->&'static str {
        match self {
            Self::PinRequired=>"pin_required", Self::BadPin=>"bad_pin", Self::Locked=>"pin_locked",
            Self::InvalidPin=>"invalid_pin",Self::InvalidToken=>"auth_revoked",Self::PinNotSet=>"pin_not_set",
            Self::Busy=>"auth_busy",Self::Store(_)=>"store_error",
        }
    }
    pub fn message(&self)->&'static str {
        match self {
            Self::PinRequired=>"该账号已开启 PIN 保护，请输入 PIN",
            Self::BadPin=>"PIN 不正确，请重试",
            Self::Locked=>"PIN 尝试次数过多，请 5 分钟后再试；已登录设备仍可游戏",
            Self::InvalidPin=>"PIN 必须为 6–12 位数字，不能全部相同或连续递增递减",
            Self::InvalidToken=>"登录凭证失效，请重新登录",
            Self::PinNotSet=>"该账号尚未设置 PIN",
            Self::Busy=>"账号验证繁忙，请稍后重试",
            Self::Store(_)=>"账号服务暂不可用，请稍后重试",
        }
    }
}
impl From<String> for AuthError { fn from(s:String)->Self {Self::Store(s)} }
impl From<rusqlite::Error> for AuthError {fn from(e:rusqlite::Error)->Self{Self::Store(e.to_string())} }

pub fn valid_pin(pin:&str)->bool{
    let b=pin.as_bytes();
    if !(PIN_MIN..=PIN_MAX).contains(&b.len())||!b.iter().all(u8::is_ascii_digit){return false}
    let same=b.iter().all(|x|*x==b[0]);
    let ascending=b.windows(2).all(|w|(w[0]-b'0'+1)%10==w[1]-b'0');
    let descending=b.windows(2).all(|w|(w[1]-b'0'+1)%10==w[0]-b'0');
    !same&&!ascending&&!descending
}
fn argon()->Argon2<'static>{
    Argon2::new(Algorithm::Argon2id,Version::V0x13,Params::new(19456,2,1,None).expect("valid Argon2id parameters"))
}
pub fn hash_pin(pin:&str)->Result<String,AuthError>{
    if !valid_pin(pin){return Err(AuthError::InvalidPin)}
    let mut salt=[0u8;16];
    getrandom::fill(&mut salt).map_err(|_|AuthError::Store("系统随机数不可用".into()))?;
    let salt=SaltString::encode_b64(&salt).map_err(|_|AuthError::Store("盐值编码失败".into()))?;
    argon().hash_password(pin.as_bytes(),&salt).map(|h|h.to_string()).map_err(|_|AuthError::Store("PIN 哈希失败".into()))
}
pub fn verify_pin(pin:&str, hash:&str)->Result<bool,AuthError>{
    // Do not hash arbitrary-length input. Older weak PINs cannot be created.
    if !(PIN_MIN..=PIN_MAX).contains(&pin.len())||!pin.bytes().all(|b|b.is_ascii_digit()){return Ok(false)}
    let parsed=PasswordHash::new(hash).map_err(|_|AuthError::Store("PIN 哈希格式异常".into()))?;
    match argon().verify_password(pin.as_bytes(),&parsed){
        Ok(())=>Ok(true),
        Err(argon2::password_hash::Error::Password)=>Ok(false),
        Err(_)=>Err(AuthError::Store("PIN 校验失败".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hashes_are_salted_and_verified(){
        assert!(!valid_pin("123456"));assert!(!valid_pin("000000"));assert!(!valid_pin("abcd12"));assert!(!valid_pin("12345"));
        let h=hash_pin("48392175").unwrap();let other=hash_pin("48392175").unwrap();
        assert_ne!(h,other);assert!(h.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"));
        assert!(!h.contains("48392175"));
        assert!(verify_pin("48392175",&h).unwrap());assert!(!verify_pin("48392176",&h).unwrap());
    }
}
