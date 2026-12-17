// The launcher rotates this capability on every start. Strip it from history
// before doing anything else. No credentials or keys in cookies or query strings.
const token=location.hash.slice(1)||sessionStorage.getItem('cove')
history.replaceState(null,'',location.pathname)
if(token)sessionStorage.setItem('cove',token)
export function authorize(socket){socket.send(token)}
export async function api(action,data={},timeout=30000){
  if(!token)throw Error('Open Cove from the application on this computer.')
  const r=await fetch('/api/'+action,{method:'POST',headers:{'X-Cove':token,'Content-Type':'application/json'},
    cache:'no-store',credentials:'omit',redirect:'error',body:JSON.stringify(data),signal:AbortSignal.timeout(timeout)})
  if(r.status===401)throw Error('This session has ended. Reopen Cove.')
  if(r.status===413)throw Error('This backup is too large for this preview.')
  const obj=await r.json()
  if(!r.ok)throw Object.assign(Error(String(obj.error||'Request failed').slice(0,220)),{status:r.status})
  return obj
}
let address
export async function info(){
  const profile=await api('info')
  address=profile.url
  return profile
}
export const initialize=(vault,chain,transport,events)=>api('init',{vault,chain,transport,events},180000)
export const commit=chain=>api('commit',{chain})
export const save=event=>api('rpc',{url:address,action:'put',data:{event}})
export const clearWaiting=()=>api('cancel')
export async function all(){
  const out=[]
  let after=0
  for(;;){
    const page=await api('archive',{after})
    if(!page.events.length)return out
    out.push(...page.events)
    after=page.after
  }
}
