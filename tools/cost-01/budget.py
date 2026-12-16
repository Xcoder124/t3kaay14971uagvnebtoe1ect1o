"""COST-01. Exact arithmetic for provisional usage and selected tariff lines."""
import json, sys, re
from pathlib import Path
from fractions import Fraction as F
from decimal import Decimal, localcontext

def read(path):
    def unique(pairs):
        result={}
        for k,v in pairs:
            if k in result: raise ValueError("Duplicate key "+k)
            result[k]=v
        return result
    return json.loads(Path(path).read_text(),parse_float=Decimal,object_pairs_hook=unique)

def require(condition, text):
    if not condition: raise ValueError(text)

def number(x):
    require(type(x) in (int,Decimal) and 0<=x<=10**15 and Decimal(x).as_tuple().exponent>=-12,"Invalid amount")
    return F(x)

def display(x):
    if x is None: return None
    with localcontext() as ctx:
        ctx.prec=50
        return format(Decimal(x.numerator)/Decimal(x.denominator),'f')

def charge(q,rate):
    require(set(rate)=={'remainingAllowance','per','price','source'} and isinstance(rate['source'],str) and rate['source'].strip(),'Incomplete tariff')
    free,unit,price=map(number,[rate['remainingAllowance'],rate['per'],rate['price']])
    require(unit>0,'Zero billing unit')
    return max(F(0),q-free)*price/unit

def model(plan,folder):
    require(set(plan)=={'workloads','tariffs','currency','fixed','allocation','period','limit'},'Invalid plan fields')
    work=plan['workloads']
    require(set(work)=={'idleHours','adminSessions','importSessions','voteSubmissions'},'Invalid workloads')
    require(all(type(v)==int and 0<=v<=10**9 for v in work.values()) and any(work.values()),'Invalid workload counts')
    require(isinstance(plan['period'],str) and plan['period'].strip(),'Billing period required')
    runs=read(folder/'verified.json')['runs']
    records=[r for r in read(folder/'recovered.json') if r['matchesSummary']]
    ids=['CB-00'+str(i) for i in range(1,5)]
    require([r['benchmark'] for r in runs]==ids==[r['benchmark'] for r in records],'Missing or duplicate run')
    votes=next(x['n'] for x in runs[3]['breakdown'] if x['route']=='POST /vote')
    require(votes==runs[3]['linkedVoteTasks']==50,'Submission evidence mismatch')
    weights=[work['idleHours'],work['adminSessions'],work['importSessions'],F(work['voteSubmissions'],votes)]
    values=[]
    for r,record in zip(runs,records):
        p=read(folder/'evidence'/(r['benchmark']+'.json'))
        require(p['artifact']==record['artifact']==r['artifact'] and r['window']==record['window'],'Artifact mismatch')
        from datetime import datetime
        for k in ['start','end']:
            require(datetime.fromisoformat(p[k].replace('Z','+00:00'))==datetime.fromisoformat(r['window'][k].replace('Z','+00:00')),'Window mismatch')
        t=record['summary']['totals']
        require(r['internal']['reads']==t['estimatedReads'] and r['internal']['writes']==record['usableRecordedWrites'],'Telemetry mismatch')
        v={'firestore.reads':t['estimatedReads'],'firestore.writes':r['internal']['writes'],
           'kv.reads':t.get('kv.get'),'kv.writes':t.get('kv.put'),'rtdb.requests':t.get('rtdbRequests')}
        for m in ('workers.invocations','workers.cpuMs'):
            x=p['rows'][m]
            v[m]=x['value'] if x['status'] in ('provider-reported','measured-zero') and x['aggregation']=='sum' else None
        values.append(v)
    rates=plan['tariffs']
    require(isinstance(rates,dict) and rates.keys()<=values[0].keys()-{'rtdb.requests'},'Unknown tariff or unbillable request proxy')
    if rates or plan['fixed'] is not None or plan['limit'] is not None:
        require(isinstance(plan['currency'],str) and re.fullmatch('[A-Z]{3}',plan['currency']),'Single currency required')
    share=number(plan['allocation'])
    require(share<=1,'Invalid allocation')
    fixed=None if plan['fixed'] is None else number(plan['fixed'])
    limit=None if plan['limit'] is None else number(plan['limit'])
    result={}
    subtotal=F(0)
    priced=[]
    for m in values[0]:
        missing=[i for i,v,w in zip(ids,values,weights) if w and v[m] is None]
        q=sum((number(v[m])*w for v,w in zip(values,weights) if w and v[m] is not None),F(0))
        cost=marginal=None
        if m in rates:
            line=charge(q,rates[m])
            if not missing:
                cost=line
                priced.append(m)
                subtotal+=cost
                if values[3][m] is not None:
                    marginal=charge(q+number(values[3][m])/votes,rates[m])-cost
        result[m]=dict(knownUsage=display(q),usage=None if missing else display(q),missing=missing,
                       variableCost=display(cost),nextSubmissionCost=display(marginal))
    allocated=None if fixed is None else fixed*share
    partial=subtotal+(allocated or 0)
    return dict(qualified=False,period=plan['period'],currency=plan['currency'],workloads=work,resources=result,
                priced=priced,variableSubtotal=display(subtotal) if priced else None,allocatedFixed=display(allocated),
                selectedSubtotal=display(partial) if priced or allocated is not None else None,
                budgetStatus='selected lines exceed limit' if limit is not None and partial>limit else 'undetermined',
                electionTotal=None,monthlyTotal=None,optimizationInputs=[],
                exclusions=['CB-005','CB-006','storage','egress','deletes','R2','unverified scope, tariffs and coverage'])
if __name__=='__main__':
    print(json.dumps(model(read(sys.argv[1]),Path(__file__).parent),indent=2))
