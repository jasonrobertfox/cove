// Optional. Distributed builds include these artifacts so running Cove never needs npm.
import {build} from 'esbuild'
import {icons} from 'lucide'
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'

const modules=resolve(dirname(fileURLToPath(import.meta.url)), '../node_modules')
await build({
  stdin:{contents:"export {CipherSuite, Aes256Gcm, DhkemX25519HkdfSha256, HkdfSha256} from '@hpke/core'",resolveDir:dirname(modules)},
  bundle:true, platform:'browser', format:'esm', target:'es2022', minify:true,
  outfile:'public/hpke.mjs',external:['node:crypto','crypto']
})
const names='Waves LockKeyhole UserPlus Server ChevronRight Settings Search Headphones Paperclip Smile Send FileText Download CornerUpLeft SmilePlus Reply X Copy Check ShieldCheck Radio Mic MicOff PhoneOff LogOut ArrowRight ArrowLeft Trash2 KeyRound UserRoundCheck Clock AlertCircle TriangleAlert Paperclip FileUp RefreshCw RefreshCcw CheckCheck Upload CloudOff CircleHelp SquareArrowOutUpRight ImagePlus ShieldOff ListFilter ChevronDown MessageSquare MessagesSquare Archive HardDrive WifiOff Clipboard Users Lock LockOpen ArrowDown'.split(' ')
const map={}
for(const name of names){
  if(!icons[name])throw Error(name)
  map[name]=icons[name].map(([tag,a])=>'<'+tag+' '+Object.entries(a).map(([k,v])=>k+'="'+v+'"').join(' ')+'/>').join('')
}
writeFileSync('public/icons.mjs','// Selected Lucide icons. See THIRD-PARTY.txt.\nconst paths='+JSON.stringify(map)+'\nexport const icon = name => \'<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">\'+paths[name]+\'</svg>\'\n')
writeFileSync('THIRD-PARTY.txt',['lucide','@hpke/core','@hpke/common'].map(m=>m+'\n'+readFileSync(resolve(modules,m,'LICENSE'),'utf8')).join('\n\n'))
