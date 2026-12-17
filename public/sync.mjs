import {b64,bytes,un64,dec,origin,check,keyOK,extend,roster,find,MAX_FILE,checkEvent} from './protocol.mjs'
import {seal} from './crypto.mjs'
import {api} from './store.mjs'

export async function call(keys,url,action,data={},timeout=16000){
  return api('rpc',{url:origin(url),action,data},timeout)
}
export async function invite(keys){
  const {token}=await call(keys,keys.member.url,'invite')
  return 'cove2-'+b64(bytes({owner:keys.member.id,url:keys.member.url,token}))
}
export function parseInvite(raw){
  check(raw.startsWith('cove2-')&&raw.length<1800,'Invalid invite code')
  let decoded
  try{decoded=JSON.parse(dec.decode(un64(raw.slice(6))))}catch{throw Error('Invalid invite code')}
  const {owner,url,token}=decoded||{}
  check(keyOK(owner) && keyOK(token),'Invalid invite code')
  return {owner,url:origin(url),token}
}
export const emoji=['👍','❤️','😂','🔥','🎉','👀','👎','✅']
const ref=s=>typeof s==='string'&&/^[\w-]{86}$/.test(s)
export function validBody(b){
  if(b?.kind==='reaction')return ref(b.target)&&emoji.includes(b.emoji)&&typeof b.on==='boolean'
  if(b?.kind!=='message'||typeof b.text!=='string'||b.text.length>8000||(!b.text.trim()&&!b.file)||
    (b.parent!==undefined&&!ref(b.parent)))return false
  if(!b.file)return true
  const f=b.file
  return typeof f.name==='string' && f.name.length>0 && f.name.length<=200 &&
    !/[/\\\p{Cc}\p{Cf}]/u.test(f.name) && f.name!=='.' && f.name!=='..' &&
    typeof f.bytes==='string' && f.bytes.length<=Math.ceil(MAX_FILE*4/3) && /^[\w-]*$/.test(f.bytes) && f.bytes.length%4!==1
}
const order=(a,b)=>a.t-b.t||(a.sig<b.sig?-1:a.sig>b.sig?1:0)
export function project(records){
  const messages=[],byId=new Map(),reactions=new Map(),replies=new Map()
  for(const row of [...records].sort(order)){
    const b=row.body
    if(b.kind==='message'){
      messages.push(row);byId.set(row.sig,row)
      if(b.parent){
        if(!replies.has(b.parent))replies.set(b.parent,[])
        replies.get(b.parent).push(row)
      }
    }else if(b.kind==='reaction'){
      if(!reactions.has(b.target))reactions.set(b.target,new Map())
      const map=reactions.get(b.target)
      if(!map.has(b.emoji))map.set(b.emoji,new Set())
      const set=map.get(b.emoji)
      if(b.on)set.add(row.from)
      else set.delete(row.from)
    }
  }
  return {messages,byId,reactions,replies,search:q=>messages.filter(({body:b})=>
    (b.text+' '+(b.file?.name??'')).toLowerCase().includes(q.toLowerCase()))}
}

// Each browser exchanges only encrypted envelopes with each approved device.
// Per-instance sequence numbers are hints. A restart triggers a fresh ID comparison.
export class Mesh {
  constructor(keys,chain,events,hooks){
    this.keys=keys;this.chain=chain;this.hooks=hooks
    this.posts=new Map(events.map(e=>[e.sig,e]))
    this.relays=new Map();this.receiving=new Set()
    this.voice='';this.pending=[];this.stopped=false
  }
  get current(){return this.chain.at(-1)}
  get id(){return this.keys.member.id}
  get removed(){return !find(this.current,this.id)}
  get peers(){return this.current.members.map(m=>this.relays.get(m.url)).filter(Boolean)}
  replicas(sig){return this.peers.filter(r=>r.ids.has(sig)).length}
  presence(){
    const users=new Map()
    for(const r of this.peers)if(r.ok)for(const entry of r.live){
      if(!find(this.current,entry.id)||typeof entry.voice!=='string'||(entry.voice&&!keyOK(entry.voice)))continue
      if(!users.has(entry.id)||entry.at>users.get(entry.id).at)users.set(entry.id,entry)
    }
    users.set(this.id,{id:this.id,voice:this.voice,at:Date.now()})
    return users
  }
  async send(body){
    check(!this.removed&&!this.stopped,'Access removed')
    check(validBody(body),'Check the message or file. Limit 8,000 characters and 2 MiB per file.')
    const r=this.current
    const e=await seal(this.keys,r,body)
    check(this.current===r && !this.stopped,'Membership changed. Try again.')
    await this.hooks.save(e)
    this.posts.set(e.sig,e)
    await this.hooks.add?.(e,body)
    return e
  }
  async adopt(next){
    if(next.length<=this.chain.length)return
    check(next[this.current.n].sig===this.current.sig,'Conflicting group history')
    await this.hooks.commit(next)
    if(next.length<=this.chain.length)return
    this.chain=next
    this.hooks.changed?.()
  }
  async change(members){
    check(this.id===this.current.owner&&!this.changing,'Only the owner can change membership.')
    this.changing=true
    try{
      const prev=this.chain
      const item=await roster(this.keys,prev,members)
      const delta=[item]
      await call(this.keys,this.keys.member.url,'update',{delta})
      await this.adopt([...prev,item])
      this.pending=this.pending.filter(m=>!find(item,m.id))
      // Notify even a device that is leaving. Remaining clients retry on their next sync.
      void Promise.allSettled(prev.at(-1).members.filter(m=>m.id!==this.id).map(m=>call(this.keys,m.url,'update',{delta},2500)))
    }finally{this.changing=false}
  }
  async tick(){
    if(this.stopped||this.removed)return
    await Promise.all(this.current.members.map(async m=>{
      let r=this.relays.get(m.url)
      if(!r){
        r={url:m.url,ids:new Set(),after:0,instance:'',live:[],ok:false,error:'Connecting'}
        this.relays.set(m.url,r)
      }
      if(r.busy)return
      r.busy=true
      try{
        await this.exchange(r)
        r.ok=true;r.error=''
      }catch(e){r.ok=false;r.error=e.message}
      finally{r.busy=false;this.hooks.status?.()}
    }))
  }
  async exchange(r){
    const count=this.chain.length
    const scan=()=>call(this.keys,r.url,'sync',{count,voice:this.voice,instance:r.instance,after:r.after},15500)
    let resp
    try{resp=await scan()}
    catch(e){
      if(e.status!==403 || this.removed)throw e
      await call(this.keys,r.url,'introduce',{history:this.chain})
      resp=await scan()
    }
    if(this.stopped||this.removed)return
    if(resp.removed){
      const full=await extend([],resp.chain,this.current.owner)
      check(!find(full.at(-1),this.id))
      await this.adopt(full)
      return
    }
    check(Number.isSafeInteger(resp.count)&&resp.count>0 && Array.isArray(resp.ids)&&resp.ids.length<=512&&resp.ids.every(ref))
    if(resp.count>count){
      const next=await extend(this.chain.slice(0,count),resp.chain,this.current.owner)
      check(next.length===resp.count && next.at(-1).sig===resp.head)
      await this.adopt(next)
    }
    check(this.chain[resp.count-1]?.sig===resp.head,'Conflicting group history')
    if(this.removed||this.stopped||!this.current.members.some(m=>m.url===r.url))return
    if(resp.count<this.chain.length)await call(this.keys,r.url,'update',{delta:this.chain.slice(resp.count)})
    if(resp.instance!==r.instance){r.ids.clear();r.after=0;r.instance=resp.instance}
    r.live=resp.live.filter(u=>u.id===this.current.members.find(m=>m.url===r.url)?.id).slice(0,1)
    r.used=resp.used;r.quota=resp.quota
    if(r.url===this.keys.member.url && this.id===this.current.owner){
      this.pending=resp.pending.filter(m=>!find(this.current,m.id))
    }
    // Each open device pulls from all available replicas. Only one transfer of
    // a particular event can be in flight, even when several peers offer it.
    const missing=new Set(resp.ids.filter(id=>!this.posts.has(id)))
    for(const sig of resp.ids)r.ids.add(sig)
    while(missing.size && !this.stopped && !this.removed){
      for(const id of missing)if(this.posts.has(id))missing.delete(id)
      const ids=[...missing].filter(id=>!this.receiving.has(id)).slice(0,32)
      if(!ids.length)break
      for(const id of ids)this.receiving.add(id)
      try{
        const {events}=await call(this.keys,r.url,'read',{ids},120000)
        check(events.length && events.length<=ids.length,'Peer omitted a packet')
        for(const e of events){
          check(ids.includes(e.sig) && missing.delete(e.sig),'Unexpected packet')
          if(this.posts.has(e.sig))continue
          await checkEvent(e,this.chain)
          if(this.stopped||this.removed)return
          await this.hooks.save(e)
          this.posts.set(e.sig,e)
          await this.hooks.add?.(e)
        }
      }finally{
        for(const id of ids)this.receiving.delete(id)
      }
    }
    if(!missing.size)r.after=resp.after
  }
}
