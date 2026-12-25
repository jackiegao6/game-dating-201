// @ts-check
// Runtime guard generated from the same Rust/Serde contract as the editor types.
// Never print raw message values: some variants carry login and reconnect tokens.
import { WIRE_SCHEMA } from './protocol.generated.js';

/** @typedef {import('./protocol.generated.js').ClientMsg} ClientMsg */
/** @typedef {import('./protocol.generated.js').ServerMsg} ServerMsg */

const own = (obj,key) => Object.prototype.hasOwnProperty.call(obj,key);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const pathKey = (path,key) => path + '.' + key;

function check(s,value,path,strict) {
  switch(s.kind) {
    case 'ref': return check(WIRE_SCHEMA[s.name],value,path,strict);
    case 'null': return value===null?null:path+' expected null';
    case 'string': return typeof value==='string'?null:path+' expected string';
    case 'boolean': return typeof value==='boolean'?null:path+' expected boolean';
    case 'number': return Number.isFinite(value)?null:path+' expected finite number';
    case 'integer': return Number.isSafeInteger(value) && value>=s.min && value<=s.max?null:path+' expected integer in range';
    case 'literal': return value===s.value?null:path+' expected '+JSON.stringify(s.value);
    case 'array':
      if(!Array.isArray(value))return path+' expected array';
      if(s.len!==undefined && value.length!==s.len)return path+' expected array length '+s.len;
      for(let i=0;i<value.length;i++){
        const error=check(s.item,value[i],path+'['+i+']',strict);
        if(error)return error;
      }
      return null;
    case 'object':
      if(!isObject(value))return path+' expected object';
      for(const field of s.fields){
        const present=own(value,field.name) && value[field.name]!==undefined;
        if(!present){
          if(!field.optional)return pathKey(path,field.name)+' required';
          continue;
        }
        const error=check(field.schema,value[field.name],pathKey(path,field.name),strict);
        if(error)return error;
      }
      if(strict||s.exact){
        // Do not include unknown arbitrary property names in error logs.
        if(Object.keys(value).some(k=>!s.fields.some(f=>f.name===k)))return path+' contains unknown field';
      }
      return null;
    case 'union': {
      // Fast dispatch and precise errors for internally tagged enums.
      if(isObject(value)){
        for(const key of ['type','kind']){
          if(!own(value,key))continue;
          const choices=s.variants.filter(v=>v.kind==='object'&&v.fields.some(f=>f.name===key&&f.schema.kind==='literal'));
          if(choices.length===s.variants.length){
            const variant=choices.find(v=>v.fields.some(f=>f.name===key&&f.schema.value===value[key]));
            return variant?check(variant,value,path,strict):pathKey(path,key)+' unknown variant';
          }
        }
      }
      if(s.variants.some(v=>!check(v,value,path,strict)))return null;
      return path+' does not match an allowed shape';
    }
    default: return path+' unsupported generated schema';
  }
}

/** @param {string} name @param {unknown} value @param {{strict?:boolean}} [options] @returns {string|null} */
export function validateWire(name,value,{strict=false}={}) {
  if(!own(WIRE_SCHEMA,name))return 'unknown protocol schema';
  return check(WIRE_SCHEMA[name],value,'$',strict);
}

/** Client messages reject unknown fields as well as wrong/missing values. @param {unknown} value */
export function validateClientMessage(value) { return validateWire('ClientMsg',value,{strict:true}); }
/** @param {unknown} value @param {{strict?:boolean}} [options] */
export function validateServerMessage(value,options) { return validateWire('ServerMsg',value,options); }
/** @param {unknown} value @returns {value is ClientMsg} */
export function isClientMessage(value) { return validateClientMessage(value)===null; }
/** @param {unknown} value @returns {value is ServerMsg} */
export function isServerMessage(value) { return validateServerMessage(value)===null; }

// Production receives use a lightweight envelope check so older/newer backends
// and high-rate tank frames remain compatible. Full validation runs in smoke.
export function isMessageEnvelope(value) { return isObject(value)&&typeof value.type==='string'; }

/** Validate select/data-attribute values against the Rust-derived enum.
 * @param {unknown} value @returns {value is import('./protocol.generated.js').GameKind} */
export function isGameKind(value) { return validateWire('GameKind',value)===null; }
