// The browser seals and opens messages. One random content key per event and one RFC 9180
// base-mode wrapper per member. The author signs the entire envelope.
import {CipherSuite,Aes256Gcm,DhkemX25519HkdfSha256,HkdfSha256} from './hpke.mjs'
import {b64,un64,bytes,enc,dec,check,checkEvent,random,find,member,sign} from './protocol.mjs'
const sub=crypto.subtle
const suite=new CipherSuite({kem:new DhkemX25519HkdfSha256(),kdf:new HkdfSha256(),aead:new Aes256Gcm()})
export async function identity(name,url){
  const ed=await sub.generateKey('Ed25519',true,['sign','verify'])
  const x=await suite.kem.generateKeyPair()
  const id=b64(await sub.exportKey('raw',ed.publicKey))
  const box=b64(await suite.kem.serializePublicKey(x.publicKey))
  return {member:member({id,box,name,url}),secret:b64(await sub.exportKey('pkcs8',ed.privateKey)),
    privateBox:b64(await suite.kem.serializePrivateKey(x.privateKey))}
}
const aad=h=>bytes(['cove/content/1',h.type,h.owner,h.epoch,h.from,h.t,h.uid])
const info=(h,id)=>bytes(['cove/wrap/1',h.owner,h.epoch,h.uid,id])
const aes=raw=>sub.importKey('raw',raw,'AES-GCM',false,['encrypt','decrypt'])
export async function seal(keys,r,msg,type='post'){
  check(find(r,keys.member.id),'This device is not a member.')
  const h={type,owner:r.owner,epoch:r.n,from:keys.member.id,t:Date.now(),uid:random(18)}
  const raw=crypto.getRandomValues(new Uint8Array(32))
  try{
    const iv=random(12)
    const data=b64(await sub.encrypt({name:'AES-GCM',iv:un64(iv),additionalData:aad(h)},await aes(raw),bytes(msg)))
    const slots=await Promise.all(r.members.map(async m=>{
      const recipientPublicKey=await suite.kem.deserializePublicKey(un64(m.box).buffer)
      const {enc,ct}=await suite.seal({recipientPublicKey,info:info(h,m.id)},raw)
      return {id:m.id,e:b64(enc),c:b64(ct)}
    }))
    return await sign(keys,{...h,slots,iv,data})
  }finally{raw.fill(0)}
}
export async function open(keys,chain,e,type='post'){
  await checkEvent(e,chain,type)
  const slot=e.slots.find(s=>s.id===keys.member.id)
  check(slot,'This device is not a recipient.')
  const recipientKey=await suite.kem.deserializePrivateKey(un64(keys.privateBox).buffer)
  const raw=new Uint8Array(await suite.open({recipientKey,enc:un64(slot.e),info:info(e,slot.id)},un64(slot.c)))
  try{
    const content=await sub.decrypt({name:'AES-GCM',iv:un64(e.iv),additionalData:aad(e)},await aes(raw),un64(e.data))
    return JSON.parse(dec.decode(content))
  }finally{raw.fill(0)}
}
const vaultKey=async(pass,salt)=>sub.deriveKey({name:'PBKDF2',hash:'SHA-256',iterations:600000,salt:un64(salt)},
  await sub.importKey('raw',enc.encode(pass),'PBKDF2',false,['deriveKey']),{name:'AES-GCM',length:256},false,['encrypt','decrypt'])
const vaultParams=iv=>({name:'AES-GCM',iv:un64(iv),additionalData:enc.encode('cove/vault/1')})
export async function lock(value,pass){
  check(typeof pass==='string' && pass.trim().length>=12,'Use a passphrase of at least 12 characters.')
  const salt=random(16),iv=random(12)
  return {version:1,salt,iv,data:b64(await sub.encrypt(vaultParams(iv),await vaultKey(pass,salt),bytes(value)))}
}
export async function unlock(v,pass,limit=32768){
  check(v?.version===1 && v.salt?.length===22 && v.iv?.length===16 && v.data?.length<limit,'Bad vault')
  try{return JSON.parse(dec.decode(await sub.decrypt(vaultParams(v.iv),await vaultKey(pass,v.salt),un64(v.data))))}
  catch{throw new Error('Wrong passphrase or damaged backup.')}
}
