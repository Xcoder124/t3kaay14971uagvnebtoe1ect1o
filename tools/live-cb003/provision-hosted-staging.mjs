const {CF_ACCOUNT_ID: account, CF_API_TOKEN: secret, CF_WORKER_NAME: existing} = process.env
const token = secret?.trim().replace(/^Bearer +/i, '')
if (!/^[a-f0-9]{32}$/.test(account) || !token || existing !== 't3kaay14971uagvnebtoe1ect1o') {
  throw Error('Expected Cloudflare test account settings are missing')
}
const base = 'https://api.cloudflare.com/client/v4/accounts/' + account
const worker = '/workers/scripts/e-boto-cost001-staging-api'
const pages = '/pages/projects'
const project = 'e-boto-cost001-staging'
async function request(path, {method = 'GET', body, optional = false, form = false} = {}) {
  const headers = {Authorization: 'Bearer ' + token}
  if (!form && body) headers['Content-Type'] = 'application/json'
  const response = await fetch(base + path, {method, headers, redirect: 'error', body: form ? body : body && JSON.stringify(body), signal: AbortSignal.timeout(30000)})
  const result = await response.json().catch(() => null)
  if (optional && response.status === 404) return null
  if (!response.ok || result?.success !== true) {
    throw Error(method + ' ' + path + ' HTTP ' + response.status + ' codes ' + (result?.errors ?? []).map(row => String(row.code).replace(/[^a-z0-9_]/gi, '')).join(','))
  }
  return result.result
}
const settings = await request('/workers/scripts/' + existing + '/settings')
if (!settings?.bindings?.some(b => b.name === 'FIREBASE_PROJECT_ID' && b.text === 'e-boto-tcihs-630f1')) {
  throw Error('Existing Worker does not identify the expected test Firebase project')
}
const [foundWorker, foundPages] = await Promise.all([
  request(worker + '/settings', {optional: true}),
  request(pages + '/' + project, {optional: true})
])
async function provisionWorker() {
if (!foundWorker) {
  const payload = new FormData()
  payload.append('metadata', JSON.stringify({main_module:'stage.mjs', compatibility_date:'2025-01-01', bindings:[{type:'plain_text', name:'STAGING_PURPOSE', text:'COST-001'}]}))
  payload.append('stage.mjs', new Blob([
    'export default {fetch(){return Response.json({status:"staging-not-configured"},{status:503})}}'
  ], {type:'application/javascript+module'}), 'stage.mjs')
  await request(worker, {method: 'PUT', body: payload, form: true})
} else if (!foundWorker.bindings?.some(b => b.name === 'STAGING_PURPOSE' && b.text === 'COST-001')) {
  throw Error('Worker name is already in use')
}
const workerSettings = await request(worker + '/settings')
if (!workerSettings.bindings?.some(b => b.name === 'STAGING_PURPOSE' && b.text === 'COST-001')) {
  throw Error('Provisioned Worker could not be verified')
}
}
async function provisionPages() {
  const pageProject = foundPages ?? await request(pages, {method: 'POST', body: {name: project, production_branch: 'development/cost-01-benchmark-runner'}})
  if (pageProject.name !== project) throw Error('Provisioned Pages project could not be verified')
}
const outcomes = await Promise.allSettled([provisionWorker(), provisionPages()])
for (const [index, outcome] of outcomes.entries()) {
  const label = index === 0 ? 'Worker' : 'Pages'
  console.log(outcome.status === 'fulfilled' ? label + ' verified' : label + ' failed: ' + outcome.reason.message)
}
if (outcomes.some(outcome => outcome.status === 'rejected')) process.exitCode = 1
