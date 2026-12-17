// Two disposable CI machines exchange just their public device records.
// Each job keeps its own keys, launcher capability and database private.
// Force relaying so a shared cloud network cannot mask a broken fallback.
import {spawn} from 'node:child_process'
import {readFile,writeFile,mkdir} from 'node:fs/promises'
import {resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {identity,lock,seal,open} from '../public/crypto.mjs'
import {roster,extend} from '../public/protocol.mjs'

const [exe,role,phase]=process.argv.slice(2)
assert(['alice','bob'].includes(role))
assert(['prepare','exchange'].includes(phase))
const dir=resolve('wan',role)
await mkdir(dir,{recursive:true,mode:0o700})
const other=role==='alice'?'bob':'alice'
const proc=spawn(resolve(exe),['--headless','--relay-only','--data-dir',dir],{stdio:['ignore','ignore','inherit']})
async function until(fn,seconds=100){
  const deadline=Date.now()+seconds*1000
  let error
  do{
    assert.equal(proc.exitCode,null,'Cove exited early')
    try{const v=await fn();if(v)return v}catch(e){error=e}
    await pause(700)
  }while(Date.now()<deadline)
  throw Error('Remote peer timeout',{cause:error})
}
let url
async function api(op,data={}){
  const r=await fetch(url.origin+'/api/'+op,{method:'POST',headers:{Origin:url.origin,'X-Cove':url.hash.slice(1),'Content-Type':'application/json'},body:JSON.stringify(data)})
  const body=await r.json()
  if(!r.ok)throw Error(body.error||'Local request failed')
  return body
}
const rpc=(peer,action,data={})=>api('rpc',{url:peer.url,action,data})
try{
  url=await until(async()=>new URL(await readFile(dir+'/session','utf8')),40)
  const info=await api('info')
  if(phase==='prepare'){
    const me=await identity(role,info.url)
    await writeFile(dir+'/keys',JSON.stringify(me),{mode:0o600})
    await writeFile('wan/'+role+'.json',JSON.stringify(me.member))
    console.log('Prepared a temporary public device record.')
  }else{
    const keys=JSON.parse(await readFile(dir+'/keys','utf8'))
    const peer=JSON.parse(await readFile('wan/'+other+'.json','utf8'))
    const self=keys.member
    assert.equal(self.url,info.url)
    assert.equal(peer.name,other)
    await until(async()=>(await api('ping')).online)
    const owner=role==='alice'?self:peer
    let chain
    if(role==='alice'){
      const g=await roster(keys,[],[self],'Temporary release test')
      chain=[g,await roster(keys,[g],[self,peer])]
    }else{
      const response=await until(()=>rpc(owner,'status'))
      chain=await extend([],response.chain,owner.id)
      assert.deepEqual(chain[1].members,[owner,self])
    }
    await api('init',{vault:await lock(keys,info.pass),chain})
    const event=await seal(keys,chain[1],{kind:'message',text:'Hello from '+role})
    await rpc(self,'put',{event})
    const received=await until(async()=>{
      const status=await rpc(peer,'sync',{after:0,count:2,instance:'',voice:''})
      if(!status.ids.length)return
      const {events}=await rpc(peer,'read',{ids:status.ids})
      return events.find(e=>e.from===peer.id)
    })
    const body=await open(keys,chain,received)
    assert.equal(body.text,'Hello from '+other)
    await rpc(self,'put',{event:received})
    await until(async()=>(await rpc(peer,'sync',{after:0,count:2,instance:'',voice:''})).ids.includes(event.sig))
    console.log('PASS mutual authenticated, encrypted delivery and replication across two relay-only machines.')
    await pause(5500)
  }
}finally{
  if(url)await api('quit').catch(()=>proc.kill())
  else proc.kill()
}
