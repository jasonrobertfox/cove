// Cove v1. Exact object shapes and field order are part of the signed wire format.
export const enc = new TextEncoder()
export const dec = new TextDecoder('utf-8',{fatal:true})
export const MAX_FILE=2*1024*1024, MAX_PACKET=4*1024*1024, MAX_MEMBERS=16
const sub=crypto.subtle
export function check(ok,message='Invalid packet') { if (!ok) throw new Error(message) }
export function b64(data) {
  const bytes=new Uint8Array(data)
  if(bytes.toBase64)return bytes.toBase64({alphabet:'base64url',omitPadding:true})
  let s=''
  for(let i=0;i<bytes.length;i+=24576)s+=btoa(String.fromCharCode(...bytes.subarray(i,i+24576)))
  return s.replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
}
export function un64(s){
  check(typeof s==='string' && /^[a-zA-Z0-9_-]*$/.test(s) && s.length%4!==1,'Invalid encoding')
  if(Uint8Array.fromBase64)return Uint8Array.fromBase64(s,{alphabet:'base64url'})
  const text=atob(s.replaceAll('-','+').replaceAll('_','/')), b=new Uint8Array(text.length)
  for(let i=0;i<text.length;i++)b[i]=text.charCodeAt(i)
  return b
}
export const random=(n=32)=>b64(crypto.getRandomValues(new Uint8Array(n)))
export const bytes=obj=>enc.encode(JSON.stringify(obj))
export const hash=async buf=>b64(await sub.digest('SHA-256',buf))
export const keyOK=s=>typeof s==='string' && s.length===43 && b64(un64(s))===s
export const fingerprint=async m=>Array.from(un64(await hash(bytes([m.id,m.box,m.url]))).slice(0,10),b=>b.toString(16).padStart(2,'0')).join('').match(/.{4}/g).join(' ').toUpperCase()
function fields(obj,keys){
  check(obj && typeof obj==='object' && !Array.isArray(obj) && Object.keys(obj).join(',')===keys && Object.keys(obj).length===keys.split(',').length)
}
export function origin(url){
  check(typeof url==='string' && /^cove:[a-f0-9]{64}(~[1-9][0-9]{3,4})?$/.test(url),'Invalid device ID.')
  return url
}
export function label(name){
  check(typeof name==='string' && name===name.trim() && name.length>0 && name.length<=36 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name),'Use a name of 1 to 36 visible characters.')
  return name
}
export function member(m){
  fields(m,'id,box,name,url')
  check(keyOK(m.id) && keyOK(m.box) && m.id!==m.box,'Invalid member key')
  label(m.name); origin(m.url)
  return m
}
// Reject unusable X25519 recipient keys before one bad slot can stall the group.
export async function validateBox(id){
  const candidate=await sub.importKey('raw',un64(id),'X25519',false,[])
  const ephemeral=await sub.generateKey('X25519',false,['deriveBits'])
  const test=new Uint8Array(await sub.deriveBits({name:'X25519',public:candidate},ephemeral.privateKey,256))
  check(test.some(Boolean),'Unusable encryption key')
  test.fill(0)
}
export const find=(r,id)=>r?.members.find(m=>m.id===id)
const domain=record=>bytes(['cove/1',record])
export async function sign(keys,record){
  const k=await sub.importKey('pkcs8',un64(keys.secret),'Ed25519',false,['sign'])
  return {...record,sig:b64(await sub.sign('Ed25519',k,domain(record)))}
}
async function verify(id,packet){
  const {sig,...record}=packet
  check(keyOK(id) && typeof sig==='string' && sig.length===86 && b64(un64(sig))===sig,'Invalid signature')
  const k=await sub.importKey('raw',un64(id),'Ed25519',false,['verify'])
  check(await sub.verify('Ed25519',k,un64(sig),domain(record)),'Invalid signature')
}
// One writer for membership, many writers for messages. Pin the genesis key on join.
export async function extend(history,delta,owner){
  check(Array.isArray(delta) && history.length+delta.length<=512,'Membership log too large')
  const all=history.slice()
  for(const r of delta){
    fields(r,'type,owner,n,prev,title,members,sig')
    const prev=all.at(-1)
    check(r.type==='roster' && r.owner===owner && r.n===all.length &&
      r.prev===(prev?.sig??''),'Conflicting membership history')
    await verify(owner,r)
    label(r.title)
    check(Array.isArray(r.members) && r.members.length>=1 && r.members.length<=MAX_MEMBERS,'Invalid group size')
    r.members.forEach(member)
    for(const k of ['id','box','url','name']){
      check(new Set(r.members.map(m=>k==='name'?m.name.toLowerCase():m[k])).size===r.members.length,'Duplicate member '+k)
    }
    check(r.members[0].id===owner,'Missing group owner')
    if(!prev){check(r.members.length===1);await validateBox(r.members[0].box)}
    else {
      check(prev.title===r.title && Math.abs(prev.members.length-r.members.length)===1)
      const [small,big]=prev.members.length<r.members.length?[prev,r]:[r,prev]
      check(small.members.every(m=>JSON.stringify(find(big,m.id))===JSON.stringify(m)),'Member keys changed')
      if(big===r){
        const added=r.members.find(m=>!find(prev,m.id))
        await validateBox(added.box)
        check(!all.some(row=>find(row,added.id)||row.members.some(m=>m.box===added.box||m.url===added.url)),'Create new keys to rejoin')
      }
    }
    all.push(r)
  }
  return all
}
export async function roster(keys,history,members,title){
  const prev=history.at(-1)
  const r=await sign(keys,{type:'roster',owner:keys.member.id,n:history.length,prev:prev?.sig??'',title:prev?.title??title,members})
  await extend(history,[r],prev?.owner??keys.member.id)
  return r
}
export async function checkEvent(e,chain,type='post'){
  fields(e,'type,owner,epoch,from,t,uid,slots,iv,data,sig')
  const r=chain[e.epoch]
  check(e.type===type && Number.isSafeInteger(e.epoch) && r && e.owner===r.owner && find(r,e.from),'Invalid sender or roster')
  check(Number.isSafeInteger(e.t) && e.t>0 && e.t<=Date.now()+120000 && e.uid?.length===24 && un64(e.uid).length===18)
  check(e.iv?.length===16 && un64(e.iv).length===12 && typeof e.data==='string' && e.data.length>20 &&
    e.data.length<=(type==='post'?MAX_PACKET:65536) && /^[\w-]+$/.test(e.data))
  check(Array.isArray(e.slots) && e.slots.length===r.members.length)
  for(const [i,s] of e.slots.entries()){
    fields(s,'id,e,c')
    check(s.id===r.members[i].id && keyOK(s.e) && s.c?.length===64 && un64(s.c).length===48)
  }
  await verify(e.from,e)
}
