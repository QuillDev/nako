import json,sys,collections
def norm(v):
    if isinstance(v,float) and v.is_integer(): return int(v)
    if isinstance(v,list): return [norm(x) for x in v]
    if isinstance(v,dict): return {k:norm(x) for k,x in v.items()}
    return v
a,b=[[norm(json.loads(l)) for l in open(f)] for f in sys.argv[1:3]]
print('lines',len(a),len(b)); bad=collections.Counter(); shown=0
def walk(x,y,p):
    if type(x)!=type(y): yield p,x,y
    elif isinstance(x,dict):
        for k in sorted(set(x)|set(y)):
            if k not in x or k not in y: yield p+'.'+k,x.get(k,'<absent>'),y.get(k,'<absent>')
            else: yield from walk(x[k],y[k],p+'.'+k)
    elif isinstance(x,list):
        if len(x)!=len(y): yield p+'.len',len(x),len(y)
        for i,(q,r) in enumerate(zip(x,y)): yield from walk(q,r,p+'[]')
    elif x!=y: yield p,x,y
for i,(x,y) in enumerate(zip(a,b)):
    for p,q,r in walk(x,y,x[0]):
        bad[p]+=1
        if bad[p]<=2: print(i,p,'\n   ts   ',repr(q)[:160],'\n   blood',repr(r)[:160])
if len(a)!=len(b) or not a: sys.exit('DIFFERENT: line counts')
print(dict(bad) or 'identical')
sys.exit(bool(bad))
