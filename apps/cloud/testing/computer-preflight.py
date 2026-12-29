"""Read-only Linux VM checks. Does not create VMs or modify cluster configuration."""
import fcntl
import json
import os
import platform
import shutil
from pathlib import Path

def kvm():
    try:
        with open('/dev/kvm', 'r+b', buffering=0) as dev:
            return fcntl.ioctl(dev, 0xAE00, 0)  # KVM_GET_API_VERSION
    except OSError as exc:
        return exc.strerror

flags = set(Path('/proc/cpuinfo').read_text().split())
api = kvm()
print(json.dumps({
    'arch': platform.machine(), 'kernel': platform.release(),
    'cpuCount': os.cpu_count(),
    'memKiB': int(Path('/proc/meminfo').read_text().split()[1]),
    'x86Virtualization': sorted({'svm', 'vmx'} & flags),
    'kvmApi': api, 'kvmReady': api == 12,
    'tun': os.access('/dev/net/tun', os.R_OK | os.W_OK),
    'unifiedCgroup': Path('/sys/fs/cgroup/cgroup.controllers').is_file(),
    'commands': {k: bool(shutil.which(k)) for k in
                 ('docker', 'kubectl', 'containerd', 'firecracker', 'go', 'runsc')},
}, sort_keys=True))
