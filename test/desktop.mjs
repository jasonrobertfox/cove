// Black-box tests of the packaged application with disposable device profiles.
// No internet unless COVE_PUBLIC_TEST=1. Only the test harness needs Node.
import {spawn} from 'node:child_process'
import {mkdtemp,readFile,rm,mkdir,readdir} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'

const {chromium}=await import(process.env.COVE_PLAYWRIGHT?pathToFileURL(process.env.COVE_PLAYWRIGHT):'playwright-core')
const exe=resolve(process.argv[2])
const internet=process.env.COVE_PUBLIC_TEST==='1'
const shots=process.env.COVE_SCREENSHOTS
const temp=await mkdtemp(join(tmpdir(),'cove-test-'))
const browser=await chromium.launch({executablePath:process.env.COVE_BROWSER||undefined,headless:true,args:[
  '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required',
  '--disable-background-timer-throttling','--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding'
]})
const processes=new Map(),errors=[]
const pass='sample backup phrase '+randomBytes(14).toString('hex')
const base=20000+Math.floor(Math.random()*20000)
const btn=(p,name)=>p.getByRole('button',{name,exact:true})
const click=(p,name)=>btn(p,name).click()
const see=(p,text)=>p.getByText(text,{exact:true}).first().waitFor({state:'visible'})
const msg=async(p,text)=>{await p.locator('#message').fill(text);await p.locator('#message').press('Enter');await see(p,text)}
const field=(p,name,text)=>p.getByLabel(name,{exact:true}).fill(text)
async function native(i,profile=i){
  const dir=join(temp,'profile-'+profile)
  const proc=spawn(exe,['--headless','--data-dir',dir,...(internet?(process.env.COVE_RELAY_ONLY==='1'?['--relay-only']:[]):['--local-port',String(base+i)])],{windowsHide:true,stdio:['ignore','ignore','pipe']})
  const state={proc,dir}
  processes.set(i,state)
  proc.stderr.on('data',data=>console.error(String(data).slice(0,400)))
  proc.on('error',error=>console.error(error))
  for(let n=0;n<600;n++){
    await delay(100)
    assert.equal(proc.exitCode,null,'Cove exited on startup')
    const link=await readFile(join(dir,'session'),'utf8').catch(()=>'')
    if(!link)continue
    const url=new URL(link)
    state.url=url
    const request=(origin,token)=>fetch(url.origin+'/api/info',{method:'POST',headers:{'Content-Type':'application/json',Origin:origin,'X-Cove':token},body:'{}'})
    assert.equal((await request(url.origin,'bad')).status,401)
    assert.equal((await request('https://invalid.example',url.hash.slice(1))).status,403)
    const page=state.page=await browser.newPage({viewport:{width:1180,height:780},acceptDownloads:true})
    page.setDefaultTimeout(internet?90000:40000)
    page.on('pageerror',e=>{errors.push(e.message);console.log('page error',e.message.slice(0,180))})
    page.on('console',m=>{if(m.type()==='error'&&!m.text().includes('status of'))console.log(m.text().slice(0,180))})
    await page.goto(link)
    await page.waitForFunction(()=>!location.hash)
    return page
  }
  throw Error('Application did not start')
}
async function quit(i,closed=false){
  const {proc,page,url}=processes.get(i)
  if(!closed){
    await fetch(url.origin+'/api/quit',{method:'POST',headers:{Origin:url.origin,'X-Cove':url.hash.slice(1),'Content-Type':'application/json'},body:'{}'})
  }
  await page.close()
  for(let k=0;k<240&&proc.exitCode===null;k++)await delay(100)
  assert.equal(proc.exitCode,0,'Cove should exit cleanly')
  processes.delete(i)
}
async function admit(owner,peer,name){
  await click(owner,'Invite a friend')
  const code=await owner.locator('#code').inputValue()
  assert.match(code,/^cove2-/)
  await click(owner,'Close')
  await field(peer,'Invite code',code)
  await field(peer,'Display name',name)
  await click(peer,'Join group')
  await see(peer,'Waiting for approval')
  await click(owner,'Review request')
  assert((await owner.locator('dialog').innerText()).includes(name))
  assert.equal(await owner.locator('dialog code').innerText(),await peer.locator('code').innerText())
  await click(owner,'Approve')
  await peer.locator('#message').waitFor()
}
async function screenshot(page,name){
  if(!shots)return
  await mkdir(shots,{recursive:true})
  await page.screenshot({path:join(shots,name+'.png')})
}
try{
  console.log(internet?'Checking public discovery':'Checking loopback network')
  let A=await native(1)
  await btn(A,'Create a group').waitFor()
  await screenshot(A,'welcome')
  await click(A,'Create a group')
  await field(A,'Group name','The Workshop')
  await field(A,'Display name','Alex')
  await click(A,'Create group')
  await A.locator('#message').waitFor()
  await msg(A,'Saturday plans')
  console.log('PASS start, local API access checks, automatic keys, first post')
  let B=await native(2)
  await admit(A,B,'Sam')
  await msg(B,'Coffee at the boathouse?')
  await see(A,'Coffee at the boathouse?')
  assert.equal(await B.getByText('Saturday plans',{exact:true}).count(),0)
  console.log('PASS invitation, fingerprint match, approval and encrypted sync')
  let C=await native(3)
  await admit(A,C,'Robin')
  const coffee='I can be there at nine.'
  await msg(C,coffee)
  await see(A,coffee);await see(B,coffee)
  const line=A.locator('article').filter({hasText:coffee})
  await line.hover();await click(line,'React');await click(A,'👍')
  await B.locator('.reaction').first().waitFor()
  const reply=B.locator('article').filter({hasText:coffee})
  await reply.hover();await click(reply,'Reply');await msg(B,'Take the detour by the river.')
  await click(A,'1 reply')
  assert.equal(await A.locator('article:visible').count(),2)
  await click(A,'Close thread')
  await click(A,'Search')
  await A.locator('#query').fill('detour')
  assert.equal(await A.locator('article:visible').count(),1)
  await A.keyboard.press('Escape')
  await A.mouse.move(0,0)
  await screenshot(A,'conversation')
  console.log('PASS 3 members, reactions, threads, search')
  await A.locator('#file').setInputFiles({name:'small.gif',mimeType:'image/gif',buffer:Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64')})
  await click(A,'Send')
  await B.waitForFunction(()=>document.querySelector('img[alt="small.gif"]')?.naturalWidth===1)
  const large=randomBytes(2*1024*1024)
  await B.locator('#file').setInputFiles({name:'size-limit.bin',mimeType:'application/octet-stream',buffer:large})
  await click(B,'Send')
  await btn(B,'Download size-limit.bin').waitFor()
  console.log('PASS local file encryption and persistence')
  await btn(C,'Download size-limit.bin').waitFor({timeout:135000})
  const [file]=await Promise.all([C.waitForEvent('download'),click(C,'Download size-limit.bin')])
  assert.deepEqual(await readFile(await file.path()),large)
  console.log('PASS GIF and 2 MiB file round trip')
  await A.locator('[data-do=voice]').click()
  await btn(A,'Mute').waitFor()
  await B.locator('[data-do=voice]').click()
  await btn(B,'Mute').waitFor()
  for(const p of [A,B])await see(p,'2 in voice')
  await click(A,'Mute');await click(A,'Unmute')
  await click(B,'Leave voice');await click(A,'Leave voice')
  console.log('PASS bidirectional audio with a simulated mic, mute and leave')
  await quit(1)
  const offline='The owner is offline. '+randomBytes(8).toString('hex')
  await msg(C,offline);await see(B,offline)
  await quit(2)
  await msg(C,'Saved locally while everyone is away')
  B=await native(2)
  await see(B,offline)
  await see(B,'Saved locally while everyone is away')
  A=await native(1)
  await see(A,offline)
  await see(A,'Saved locally while everyone is away')
  console.log('PASS owner offline, restart, reconnection, queued delivery')
  await click(A,'Settings')
  await click(A,'Export backup')
  await field(A,'Passphrase',pass)
  await field(A,'Repeat passphrase',pass)
  const downloaded=A.waitForEvent('download')
  await click(A,'Save encrypted backup')
  const backup=join(temp,'backup.cove')
  await (await downloaded).saveAs(backup)
  assert(!(await readFile(backup)).includes(offline))
  await quit(1)
  for(const f of await readdir(join(temp,'profile-1'))){
    assert(!(await readFile(join(temp,'profile-1',f))).includes(offline),'Found plaintext on disk')
  }
  A=await native(1,4)
  await A.locator('#restore').setInputFiles(backup)
  await field(A,'Passphrase',pass)
  await click(A,'Restore backup')
  await see(A,'Cove is closed')
  await quit(1,true)
  A=await native(1,4)
  await field(A,'Passphrase',pass)
  await click(A,'Unlock');await see(A,offline)
  console.log('PASS password-protected migration, storage and backup plaintext checks')
  await click(A,'Robin')
  await click(A,'Remove member');await click(A,'Confirm removal')
  await see(C,'Access removed')
  await msg(A,'Just the two of us')
  await see(B,'Just the two of us')
  assert.equal(await C.getByText('Just the two of us').count(),0)
  assert.deepEqual(errors,[])
  await click(A,'Settings');await click(A,'Quit Cove')
  await see(A,'Cove is closed')
  await quit(1,true);await quit(2);await quit(3)
  console.log('PASS removal, post-removal sync and clean shutdown')
}catch(e){
  for(const [i,s] of processes){
    if(!s.page||s.page.isClosed())continue
    console.error('Device',i,(await s.page.locator('body').innerText({timeout:2000}).catch(()=>'' )).slice(-350).replace(/cove2-\S+/g,'[code]'))
    await screenshot(s.page,'failure-'+i).catch(()=>{})
  }
  throw e
}finally{
  for(const {proc} of processes.values())if(proc.exitCode===null)proc.kill()
  await browser.close()
  await rm(temp,{recursive:true,force:true,maxRetries:8,retryDelay:250})
}
