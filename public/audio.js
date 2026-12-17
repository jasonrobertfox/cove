// Capture at the context's native rate. Average source samples into 20 ms
// mono frames, including on hardware that ignores the requested sample rate.
class Capture extends AudioWorkletProcessor {
  constructor(){
    super()
    this.frame=new Int16Array(320)
    this.i=this.sum=this.count=this.phase=0
  }
  process(inputs){
    const input=inputs[0]?.[0]
    if(!input)return true
    for(const value of input){
      this.sum+=value
      this.count++
      this.phase+=16000
      if(this.phase<sampleRate)continue
      this.phase-=sampleRate
      this.frame[this.i++]=Math.round(32767*Math.max(-1,Math.min(1,this.sum/this.count)))
      this.sum=this.count=0
      if(this.i===this.frame.length){
        this.port.postMessage(this.frame.buffer,[this.frame.buffer])
        this.frame=new Int16Array(320)
        this.i=0
      }
    }
    return true
  }
}
registerProcessor('cove-mic',Capture)
