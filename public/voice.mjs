import {random,check} from './protocol.mjs'
import {authorize} from './store.mjs'

// Audio travels as QUIC datagrams over the same authenticated device links.
// No media is committed to storage. Space queued samples by the frame duration
// and reset on long gaps so a slow connection cannot build unbounded latency.
export class Voice{
  constructor(mesh,render,warn){
    this.mesh=mesh;this.render=render;this.warn=warn
    this.playing=new Map()
  }
  get connected(){
    return [...this.playing.values()].filter(p=>performance.now()-p.last<3000).length
  }
  async join(){
    if(this.mesh.voice||this.busy)return
    this.busy=true
    const current=this.mesh.current
    try{
      check(navigator.mediaDevices?.getUserMedia,'Microphone access is unavailable.')
      const ctx=this.ctx=new AudioContext({latencyHint:'interactive'})
      await ctx.resume()
      this.stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false})
      await ctx.audioWorklet.addModule('/audio.js')
      const mic=this.mic=new AudioWorkletNode(ctx,'cove-mic')
      const ws=this.ws=new WebSocket('ws://'+location.host+'/audio')
      ws.binaryType='arraybuffer'
      await new Promise((res,rej)=>{
        const timer=setTimeout(()=>rej(Error('The voice connection timed out.')),6000)
        ws.onopen=()=>authorize(ws)
        ws.onmessage=e=>{
          clearTimeout(timer)
          if(e.data==='ready')res()
          else rej(Error('Invalid audio session.'))
        }
        ws.onclose=ws.onerror=()=>{clearTimeout(timer);rej(Error('Voice is unavailable. Check for another open call.'))}
      })
      check(current===this.mesh.current&&!this.mesh.stopped,'Group membership changed. Rejoin voice.')
      ws.onmessage=e=>this.receive(e.data)
      ws.onclose=ws.onerror=()=>{if(this.ws===ws){this.leave();this.warn('Voice disconnected. Rejoin to continue.')}}
      this.muted=false
      mic.port.onmessage=({data})=>{
        if(!this.muted&&ws.readyState===1&&ws.bufferedAmount<6*640)ws.send(data)
      }
      const source=ctx.createMediaStreamSource(this.stream)
      source.connect(mic)
      // The worklet leaves its output buffer silent.
      mic.connect(ctx.destination)
      this.stream.getAudioTracks()[0].onended=()=>this.leave()
      this.mesh.voice=random()
      this.render()
      this.mesh.tick()
    }catch(e){
      this.leave()
      if(e.name==='NotAllowedError')throw Error('Allow microphone access in your browser, then join again.')
      throw e
    }finally{this.busy=false}
  }
  receive(buf){
    if(!this.mesh.voice || !(buf instanceof ArrayBuffer)||buf.byteLength!==672)return
    const ctx=this.ctx
    const sender=Array.from(new Uint8Array(buf,0,32),b=>b.toString(16).padStart(2,'0')).join('')
    const p=this.playing.get(sender)||{next:0}
    if(p.next<ctx.currentTime || p.next>ctx.currentTime+0.25)p.next=ctx.currentTime+0.065
    const audio=ctx.createBuffer(1,320,16000)
    const samples=new Int16Array(buf,32)
    const floats=audio.getChannelData(0)
    for(let i=0;i<320;i++)floats[i]=samples[i]/32768
    const output=ctx.createBufferSource()
    output.buffer=audio
    output.connect(ctx.destination)
    output.start(p.next)
    p.next+=0.02;p.last=performance.now()
    this.playing.set(sender,p)
  }
  mute(){
    this.muted=!this.muted
    for(const track of this.stream.getTracks())track.enabled=!this.muted
    this.render()
  }
  leave(){
    this.mesh.voice=''
    for(const track of this.stream?.getTracks()||[])track.stop()
    this.stream=null
    this.mic?.disconnect();this.mic=null
    this.ws?.close();this.ws=null
    this.ctx?.close().catch(()=>{});this.ctx=null
    this.playing.clear()
    this.render()
    this.mesh.tick().catch(()=>{})
  }
}
