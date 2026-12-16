// Browser contract test. All requests are intercepted locally.
const {chromium}=require('playwright')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
async function main(){
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined})
 try{
  for(const proxy of [true,false]){
   const page=await browser.newPage({viewport:{width:390,height:810}})
   const base=proxy?'/api/eboto':''
   const server='https://test.invalid'
   const ui=fs.readFileSync(path.join(__dirname,'../../frontend/public/live-cb003.js'),'utf8')
   let requests=0
   await page.route('**/*',async route=>{
     const req=route.request(),url=new URL(req.url())
     if(url.origin!==server)return route.abort()
     if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<main id="admin-panel"><section id="voters"></section></main><script>const API_URL=location.origin+"'+base+'"</script><script src="live-cb003.js"></script>'})
     if(url.pathname==='/live-cb003.js')return route.fulfill({contentType:'text/javascript',body:ui})
     if(url.pathname===base+'/admin/verify')return route.fulfill({json:{csrfToken:'private-value'}})
     if(url.pathname===base+'/admin/cost/cb003/preview')return route.fulfill({json:{electionId:'abcdefghij',version:7,base:51,revision:8}})
     if(req.headers()['x-csrf-token']!=='private-value')return route.abort()
     if(url.pathname===base+'/admin/cost/cb003/batch'){
       requests++
       if(!proxy)return route.abort()
       const {n,size}=req.postDataJSON()
       return route.fulfill({json:{n,added:size,updated:0,total:51+n*size}})
     }
     if(url.pathname===base+'/admin/cost/cb003/receipt')return route.fulfill({json:{n:1,added:2,updated:0}})
     return route.abort()
   })
   page.setDefaultTimeout(4000)
   await page.goto(server)
   await page.locator('summary').click()
   await page.locator('#preview').click()
   await page.getByText(/51 on roster/).waitFor()
   await page.locator('#batches').fill('2')
   await page.locator('#size').fill('2')
   assert(await page.locator('#start').isDisabled())
   await page.locator('#phrase').fill('ADD 4')
   page.once('dialog',d=>d.accept())
   await page.locator('#start').click()
   if(proxy){
     await page.getByText(/4 added. Final roster 55/).waitFor()
     assert.equal(requests,2)
   }else{
     await page.getByText(/Stopped/).waitFor()
     await page.reload()
     await page.locator('summary').click()
     await page.locator('#receipt').click()
     await page.getByText(/Batch committed/).waitFor()
     assert.equal(requests,1)
   }
   const downloaded=page.waitForEvent('download')
   await page.locator('#export').click()
   const text=fs.readFileSync(await (await downloaded).path(),'utf8')
   assert(!text.includes('private-value'))
   const result=JSON.parse(text)
   assert.equal(result.registered,proxy?4:null)
   assert.equal(result.qualified,false)
   console.log(proxy?'Proxy registration and export passed':'Interrupted direct request and receipt recovery passed')
   await page.close()
  }
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
