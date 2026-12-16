// Build an overlay without modifying the source admin pages.
import {readFileSync,writeFileSync,mkdirSync,copyFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
const [input,output]=process.argv.slice(2)
if(!input||!output)throw Error('Usage: node tools/live-cb003/install.mjs PUBLIC_DIR NEW_OVERLAY_DIR')
const pages=['admin.html','admin1.html'].filter(name=>existsSync(join(input,name)))
if(!pages.length)throw Error('Missing admin page')
const rendered=pages.map(name=>{
  const html=readFileSync(join(input,name),'utf8')
  if(!html.includes('id="voters"')||!html.includes('id="admin-panel"')||!html.includes('const API_URL =')||!html.includes('</body>')||html.includes('live-cb003.js'))throw Error('Unexpected or already modified admin page')
  const i=html.lastIndexOf('</body>')
  return [name,html.slice(0,i)+'<script src="./live-cb003.js"></script>\n'+html.slice(i)]
})
mkdirSync(output,{mode:0o700})
copyFileSync(new URL('../../frontend/public/live-cb003.js',import.meta.url),join(output,'live-cb003.js'))
for(const [name,html] of rendered)writeFileSync(join(output,name),html,{flag:'wx'})
