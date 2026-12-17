import test from 'node:test'
import assert from 'node:assert/strict'
import * as p from '../public/protocol.mjs'
import * as c from '../public/crypto.mjs'

const a=await c.identity('A','cove:'+'1'.repeat(64))
const b=await c.identity('B','cove:'+'2'.repeat(64))
const x=await c.identity('X','cove:'+'3'.repeat(64))
const first=await p.roster(a,[],[a.member],'Test group')
const next=await p.roster(a,[first],[a.member,b.member])
const chain=[first,next]

test('roster rejects substitution, duplicate devices and wrong owner',async()=>{
  assert.equal((await p.extend([],chain,a.member.id)).length,2)
  await assert.rejects(p.extend([],chain,x.member.id))
  await assert.rejects(p.extend([first],[{...next,title:'altered'}],a.member.id))
  await assert.rejects(p.roster(x,chain,[a.member,b.member,x.member]))
  await assert.rejects(p.roster(a,chain,[a.member,b.member,{...x.member,url:b.member.url}]))
  const fork=await p.roster(a,[first],[a.member,x.member])
  const third=await p.roster(a,chain,[a.member])
  await assert.rejects(p.extend([first,fork],[third],a.member.id))
})

test('only recipients decrypt and corruption never renders',async()=>{
  const msg={kind:'message',text:'private message',file:{name:'quiet.gif',bytes:'QUJD'}}
  const post=await c.seal(a,next,msg)
  assert(!JSON.stringify(post).includes('private message'))
  assert(!JSON.stringify(post).includes('quiet.gif'))
  await p.checkEvent(post,chain,'post')
  assert.deepEqual(await c.open(b,chain,post),msg)
  await assert.rejects(c.open(x,chain,post))
  await assert.rejects(c.open(b,chain,{...post,from:b.member.id}))
  await assert.rejects(c.open(b,chain,{...post,data:post.data.slice(2)}))
  await assert.rejects(p.checkEvent({...post,type:'pulse'},chain,'pulse'))
  await assert.rejects(p.checkEvent(post,[first],'post'))
})

test('past and future messages cannot be read outside membership', async()=>{
  const old=await c.seal(a,first,{text:'old'})
  await assert.rejects(c.open(b,chain,old))
  const removed=await p.roster(a,chain,[a.member])
  const later=await c.seal(a,removed,{text:'new'})
  await assert.rejects(c.open(b,[...chain,removed],later))
  await assert.rejects(c.seal(b,removed,{text:'forged'}))
  assert.equal((await c.open(a,[...chain,removed],old)).text,'old')
})

test('vault rejects the wrong passphrase and restores both keys',async()=>{
  const pass='correct horse battery staple'
  const vault=await c.lock(a,pass)
  assert(!JSON.stringify(vault).includes(a.secret))
  await assert.rejects(c.unlock(vault,'wrong password'))
  const again=await c.unlock(vault,pass)
  const packet=await c.seal(again,next,{ok:true})
  assert.equal((await c.open(again,chain,packet)).ok,true)
})
