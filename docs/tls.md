# TLS configuration (v7/C3)

Two surfaces can carry TLS: **gateway → MQTT broker** (mqtts) and **browser → web app** (HTTPS via reverse proxy).

## 1. MQTT over TLS (mqtts://)

The embedded broker (`scripts/broker.ts`) starts a TLS listener **whenever cert files exist**:

| Env var | Default | Meaning |
|---|---|---|
| `MQTT_TLS_KEY` | `certs/dev.key` | private key path |
| `MQTT_TLS_CERT` | `certs/dev.crt` | certificate path |
| `MQTT_TLS_PORT` | `8883` | TLS listener port |
| `MQTT_TLS` | `1` | set `0` to force-disable even when certs exist |

### Development (self-signed)

```bash
scripts/gen-dev-certs.sh certs localhost   # CN=localhost, SAN localhost+127.0.0.1, 825 days
npx tsx scripts/broker.ts                  # now logs "aedes TLS listening on 0.0.0.0:8883 (mqtts)"
```

Self-signed certs are rejected by default MQTT clients — gateways must either
**pin the CA** (upload `dev.crt` as trusted CA, preferred) or disable
verification (`rejectUnauthorized=false`, dev only).

Verified by `scripts/probe-v7-tls.ts`: pinned-CA strict connect works, no-CA
connect is rejected (`self-signed certificate`), pub/sub roundtrip over mqtts,
plaintext 1883 unaffected.

### Production

`docker-compose.prod.yml` ends TLS at nginx, with one certificate for the web
application (443) and the gateways (8883): `deploy/certs/fullchain.pem` and
`deploy/certs/privkey.pem`. `deploy/init.sh` creates a self-signed pair so that
the stack starts; replace it. After a renewal:

```bash
docker compose -f docker-compose.prod.yml exec nginx nginx -s reload
```

nginx passes the gateway's address on to EMQX (PROXY protocol), so the broker's
logs show the gateway, not the proxy. Plain MQTT on 1883 is published on the
server itself only; `MQTT_PLAIN_BIND` opens it on another address, meant for a
VPN or a private APN, because it carries gateway passwords in the clear.

TLS protects the channel; the account of each gateway (`docs/commissioning.md`)
says who it is and limits it to its own topics.

### External broker

With `MQTT_URL` pointing at a managed broker, use an `mqtts://` URL. It must
allow the platform's account to subscribe to `$share/enertrek/#` — `/readyz`
and `enertrek_mqtt_subscribed` say whether it does.

## 2. HTTPS for the web app without the compose stack (Caddy)

Terminate TLS at a reverse proxy in front of the app (`:3000`). Sample
`Caddyfile`:

```caddyfile
enertrek.example.com {
    reverse_proxy 127.0.0.1:3000
    # automatic Let's Encrypt certificates
    encode zstd gzip
}

# Optional: protect the Prometheus endpoint (it is intentionally unauthenticated)
enertrek.example.com {
    @metrics path /metrics
    basic_auth @metrics {
        metrics <bcrypt-hash>   # caddy hash-password
    }
    reverse_proxy 127.0.0.1:3000
}
```

Nginx/Traefik equivalents work the same way: proxy to `127.0.0.1:3000`, and
restrict `/metrics` if the port is reachable beyond localhost.
