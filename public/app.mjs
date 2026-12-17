import {icon} from './icons.mjs'
import {un64,b64,check,roster,extend,find,checkEvent,fingerprint,MAX_FILE,member} from './protocol.mjs'
import {identity,lock,unlock,open} from './crypto.mjs'
import {invite,parseInvite,Mesh,call,project,validBody,emoji} from './sync.mjs'
import * as db from './store.mjs'
import {Voice} from './voice.mjs'

const $=s=>document.querySelector(s)
const app=$('#app'),modal=$('#modal')
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c])
const ic=(name,title,action,extra='')=>`<button type="button" class="icon" aria-label="${esc(title)}" title="${esc(title)}" data-do="${action}" ${extra}>${icon(name)}</button>`
const brand=`<div class="brand"><span class="mark">${icon('Waves')}</span>Cove</div>`
let node,vault,keys,mesh,voice,waitTimer,loop,alertTimer,reply,file,view,search=false,thread,reactTo,waiting=false,renderTimer
const data=new Map(),images=new Map()
let limit=100,unread=0
const dateTime=t=>new Date(t).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})
const size=n=>n<1024?n+' B':n<1048576?Math.ceil(n/1024)+' KB':(n/1048576).toFixed(1)+' MB'
const toJSON=blob=>blob.text().then(JSON.parse)
function warn(e){
  const msg=e?.message||String(e)
  const inline=modal.open?$('#modal .error'):$('.gate .error')
  if(inline){inline.textContent=msg;return}
  const toast=$('#toast')
  toast.textContent=msg;toast.hidden=false
  clearTimeout(alertTimer);alertTimer=setTimeout(()=>toast.hidden=true,5000)
}
function popup(title,body){
  modal.innerHTML=`<div class="row spread"><h2 id="title">${esc(title)}</h2>${ic('X','Close','close')}</div>${body}<p class="error" role="alert"></p>`
  if(!modal.open)modal.showModal()
}
function gate(title,copy,body='',footer=''){
  app.innerHTML=`<main class="gate">${brand}<div class="panel"><h2>${esc(title)}</h2><p class="muted">${esc(copy)}</p>${body}<p class="error" role="alert"></p></div>
    <div class="gatefoot">${footer}<button data-do="quit">Quit Cove</button></div></main>`
}
const restoreControl=`<input hidden id="restore" type="file" accept=".cove,application/json"><button data-do="restore">${icon('Archive')} Restore from backup</button>`
const passField=creating=>`<label>Passphrase<input required type="password" name="pass" maxlength="500" autocomplete="${creating?'new':'current'}-password" minlength="12" placeholder="${creating?'At least 12 characters':'Your passphrase'}"></label>`
const controls=name=>`<div class="row spread actions"><button type="button" data-do="home">${icon('ArrowLeft')} Back</button><button type="submit" class="primary">${esc(name)} ${icon('ArrowRight')}</button></div>`
function home(){
  if(vault){
    gate('Unlock Cove','Use this device’s passphrase.',`<form id="unlock">${passField(false)}<button class="primary wide">Unlock</button></form>`)
    $('input').focus()
  }else enroll(true)
}
function enroll(join){
  gate(join?'Join your friends':'Create a group',join?'Paste the invitation you received to join the group.':'Give your conversation a name. You’ll approve each new device.',
    `<form id="${join?'join':'create'}">
    ${join?'<label>Invite code<input name="code" maxlength="1800" required autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="cove2-…"></label>':'<label>Group name<input name="title" maxlength="36" placeholder="The Workshop" required></label>'}
    <label>Display name<input name="name" maxlength="36" placeholder="Your name" autocomplete="nickname" required></label>
    <label class="option"><input type="checkbox" id="protect"> Require a passphrase on this computer</label>
    <div id="protection"></div>
    <button type="submit" class="primary wide">${join?'Join group':'Create group'} ${icon('ArrowRight')}</button></form>
    <button data-do="${join?'create':'join'}" class="plain">${icon(join?'MessagesSquare':'ArrowLeft')} ${join?'Create a group':'Join with an invite'}</button>`,restoreControl)
  $('form input').focus()
  $('#protect').onchange=e=>{
    $('#protection').innerHTML=e.target.checked?passField(true)+'<p class="hint">Use a unique phrase you can remember. There’s no password reset.</p>':''
    $('input[name=pass]')?.focus()
  }
}
async function resume(pass){
  keys=await unlock(vault,pass)
  check(keys.member.url===node.url,'Wrong device for this profile.')
  if(!node.chain.length)return resumeJoin()
  return launch(await extend([],node.chain,keys.owner))
}
async function quit(message='You can close this tab. Open the app to start chatting again.'){
  if(mesh){mesh.stopped=true;voice.leave()}
  clearTimeout(loop);clearTimeout(waitTimer);clearInterval(ping)
  modal.close()
  await db.api('quit')
  app.innerHTML=`<main class="gate">${brand}<div class="panel"><h2>Cove is closed</h2><p class="muted">${esc(message)}</p></div></main>`
  sessionStorage.removeItem('cove')
}
const backupLimit=128*1024*1024
async function submit(form){
  const f=Object.fromEntries(new FormData(form))
  if(form.id==='unlock')return resume(f.pass)
  if(form.id==='export'){
    check(f.pass===f.again,'The passphrases don’t match.')
    const {transport}=await db.api('backup')
    const snapshot={keys,transport,chain:mesh.chain,events:[...mesh.posts.values()]}
    const sealed=await lock(snapshot,f.pass)
    const blob=new Blob([JSON.stringify({format:'cove-2',sealed})],{type:'application/octet-stream'})
    check(blob.size<=backupLimit,'This preview can export backups up to 128 MiB.')
    download(blob,'Cove-'+new Date().toISOString().slice(0,10)+'.cove')
    return modal.close()
  }
  if(form.id==='import'){
    check(restoreFile.size<=backupLimit,'This preview supports backup files up to 128 MiB.')
    const packet=await toJSON(restoreFile)
    check(packet?.format==='cove-2','Choose a Cove desktop backup.')
    const backup=await unlock(packet.sealed,f.pass,backupLimit)
    const who=backup.keys
    const chain=await extend([],backup.chain,who.owner)
    check(JSON.stringify(find(chain.at(-1),who.member.id))===JSON.stringify(who.member),'Missing backup identity.')
    for(const e of backup.events)await checkEvent(e,chain)
    await db.initialize(await lock(who,f.pass),chain,backup.transport,backup.events)
    return quit('Backup restored. Reopen Cove and unlock it with your backup passphrase.')
  }
  const ticket=form.id==='join'?parseInvite(f.code.trim()):null
  if(ticket){
    check(ticket.url!==node.url,'Use this code on your friend’s computer.')
    check(node.url.includes('~')===ticket.url.includes('~'),'This invite uses a different network.')
  }
  const me=await identity(f.name.trim(),node.url)
  keys=ticket?{...me,owner:ticket.owner,ticket}:{...me,owner:me.member.id}
  const chain=ticket?[]:[await roster(keys,[],[me.member],f.title.trim())]
  const sealed=await lock(keys,f.pass||node.pass)
  sealed.automatic=!f.pass
  await db.initialize(sealed,chain)
  vault=sealed
  if(ticket)return resumeJoin()
  return launch(chain)
}
async function resumeJoin(){
  const run=Symbol()
  waiting=run
  const {ticket,member:m}=keys
  const print=await fingerprint(m)
  gate('Waiting for approval','Ask the group owner to open Review request. Compare this fingerprint by phone before they approve.',
    `<code>${print}</code><p class="hint" id="progress">Connecting to the group…</p>
      <div class="actions row spread"><button data-do="cancelJoin">Cancel request</button><button class="outline" data-do="retryJoin">Retry</button></div>`)
  let applied=false
  async function poll(){
    if(waiting!==run)return
    try{
      const r=await call(keys,ticket.url,applied?'status':'apply',{member:m,token:ticket.token})
      if(waiting!==run)return
      applied=true
      $('.gate .error').textContent=''
      $('#progress').textContent='Request sent. Keep both computers online.'
      if(r.chain){
        const chain=await extend([],r.chain,ticket.owner)
        check(chain[0].members[0].url===ticket.url && JSON.stringify(find(chain.at(-1),m.id))===JSON.stringify(m),'Admission details do not match.')
        await db.commit(chain)
        waiting=false
        return launch(chain)
      }
    }catch(e){
      if(waiting!==run)return
      $('#progress').textContent=e.status===403?'Cancel this request to use a different invite.':'Retrying automatically. Keep the owner’s app open.'
      warn(e)
      if(e.status===403)return
    }
    if(waiting===run)waitTimer=setTimeout(poll,1800)
  }
  await poll()
}
let restoreFile
document.addEventListener('submit',async e=>{
  e.preventDefault()
  const button=e.target.querySelector('[type=submit]')||e.target.querySelector('button.primary')
  if(button?.disabled)return
  if(button)button.disabled=true
  try{await submit(e.target)}catch(error){warn(error)}
  finally{if(button)button.disabled=false}
})
document.addEventListener('change',e=>{
  if(e.target.id==='restore'){
    restoreFile=e.target.files[0]
    if(restoreFile)gate('Restore backup','Use the passphrase you saved when you created the backup.',
      `<form id="import">${passField(false)}${controls('Restore backup')}</form>`)
  }
  if(e.target.id==='file')attach(e.target.files[0])
})

const colors=['','mint','lilac','melon','gold']
const person=id=>find(mesh.current,id) || mesh.chain.flatMap(r=>r.members).find(m=>m.id===id)
const avatar=m=>`<div class="avatar ${colors[(mesh.chain.find(r=>find(r,m.id))?.n||0)%colors.length]}" aria-hidden="true">${esc(Array.from(m.name)[0].toUpperCase())}</div>`
function shell(){
  const title=esc(mesh.current.title)
  document.title=mesh.current.title+' · Cove'
  app.innerHTML=`<div class="shell"><aside>${brand}
    <div class="people" id="people"></div>
    <button data-do="network" class="relay" id="network"></button>
    <div class="row self">${avatar(keys.member)}<span class="cut">${esc(keys.member.name)}</span>${ic('Settings','Settings','settings')}</div>
    </aside><main class="chat">
    <header><div class="heading"><h1 class="cut">${title}</h1><div class="caption">${icon('LockKeyhole')}End-to-end encrypted</div></div>
    <div class="row">${ic('Search','Search','search')}<div id="voice"></div></div></header>
    <div id="banner" hidden></div>
    <div class="bar" id="filter" hidden>${icon('Search')}<input id="query" type="search" placeholder="Search messages and files" aria-label="Search messages and files"><span id="matches" class="caption"></span>${ic('X','Close search','clear')}</div>
    <div class="bar" id="thread" hidden>${icon('MessagesSquare')}Thread${ic('X','Close thread','clear')}</div>
    <div class="flow"><div class="stream" id="messages"></div></div>
    <button id="jump" data-do="bottom" hidden>${icon('ArrowDown')} New messages</button>
    <div class="composer">
      <div id="context"></div>
      <div class="box">
        <input type="file" hidden id="file">
        ${ic('Paperclip','Attach file or GIF','file')}
        <textarea maxlength="8000" rows="1" id="message" aria-label="Message" placeholder="Message ${title}"></textarea>
        ${ic('Smile','Emoji','emoji')}
        <button class="primary" aria-label="Send" title="Send" data-do="send">${icon('Send')}</button>
      </div>
    </div></main></div>`
  $('#query').oninput=()=>render(true)
  $('#message').oninput=resize
  $('#message').onpaste=e=>{if(e.clipboardData.files.length){e.preventDefault();attach(e.clipboardData.files[0])}}
  $('.chat').ondragover=e=>e.preventDefault()
  $('.chat').ondrop=e=>{e.preventDefault();attach(e.dataTransfer.files[0])}
  $('.flow').onscroll=()=>{if(atBottom()){$('#jump').hidden=true;unread=0}}
  $('#message').focus()
}
function replace(el,html){
  if(el._last!==html){el.innerHTML=html;el._last=html}
}
function status(){
  if(!mesh||mesh.stopped)return
  const active=mesh.presence(),r=mesh.current
  const connected=mesh.peers.filter(n=>n.ok).length
  const people=r.members.map(m=>{
    const live=active.get(m.id)
    const tag=live?.voice?icon('Headphones'):m.id===mesh.id?'You':m.id===r.owner?'Owner':''
    return `<button data-do="person" data-id="${m.id}" aria-label="${esc(m.name)}" class="person ${live?'online':''}">${avatar(m)}<span class="cut">${esc(m.name)}</span><span class="caption">${tag}</span></button>`
  }).join('')
  replace($('#people'),`<div class="eyebrow">People · ${r.members.length}</div>${people}${mesh.id===r.owner?`<button data-do="invite" class="outline">${icon('UserPlus')} Invite a friend</button>`:''}
    ${mesh.pending.length?`<button class="primary wide" data-do="review">${icon('UserRoundCheck')} Review request</button>`:''}`)
  const network=$('#network')
  network.classList.toggle('offline',connected===0)
  replace(network,icon(connected?'Server':'CloudOff')+`<span>${connected} of ${r.members.length} devices online</span><span class="last">${icon('ChevronRight')}</span>`)
  const banner=$('#banner')
  banner.hidden=!mesh.removed&&connected>0
  banner.textContent=mesh.removed?'Access removed':connected===0?'Connecting. Messages are saved here and will sync on reconnect.':''
  $('.composer').hidden=mesh.removed
  for(const el of document.querySelectorAll('[data-delivery]')){
    const n=mesh.replicas(el.dataset.delivery)
    el.title=n?'Stored on '+n+ ' device'+(n===1?'':'s'):'Saving'
    replace(el,n?icon(n>=2?'CheckCheck':'Check'):icon('Clock'))
  }
  if(modal.open && $('#health'))health()
  renderVoice()
}
function renderVoice(){
  if(!voice||!$('#voice'))return
  const connected=voice.connected
  const n=[...mesh.presence().values()].filter(u=>u.voice).length
  replace($('#voice'),mesh.removed?'':mesh.voice?
    `<div class="row"><span class="caption live">${connected?connected+1+' in voice':n>1?'Connecting…':'In voice'}</span>
    ${ic(voice.muted?'MicOff':'Mic',voice.muted?'Unmute':'Mute','mute')}
    <button class="leave" aria-label="Leave voice" data-do="leave">${icon('PhoneOff')} Leave</button></div>`:
    `<button class="outline" data-do="voice">${icon('Headphones')}Join voice${n?' · '+n:''}</button>`)
}
function download(blob,name){
  const a=document.createElement('a')
  const url=URL.createObjectURL(blob)
  a.href=url;a.download=name;a.click()
  setTimeout(()=>URL.revokeObjectURL(url),30000)
}
function fileView(f,sig){
  const id=esc(sig)
  const file=`<button class="file" data-do="download" data-id="${id}" aria-label="Download ${esc(f.name)}">${icon('FileText')}<div class="cut">${esc(f.name)}<div class="caption">${size(Math.floor(f.bytes.length*3/4))}</div></div>${icon('Download')}</button>`
  if(!/\.(gif|png|jpe?g|webp)$/i.test(f.name))return file
  if(!images.has(sig)){
    const raw=un64(f.bytes)
    const head=String.fromCharCode(...raw.slice(0,12))
    const mime=/^GIF8[79]a/.test(head)?'gif':head.startsWith('\x89PNG\r\n\x1a\n')?'png':head.startsWith('\xff\xd8\xff')?'jpeg':/^RIFF....WEBP/s.test(head)?'webp':''
    if(!mime)return file
    images.set(sig,URL.createObjectURL(new Blob([raw],{type:'image/'+mime})))
  }
  return `<img class="media" loading="lazy" src="${images.get(sig)}" alt="${esc(f.name)}">`+file
}
const preview=b=>esc((b.text||b.file?.name||'Attachment').slice(0,92))
function article(e){
  const m=person(e.from),b=e.body,id=e.sig,parent=view.byId.get(b.parent)
  const count=view.replies.get(id)?.length||0
  const quote=parent?`<button class="quote" data-do="thread" data-id="${parent.sig}">${icon('CornerUpLeft')} <b>${esc(person(parent.from).name)}</b> <span class="cut">${preview(parent.body)}</span></button>`:''
  const rs=[...(view.reactions.get(id)||[])].filter(([,s])=>s.size).map(([symbol,s])=>
    `<button class="reaction ${s.has(mesh.id)?'mine':''}" data-do="reaction" data-id="${id}" data-emoji="${symbol}" title="${esc([...s].map(key=>person(key).name).join(', '))}">${symbol} ${s.size}</button>`).join('')
  const buttons=mesh.removed?'':`<div class="tools">${ic('SmilePlus','React','react')+ic('Reply','Reply','reply')}</div>`
  const ticks=e.from===mesh.id?`<span class="ticks" data-delivery="${id}"></span>`:''
  return `<article class="message" data-id="${id}">${avatar(m)}
    <div class="body">${quote}<div class="author"><span class="cut">${esc(m.name)}</span><time title="${esc(new Date(e.t).toLocaleString())}">${dateTime(e.t)}</time>${ticks}</div>
    ${b.text?'<p>'+esc(b.text)+'</p>':''}${b.file?fileView(b.file,id):''}
    <div>${rs}${count&&!thread?`<button class="replycount" data-do="thread">${icon('MessagesSquare')} ${count} ${count===1?'reply':'replies'}</button>`:''}</div>
    </div>${buttons}</article>`
}
function atBottom(){
  const f=$('.flow')
  return f.scrollHeight-f.scrollTop-f.clientHeight<65
}
function render(force=false){
  clearTimeout(renderTimer)
  view=project(data.values())
  const flow=$('.flow'),bottom=force||atBottom()
  const q=$('#query').value.trim()
  let rows=search?view.search(q):view.messages
  if(thread){
    const keep=new Set([thread]),queue=[thread]
    for(const parent of queue)for(const e of view.replies.get(parent)||[]){
      if(!keep.has(e.sig)){keep.add(e.sig);queue.push(e.sig)}
    }
    rows=rows.filter(e=>keep.has(e.sig))
  }
  let day='',html=''
  $('#matches').textContent=q?rows.length+' results':''
  if(rows.length>limit)html='<button class="more" data-do="older">Show earlier messages</button>'
  const today=new Date().toDateString()
  for(const e of rows.slice(-limit)){
    const date=new Date(e.t)
    if(day!==date.toDateString()){
      day=date.toDateString()
      html+='<div class="day">'+(day===today?'Today':date.toLocaleDateString([],{month:'long',day:'numeric',year:'numeric'}))+'</div>'
    }
    html+=article(e)
  }
  if(!rows.length){
    html=q?'<div class="empty">No matching messages</div>':
      `<div class="empty"><span class="mark">${icon('Waves')}</span><h2>${esc(mesh.current.title)}</h2><p>${mesh.id===mesh.current.owner?'Send the first message or invite a friend.':'Your history starts when you join.'}</p></div>`
  }
  $('#messages').innerHTML=html
  if(bottom)flow.scrollTop=flow.scrollHeight
  else if(!q)$('#jump').hidden=false
  status()
}
function resize(){
  const e=$('#message')
  e.rows=Math.min(6,Math.max(1,e.value.split('\n').length,Math.ceil(e.value.length/90)))
}
function context(){
  $('#context').innerHTML=(reply?`<div class="bar">${icon('Reply')}<span class="cut">Replying to ${esc(person(reply.from).name)} · ${preview(reply.body)}</span>${ic('X','Cancel reply','cancelReply')}</div>`:'')+
    (file?`<div class="bar">${icon('Paperclip')}<span class="cut">${esc(file.name)} · ${size(file.size)}</span>${ic('X','Remove attachment','cancelFile')}</div>`:'')
  $('#message').focus()
}
function attach(f){
  if(!f)return
  if(f.size>MAX_FILE)return warn('Choose a file up to 2 MiB.')
  file=f;$('#file').value='';context()
}
function filter(mode,id){
  search=mode==='search';thread=mode==='thread'?id:null
  $('#filter').hidden=!search;$('#thread').hidden=!thread
  $('#query').value='';limit=100
  render(true)
  $(search?'#query':'#message').focus()
}
let sending=false
async function sendMessage(){
  const field=$('#message'),text=field.value.trim()
  if(sending||(!file&&!text))return
  const b={kind:'message',text}
  if(reply||thread)b.parent=reply?.sig||thread
  sending=true
  field.readOnly=true
  try{
    if(file)b.file={name:file.name,bytes:b64(await file.arrayBuffer())}
    await mesh.send(b)
    field.value='';file=null;reply=null;resize();context()
    if(search)filter()
    render(true);mesh.tick()
  }finally{field.readOnly=false;sending=false}
}
async function add(e,body){
  if(!find(mesh.chain[e.epoch],mesh.id))return
  try{
    const b=body||await open(keys,mesh.chain,e)
    if(!validBody(b))return
    data.set(e.sig,{sig:e.sig,t:e.t,from:e.from,body:b})
    if(!body){clearTimeout(renderTimer);renderTimer=setTimeout(()=>render(),60)}
  }catch{warn('A message failed verification and was skipped.')}
}

function health(){
  replace($('#health'),mesh.current.members.map(m=>{
    const r=mesh.relays.get(m.url)
    const note=r?.ok?size(r.used)+' of '+size(r.quota):r?.error||'Connecting'
    return `<div class="item"><div class="row spread"><strong class="cut">${esc(m.name)}</strong><span class="${r?.ok?'live':'danger'}">${r?.ok?'Online':'Offline'}</span></div><p class="hint">${esc(m.url)} · ${esc(note)}</p></div>`
  }).join(''))
}
const device=async m=>`<div class="item"><strong>${esc(m.name)}</strong><p class="hint">${esc(m.url)}</p><code>${await fingerprint(m)}</code></div>`
function pickEmoji(id){
  reactTo=id
  popup(id?'React':'Emoji',`<div class="emoji">${emoji.map(e=>`<button data-do="pick" data-emoji="${e}">${e}</button>`).join('')}</div>`)
}
async function react(id,symbol){
  const on=!view.reactions.get(id)?.get(symbol)?.has(mesh.id)
  await mesh.send({kind:'reaction',target:id,emoji:symbol,on})
  render();mesh.tick()
}
async function action(el){
  const id=el.closest('[data-id]')?.dataset.id, symbol=el.dataset.emoji
  const e=view?.byId.get(id)
  switch(el.dataset.do){
    case 'create':return enroll(false)
    case 'join':return enroll(true)
    case 'home':return home()
    case 'restore':return $('#restore').click()
    case 'retryJoin':clearTimeout(waitTimer);return resumeJoin()
    case 'cancelJoin':{
      waiting=false;clearTimeout(waitTimer)
      try{
        const result=await call(keys,keys.ticket.url,'withdraw',{token:keys.ticket.token})
        if(result.chain)return resumeJoin()
      }catch(error){
        if(error.status!==403 && !confirm('The owner is unreachable. Forget this device locally? Ask the owner to decline any pending request.'))return resumeJoin()
      }
      await db.clearWaiting();return location.reload()
    }
    case 'close':return modal.close()
    case 'voice':return voice.join()
    case 'mute':return voice.mute()
    case 'leave':return voice.leave()
    case 'network':
      popup('Device connections','<p class="muted">Each member keeps an encrypted copy. Open Cove at the same time to sync.</p><div id="health"></div>')
      return health()
    case 'invite':{
      const code=await invite(keys)
      popup('Invite a friend',`<p class="muted">Send this code privately. It accepts one request for 15 minutes. You’ll approve the device separately.</p>
        <label>Invite code<textarea readonly rows="4" id="code" spellcheck="false">${code}</textarea></label>
        <button class="primary wide" data-do="copy">${icon('Copy')} Copy invite</button>`)
      return
    }
    case 'copy':
      $('#code').select()
      try{await navigator.clipboard.writeText($('#code').value);el.textContent='Copied'}
      catch{warn('Use Ctrl+C to copy the selected code.')}
      return
    case 'review':{
      const m=member(mesh.pending[0])
      popup('Review request',`<p class="muted">Check this fingerprint with your friend before approving. Only approve someone you know.</p>
        ${await device(m)}<p class="hint">They can read new messages only. Their device also keeps a copy of encrypted history.</p>
        <div class="actions row spread" data-id="${m.id}"><button class="outline" data-do="reject">Decline</button><button class="primary" data-do="approve">Approve</button></div>`)
      return
    }
    case 'approve':{
      const m=mesh.pending.find(x=>x.id===id)
      check(m,'That invitation expired.')
      await mesh.change([...mesh.current.members,m])
      modal.close();status();return
    }
    case 'reject':
      await call(keys,node.url,'reject',{id})
      mesh.pending=mesh.pending.filter(m=>m.id!==id)
      modal.close();status();return
    case 'person':{
      const m=person(id)
      popup('Device details',`${await device(m)}<p class="hint">Compare this fingerprint over a separate trusted connection.</p>
        ${mesh.id===mesh.current.owner&&mesh.id!==id?`<button class="outline danger wide" data-do="remove" data-id="${id}">Remove member</button>`:''}`)
      return
    }
    case 'remove':
      return popup('Remove '+person(id).name+'?',`<p class="muted">Updated devices will exclude them from new messages. Old copies remain readable. They will need new keys to rejoin.</p>
        <button class="outline danger wide" data-do="confirm" data-id="${id}">Confirm removal</button>`)
    case 'confirm':
      await mesh.change(mesh.current.members.filter(m=>m.id!==id))
      modal.close();status();return
    case 'settings':
      return popup('Device settings',`${await device(keys.member)}
        <p class="muted">${vault.automatic?'This computer opens Cove automatically. Anyone using this login can read your conversation.':'Cove asks for a passphrase on this computer.'}</p>
        <button class="outline wide" data-do="backup">${icon('Download')} Export backup</button>
        ${vault.automatic?'':'<button class="outline wide" data-do="lock">Lock Cove</button>'}
        <button class="outline wide" data-do="quit">Quit Cove</button><p class="hint">Cove 0.2 · <a href="/notices.txt" target="_blank" rel="noopener">Third-party notices</a></p>`)
    case 'backup':
      return popup('Export backup',`<p class="muted">Protect your identity and history with a separate passphrase. Store the backup safely. Use it on one computer at a time.</p>
        <form id="export">${passField(true)}<label>Repeat passphrase<input required type="password" name="again" autocomplete="new-password"></label>
        <button class="primary wide" type="submit">Save encrypted backup</button></form>`)
    case 'quit':return quit()
    case 'lock':
      mesh.stopped=true;voice.leave();return location.reload()
    case 'file':return $('#file').click()
    case 'send':return sendMessage()
    case 'download':return download(new Blob([un64(e.body.file.bytes)],{type:'application/octet-stream'}),e.body.file.name)
    case 'cancelFile':file=null;return context()
    case 'cancelReply':reply=null;return context()
    case 'reply':reply=e;return context()
    case 'emoji':return pickEmoji()
    case 'react':return pickEmoji(id)
    case 'reaction':return react(id,symbol)
    case 'pick':{
      modal.close()
      if(reactTo)return react(reactTo,symbol)
      const field=$('#message')
      field.setRangeText(symbol,field.selectionStart,field.selectionEnd,'end')
      field.focus();return
    }
    case 'older':{
      const flow=$('.flow'),prior=flow.scrollHeight
      limit+=100;render();flow.scrollTop+=flow.scrollHeight-prior;return
    }
    case 'bottom':$('.flow').scrollTop=$('.flow').scrollHeight;return
    case 'thread':return filter('thread',id)
    case 'search':return filter('search')
    case 'clear':return filter()
  }
}
document.addEventListener('click',async e=>{
  const el=e.target.closest('button[data-do]')
  if(!el || el.disabled)return
  el.disabled=true
  try{await action(el)}catch(e){warn(e)}finally{el.disabled=false}
})
document.addEventListener('keydown',e=>{
  if(!mesh||modal.open)return
  if((e.ctrlKey||e.metaKey)&&e.key==='k'){e.preventDefault();filter('search')}
  if(e.target.id==='message'&&e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();sendMessage().catch(warn)}
  if(e.key==='Escape'){
    if(search||thread)filter()
    else{reply=null;file=null;context()}
  }
})
async function launch(chain){
  check(chain.length && chain.some(r=>JSON.stringify(find(r,keys.member.id))===JSON.stringify(keys.member)),'Unrecognized identity.')
  const events=await db.all()
  mesh=new Mesh(keys,chain,events,{save:db.save,commit:db.commit,add,status,
    changed:()=>{
      if(mesh.voice)voice.leave()
      status()
    }})
  voice=new Voice(mesh,renderVoice,warn)
  shell()
  for(const e of events)await add(e)
  render(true)
  const tick=()=>{
    if(mesh.stopped||mesh.removed)return
    mesh.tick().catch(warn)
    loop=setTimeout(tick,mesh.voice?650:1850)
  }
  tick()
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)mesh.tick()})
  window.addEventListener('online',()=>mesh.tick())
  window.addEventListener('pagehide',()=>{
    clearTimeout(loop)
    if(mesh.voice)voice.leave()
    mesh.stopped=true
  })
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
}
let ping
async function boot(){
  check(window.isSecureContext && crypto.subtle && typeof AudioContext!=='undefined','Use a current desktop browser.')
  try{
    await crypto.subtle.generateKey('Ed25519',false,['sign','verify'])
    await crypto.subtle.generateKey('X25519',false,['deriveBits'])
  }catch{throw Error('Update your browser to use Ed25519 and X25519.')}
  node=await db.info()
  ping=setInterval(()=>db.api('ping').catch(()=>{
    clearInterval(ping)
    if(mesh){mesh.stopped=true;voice.leave()}
    modal.close()
    gate('Connection closed','Reopen the Cove application on this computer.')
  }),25000)
  vault=node.vault
  if(vault?.automatic)return resume(node.pass)
  home()
}
await boot().catch(e=>gate('Couldn’t open Cove',e.message,'<p class="hint">Reopen the application in a current desktop browser.</p>'))
