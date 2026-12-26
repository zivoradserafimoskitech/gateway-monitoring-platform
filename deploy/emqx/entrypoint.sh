#!/bin/sh
# Writes the broker account of the platform from the environment, then starts
# EMQX. EMQX reads its built-in user database from a CSV file, and a password
# does not belong in a file that is committed or mounted from the repository.
set -eu

: "${MQTT_USERNAME:?set MQTT_USERNAME}"
: "${MQTT_PASSWORD:?set MQTT_PASSWORD}"

# The value lands in one CSV field. A comma, quote or newline would shift the
# columns and could turn the account into something nobody asked for.
case "$MQTT_USERNAME$MQTT_PASSWORD" in
  *[,\"\'\\]* | *"
"*)
    echo "MQTT_USERNAME and MQTT_PASSWORD must not contain commas, quotes, backslashes or line breaks" >&2
    exit 1
    ;;
esac

umask 077
printf 'user_id,password,is_superuser\n%s,%s,false\n' "$MQTT_USERNAME" "$MQTT_PASSWORD" \
  > /opt/emqx/data/platform-user.csv
unset MQTT_PASSWORD

exec /usr/bin/docker-entrypoint.sh /opt/emqx/bin/emqx foreground
