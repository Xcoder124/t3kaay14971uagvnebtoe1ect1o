// PAY-003 / PAY-004: independently calculated, versioned regional guide pricing.
import { DEFAULT_FALLBACK_PAYMENT_CURRENCY, isPaddleSupportedCurrency } from './payment-currency.js';

export const PRICING_VERSION = 'pay003-guide-v1';
const markets = {"AC": "SHP", "AD": "EUR", "AE": "AED", "AF": "AFN", "AG": "XCD", "AI": "XCD", "AL": "ALL", "AM": "AMD", "AO": "AOA", "AR": "ARS", "AS": "USD", "AT": "EUR", "AU": "AUD", "AW": "AWG", "AX": "EUR", "AZ": "AZN", "BA": "BAM", "BB": "BBD", "BD": "BDT", "BE": "EUR", "BF": "XOF", "BG": "BGN", "BH": "BHD", "BI": "BIF", "BJ": "XOF", "BL": "EUR", "BM": "BMD", "BN": "BND", "BO": "BOB", "BQ": "USD", "BR": "BRL", "BS": "BSD", "BT": "INR", "BV": "NOK", "BW": "BWP", "BY": "BYN", "BZ": "BZD", "CA": "CAD", "CC": "AUD", "CD": "CDF", "CF": "XAF", "CG": "XAF", "CH": "CHF", "CI": "XOF", "CK": "NZD", "CL": "CLP", "CM": "XAF", "CN": "CNY", "CO": "COP", "CR": "CRC", "CU": "CUP", "CV": "CVE", "CW": "XCG", "CX": "AUD", "CY": "EUR", "CZ": "CZK", "DE": "EUR", "DG": "USD", "DJ": "DJF", "DK": "DKK", "DM": "XCD", "DO": "DOP", "DZ": "DZD", "EA": "EUR", "EC": "USD", "EE": "EUR", "EG": "EGP", "EH": "MAD", "ER": "ERN", "ES": "EUR", "ET": "ETB", "EU": "EUR", "FI": "EUR", "FJ": "FJD", "FK": "FKP", "FM": "USD", "FO": "DKK", "FR": "EUR", "GA": "XAF", "GB": "GBP", "GD": "XCD", "GE": "GEL", "GF": "EUR", "GG": "GBP", "GH": "GHS", "GI": "GIP", "GL": "DKK", "GM": "GMD", "GN": "GNF", "GP": "EUR", "GQ": "XAF", "GR": "EUR", "GS": "GBP", "GT": "GTQ", "GU": "USD", "GW": "XOF", "GY": "GYD", "HK": "HKD", "HM": "AUD", "HN": "HNL", "HR": "EUR", "HT": "HTG", "HU": "HUF", "IC": "EUR", "ID": "IDR", "IE": "EUR", "IL": "ILS", "IM": "GBP", "IN": "INR", "IO": "USD", "IQ": "IQD", "IR": "IRR", "IS": "ISK", "IT": "EUR", "JE": "GBP", "JM": "JMD", "JO": "JOD", "JP": "JPY", "KE": "KES", "KG": "KGS", "KH": "KHR", "KI": "AUD", "KM": "KMF", "KN": "XCD", "KP": "KPW", "KR": "KRW", "KW": "KWD", "KY": "KYD", "KZ": "KZT", "LA": "LAK", "LB": "LBP", "LC": "XCD", "LI": "CHF", "LK": "LKR", "LR": "LRD", "LS": "ZAR", "LT": "EUR", "LU": "EUR", "LV": "EUR", "LY": "LYD", "MA": "MAD", "MC": "EUR", "MD": "MDL", "ME": "EUR", "MF": "EUR", "MG": "MGA", "MH": "USD", "MK": "MKD", "ML": "XOF", "MM": "MMK", "MN": "MNT", "MO": "MOP", "MP": "USD", "MQ": "EUR", "MR": "MRU", "MS": "XCD", "MT": "EUR", "MU": "MUR", "MV": "MVR", "MW": "MWK", "MX": "MXN", "MY": "MYR", "MZ": "MZN", "NA": "ZAR", "NC": "XPF", "NE": "XOF", "NF": "AUD", "NG": "NGN", "NI": "NIO", "NL": "EUR", "NO": "NOK", "NP": "NPR", "NR": "AUD", "NU": "NZD", "NZ": "NZD", "OM": "OMR", "PA": "PAB", "PE": "PEN", "PF": "XPF", "PG": "PGK", "PH": "PHP", "PK": "PKR", "PL": "PLN", "PM": "EUR", "PN": "NZD", "PR": "USD", "PS": "ILS", "PT": "EUR", "PW": "USD", "PY": "PYG", "QA": "QAR", "RE": "EUR", "RO": "RON", "RS": "RSD", "RU": "RUB", "RW": "RWF", "SA": "SAR", "SB": "SBD", "SC": "SCR", "SD": "SDG", "SE": "SEK", "SG": "SGD", "SH": "SHP", "SI": "EUR", "SJ": "NOK", "SK": "EUR", "SL": "SLE", "SM": "EUR", "SN": "XOF", "SO": "SOS", "SR": "SRD", "SS": "SSP", "ST": "STN", "SV": "USD", "SX": "XCG", "SY": "SYP", "SZ": "SZL", "TA": "GBP", "TC": "USD", "TD": "XAF", "TF": "EUR", "TG": "XOF", "TH": "THB", "TJ": "TJS", "TK": "NZD", "TL": "USD", "TM": "TMT", "TN": "TND", "TO": "TOP", "TR": "TRY", "TT": "TTD", "TV": "AUD", "TW": "TWD", "TZ": "TZS", "UA": "UAH", "UG": "UGX", "UM": "USD", "US": "USD", "UY": "UYU", "UZ": "UZS", "VA": "EUR", "VC": "XCD", "VE": "VES", "VG": "USD", "VI": "USD", "VN": "VND", "VU": "VUV", "WF": "XPF", "WS": "WST", "XK": "EUR", "YE": "YER", "YT": "EUR", "ZA": "ZAR", "ZM": "ZMW", "ZW": "USD"};
const iso3 = {"AW":"ABW","AF":"AFG","AO":"AGO","AI":"AIA","AX":"ALA","AL":"ALB","AD":"AND","AE":"ARE","AR":"ARG","AM":"ARM","AS":"ASM","AQ":"ATA","TF":"ATF","AG":"ATG","AU":"AUS","AT":"AUT","AZ":"AZE","BI":"BDI","BE":"BEL","BJ":"BEN","BQ":"BES","BF":"BFA","BD":"BGD","BG":"BGR","BH":"BHR","BS":"BHS","BA":"BIH","BL":"BLM","BY":"BLR","BZ":"BLZ","BM":"BMU","BO":"BOL","BR":"BRA","BB":"BRB","BN":"BRN","BT":"BTN","BV":"BVT","BW":"BWA","CF":"CAF","CA":"CAN","CC":"CCK","CH":"CHE","CL":"CHL","CN":"CHN","CI":"CIV","CM":"CMR","CD":"COD","CG":"COG","CK":"COK","CO":"COL","KM":"COM","CV":"CPV","CR":"CRI","CU":"CUB","CW":"CUW","CX":"CXR","KY":"CYM","CY":"CYP","CZ":"CZE","DE":"DEU","DJ":"DJI","DM":"DMA","DK":"DNK","DO":"DOM","DZ":"DZA","EC":"ECU","EG":"EGY","ER":"ERI","EH":"ESH","ES":"ESP","EE":"EST","ET":"ETH","FI":"FIN","FJ":"FJI","FK":"FLK","FR":"FRA","FO":"FRO","FM":"FSM","GA":"GAB","GB":"GBR","GE":"GEO","GG":"GGY","GH":"GHA","GI":"GIB","GN":"GIN","GP":"GLP","GM":"GMB","GW":"GNB","GQ":"GNQ","GR":"GRC","GD":"GRD","GL":"GRL","GT":"GTM","GF":"GUF","GU":"GUM","GY":"GUY","HK":"HKG","HM":"HMD","HN":"HND","HR":"HRV","HT":"HTI","HU":"HUN","ID":"IDN","IM":"IMN","IN":"IND","IO":"IOT","IE":"IRL","IR":"IRN","IQ":"IRQ","IS":"ISL","IL":"ISR","IT":"ITA","JM":"JAM","JE":"JEY","JO":"JOR","JP":"JPN","KZ":"KAZ","KE":"KEN","KG":"KGZ","KH":"KHM","KI":"KIR","KN":"KNA","KR":"KOR","KW":"KWT","LA":"LAO","LB":"LBN","LR":"LBR","LY":"LBY","LC":"LCA","LI":"LIE","LK":"LKA","LS":"LSO","LT":"LTU","LU":"LUX","LV":"LVA","MO":"MAC","MF":"MAF","MA":"MAR","MC":"MCO","MD":"MDA","MG":"MDG","MV":"MDV","MX":"MEX","MH":"MHL","MK":"MKD","ML":"MLI","MT":"MLT","MM":"MMR","ME":"MNE","MN":"MNG","MP":"MNP","MZ":"MOZ","MR":"MRT","MS":"MSR","MQ":"MTQ","MU":"MUS","MW":"MWI","MY":"MYS","YT":"MYT","NA":"NAM","NC":"NCL","NE":"NER","NF":"NFK","NG":"NGN","NI":"NIC","NU":"NIU","NL":"NLD","NO":"NOR","NP":"NPL","NR":"NRU","NZ":"NZL","OM":"OMN","PK":"PAK","PA":"PAN","PN":"PCN","PE":"PER","PH":"PHL","PW":"PLW","PG":"PNG","PL":"POL","PR":"PRI","KP":"PRK","PT":"PRT","PY":"PRY","PS":"PSE","PF":"PYF","QA":"QAR","RE":"REU","RO":"ROU","RU":"RUS","RW":"RWA","SA":"SAR","SD":"SDN","SN":"SEN","SG":"SGP","GS":"SGS","SH":"SHN","SJ":"SJM","SB":"SLB","SL":"SLE","SV":"SLV","SM":"SMR","SO":"SOM","PM":"SPM","RS":"SRB","SS":"SSD","ST":"STP","SR":"SUR","SK":"SVK","SI":"SVN","SE":"SWE","SZ":"SWZ","SX":"SXM","SC":"SYC","SY":"SYR","TC":"TCA","TD":"TCD","TG":"TGO","TH":"THA","TJ":"TJK","TK":"TKL","TM":"TKM","TL":"TLS","TO":"TON","TT":"TTO","TN":"TUN","TR":"TUR","TV":"TUV","TW":"TWN","TZ":"TZA","UG":"UGX","UA":"UKR","UM":"UMI","UY":"URY","US":"USA","UZ":"UZB","VA":"VAT","VC":"VCT","VE":"VES","VG":"USD","VI":"USD","VN":"VND","VU":"VUV","WF":"WLF","WS":"WSM","YE":"YEM","ZA":"ZAF","ZM":"ZMB","ZW":"ZWE","XK":"UVK"};
function retailRound(value) {
  if (!Number.isFinite(value) || value < 0) throw new RangeError('Invalid price');
  if (value === 0) return 0;
  const whole = Math.max(1, Math.round(value));
  const step = value >= 100000 ? 1000 : value >= 10000 ? 100 : 10;
  const charm = Math.round((value + 1) / step) * step - 1;
  return charm > 0 && Math.abs(charm - value) / value <= 0.05 ? charm : whole;
}
const BASE=[0,249,499,999,1999];
const positive=v=>typeof v==='number'&&Number.isFinite(v)&&v>0;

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

export function regionalPrice(planId,country,fx,ppp,now=Date.now(),targetCurrency=DEFAULT_FALLBACK_PAYMENT_CURRENCY){
 if(!Number.isInteger(planId)||planId<0||planId>=BASE.length||!Object.hasOwn(markets,country))throw Error('BILLING_REGION_INVALID');
 const currency=markets[country];
 let rate=1,factor=1,year=null,fxDate=null,source='base';
 if(currency!=='PHP'){
  if(fx?.result!=='success'||fx.base_code!=='PHP'||!positive(fx.rates?.[currency])||!Number.isFinite(fx.time_last_update_unix)||Math.abs(now/1000-fx.time_last_update_unix)>7*86400)throw Error('BILLING_FX_UNAVAILABLE');
  rate=fx.rates[currency];fxDate=new Date(fx.time_last_update_unix*1000).toISOString().slice(0,10);source='fx';
  const series=ppp?.values?.PPPEX,local=series?.[iso3[country]],ph=series?.PHL;
  const y=new Date(fx.time_last_update_unix*1000).getUTCFullYear();
  if(local&&ph){
   const common=Object.keys(local).filter(k=>/^\d{4}$/.test(k)&&+k<=y&&+k>=y-3&&positive(local[k])&&positive(ph[k])).sort((a,b)=>+b-+a)[0];
   if(common){const ratio=local[common]/ph[common]/rate;if(positive(ratio)){year=common;factor=Math.min(3,Math.max(1,Math.sqrt(ratio)));source='ppp';}}
  }
 }
 let previous=0;
 const amounts=BASE.map(n=>{if(!n)return 0;const value=currency==='PHP'?n:Math.max(previous+1,retailRound(n*rate*factor));previous=value;return value});
 const digits=new Intl.NumberFormat('en',{style:'currency',currency}).resolvedOptions().maximumFractionDigits;
 const amountMinor=amounts[planId]*10**digits;
 if(!Number.isSafeInteger(amountMinor)||amountMinor<0)throw Error('BILLING_INVALID_PRICE');
 const paymentFx=planId===0?null:buildFallbackFx(currency,fx,targetCurrency);
 return {amountMinor,currency,country,rate,factor,year,fxDate,source,version:PRICING_VERSION,...(paymentFx?{fx:paymentFx}:{})};
}
const cache=new Map();
async function data(url,ttl,validate){
 const hit=cache.get(url);if(hit&&Date.now()-hit.saved<ttl&&validate(hit.value))return hit.value;
 // Cloudflare Workers throws TypeError on redirect:'error'. Use 'manual' and reject 3xx explicitly.
 const r=await fetch(url,{signal:AbortSignal.timeout(4500),redirect:'manual'});
 if(r.status>=300&&r.status<400){const err=Error('PRICING_PROVIDER_UNEXPECTED_REDIRECT');err.status=r.status;throw err;}
 if(!r.ok)throw Error('PRICING_PROVIDER_UNAVAILABLE');
 const value=await r.json();if(!validate(value))throw Error('PRICING_PROVIDER_INVALID');
 cache.set(url,{saved:Date.now(),value});return value;
}
export async function loadRegionalPrice(planId,country,options={}){
 if(!Object.hasOwn(markets,country))throw Error('BILLING_REGION_INVALID');
 const targetCurrency=String(options.targetCurrency||DEFAULT_FALLBACK_PAYMENT_CURRENCY).toUpperCase();
 const currency=markets[country];
 // Free plan (planId 0) never needs live FX conversion.
 if(planId===0&&currency==='PHP')return regionalPrice(planId,country,null,null,Date.now(),targetCurrency);
 const fx=await data('https://open.er-api.com/v6/latest/PHP',86400000,d=>d?.result==='success'&&d.base_code==='PHP'&&Number.isFinite(d.time_last_update_unix)&&Math.abs(Date.now()/1000-d.time_last_update_unix)<=7*86400);
 if(currency==='PHP')return regionalPrice(planId,country,fx,null,Date.now(),targetCurrency);
 const ppp=await data('https://www.imf.org/external/datamapper/api/v1/PPPEX',86400000,d=>Object.values(d?.values?.PPPEX?.PHL||{}).some(positive)).catch(()=>null);
 return regionalPrice(planId,country,fx,ppp,Date.now(),targetCurrency);
}
