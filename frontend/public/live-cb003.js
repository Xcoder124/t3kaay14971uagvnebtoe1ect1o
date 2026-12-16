/* Loaded by the test admin page after its API_URL definition. */
(()=>{
  const host=document.querySelector('#admin-panel #voters')
  if(!host||document.getElementById('cb003')||typeof API_URL!=='string')return
  const base=API_URL.replace(/\/$/,'')
  const box=document.createElement('div')
  box.id='cb003'
  host.prepend(box)
  const root=box.attachShadow({mode:'open'})
  root.innerHTML=`<style>
    :host{display:block;font:14px/1.5 system-ui;color:#182e44;margin:10px 0 18px}
    details{background:#f5f9fd;border:1px solid #bfcede;border-radius:12px;padding:15px}
    summary{font-weight:700;cursor:pointer}small{color:#526579}
    form,footer{display:flex;gap:12px;flex-wrap:wrap;align-items:end;margin:12px 0}
    input,button{font:inherit;border:1px solid #91a7bd;background:white;color:#163352;border-radius:7px;padding:8px}
    input{display:block;max-width:150px}input[type=number]{width:68px}
    button{font-weight:600;cursor:pointer}button:disabled{opacity:.52;cursor:default}
    button[type=submit]{background:#104f86;color:white}progress{width:100%;accent-color:#186951}
    output{display:block;font-weight:600;overflow-wrap:anywhere}
  </style>
  <details><summary>Live CB-003 · Registration benchmark</summary>
  <p>Test election only. Each batch creates persistent synthetic grade 11 voters in COSTTEST. Existing records stay in place. There is no automatic cleanup.</p>
  <button id="preview">Check test election</button>
  <p id="scope"></p>
  <form><label>Batches<input id="batches" type="number" min="1" max="10" value="1" required></label>
  <label>Per batch<input id="size" type="number" min="1" max="50" value="1" required></label>
  <label id="confirm">Type confirmation<input id="phrase" autocomplete="off" required></label>
  <button id="start" type="submit" disabled>Register test voters</button></form>
  <progress value="0" max="1"></progress><output role="status">Check the election before running.</output>
  <footer><button id="stop" disabled>Stop after batch</button>
  <button id="receipt" disabled>Check last receipt</button>
  <button id="export" disabled>Save evidence</button></footer>
  <small>Maximum 250 new voters. Keep this tab open. Counts are provisional until matched with provider data.</small></details>`
  const el=s=>root.querySelector(s)
  const key='eboto.cb003.v1.'+base
  let preview=null,busy=false,stop=false,csrf,report
  try{report=JSON.parse(localStorage.getItem(key))}catch{}
  const status=t=>el('output').textContent=t
  const save=()=>localStorage.setItem(key,JSON.stringify(report))
  function update(){
    const size=el('#size').valueAsNumber,batches=el('#batches').valueAsNumber
    const phrase='ADD '+size*batches
    el('#confirm').firstChild.nodeValue='Type '+phrase
    el('#start').disabled=busy||!preview||!el('form').checkValidity()||size*batches>250||el('#phrase').value!==phrase
    el('#preview').disabled=busy
    el('#stop').disabled=!busy||!report?.pending
    el('#receipt').disabled=busy||!report?.pending
    el('#export').disabled=!report
    for(const i of root.querySelectorAll('input'))i.disabled=busy
  }
  async function request(path,body){
    const r=await fetch(base+path,{credentials:'include',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(30000),
      ...(body?{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)}:{})})
    const data=await r.json()
    if(!r.ok)throw Error(/^[A-Z_]+$/.test(data.code)?data.code:'REQUEST_FAILED')
    return data
  }
  async function login(){
    csrf=(await request('/admin/verify')).csrfToken
    if(!csrf)throw Error('LOGIN_REQUIRED')
  }
  el('#preview').onclick=async()=>{
    busy=true;preview=null;update();el('#scope').textContent=''
    try{
      await login()
      const s=await request('/admin/cost/cb003/preview')
      if(!s.electionId||!Number.isSafeInteger(s.base))throw Error('INVALID_SCOPE')
      el('#scope').textContent='Election '+s.electionId+' · '+s.base+' on roster · revision '+s.revision
      preview=s
      status('Test election ready. Confirm the number to add.')
    }catch(e){status('Check failed. '+e.message)}
    finally{busy=false;update()}
  }
  el('form').oninput=update
  el('#stop').onclick=()=>{stop=true;status('Stopping after the current batch.')}
  el('form').onsubmit=async e=>{
    e.preventDefault()
    update()
    if(el('#start').disabled)return
    if(report?.pending){status('Review the unresolved batch before starting another run.');return}
    const plan={...preview,size:el('#size').valueAsNumber,batches:el('#batches').valueAsNumber,run:crypto.randomUUID().replaceAll('-','')}
    if(!confirm('Create '+plan.size*plan.batches+' persistent test voters for '+plan.electionId+'?'))return
    busy=true;stop=false;preview=null;el('#phrase').value=''
    report={benchmark:'CB-003',plan,started:new Date().toISOString(),events:[],qualified:false,providerMatched:false,registered:null,status:'running'}
    const bar=el('progress');bar.max=plan.batches;bar.value=0
    try{
      for(let n=1;n<=plan.batches&&!stop;n++){
        report.pending=n
        save();update();status('Registering batch '+n+' of '+plan.batches+'…')
        const result=await request('/admin/cost/cb003/batch',{...plan,n})
        if(result.n!==n||result.added!==plan.size||result.updated!==0||result.total!==plan.base+plan.size*n)throw Error('COUNT_MISMATCH')
        report.events.push(result);report.pending=null;bar.value=n;save()
      }
      if(report.events.length===plan.batches){
        report.registered=plan.size*plan.batches
        report.status='counts-checked'
        status(report.registered+' added. Final roster '+(plan.base+report.registered)+'. Save your evidence.')
      }else{report.status='stopped';status('Stopped. Save the partial evidence before another run.')}
    }catch(e){report.status='unconfirmed';status('Stopped. '+e.message+'. Check the receipt before any retry.')}
    finally{
      busy=false;report.end=new Date().toISOString()
      try{save();localStorage.setItem(key+'.'+plan.run,JSON.stringify(report))}catch{status('Local save failed. Export now.')}
      update()
    }
  }
  el('#receipt').onclick=async()=>{
    busy=true;update()
    try{
      await login()
      report.recovered=await request('/admin/cost/cb003/receipt',{...report.plan,n:report.pending})
      report.pending=null;report.status='receipt-recovered';save()
      status('Batch committed. Check roster and save evidence. Do not repeat this batch.')
    }catch{status('Receipt unconfirmed. Review the audit before proceeding.')}
    finally{busy=false;update()}
  }
  el('#export').onclick=()=>{
    const link=document.createElement('a')
    link.href=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}))
    link.download='CB-003-'+report.plan.run+'.json';link.click()
    setTimeout(()=>URL.revokeObjectURL(link.href),5000)
  }
  if(report?.pending)status('A previous batch is unresolved. Check last receipt.')
  update()
})()
