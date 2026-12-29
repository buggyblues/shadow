# Only interactive shells get writable tools. Keep control processes on
# the immutable image, independent of the drive and the network policy.
if [ "${NINOID_DRIVE:-}" = 1 ]; then
    export NINOID_PROJECTS=/projects NINOID_SCRATCH=/scratch
    export PYTHONUSERBASE=/projects/.tools/python PIP_DISABLE_PIP_VERSION_CHECK=1
    export NPM_CONFIG_PREFIX=/projects/.tools/node
    export PATH="/opt/ninoid-python/bin:$PATH:$PYTHONUSERBASE/bin:$NPM_CONFIG_PREFIX/bin"
elif [ "${COMPUTER_PUBLIC_HTTPS:-}" = 1 ] && [ -w /scratch ]; then
    export NINOID_SCRATCH=/scratch
    export PYTHONUSERBASE=/scratch PIP_DISABLE_PIP_VERSION_CHECK=1
    export NPM_CONFIG_PREFIX=/scratch
    export PATH="/opt/ninoid-python/bin:$PATH:/scratch/bin"
fi
