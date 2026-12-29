parent = status(Path('/proc/self')).get('Seccomp_filters')
levels=[]
for proc in Path('/proc').glob('[0-9]*'):
    try:
        args=(proc/'cmdline').read_bytes().replace(b'\0',b' ').split()
        if b'--type=renderer' in args:
            info=status(proc)
            assert info['NoNewPrivs']=='1' and int(info['CapEff'],16)==0
            assert b'--no-sandbox' not in args and info['Seccomp']=='2'
            levels.append(info.get('Seccomp_filters'))
    except FileNotFoundError:
        continue
assert levels, 'renderer missing'
assert checks['network']==['lo'] and checks['socketHidden'] and checks['uid']==1000
assert int(checks['caps'],16)==0 and checks['nnp']=='1'
print(json.dumps(dict(renderers=len(levels),extraFilter=(
      all(int(x)>int(parent) for x in levels) if parent and all(levels) else None))))
