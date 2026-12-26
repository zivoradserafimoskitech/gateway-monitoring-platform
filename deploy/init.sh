#!/bin/sh
# Prepares a machine for docker-compose.prod.yml: .env with random secrets, and
# a self-signed certificate so that nginx can start. Safe to run again: it never
# changes a value or a certificate that is already there.
set -eu
cd "$(dirname "$0")/.."

umask 077
if [ ! -f .env ]; then
  cp .env.production.example .env
  echo "created .env"
fi
for key in MYSQL_ROOT_PASSWORD MYSQL_PASSWORD TIMESCALE_PASSWORD MQTT_PASSWORD EMQX_ADMIN_PASSWORD EMQX_COOKIE MFA_ENCRYPTION_KEY; do
  if grep -q "^$key=$" .env; then
    # Hex only, so it is safe inside a URL, a CSV file and a shell.
    value=$(openssl rand -hex 32)
    sed -i.bak "s/^$key=\$/$key=$value/" .env && rm -f .env.bak
    echo "generated $key"
  elif ! grep -q "^$key=" .env; then
    echo "$key=$(openssl rand -hex 32)" >> .env
    echo "generated $key"
  fi
done

host=$(sed -n 's#^PUBLIC_URL=https\{0,1\}://\([^/:]*\).*#\1#p' .env | head -n 1)
mkdir -p deploy/certs
if [ ! -f deploy/certs/fullchain.pem ] || [ ! -f deploy/certs/privkey.pem ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
    -subj "/CN=${host:-localhost}" -addext "subjectAltName=DNS:${host:-localhost},DNS:localhost" \
    -keyout deploy/certs/privkey.pem -out deploy/certs/fullchain.pem 2>/dev/null
  chmod 644 deploy/certs/fullchain.pem
  echo "created a SELF-SIGNED certificate for ${host:-localhost} in deploy/certs — replace it with a real one"
fi

case "$(grep '^PUBLIC_URL=' .env)$(grep '^ADMIN_EMAIL=' .env)" in
  *example.com*) echo "now set PUBLIC_URL and ADMIN_EMAIL in .env" ;;
esac
