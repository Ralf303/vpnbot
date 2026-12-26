#!/usr/bin/python3
import base64, json, os, re, socket, subprocess as sp, sys, time
from pathlib import Path
p=Path('/etc/amneziawg/awg-pilot')
dev='awg-pilot'
sock='/var/run/amneziawg/'+dev+'.sock'
marker='awg-pilot-ralfy-v1'
nft='/usr/sbin/nft'
def rules(apply=False, check=False):
    chains=('input','forward','nat')
    todo=[]
    for chain in chains:
        r=sp.run([nft,'-a','list','chain','inet','vpn_exit',chain],text=True,capture_output=True)
        if r.returncode:
            if apply:raise RuntimeError('missing vpn_exit chain')
            continue
        for line in r.stdout.splitlines():
            if 'comment "'+marker+'"' not in line:continue
            handle=re.search(r'# handle (\d+)$',line)
            if not handle:raise RuntimeError('missing handle')
            todo.append('delete rule inet vpn_exit %s handle %s'%(chain,handle.group(1)))
    if apply:
        entries=[
            ('input','iifname "ens3" ip daddr 48.102.248.112 udp dport 443 counter accept'),
            ('input','iifname "awg-pilot" ip saddr 10.247.26.2 ip daddr 10.247.26.1 icmp type echo-request counter accept'),
            ('forward','iifname "awg-pilot" ip saddr 10.247.26.2 oifname "ens3" ip daddr != { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/3 } counter accept'),
            ('forward','iifname "ens3" oifname "awg-pilot" ip daddr 10.247.26.2 ct state established,related counter accept'),
            ('nat','iifname "awg-pilot" ip saddr 10.247.26.2 oifname "ens3" counter masquerade')]
        todo+=['insert rule inet vpn_exit '+ch+' '+entry+' comment "'+marker+'"' for ch,entry in entries]
    if todo:
        sp.run([nft]+(['-c'] if check else [])+['-f','-'],input='\n'.join(todo)+'\n',text=True,check=True)
def uapi(msg):
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(4)
        s.connect(sock)
        s.sendall((msg+'\n\n').encode('ascii'))
        buf=b''
        while not buf.endswith(b'\n\n'):
            data=s.recv(8192)
            if not data or len(buf)>1048576:raise ValueError('bad UAPI response')
            buf+=data
        if not buf.endswith(b'errno=0\n\n'):raise RuntimeError('UAPI request failed')
        return buf.decode('ascii').splitlines()
def key(name):
    val=base64.b64decode((p/name).read_text().strip(),validate=True)
    if len(val)!=32:raise ValueError('bad key length')
    return val.hex()
def setup():
    if Path('/proc/sys/net/ipv4/ip_forward').read_text().strip()!='1':raise RuntimeError('forwarding disabled')
    for i in range(100):
        if Path(sock).exists() and Path('/sys/class/net/'+dev).exists():break
        time.sleep(.05)
    opts=(p/'settings').read_text().strip()
    uapi('set=1\nprivate_key='+key('server.key')+'\nlisten_port=443\nreplace_peers=true\n'+opts+'\npublic_key='+key('client.pub')+'\nallowed_ip=10.247.26.2/32')
    sp.run(['/usr/sbin/ip','addr','replace','10.247.26.1/30','dev',dev],check=True)
    sp.run(['/usr/sbin/ip','link','set','dev',dev,'mtu','1280','up'],check=True)
    rules(True)
def status():
    vals=uapi('get=1')
    # Owner heartbeat must only report the original key, even with other peers.
    header=[]
    owner=[]
    current=None
    owner_key=key('client.pub')
    for line in vals:
        if line.startswith('public_key='):
            current=line[11:]
        if current is None:header.append(line)
        elif current==owner_key:owner.append(line)
    if 'listen_port=443' not in header or 'allowed_ip=10.247.26.2/32' not in owner:raise ValueError('unexpected owner or port')
    vals=header+owner
    print('one verified client')
    for s in vals:
        if s.startswith(('listen_port=','allowed_ip=','last_handshake_time_sec=','tx_bytes=','rx_bytes=','s1=','s2=','s3=','s4=','jc=')):print(s)
if __name__=='__main__':
    os.umask(0o077)
    {'setup':setup,'status':status,'stop':rules,'check':lambda:rules(True,True),'rules':lambda:rules(True)}[sys.argv[1]]()
