"""Single-window quota screen and December 2026 R2 Standard monthly estimate."""
from budget import F, read, require, display, model, number, Path, sys, json
from math import ceil
ROOT=Path(__file__).parent
LIMITS={'firestore.reads':50000,'firestore.writes':20000,'firestore.deletes':20000,
        'workers.invocations':100000,'kv.reads':100000,'kv.writes':1000,
        'rtdb.downloadBytes':10000000000}

def money(amount,fx):
    return {'USD':display(amount),'PHP':display(None if amount is None or (amount and fx is None) else amount*(fx or 0))}

def r2(month):
    if month is None:return None
    require(set(month)=={'gbMonths','classA','classB'},'Specify all Standard usage')
    a,b=month['classA'],month['classB']
    require(all(type(x)==int and 0<=x<=10**15 for x in (a,b)),'Invalid R2 operations')
    gb=number(month['gbMonths'])
    return (max(0,ceil(gb)-10)*F('0.015')+max(0,ceil(F(a,10**6))-1)*F('4.50')
            +max(0,ceil(F(b,10**6))-10)*F('0.36'))

def assess(plan,cfg):
    require(set(cfg)=={'plans','locations','priorUsage','r2StandardMonth','otherMonthlyUSD','phpPerUSD','fxSource'},'Unknown or missing configuration field')
    require(cfg['plans']=={'firebase':'Spark','workers':'Free','kv':'Free','r2Enabled':True},'Unsupported plan')
    require(not plan['tariffs'] and plan['fixed'] is None and plan['limit'] is None,'Use separate account inputs')
    base=model(plan,ROOT)
    prior=cfg['priorUsage']
    require(isinstance(prior,dict) and prior.keys()<=LIMITS.keys(),'Unknown quota')
    fx=cfg['phpPerUSD']
    if fx is not None:
        fx=number(fx)
        require(fx>0 and isinstance(cfg['fxSource'],str) and cfg['fxSource'].strip(),'Positive FX and dated source required')
    charges=r2(cfg['r2StandardMonth'])
    fixed=cfg['otherMonthlyUSD']
    subtotal=None if fixed is None or charges is None else number(fixed)+charges
    w=plan['workloads']
    weights=[w['idleHours'],w['adminSessions'],w['importSessions'],F(w['voteSubmissions'],50)]
    rows=read(ROOT/'comparison.json')['observations']
    vote={x['metric']:x['provider'] for x in rows if x['benchmark']=='CB-004'}
    cpu=vote.get('workers.cpuMs')
    requests=vote.get('workers.invocations')
    avg=number(cpu)/number(requests) if cpu is not None and requests else None
    quotas={}
    for metric,limit in LIMITS.items():
        obs=[x for x in rows if x['metric']==metric]
        require([x['benchmark'] for x in obs]==['CB-001','CB-002','CB-003','CB-004'],'Invalid observations')
        missing=[x['benchmark'] for x,k in zip(obs,weights) if k and x['provider'] is None]
        sparse=[x['benchmark'] for x,k in zip(obs,weights) if k and x['coverageComplete'] is not True]
        observed=None if missing else sum((number(x['provider'])*k for x,k in zip(obs,weights) if k),F(0))
        app=base['resources'].get(metric,{}).get('usage')
        # Use the larger complete estimate for this screening scenario only.
        options=[v for v in [observed,F(app) if app is not None else None] if v is not None]
        screen=max(options) if options else None
        used=prior.get(metric)
        if used is not None:require(type(used)==int and used>=0,'Invalid prior usage')
        headroom=None if screen is None or used is None else limit-used-ceil(screen)
        state='unknown'
        if screen is not None and screen+(used or 0)>limit:state='projected exceedance'
        elif headroom is not None and not sparse:state='within modeled limit'
        quotas[metric]=dict(limit=limit,period='month' if metric.startswith('rtdb') else 'day',
            internalOrAdaptive=app,providerProjection=display(observed),missingProvider=missing,
            incompleteCoverage=sparse,screenPercent=display(None if screen is None else 100*screen/limit),
            priorUsage=used,modeledHeadroom=headroom,state=state)
    return dict(qualified=False,workloads=w,quotas=quotas,plans=cfg['plans'],locations=cfg['locations'],
                includedPlanFees=money(F(0),fx),r2Standard=money(charges,fx),
                selectedMonthlyCharges=money(subtotal,fx),fxSource=cfg['fxSource'],invoiceTotal=None,
                cpuLimitMsPerHTTPRequest=10,observedVoteWindowMeanMs=display(avg),
                cpuCompliance='individual request data required',optimizationInputs=[])
if __name__=='__main__':
    print(json.dumps(assess(read(sys.argv[1]),read(sys.argv[2])),indent=2))
