// PAY-003 / PAY-004: independently calculated, versioned regional guide pricing.
// Preserves MATH-01..MATH-06 (IMF PPPEX + FX-normalized PLI, sqrt moderation, [1,3] bounds, retailRound).
import { DEFAULT_FALLBACK_PAYMENT_CURRENCY, isPaddleSupportedCurrency } from './payment-currency.js';

export const PRICING_VERSION = 'pay003-guide-v2';
const PPP_CACHE_TTL_MS = 30 * 86400000;      // 30 days (matches pr.html — IMF PPPEX is annual)
const PPP_STALE_MAX_AGE_MS = 180 * 86400000; // 180 days stale grace (matches pr.html)
const FX_CACHE_TTL_MS = 86400000;            // 24 hours
const FX_STALE_MAX_AGE_MS = 7 * 86400000;    // 7 days

const markets = {"AC": "SHP", "AD": "EUR", "AE": "AED", "AF": "AFN", "AG": "XCD", "AI": "XCD", "AL": "ALL", "AM": "AMD", "AO": "AOA", "AR": "ARS", "AS": "USD", "AT": "EUR", "AU": "AUD", "AW": "AWG", "AX": "EUR", "AZ": "AZN", "BA": "BAM", "BB": "BBD", "BD": "BDT", "BE": "EUR", "BF": "XOF", "BG": "BGN", "BH": "BHD", "BI": "BIF", "BJ": "XOF", "BL": "EUR", "BM": "BMD", "BN": "BND", "BO": "BOB", "BQ": "USD", "BR": "BRL", "BS": "BSD", "BT": "INR", "BV": "NOK", "BW": "BWP", "BY": "BYN", "BZ": "BZD", "CA": "CAD", "CC": "AUD", "CD": "CDF", "CF": "XAF", "CG": "XAF", "CH": "CHF", "CI": "XOF", "CK": "NZD", "CL": "CLP", "CM": "XAF", "CN": "CNY", "CO": "COP", "CR": "CRC", "CU": "CUP", "CV": "CVE", "CW": "XCG", "CX": "AUD", "CY": "EUR", "CZ": "CZK", "DE": "EUR", "DG": "USD", "DJ": "DJF", "DK": "DKK", "DM": "XCD", "DO": "DOP", "DZ": "DZD", "EA": "EUR", "EC": "USD", "EE": "EUR", "EG": "EGP", "EH": "MAD", "ER": "ERN", "ES": "EUR", "ET": "ETB", "EU": "EUR", "FI": "EUR", "FJ": "FJD", "FK": "FKP", "FM": "USD", "FO": "DKK", "FR": "EUR", "GA": "XAF", "GB": "GBP", "GD": "XCD", "GE": "GEL", "GF": "EUR", "GG": "GBP", "GH": "GHS", "GI": "GIP", "GL": "DKK", "GM": "GMD", "GN": "GNF", "GP": "EUR", "GQ": "XAF", "GR": "EUR", "GS": "GBP", "GT": "GTQ", "GU": "USD", "GW": "XOF", "GY": "GYD", "HK": "HKD", "HM": "AUD", "HN": "HNL", "HR": "EUR", "HT": "HTG", "HU": "HUF", "IC": "EUR", "ID": "IDR", "IE": "EUR", "IL": "ILS", "IM": "GBP", "IN": "INR", "IO": "USD", "IQ": "IQD", "IR": "IRR", "IS": "ISK", "IT": "EUR", "JE": "GBP", "JM": "JMD", "JO": "JOD", "JP": "JPY", "KE": "KES", "KG": "KGS", "KH": "KHR", "KI": "AUD", "KM": "KMF", "KN": "XCD", "KP": "KPW", "KR": "KRW", "KW": "KWD", "KY": "KYD", "KZ": "KZT", "LA": "LAK", "LB": "LBP", "LC": "XCD", "LI": "CHF", "LK": "LKR", "LR": "LRD", "LS": "ZAR", "LT": "EUR", "LU": "EUR", "LV": "EUR", "LY": "LYD", "MA": "MAD", "MC": "EUR", "MD": "MDL", "ME": "EUR", "MF": "EUR", "MG": "MGA", "MH": "USD", "MK": "MKD", "ML": "XOF", "MM": "MMK", "MN": "MNT", "MO": "MOP", "MP": "USD", "MQ": "EUR", "MR": "MRU", "MS": "XCD", "MT": "EUR", "MU": "MUR", "MV": "MVR", "MW": "MWK", "MX": "MXN", "MY": "MYR", "MZ": "MZN", "NA": "ZAR", "NC": "XPF", "NE": "XOF", "NF": "AUD", "NG": "NGN", "NI": "NIO", "NL": "EUR", "NO": "NOK", "NP": "NPR", "NR": "AUD", "NU": "NZD", "NZ": "NZD", "OM": "OMR", "PA": "PAB", "PE": "PEN", "PF": "XPF", "PG": "PGK", "PH": "PHP", "PK": "PKR", "PL": "PLN", "PM": "EUR", "PN": "NZD", "PR": "USD", "PS": "ILS", "PT": "EUR", "PW": "USD", "PY": "PYG", "QA": "QAR", "RE": "EUR", "RO": "RON", "RS": "RSD", "RU": "RUB", "RW": "RWF", "SA": "SAR", "SB": "SBD", "SC": "SCR", "SD": "SDG", "SE": "SEK", "SG": "SGD", "SH": "SHP", "SI": "EUR", "SJ": "NOK", "SK": "EUR", "SL": "SLE", "SM": "EUR", "SN": "XOF", "SO": "SOS", "SR": "SRD", "SS": "SSP", "ST": "STN", "SV": "USD", "SX": "XCG", "SY": "SYP", "SZ": "SZL", "TA": "GBP", "TC": "USD", "TD": "XAF", "TF": "EUR", "TG": "XOF", "TH": "THB", "TJ": "TJS", "TK": "NZD", "TL": "USD", "TM": "TMT", "TN": "TND", "TO": "TOP", "TR": "TRY", "TT": "TTD", "TV": "AUD", "TW": "TWD", "TZ": "TZS", "UA": "UAH", "UG": "UGX", "UM": "USD", "US": "USD", "UY": "UYU", "UZ": "UZS", "VA": "EUR", "VC": "XCD", "VE": "VES", "VG": "USD", "VI": "USD", "VN": "VND", "VU": "VUV", "WF": "XPF", "WS": "WST", "XK": "EUR", "YE": "YER", "YT": "EUR", "ZA": "ZAR", "ZM": "ZMW", "ZW": "USD"};
const iso3 = {"AW":"ABW","AF":"AFG","AO":"AGO","AI":"AIA","AX":"ALA","AL":"ALB","AD":"AND","AE":"ARE","AR":"ARG","AM":"ARM","AS":"ASM","AQ":"ATA","TF":"ATF","AG":"ATG","AU":"AUS","AT":"AUT","AZ":"AZE","BI":"BDI","BE":"BEL","BJ":"BEN","BQ":"BES","BF":"BFA","BD":"BGD","BG":"BGR","BH":"BHR","BS":"BHS","BA":"BIH","BL":"BLM","BY":"BLR","BZ":"BLZ","BM":"BMU","BO":"BOL","BR":"BRA","BB":"BRB","BN":"BRN","BT":"BTN","BV":"BVT","BW":"BWA","CF":"CAF","CA":"CAN","CC":"CCK","CH":"CHE","CL":"CHL","CN":"CHN","CI":"CIV","CM":"CMR","CD":"COD","CG":"COG","CK":"COK","CO":"COL","KM":"COM","CV":"CPV","CR":"CRI","CU":"CUB","CW":"CUW","CX":"CXR","KY":"CYM","CY":"CYP","CZ":"CZE","DE":"DEU","DJ":"DJI","DM":"DMA","DK":"DNK","DO":"DOM","DZ":"DZA","EC":"ECU","EG":"EGY","ER":"ERI","EH":"ESH","ES":"ESP","EE":"EST","ET":"ETH","FI":"FIN","FJ":"FJI","FK":"FLK","FR":"FRA","FO":"FRO","FM":"FSM","GA":"GAB","GB":"GBR","GE":"GEO","GG":"GGY","GH":"GHA","GI":"GIB","GN":"GIN","GP":"GLP","GM":"GMB","GW":"GNB","GQ":"GNQ","GR":"GRC","GD":"GRD","GL":"GRL","GT":"GTM","GF":"GUF","GU":"GUM","GY":"GUY","HK":"HKG","HM":"HMD","HN":"HND","HR":"HRV","HT":"HTI","HU":"HUN","ID":"IDN","IM":"IMN","IN":"IND","IO":"IOT","IE":"IRL","IR":"IRN","IQ":"IRQ","IS":"ISL","IL":"ISR","IT":"ITA","JM":"JAM","JE":"JEY","JO":"JOR","JP":"JPN","KZ":"KAZ","KE":"KEN","KG":"KGZ","KH":"KHM","KI":"KIR","KN":"KNA","KR":"KOR","KW":"KWT","LA":"LAO","LB":"LBN","LR":"LBR","LY":"LBY","LC":"LCA","LI":"LIE","LK":"LKA","LS":"LSO","LT":"LTU","LU":"LUX","LV":"LVA","MO":"MAC","MF":"MAF","MA":"MAR","MC":"MCO","MD":"MDA","MG":"MDG","MV":"MDV","MX":"MEX","MH":"MHL","MK":"MKD","ML":"MLI","MT":"MLT","MM":"MMR","ME":"MNE","MN":"MNG","MP":"MNP","MZ":"MOZ","MR":"MRT","MS":"MSR","MQ":"MTQ","MU":"MUS","MW":"MWI","MY":"MYS","YT":"MYT","NA":"NAM","NC":"NCL","NE":"NER","NF":"NFK","NG":"NGA","NI":"NIC","NU":"NIU","NL":"NLD","NO":"NOR","NP":"NPL","NR":"NRU","NZ":"NZL","OM":"OMN","PK":"PAK","PA":"PAN","PN":"PCN","PE":"PER","PH":"PHL","PW":"PLW","PG":"PNG","PL":"POL","PR":"PRI","KP":"PRK","PT":"PRT","PY":"PRY","PS":"PSE","PF":"PYF","QA":"QAT","RE":"REU","RO":"ROU","RU":"RUS","RW":"RWA","SA":"SAU","SD":"SDN","SN":"SEN","SG":"SGP","GS":"SGS","SH":"SHN","SJ":"SJM","SB":"SLB","SL":"SLE","SV":"SLV","SM":"SMR","SO":"SOM","PM":"SPM","RS":"SRB","SS":"SSD","ST":"STP","SR":"SUR","SK":"SVK","SI":"SVN","SE":"SWE","SZ":"SWZ","SX":"SXM","SC":"SYC","SY":"SYR","TC":"TCA","TD":"TCD","TG":"TGO","TH":"THA","TJ":"TJK","TK":"TKL","TM":"TKM","TL":"TLS","TO":"TON","TT":"TTO","TN":"TUN","TR":"TUR","TV":"TUV","TW":"TWN","TZ":"TZA","UG":"UGA","UA":"UKR","UM":"UMI","UY":"URY","US":"USA","UZ":"UZB","VA":"VAT","VC":"VCT","VE":"VEN","VG":"VGB","VI":"VIR","VN":"VNM","VU":"VUT","WF":"WLF","WS":"WSM","YE":"YEM","ZA":"ZAF","ZM":"ZMB","ZW":"ZWE","XK":"UVK"};
export function retailRound(value) {
  if (!Number.isFinite(value) || value < 0) throw new RangeError('Invalid price');
  if (value === 0) return 0;
  const whole = Math.max(1, Math.round(value));
  const step = value >= 100000 ? 1000 : value >= 10000 ? 100 : 10;
  const charm = Math.round((value + 1) / step) * step - 1;
  return charm > 0 && Math.abs(charm - value) / value <= 0.05 ? charm : whole;
}
const BASE=[0,249,499,999,1999];
const positive=v=>typeof v==='number'&&Number.isFinite(v)&&v>0;

// SDMX 3.0 fallback parser (matches pr.html) for when IMF or proxy returns raw SDMX JSON.
export function parseSdmx(json){
 const structures=json?.data?.structures||(json?.data?.structure?[json.data.structure]:null);
 if(!Array.isArray(structures)||!structures.length)return null;
 const structure=structures[0];
 const seriesDims=structure?.dimensions?.series;
 const obsDims=structure?.dimensions?.observation;
 if(!Array.isArray(seriesDims)||!Array.isArray(obsDims)||!obsDims.length)return null;
 const timeDim=obsDims[0];
 const datasets=json?.data?.dataSets;
 if(!Array.isArray(datasets)||!datasets.length)return null;
 const series=datasets[0]?.series;
 if(!series||typeof series!=='object')return null;
 const out={values:{PPPEX:{}}};
 for(const [seriesKey,seriesObj] of Object.entries(series)){
  const indices=seriesKey.split(':').map(Number);
  const dims={};
  seriesDims.forEach((dim,i)=>{const v=dim.values[indices[i]];dims[dim.id]=typeof v==='string'?v:(v?.id??v?.value);});
  if(dims.INDICATOR!=='PPPEX')continue;
  if(dims.FREQ&&dims.FREQ!=='A')continue;
  const country=dims.COUNTRY||dims.REF_AREA;
  if(!country)continue;
  const bucket=out.values.PPPEX[country]||(out.values.PPPEX[country]={});
  const observations=seriesObj?.observations;
  if(!observations)continue;
  for(const [obsKey,obsVal] of Object.entries(observations)){
   const tv=timeDim.values[Number(obsKey)];
   const year=typeof tv==='string'?tv:(tv?.id??tv?.value);
   if(!year||!/^\d{4}$/.test(year))continue;
   const raw=Array.isArray(obsVal)?obsVal[0]:obsVal;
   const num=typeof raw==='string'?Number(raw):raw;
   if(typeof num==='number'&&Number.isFinite(num)&&num>0)bucket[year]=num;
  }
 }
 return Object.keys(out.values.PPPEX).length?out:null;
}

function normalizePppPayload(payload){
 if(Object.values(payload?.values?.PPPEX?.PHL||{}).some(positive))return payload;
 const parsed=parseSdmx(payload);
 if(parsed&&Object.values(parsed?.values?.PPPEX?.PHL||{}).some(positive))return parsed;
 return null;
}

function buildFallbackFx(currency,fx,targetCurrency=DEFAULT_FALLBACK_PAYMENT_CURRENCY){
 if(isPaddleSupportedCurrency(currency)||!fx)return null;
 const targetRate=fx?.rates?.[targetCurrency];
 if(fx?.result!=='success'||fx.base_code!=='PHP'||!positive(targetRate)||!Number.isFinite(fx.time_last_update_unix))return null;
 let conversionRate=null;
 if(currency==='PHP'){
  conversionRate=targetRate;
 }else{
  const localRate=fx.rates?.[currency];
  if(!positive(localRate))return null;
  conversionRate=targetRate/localRate;
 }
 if(!positive(conversionRate))return null;
 return {
  from:currency,
  to:targetCurrency,
  rate:conversionRate,
  source:'open.er-api.com',
  quotedAt:new Date(fx.time_last_update_unix*1000).toISOString()
 };
}

export function regionalPrice(planId,country,fx,ppp,now=Date.now(),targetCurrency=DEFAULT_FALLBACK_PAYMENT_CURRENCY,meta={}){
 if(!Number.isInteger(planId)||planId<0||planId>=BASE.length||!Object.hasOwn(markets,country))throw Error('BILLING_REGION_INVALID');
 const currency=markets[country];
 const basePhp=BASE[planId];
 let rate=1,factor=1,year=null,fxDate=null,source='base';
 let pppCountry=null,pppPhp=null,fxUsdToPhp=null,fxUsdToCurrency=null;
 let pliCountry=null,pliPhp=null,ratio=null,unboundedFactor=null;
 let pppStatus='not_applicable';

 const normalizedPpp=normalizePppPayload(ppp);

 if(currency!=='PHP'){
  if(fx?.result!=='success'||fx.base_code!=='PHP'||!positive(fx.rates?.[currency])||!Number.isFinite(fx.time_last_update_unix)||Math.abs(now/1000-fx.time_last_update_unix)>7*86400)throw Error('BILLING_FX_UNAVAILABLE');
  rate=fx.rates[currency];
  fxDate=new Date(fx.time_last_update_unix*1000).toISOString().slice(0,10);
  source='fx';
  pppStatus=planId===0?'not_applicable':'unavailable_fx_fallback';
  if(positive(fx.rates?.USD)){
   fxUsdToPhp=1/fx.rates.USD;
   fxUsdToCurrency=rate/fx.rates.USD;
  }
  const series=normalizedPpp?.values?.PPPEX,local=series?.[iso3[country]],ph=series?.PHL;
  const y=new Date(fx.time_last_update_unix*1000).getUTCFullYear();
  if(local&&ph){
   const common=Object.keys(local).filter(k=>/^\d{4}$/.test(k)&&+k<=y&&+k>=y-3&&positive(local[k])&&positive(ph[k])).sort((a,b)=>+b-+a)[0];
   if(common){
    const localPpp=local[common],phPpp=ph[common];
    // Algebraically identical to MATH-01/MATH-02:
    // PLI(c) = PPP(c) / FX(USD->c), PLI(PH) = PPP(PH) / FX(USD->PH)
    // R(c) = PLI(c) / PLI(PH) = PPP(c) / PPP(PH) / FX(PHP->c)
    const computedRatio=localPpp/phPpp/rate;
    if(positive(computedRatio)){
     year=common;
     pppCountry=localPpp;
     pppPhp=phPpp;
     if(fxUsdToPhp!==null&&fxUsdToCurrency!==null){
      pliCountry=localPpp/fxUsdToCurrency;
      pliPhp=phPpp/fxUsdToPhp;
     }
     ratio=computedRatio;
     unboundedFactor=Math.sqrt(computedRatio);
     factor=Math.min(3,Math.max(1,unboundedFactor));
     source='ppp';
     pppStatus=planId===0?'not_applicable':'applied';
    }
   }
  }
 }

 let previous=0;
 const amounts=BASE.map(n=>{if(!n)return 0;const value=currency==='PHP'?n:Math.max(previous+1,retailRound(n*rate*factor));previous=value;return value});
 const digits=new Intl.NumberFormat('en',{style:'currency',currency}).resolvedOptions().maximumFractionDigits;
 const roundedMajor=amounts[planId];
 const amountMinor=roundedMajor*10**digits;
 if(!Number.isSafeInteger(amountMinor)||amountMinor<0)throw Error('BILLING_INVALID_PRICE');

 const unroundedPrice=currency==='PHP'||basePhp===0?basePhp:basePhp*rate*factor;
 const fallbackUsed=planId>0&&currency!=='PHP'&&source!=='ppp';
 const paymentFx=planId===0?null:buildFallbackFx(currency,fx,targetCurrency);

 const math={
  basePhp,
  fxPhpToCurrency:rate,
  fxUsdToPhp,
  fxUsdToCurrency,
  pppCountry,
  pppPhp,
  pppYear:year,
  pliCountry,
  pliPhp,
  relativePriceLevelRatio:ratio,
  unboundedSqrtMultiplier:unboundedFactor,
  boundedMultiplier:factor,
  unroundedPrice,
  roundedPrice:roundedMajor,
  multiplierAppliedCount:planId===0?0:1,
  note:'Indicative current-FX price-level estimate (annual IMF PPPEX combined with current market FX).'
 };

 return {
  amountMinor,
  currency,
  country,
  rate,
  factor,
  year,
  fxDate,
  source,
  version:PRICING_VERSION,
  pricingModel:'eboto-ppp-adjusted-v1',
  pppStatus,
  fallbackUsed,
  ...(meta.pppSourceUrl?{pppSourceUrl:meta.pppSourceUrl}:{}),
  ...(meta.pppErrorCode?{pppErrorCode:meta.pppErrorCode}:{}),
  math,
  ...(paymentFx?{fx:paymentFx}:{})
 };
}

const cache=new Map();
async function data(url,ttl,maxAge,validate,timeoutMs=8000){
 const hit=cache.get(url);
 const now=Date.now();
 if(hit&&now-hit.saved<ttl&&validate(hit.value))return hit.value;
 try{
  // Cloudflare Workers throws TypeError on redirect:'error'. Use 'manual' and reject 3xx explicitly.
  const isSdmx=url.includes('/sdmx/');
  const headers={
   Accept:isSdmx?'application/vnd.sdmx.data+json, application/json':'application/json',
   'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  };
  const r=await fetch(url,{
   headers,
   signal:AbortSignal.timeout(timeoutMs),
   redirect:'manual'
  });
  if(r.status>=300&&r.status<400){const err=Error('PRICING_PROVIDER_UNEXPECTED_REDIRECT');err.status=r.status;throw err;}
  if(!r.ok){const err=Error('PRICING_PROVIDER_UNAVAILABLE');err.status=r.status;throw err;}
  const value=await r.json();
  if(!validate(value))throw Error('PRICING_PROVIDER_INVALID');
  cache.set(url,{saved:now,value});
  return value;
 }catch(err){
  if(hit&&now-hit.saved<maxAge&&validate(hit.value))return hit.value;
  throw err;
 }
}

function resolvePppCandidateUrls(options={}){
 const urls=[];
 const configured=String(options.env?.BILLING_PPP_URL||'').trim();
 if(configured){
  try{const u=new URL(configured);if(u.protocol==='https:')urls.push(u.toString());}catch{}
 }
 // Prefer same-origin Pages Function proxy (same endpoint pr.html uses successfully).
 const origin=String(options.origin||'').trim();
 if(origin){
  try{const u=new URL('/api/eboto/pricing/ppp',origin);if(u.protocol==='https:')urls.push(u.toString());}catch{}
 }
 // Direct IMF SDMX 3.0 fallback (matches ppp.js, reliable when DataMapper WAF blocks Workers).
 const startYear=new Date().getUTCFullYear()-5;
 urls.push(`https://api.imf.org/external/sdmx/3.0/data/dataflow/IMF.RES/WEO/~/*.PPPEX.A?c%5BTIME_PERIOD%5D=ge:${startYear}-01`);
 // Fallback directly to IMF DataMapper API.
 urls.push('https://www.imf.org/external/datamapper/api/v1/PPPEX');
 return [...new Set(urls)];
}

export async function loadRegionalPrice(planId,country,options={}){
 if(!Object.hasOwn(markets,country))throw Error('BILLING_REGION_INVALID');
 const targetCurrency=String(options.targetCurrency||DEFAULT_FALLBACK_PAYMENT_CURRENCY).toUpperCase();
 const currency=markets[country];
 // Free plan (planId 0) never needs live FX conversion.
 if(planId===0&&currency==='PHP')return regionalPrice(planId,country,null,null,Date.now(),targetCurrency);
 const fx=await data(
  'https://open.er-api.com/v6/latest/PHP',
  FX_CACHE_TTL_MS,
  FX_STALE_MAX_AGE_MS,
  d=>d?.result==='success'&&d.base_code==='PHP'&&Number.isFinite(d.time_last_update_unix)&&Math.abs(Date.now()/1000-d.time_last_update_unix)<=7*86400,
  6000
 );
 if(currency==='PHP')return regionalPrice(planId,country,fx,null,Date.now(),targetCurrency);

 const pppUrls=resolvePppCandidateUrls(options);
 let ppp=null,pppSourceUrl=null,pppErrorCode=null;
 for(const url of pppUrls){
  try{
   const raw=await data(url,PPP_CACHE_TTL_MS,PPP_STALE_MAX_AGE_MS,d=>normalizePppPayload(d)!==null,url.includes('/sdmx/')?9000:13000);
   ppp=normalizePppPayload(raw);
   if(ppp){pppSourceUrl=url;pppErrorCode=null;break;}
   console.warn('[REGIONAL_PRICING_PPP_EMPTY]',JSON.stringify({url,country}));
  }catch(err){
   pppErrorCode=/^[A-Z][A-Z0-9_]{2,80}$/.test(err?.message||'')?err.message:'PPP_PROVIDER_UNAVAILABLE';
   console.warn('[PRICING_PPP_SOURCE_FAILED]',JSON.stringify({country,currency,url,pppErrorCode,upstreamStatus:Number.isInteger(err?.status)?err.status:null}));
  }
 }
 if(!ppp){
  console.warn('[PRICING_PPP_FALLBACK]',JSON.stringify({country,currency,pppErrorCode,attemptedCount:pppUrls.length}));
  // Never quote a paid plan at raw FX just because the PPP fetch failed.
  if(planId>0)throw Error('BILLING_PPP_UNAVAILABLE');
 }
 return regionalPrice(planId,country,fx,ppp,Date.now(),targetCurrency,{pppSourceUrl,pppErrorCode});
}

/**
 * HS-ACL-001-HF02: Loads authoritative FX and PPP inputs for a country using the
 * existing cached regional-pricing providers (open.er-api.com + IMF PPPEX).
 * Never fabricates FX rates or PPP factors.
 */
export async function loadPricingInputsForCountry(country, options = {}) {
  const cc = String(country || '').trim().toUpperCase();
  if (!Object.hasOwn(markets, cc)) {
    const err = new Error('BILLING_REGION_INVALID');
    err.code = 'BILLING_REGION_INVALID';
    throw err;
  }
  const targetCurrency = String(options.targetCurrency || DEFAULT_FALLBACK_PAYMENT_CURRENCY).trim().toUpperCase();
  const displayCurrency = markets[cc];
  const paymentCurrency = isPaddleSupportedCurrency(displayCurrency) ? displayCurrency : targetCurrency;
  const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();
  const fetchFx = options.fetchFx;
  const fetchPpp = options.fetchPpp;

  let fx;
  if (typeof fetchFx === 'function') {
    fx = await fetchFx(cc);
  } else {
    fx = await data(
      'https://open.er-api.com/v6/latest/PHP',
      FX_CACHE_TTL_MS,
      FX_STALE_MAX_AGE_MS,
      (d) => d?.result === 'success' && d.base_code === 'PHP' && Number.isFinite(d.time_last_update_unix) && Math.abs(Date.now() / 1000 - d.time_last_update_unix) <= 7 * 86400,
      6000
    );
  }
  if (fx?.result !== 'success' || fx.base_code !== 'PHP' || !Number.isFinite(fx.time_last_update_unix)) {
    const err = new Error('BILLING_FX_UNAVAILABLE');
    err.code = 'BILLING_FX_UNAVAILABLE';
    throw err;
  }
  const fxFetchedAtMs = Number(fx.time_last_update_unix) * 1000;

  const phpToDisplayRate = displayCurrency === 'PHP' ? 1 : fx.rates?.[displayCurrency];
  if (!positive(phpToDisplayRate)) {
    const err = new Error('BILLING_FX_UNAVAILABLE');
    err.code = 'BILLING_FX_UNAVAILABLE';
    throw err;
  }

  let displayToPaymentRate = 1;
  if (displayCurrency !== paymentCurrency) {
    const fallbackFx = buildFallbackFx(displayCurrency, fx, paymentCurrency);
    if (!fallbackFx || !positive(fallbackFx.rate)) {
      const err = new Error('BILLING_FX_UNAVAILABLE');
      err.code = 'BILLING_FX_UNAVAILABLE';
      throw err;
    }
    displayToPaymentRate = fallbackFx.rate;
  }

  let localPpp = null;
  let phPpp = null;
  let pppYear = null;
  let pppFetchedAtMs = null;
  let pppSourceUrl = null;

  if (displayCurrency !== 'PHP') {
    let ppp = null;
    if (typeof fetchPpp === 'function') {
      ppp = normalizePppPayload(await fetchPpp(cc));
      if (ppp) pppSourceUrl = 'injected_ppp_provider';
    } else {
      const pppUrls = resolvePppCandidateUrls(options);
      let pppErrorCode = null;
      for (const url of pppUrls) {
        try {
          const raw = await data(url, PPP_CACHE_TTL_MS, PPP_STALE_MAX_AGE_MS, (d) => normalizePppPayload(d) !== null, url.includes('/sdmx/') ? 9000 : 13000);
          ppp = normalizePppPayload(raw);
          if (ppp) { pppSourceUrl = url; pppErrorCode = null; break; }
        } catch (err) {
          pppErrorCode = /^[A-Z][A-Z0-9_]{2,80}$/.test(err?.message || '') ? err.message : 'PPP_PROVIDER_UNAVAILABLE';
          console.warn('[PRICING_PPP_SOURCE_FAILED]', JSON.stringify({ country: cc, currency: displayCurrency, url, pppErrorCode, upstreamStatus: Number.isInteger(err?.status) ? err.status : null }));
        }
      }
    }
    if (!ppp) {
      const err = new Error('BILLING_PPP_UNAVAILABLE');
      err.code = 'BILLING_PPP_UNAVAILABLE';
      throw err;
    }
    const series = ppp?.values?.PPPEX;
    const local = series?.[iso3[cc]];
    const ph = series?.PHL;
    const y = new Date(fxFetchedAtMs).getUTCFullYear();
    const common = local && ph
      ? Object.keys(local).filter((k) => /^\d{4}$/.test(k) && +k <= y && +k >= y - 3 && positive(local[k]) && positive(ph[k])).sort((a, b) => +b - +a)[0]
      : null;
    if (!common) {
      const err = new Error('BILLING_PPP_UNAVAILABLE');
      err.code = 'BILLING_PPP_UNAVAILABLE';
      throw err;
    }
    localPpp = local[common];
    phPpp = ph[common];
    pppYear = common;
    pppFetchedAtMs = nowMs;
  }

  return {
    countryCode: cc,
    displayCurrency,
    paymentCurrency,
    phpToDisplayRate: String(phpToDisplayRate),
    displayToPaymentRate: String(displayToPaymentRate),
    fxFetchedAtMs,
    pppFetchedAtMs,
    localPpp,
    phPpp,
    pppYear,
    fxSource: 'open.er-api.com',
    pppSourceUrl,
  };
}
