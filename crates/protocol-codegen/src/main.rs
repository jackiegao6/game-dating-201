//! Development-only exporter for our Rust/Serde JSON subset. This tool is not
//! linked by the server. Unsupported wire syntax fails explicitly, never guesses.
use std::{collections::{BTreeMap, BTreeSet}, fs, path::{Path, PathBuf}};
use serde_json::{json, Value};
use syn::{Attribute, Expr, Fields, GenericArgument, Item, Lit, PathArguments, Type, Visibility};

type Result<T> = std::result::Result<T, String>;
type Schemas = BTreeMap<String, Value>;

#[derive(Default)]
struct SerdeAttr {
    default: bool,
    skip_none: bool,
    rename: Option<String>,
    tag: Option<String>,
    rename_all: Option<String>,
}

fn attrs(input: &[Attribute]) -> Result<SerdeAttr> {
    let mut out = SerdeAttr::default();
    for attr in input.iter().filter(|a| a.path().is_ident("serde")) {
        attr.parse_nested_meta(|m| {
            if m.path.is_ident("default") {
                out.default = true;
            } else if m.path.is_ident("skip_serializing_if") {
                let value: syn::LitStr = m.value()?.parse()?;
                if value.value() != "Option::is_none" {
                    return Err(m.error("only Option::is_none is supported"));
                }
                out.skip_none = true;
            } else if m.path.is_ident("rename") {
                let value: syn::LitStr = m.value()?.parse()?;
                out.rename = Some(value.value());
            } else if m.path.is_ident("tag") {
                let value: syn::LitStr = m.value()?.parse()?;
                out.tag = Some(value.value());
            } else if m.path.is_ident("rename_all") {
                let value: syn::LitStr = m.value()?.parse()?;
                if value.value() != "snake_case" {
                    return Err(m.error("only snake_case is supported"));
                }
                out.rename_all = Some(value.value());
            } else {
                return Err(m.error("unsupported serde attribute; extend exporter and tests before changing the wire format"));
            }
            Ok(())
        }).map_err(|e| format!("Serde contract: {e}"))?;
    }
    Ok(out)
}

fn check_cfg(input: &[Attribute]) -> Result<()> {
    if input.iter().any(|a|a.path().is_ident("cfg")||a.path().is_ident("cfg_attr")) {
        return Err("conditional wire definitions require an explicit exporter design".into());
    }
    Ok(())
}

fn check_derived(input: &[Attribute], name: &str) -> Result<()> {
    check_cfg(input)?;
    let mut derives = BTreeSet::new();
    for a in input.iter().filter(|a|a.path().is_ident("derive")){
        let paths = a.parse_args_with(syn::punctuated::Punctuated::<syn::Path,syn::Token![,]>::parse_terminated)
            .map_err(|e|e.to_string())?;
        for path in paths {
            if let Some(segment)=path.segments.last(){derives.insert(segment.ident.to_string());}
        }
    }
    if !derives.contains("Serialize")||!derives.contains("Deserialize"){
        return Err(format!("{name} must derive both Serde traits; custom implementations need explicit exporter support"));
    }
    Ok(())
}

fn snake_case(s: &str) -> String {
    let mut out = String::new();
    for (i,c) in s.chars().enumerate() {
        if c.is_uppercase() && i > 0 { out.push('_'); }
        out.extend(c.to_lowercase());
    }
    out
}
fn public(v: &Visibility) -> bool { matches!(v,Visibility::Public(_)) }
fn literal(s: &str) -> Value { json!({"kind":"literal","value":s}) }
fn object(fields: Vec<Value>, exact: bool) -> Value { json!({"kind":"object","fields":fields,"exact":exact}) }
fn field(name: &str, schema: Value, optional: bool) -> Value {
    json!({"name":name,"schema":schema,"optional":optional})
}
fn union(variants: Vec<Value>) -> Value { json!({"kind":"union","variants":variants}) }
fn number(min: i64, max: i64) -> Value { json!({"kind":"integer","min":min,"max":max}) }
const SAFE: i64 = 9_007_199_254_740_991;

fn path_name(t: &Type) -> Option<String> {
    if let Type::Path(p) = t {
        if p.qself.is_none() && p.path.segments.len()==1 {
            return Some(p.path.segments[0].ident.to_string());
        }
    }
    None
}

fn type_schema(t: &Type, names: &BTreeSet<String>) -> Result<Value> {
    if let Type::Array(a)=t {
        let Expr::Lit(l)=&a.len else {return Err("array length must be an integer literal".into())};
        let Lit::Int(n)=&l.lit else {return Err("array length must be an integer literal".into())};
        let len=n.base10_parse::<usize>().map_err(|e|e.to_string())?;
        return Ok(json!({"kind":"array","item":type_schema(&a.elem,names)?,"len":len}));
    }
    let Type::Path(p)=t else{return Err("unsupported Rust wire type (not a simple path/array)".into())};
    let name=path_name(t).ok_or("qualified wire type path is unsupported")?;
    let args=&p.path.segments[0].arguments;
    if name=="Option" || name=="Vec" {
        let PathArguments::AngleBracketed(a)=args else{return Err(format!("missing type argument for {name}"))};
        if a.args.len()!=1 {return Err(format!("invalid type argument for {name}"))}
        let Some(GenericArgument::Type(inner))=a.args.first() else{return Err(format!("invalid type argument for {name}"))};
        let item=type_schema(inner,names)?;
        return Ok(if name=="Vec" { json!({"kind":"array","item":item}) }
            else {union(vec![item,json!({"kind":"null"})])});
    }
    if !matches!(args,PathArguments::None){return Err(format!("unsupported generic {name}"))}
    Ok(match name.as_str(){
        "String"=>json!({"kind":"string"}), "bool"=>json!({"kind":"boolean"}),
        "f32"|"f64"=>json!({"kind":"number"}),
        "u8"=>number(0,u8::MAX.into()), "u16"=>number(0,u16::MAX.into()), "u32"=>number(0,u32::MAX.into()),
        "i8"=>number(i8::MIN.into(),i8::MAX.into()), "i16"=>number(i16::MIN.into(),i16::MAX.into()), "i32"=>number(i32::MIN.into(),i32::MAX.into()),
        "u64"|"usize"=>number(0,SAFE), "i64"|"isize"=>number(-SAFE,SAFE),
        _ if names.contains(&name)=>json!({"kind":"ref","name":name}),
        _=>return Err(format!("unrecognized wire type: {name}")),
    })
}

fn fields_schema(fields: &syn::FieldsNamed, names: &BTreeSet<String>) -> Result<Vec<Value>> {
    let mut result=Vec::new();
    for f in &fields.named {
        check_cfg(&f.attrs)?;
        let a=attrs(&f.attrs)?;
        if a.tag.is_some()||a.rename_all.is_some(){return Err("field has unsupported Serde attributes".into())}
        let is_option=path_name(&f.ty).as_deref()==Some("Option");
        if a.skip_none && !is_option {return Err("skip-none on non-Option field".into())}
        let name=a.rename.unwrap_or_else(||f.ident.as_ref().unwrap().to_string());
        if result.iter().any(|prev:&Value|prev["name"]==name){return Err(format!("duplicate wire field {name}"))}
        // Represents accepted JSON, including missing fields from older clients/servers.
        result.push(field(&name,type_schema(&f.ty,names)?,a.default||is_option||a.skip_none));
    }
    Ok(result)
}

fn generate(source:&str) -> Result<(Schemas,BTreeMap<String,Value>)> {
    let file=syn::parse_file(source).map_err(|e|e.to_string())?;
    let mut names=BTreeSet::new();
    let mut structs=BTreeMap::new();
    for item in &file.items {
        match item {
            Item::Struct(s) if public(&s.vis)=>{
                check_derived(&s.attrs,&s.ident.to_string())?;
                if !s.generics.params.is_empty(){return Err(format!("generic wire struct {}",s.ident))}
                let attr=attrs(&s.attrs)?;
                if attr.tag.is_some()||attr.rename_all.is_some()||attr.rename.is_some()||attr.default||attr.skip_none{
                    return Err(format!("unsupported struct attributes for {}",s.ident));
                }
                let Fields::Named(f)=&s.fields else{return Err(format!("unsupported struct {}",s.ident))};
                names.insert(s.ident.to_string()); structs.insert(s.ident.to_string(),f);
            }
            Item::Enum(e) if public(&e.vis)=>{
                check_derived(&e.attrs,&e.ident.to_string())?;
                if !e.generics.params.is_empty(){return Err(format!("generic wire enum {}",e.ident))}
                names.insert(e.ident.to_string());
            }
            Item::Type(t) if public(&t.vis)=>{
                check_cfg(&t.attrs)?;
                if !t.generics.params.is_empty(){return Err(format!("generic wire alias {}",t.ident))}
                names.insert(t.ident.to_string());
            }
            Item::Mod(m) if public(&m.vis)=>return Err(format!("wire module {} needs explicit exporter support",m.ident)),
            Item::Use(u) if public(&u.vis)=>return Err("public wire re-exports need explicit exporter support".into()),
            _=>{}
        }
    }
    let mut schemas=BTreeMap::new();
    let mut constants=BTreeMap::new();
    for item in &file.items {
        match item {
            Item::Struct(s) if public(&s.vis)=>{
                schemas.insert(s.ident.to_string(),object(fields_schema(structs[&s.ident.to_string()],&names)?,false));
            }
            Item::Type(t) if public(&t.vis)=>{
                schemas.insert(t.ident.to_string(),type_schema(&t.ty,&names)?);
            }
            Item::Enum(e) if public(&e.vis)=>{
                let a=attrs(&e.attrs)?;
                if a.rename.is_some()||a.default||a.skip_none{return Err(format!("unsupported enum attributes: {}",e.ident))}
                let mut variants=Vec::new();
                let mut tags=BTreeSet::new();
                for v in &e.variants {
                    check_cfg(&v.attrs)?;
                    let va=attrs(&v.attrs)?;
                    if va.tag.is_some()||va.rename_all.is_some()||va.default||va.skip_none{
                        return Err(format!("unsupported variant attributes: {}",v.ident));
                    }
                    let label=va.rename.unwrap_or_else(||if a.rename_all.is_some(){snake_case(&v.ident.to_string())}else{v.ident.to_string()});
                    if !tags.insert(label.clone()){return Err(format!("duplicate variant {label}"))}
                    // Internally tagged newtypes are flattened by Serde (DrawEvent, GameView).
                    let fields=match &v.fields {
                        Fields::Unit=>None,
                        Fields::Named(f)=>Some(fields_schema(f,&names)?),
                        Fields::Unnamed(f) if f.unnamed.len()==1 && a.tag.is_some()=>{
                            let inner=&f.unnamed[0];
                            check_cfg(&inner.attrs)?;
                            if inner.attrs.iter().any(|a|a.path().is_ident("serde")){
                                return Err("custom Serde attributes on an internally tagged newtype field are unsupported".into());
                            }
                            let inner_name=path_name(&inner.ty).ok_or("tagged newtype must reference a named struct")?;
                            let f=structs.get(&inner_name).ok_or_else(||format!("tagged newtype {inner_name} is not a named struct"))?;
                            Some(fields_schema(f,&names)?)
                        }
                        _=>return Err(format!("unsupported enum payload: {}",v.ident)),
                    };
                    let schema=if let Some(tag)=&a.tag {
                        let mut result=vec![field(tag,literal(&label),false)];
                        if let Some(f)=fields {
                            if f.iter().any(|p|p["name"]==*tag){return Err(format!("tag field conflict {tag}"))}
                            result.extend(f);
                        }
                        object(result,false)
                    } else if let Some(f)=fields {
                        object(vec![field(&label,object(f,false),false)],true)
                    } else {literal(&label)};
                    variants.push(schema);
                }
                if variants.is_empty(){return Err(format!("empty enum {}",e.ident))}
                schemas.insert(e.ident.to_string(),union(variants));
            }
            Item::Const(c) if public(&c.vis)=>{
                check_cfg(&c.attrs)?;
                let Expr::Lit(l)=&*c.expr else{return Err(format!("unsupported protocol constant {}: use literal or extend exporter",c.ident))};
                let val=match &l.lit {
                    Lit::Int(i)=>{
                        let n=i.base10_parse::<i64>().map_err(|e|e.to_string())?;
                        if n>SAFE{return Err(format!("constant {} exceeds JavaScript safe integer",c.ident))}
                        json!(n)
                    }
                    Lit::ByteStr(b)=>{
                        let s=String::from_utf8(b.value()).map_err(|e|e.to_string())?;
                        if !s.is_ascii(){return Err(format!("non-ASCII bytes: {}",c.ident))}
                        json!(s)
                    }
                    _=>return Err(format!("unsupported constant {}",c.ident)),
                };
                constants.insert(c.ident.to_string(),val);
            }
            _=>{}
        }
    }
    Ok((schemas,constants))
}

fn ts(s:&Value) -> String {
    match s["kind"].as_str().unwrap(){
        "integer"|"number"=>"number".into(),
        "string"|"boolean"|"null"=>s["kind"].as_str().unwrap().into(),
        "literal"=>s["value"].to_string(),
        "ref"=>s["name"].as_str().unwrap().into(),
        "array"=>if let Some(n)=s["len"].as_u64(){
            format!("[{}]", (0..n).map(|_|ts(&s["item"])).collect::<Vec<_>>().join(", "))
        }else{format!("Array<{}>",ts(&s["item"]))},
        "union"=>s["variants"].as_array().unwrap().iter().map(ts).collect::<Vec<_>>().join(" | "),
        "object"=>format!("{{ {} }}",s["fields"].as_array().unwrap().iter().map(|f|
            format!("{}{}: {};",f["name"],if f["optional"]==true{"?"}else{""},ts(&f["schema"])))
            .collect::<Vec<_>>().join(" ")),
        other=>panic!("unknown schema {other}"),
    }
}

const HEADER:&str="// Generated by cargo run -p protocol-codegen -- from crates/protocol/src/lib.rs. DO NOT EDIT.\n";
fn declarations(schemas:&Schemas,constants:&BTreeMap<String,Value>)->String{
    let mut out=String::from(HEADER);
    out.push_str("// JSON numbers, not bigint; integers must fit the JS safe integer range.\n// Optional fields accept Serde defaults/missing Option values for cross-version compatibility.\n\n");
    for (name,val) in constants {out.push_str(&format!("export declare const {name}: {val};\n"));}
    out.push_str("\nexport declare const WIRE_SCHEMA: Readonly<Record<string, unknown>>;\n\n");
    for (name,s) in schemas {
        let rendered=if s["kind"]=="union"{
            s["variants"].as_array().unwrap().iter().map(|v|format!("  | {}",ts(v))).collect::<Vec<_>>().join("\n")
        }else{ts(s)};
        if s["kind"]=="union"{out.push_str(&format!("export type {name} =\n{rendered};\n\n"))}
        else{out.push_str(&format!("export type {name} = {rendered};\n\n"))}
    }
    out.truncate(out.trim_end().len());
    out.push('\n');
    out
}
fn javascript(schemas:&Schemas,constants:&BTreeMap<String,Value>)->String{
    let mut out=String::from(HEADER);
    for (name,val) in constants {out.push_str(&format!("export const {name} = {val};\n"));}
    out.push_str("\nexport const WIRE_SCHEMA = Object.freeze({\n");
    for (name,s) in schemas {out.push_str(&format!("  {}: {s},\n",json!(name)));}
    out.push_str("});\n");
    out
}

fn root()->PathBuf{Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")}
fn artifacts(root:&Path)->Result<Vec<(&'static str,String)>>{
    let source=fs::read_to_string(root.join("crates/protocol/src/lib.rs")).map_err(|e|e.to_string())?;
    let (schemas,constants)=generate(&source)?;
    Ok(vec![("web/js/protocol.generated.js",javascript(&schemas,&constants)),
        ("web/js/protocol.generated.d.ts",declarations(&schemas,&constants)),
        ("scripts/fixtures/protocol-wire.generated.json",fixtures()),
        ("web/js/game-config.generated.js",format!("{HEADER}export const GAME_CONFIG = {};\n",serde_json::to_string_pretty(&protocol::game_configuration()).map_err(|e|e.to_string())?)),
        ("web/js/game-config.generated.d.ts",format!("{HEADER}import type {{ GameConfiguration }} from './protocol.generated.js';\nexport declare const GAME_CONFIG: GameConfiguration;\n"))])
}
fn run(check:bool)->Result<()>{
    let root=root();
    for (file,content) in artifacts(&root)?{
        let path=root.join(file);
        if check{
            let old=fs::read_to_string(&path).map_err(|_|format!("{file} missing; run cargo run -p protocol-codegen"))?;
            // Windows checkouts may use CRLF; compare the exact content modulo platform newlines.
            if old.replace("\r\n","\n")!=content{return Err(format!("{file} stale; run cargo run -p protocol-codegen"))}
        }else{
            fs::create_dir_all(path.parent().unwrap()).map_err(|e|e.to_string())?;
            fs::write(path,content).map_err(|e|e.to_string())?;
        }
    }
    Ok(())
}
fn main(){
    let args:Vec<_>=std::env::args().skip(1).collect();
    if !args.is_empty() && args!=["--check"]{eprintln!("usage: cargo run -p protocol-codegen -- [--check]");std::process::exit(2)}
    if let Err(e)=run(!args.is_empty()){eprintln!("{e}");std::process::exit(1)}
    println!("Rust protocol artifacts {}.",if args.is_empty(){"generated"}else{"are current"});
}

/// Fixtures intentionally exercise the tricky Serde shapes against the compiled protocol.
fn fixtures()->String{
    use protocol::*;
    let create:ClientMsg=serde_json::from_value(json!({"type":"create","game":"gomoku","name":"示例"})).unwrap();
    let stroke=Stroke{points:vec![[0.25,0.5]],color:"#abcdef".into(),width:2.0,sid:7};
    let draw=ClientMsg::Draw(DrawEvent{clear:false,undo:false,stroke:Some(stroke)});
    let player=PlayerView{id:"p1".into(),name:"示例".into(),online:true,is_host:true,ready:None,points:15};
    let ready=PlayerView{ready:Some(false),..player.clone()};
    let game=GameView::Gomoku(GomokuView{
        board:vec![0;GOMOKU_CELLS],turn:0,phase:GomokuPhase::Won{winner:"p1".into(),line:vec![0,1,2,3,4]},
        your_stone:1,last_move:Some(4),rematch:vec![],black:Some("p1".into()),white:None,can_place:false,
        manual_start:false,result_text:None,undo_request:None,total_secs:600,move_secs:30,
        total_deadline_ms:1_800_000_000_000,move_deadline_ms:0,time_paused:false});
    let views=json!([
        {"schema":"ClientMsg","value":create},
        {"schema":"ClientMsg","value":draw},
        {"schema":"ClientMsg","value":ClientMsg::Ready{ready:true}},
        {"schema":"ClientMsg","value":ClientMsg::Action{action:GameAction::SetUndercoverRunoff{enabled:true}}},
        {"schema":"ServerMsg","value":ServerMsg::Draw{event:DrawEvent{clear:true,undo:false,stroke:None}}},
        {"schema":"PlayerView","value":player},
        {"schema":"PlayerView","value":ready},
        {"schema":"GameView","value":game},
        {"schema":"GomokuPhase","value":GomokuPhase::Draw},
        {"schema":"ServerMsg","value":ServerMsg::Welcome{room:"ABC234".into(),player_id:"p1".into(),token:"fixture-not-real".into(),resumed:false,user:None,user_token:None}}
    ]);
    serde_json::to_string_pretty(&views).unwrap()+"\n"
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn generated_files_match_rust(){run(true).unwrap()}
    #[test]
    fn rejects_unsupported_wire_attributes_and_types(){
        assert!(generate("#[derive(Serialize,Deserialize)] #[serde(untagged)] pub enum Bad{ A }").unwrap_err().contains("unsupported serde attribute"));
        assert!(generate("#[derive(Serialize,Deserialize)] pub struct Bad{pub value:HashMap<String,String>}").unwrap_err().contains("unsupported generic"));
        assert!(generate("#[derive(Serialize,Deserialize)] pub struct Bad{#[serde(flatten)] pub value:String}").unwrap_err().contains("unsupported serde attribute"));
        assert!(generate("pub struct Bad{pub value:String}").unwrap_err().contains("must derive"));
        assert!(generate("#[derive(Serialize,Deserialize)] pub struct Bad{#[cfg(unix)] pub value:String}").unwrap_err().contains("conditional wire"));
        assert!(generate("pub use other::Bad;").unwrap_err().contains("re-exports"));
    }
    #[test]
    fn serde_wires_are_canonical(){
        let f:Value=serde_json::from_str(&fixtures()).unwrap();
        assert_eq!(f[0]["value"]["wait_ready"],false);
        assert!(f[0]["value"]["time"].is_null());
        assert_eq!(f[1]["value"]["type"],"draw");
        assert!(f[1]["value"].get("event").is_none());
        assert!(f[5]["value"].get("ready").is_none());
        assert_eq!(f[6]["value"]["ready"],false);
        assert_eq!(f[7]["value"]["kind"],"gomoku");
        assert_eq!(f[7]["value"]["phase"]["won"]["winner"],"p1");
        assert!(f[7]["value"]["total_deadline_ms"].is_number());
    }
}
