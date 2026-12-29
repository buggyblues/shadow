#!/bin/sh
# Run on the recovery Mac. Only recipient.asc is needed by the backup host.
set -eu
umask 077
home=${1:?Supply a new private directory on the recovery machine}
case "$home" in /*) ;; *) exit 2 ;; esac
mkdir -p "$(dirname "$home")"
mkdir -m 700 "$home"
export GNUPGHOME="$home/gnupg"
mkdir -m 700 "$GNUPGHOME"
trap 'gpgconf --kill gpg-agent >/dev/null 2>&1 || true' EXIT
generate() {
  gpg --no-options --batch --pinentry-mode loopback --passphrase '' "$@"
}
generate --quick-generate-key 'Ninoid infrastructure recovery' ed25519 cert 0
fingerprint=$(gpg --batch --with-colons --list-keys | awk -F: '$1=="fpr"{print $10;exit}')
test "${#fingerprint}" -eq 40
generate --quick-add-key "$fingerprint" cv25519 encr 0
gpg --batch --armor --export "$fingerprint" > "$home/recipient.asc"
generate --armor --export-secret-keys "$fingerprint" > "$home/recovery.asc"
test -s "$home/recovery.asc"
test -s "$home/recipient.asc"
printf '%s\n' "$fingerprint" > "$home/fingerprint"
printf 'Created recovery key %s. Transfer only recipient.asc.\n' "$fingerprint"
