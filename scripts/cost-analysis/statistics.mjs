export function statistics(values) {
 const a=[...values].sort((x,y)=>x-y), n=a.length;
 if(a.some(x=>!Number.isFinite(x)||x<0)) throw Error('Invalid sample');
 if(!n)return {count:0,mean:null,median:null,variance:null,stddev:null,min:null,max:null,p90:null,p95:null,p99:null};
 const mean=a.reduce((s,x)=>s+x,0)/n, variance=a.reduce((s,x)=>s+(x-mean)**2,0)/n;
 const q=p=>{const i=(n-1)*p,j=Math.floor(i);return a[j]+(a[Math.ceil(i)]-a[j])*(i-j)};
 return {count:n,mean,median:q(.5),variance,stddev:Math.sqrt(variance),min:a[0],max:a[n-1],p90:q(.9),p95:q(.95),p99:q(.99),q1:q(.25),q3:q(.75)};
}
