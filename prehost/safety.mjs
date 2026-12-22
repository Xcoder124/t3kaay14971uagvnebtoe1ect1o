import assert from 'node:assert/strict';
export function localOnly(values){
 const allowed={
  FIRESTORE_EMULATOR_HOST:'127.0.0.1:18222',FIREBASE_DATABASE_EMULATOR_HOST:'127.0.0.1:19222',
  FIREBASE_PROJECT_ID:'demo-eboto-integration',GOOGLE_CLOUD_PROJECT:'demo-eboto-integration',GCLOUD_PROJECT:'demo-eboto-integration',
  PADDLE_ENVIRONMENT:'sandbox',BILLING_LIVE_ENABLED:'false',BILLING_ENFORCEMENT_MODE:'audit',
  BILLING_COLLECTION_PREFIX:'billing_sandbox'
 };
 for(const [k,v] of Object.entries(values)){
  if(Object.hasOwn(allowed,k)){
   if(v!==allowed[k])throw Error('Refusing nonlocal setting '+k);
  }else if(/^(?:BILLING_|PADDLE_|ENTITLEMENT_SIGNING|FIREBASE_(?:PRIVATE|API|CLIENT|DATABASE_URL|TOKEN)|GOOGLE_APPLICATION_CREDENTIALS|CLOUDFLARE_API|FIRESTORE_HOST)/i.test(k)){
   throw Error('Remove inherited credentials or endpoints before local tests');
  }
 }
}
export function selfTest(){
 for(const config of [{PADDLE_ENVIRONMENT:'production'},{BILLING_LIVE_ENABLED:'true'},{PADDLE_LIVE_API_KEY:'forbidden'},{FIREBASE_PROJECT_ID:'real'},{FIRESTORE_EMULATOR_HOST:'remote:443'},{FIREBASE_DATABASE_URL:'https://example.invalid'},{BILLING_ENFORCEMENT_MODE:'enforce'}])assert.throws(()=>localOnly(config));
}
