# Deploy su un server remoto

Questa cartella contiene quanto serve per far girare il server MCP HTTP (`src/http.ts`) su una macchina Linux e tenere la wiki aggiornata partendo da git. Il codice del server non cambia: qui ci sono solo script, unit systemd, un Dockerfile e un receiver di webhook opzionale.

## Architettura

```
 locale                         GitHub (repo privato)               server remoto
 ------                         ---------------------               -------------
 commit + push  ───────────►    origin/main  ◄── git fetch ───────  wiki-sync.timer (ogni ~90 s)
                                     │                                    │
                                     └── webhook push ─► wiki-webhook ────┤  (acceleratore, opzionale)
                                                                          ▼
                                                          sync-wiki.sh: fetch + reset --hard
                                                                          ▼
                                                    checkout di sola lettura (wiki/, opz. raw/)
                                                                          ▼
                                                     wiki-mcp-http  ◄── reverse proxy TLS ◄── client MCP
```

- **Git è l'unico canale.** La wiki si scrive in locale (con il server MCP stdio, che ha i tool di scrittura), si fa commit e push. Il server remoto non riceve mai contenuti in altro modo e non ha tool di scrittura.
- **Il checkout è di sola lettura.** `sync-wiki.sh` fa `git fetch` + `git reset --hard origin/main`, mai un merge: eventuali modifiche locali sul server vengono scartate e il checkout converge sempre al remoto, anche dopo un force-push. Il checkout è scritto dall'utente `wikisync`; il server gira come `wikimcp` e lo vede con `ReadOnlyPaths`. Questo resta vero anche con la scrittura remota (`writes`): il server non scrive mai il checkout, fa commit sul repo con l'API di GitHub, e il commit arriva al checkout per la stessa strada di ogni altra modifica.
- **Il timer è la base, il webhook un acceleratore.** Il timer sincronizza ogni 90 secondi circa (con jitter) e basta da solo. Il webhook, se lo attivi, riduce il ritardo a pochi secondi; se salta, il timer rimedia.
- **Flusso:** committo e pusho da locale, entro un paio di minuti (pochi secondi col webhook) il remoto ha le stesse pagine.
- Per default il checkout è sparse e contiene solo `wiki/`. `raw/` si porta solo se serve (`WIKI_INCLUDE_RAW=true`), tipicamente insieme a `MCP_HTTP_EXPOSE_RAW=true`: vedi la sezione «Accesso remoto» del README principale.

Contenuto della cartella:

| File | A cosa serve |
| --- | --- |
| `sync-wiki.sh` | sincronizza il checkout con `origin/main` (primo clone incluso) |
| `sync-loop.sh` | ciclo di sincronizzazione per il sidecar Docker |
| `systemd/wiki-mcp-http.service` | il server HTTP |
| `systemd/wiki-sync.service`, `wiki-sync.timer` | sincronizzazione periodica |
| `systemd/wiki-webhook.service` | receiver del webhook (opzionale) |
| `webhook/webhook-sync.mjs` | receiver del webhook GitHub, senza dipendenze npm |
| `docker-compose.example.yml` | alternativa Docker (con `Dockerfile` nella radice) |

## Installazione con systemd

Percorsi usati dalle unit: applicazione in `/opt/wiki-mcp-api`, configurazione in `/etc/wiki-mcp/`, checkout in `/var/lib/wiki-mcp/checkout` (creato da systemd). Se li cambi, aggiorna le unit.

### 1. Utenti di servizio

Due utenti senza shell né home: uno scrive il checkout, l'altro lo legge.

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin wikisync
sudo useradd --system --no-create-home --shell /usr/sbin/nologin wikimcp
sudo mkdir -p /etc/wiki-mcp
```

### 2. Il codice

Serve Node 24 e git.

```bash
sudo git clone https://github.com/minnogit/wiki-mcp-api.git /opt/wiki-mcp-api
cd /opt/wiki-mcp-api
sudo npm ci
sudo npm run build
sudo npm prune --omit=dev
```

### 3. Deploy key di sola lettura per il repo privato

```bash
sudo ssh-keygen -t ed25519 -N '' -C 'wiki-mcp deploy key' -f /etc/wiki-mcp/deploy_key
sudo chown wikisync:wikisync /etc/wiki-mcp/deploy_key
sudo chmod 600 /etc/wiki-mcp/deploy_key
sudo cat /etc/wiki-mcp/deploy_key.pub
```

Su GitHub, nel repo della wiki: Settings → Deploy keys → Add deploy key, incolla la chiave pubblica e **lascia deselezionato «Allow write access»**. Il server non deve poter scrivere sul repo.

### 4. Configurazione

`/etc/wiki-mcp/sync.env` (sincronizzazione, letto anche dal webhook):

```bash
WIKI_REPO_URL=git@github.com:ORGANIZZAZIONE/wiki-privata.git
WIKI_BRANCH=main
WIKI_CHECKOUT=/var/lib/wiki-mcp/checkout
WIKI_SSH_KEY=/etc/wiki-mcp/deploy_key
# WIKI_INCLUDE_RAW=true
```

`/etc/wiki-mcp/http.env` (server HTTP):

```bash
MCP_HTTP_TOKENS_FILE=/etc/wiki-mcp/tokens.json
# in alternativa (o in aggiunta) al file, il token unico legacy:
# MCP_HTTP_TOKEN=<openssl rand -hex 32>
# opzionale, in aggiunta: JWT Bearer da un IdP OIDC (es. Keycloak), vedi README principale
# MCP_JWT_JWKS_URL=https://sso.example.com/realms/wiki/protocol/openid-connect/certs
# MCP_JWT_ISSUER=https://sso.example.com/realms/wiki
# MCP_JWT_AUDIENCE=wiki-mcp
# MCP_JWT_GROUPS_CLAIM=realm_access.roles
# MCP_JWT_WIKIS / MCP_JWT_PROPOSE valgono solo per le wiki senza `access` in wikis.json;
# l'accesso per gruppo (read/propose) si dichiara per wiki in WIKI_CONFIG, vedi README principale
MCP_HTTP_HOST=127.0.0.1
MCP_HTTP_PORT=3000
WIKI_PATH=/var/lib/wiki-mcp/checkout/wiki
RAW_PATH=/var/lib/wiki-mcp/checkout/raw
WIKI_DOMAIN=Questa wiki documenta il dominio di ...
WIKI_TZ=Europe/Rome
# MCP_HTTP_EXPOSE_RAW=true
# Log, audit e metriche (vedi «Log, audit e metriche» sotto): tutti opzionali
# LOG_LEVEL=info
# MCP_METRICS_TOKEN=<openssl rand -hex 32>
# AUDIT_LOG_FILE=/var/log/wiki-mcp/audit.log
```

```bash
sudo chown root:wikimcp /etc/wiki-mcp/http.env && sudo chmod 640 /etc/wiki-mcp/http.env
sudo chown root:wikisync /etc/wiki-mcp/sync.env && sudo chmod 640 /etc/wiki-mcp/sync.env
```

Il token unico, se lo usi, non va committato né messo nelle unit: sta solo in `http.env`.

#### File dei token per utente

Con `MCP_HTTP_TOKENS_FILE` ogni utente ha il suo token (vedi «Token per utente» nel README principale). Il file contiene solo hash, ma va comunque tenuto stretto:

```bash
cd /opt/wiki-mcp-api
sudo touch /etc/wiki-mcp/tokens.json
sudo chown root:wikimcp /etc/wiki-mcp/tokens.json && sudo chmod 640 /etc/wiki-mcp/tokens.json
echo '[]' | sudo tee /etc/wiki-mcp/tokens.json >/dev/null
sudo MCP_HTTP_TOKENS_FILE=/etc/wiki-mcp/tokens.json node dist/cli/token.js create --user alice --wikis hr
sudo MCP_HTTP_TOKENS_FILE=/etc/wiki-mcp/tokens.json node dist/cli/token.js list
sudo MCP_HTTP_TOKENS_FILE=/etc/wiki-mcp/tokens.json node dist/cli/token.js revoke <id>
```

- **Chi scrive e chi legge.** Il file lo modifica l'amministratore col CLI (root); il servizio, che gira come `wikimcp`, lo legge via gruppo (`root:wikimcp`, `0640`). Il CLI riscrive il file in modo atomico mantenendo modo e proprietario, quindi dopo un `revoke` fatto da root il servizio continua a poterlo leggere. Il servizio non scrive mai il file.
- **Le unit non cambiano.** `/etc` è leggibile con `ProtectSystem=strict`, e non serve scrittura. Non serve riavviare: il servizio rilegge il file da solo (controllo ogni 2 secondi circa), una revoca vale subito dopo. Se il file diventa invalido, il servizio tiene l'ultima versione valida e lo scrive in `journalctl -u wiki-mcp-http.service`.
- **Con Docker** monta il file in sola lettura nel servizio `mcp` (es. `- ./tokens.json:/etc/wiki-mcp/tokens.json:ro`) e imposta `MCP_HTTP_TOKENS_FILE`. Un bind mount di un singolo file dopo un `rename` atomico dell'host può continuare a mostrare il vecchio file: monta la **cartella** che lo contiene.
- **Backup.** Includi `/etc/wiki-mcp/tokens.json` nei backup di configurazione: contiene gli hash, non i token, quindi un backup non dà accesso a nessuno, ma perderlo significa riemettere tutti i token. Non va nel repo della wiki.
- Il token in chiaro viene stampato una sola volta da `create`: consegnalo a chi lo userà e non copiarlo in ticket o chat.

### 5. Unit e avvio

```bash
sudo cp /opt/wiki-mcp-api/deploy/systemd/wiki-*.service /opt/wiki-mcp-api/deploy/systemd/wiki-sync.timer /etc/systemd/system/
sudo systemctl daemon-reload

# primo clone, a mano, per vedere subito eventuali errori di chiave o di URL
sudo systemctl start wiki-sync.service
journalctl -u wiki-sync.service -n 20 --no-pager

sudo systemctl enable --now wiki-sync.timer wiki-mcp-http.service
```

Se il repo della wiki è stato clonato per la prima volta con un URL SSH, `StrictHostKeyChecking=accept-new` registra la chiave di GitHub al primo accesso, in `/var/lib/wiki-mcp/.ssh/known_hosts`.

### 6. Reverse proxy con TLS (esempio Caddy)

Il server ascolta solo su `127.0.0.1`: non gestisce HTTPS e non va esposto direttamente. Caddy ottiene e rinnova il certificato da solo.

```caddyfile
wiki.example.com {
    # il webhook (passo 7) ha il proprio percorso; il resto va al server MCP
    handle /webhook {
        reverse_proxy 127.0.0.1:9000
    }
    handle {
        reverse_proxy 127.0.0.1:3000 {
            # risposte in streaming: niente buffering
            flush_interval -1
        }
    }
}
```

Il DNS di `wiki.example.com` deve puntare al server e le porte 80/443 devono essere raggiungibili. Con nginx o un tunnel Cloudflare vale lo stesso schema: TLS davanti, `127.0.0.1:3000` dietro.

### 7. Webhook GitHub (opzionale)

`/etc/wiki-mcp/webhook.env`:

```bash
WEBHOOK_SECRET=<openssl rand -hex 32>
WEBHOOK_BRANCH=main
WEBHOOK_PORT=9000
```

```bash
sudo chown root:wikisync /etc/wiki-mcp/webhook.env && sudo chmod 640 /etc/wiki-mcp/webhook.env
sudo systemctl enable --now wiki-webhook.service
```

Su GitHub, nel repo della wiki: Settings → Webhooks → Add webhook:

- Payload URL: `https://wiki.example.com/webhook`
- Content type: `application/json`
- Secret: lo stesso `WEBHOOK_SECRET`
- Events: solo «Just the push event»

Il receiver verifica la firma HMAC SHA-256 (`X-Hub-Signature-256`, confronto a tempo costante), ignora i push su branch diversi da `WEBHOOK_BRANCH` ed esegue `sync-wiki.sh` con `execFile`, senza shell. Se una sincronizzazione è in corso, ne accoda al massimo una successiva: più push ravvicinati si fondono. Ascolta solo su `127.0.0.1`.

## Installazione con Docker

`docker-compose.example.yml` avvia due container dalla stessa `Dockerfile`: `sync` (target `sync`, con git e `sync-loop.sh`) scrive il checkout in un volume, `mcp` lo monta in sola lettura ed espone il server su `127.0.0.1:3000`. Dentro il container il server ascolta su `0.0.0.0` (`MCP_HTTP_HOST`), perché altrimenti la porta pubblicata non sarebbe raggiungibile; la pubblicazione sul solo loopback dell'host mantiene la stessa esposizione dell'installazione systemd.

```bash
cd deploy
cp docker-compose.example.yml docker-compose.yml
cp ../.env.example .env.mcp          # lascia solo MCP_HTTP_TOKENS_FILE (o MCP_HTTP_TOKEN) e le variabili che ti servono
# metti la deploy key in deploy/deploy_key (chmod 600, leggibile dall'uid 1000)
docker compose up -d --build
docker compose ps                    # lo stato di salute arriva da /healthz
```

L'immagine contiene solo il codice compilato e le dipendenze di produzione, gira come utente non root e non contiene la wiki. Il reverse proxy TLS si configura come sopra.

## Più wiki sullo stesso server

Una sola istanza serve più wiki (`WIKI_CONFIG`, vedi README principale). Dal lato deploy cambia poco: ogni wiki è un checkout a sé, e `sync-wiki.sh` ne gestisce uno per volta, quindi si lancia una volta per wiki con variabili diverse. Gli script non cambiano.

1. Un `sync-<nome>.env` per wiki, con `WIKI_CHECKOUT` e `WIKI_REPO_URL` (e se serve `WIKI_SSH_KEY`, `WIKI_BRANCH`, `WIKI_INCLUDE_RAW`) diversi, ad esempio `WIKI_CHECKOUT=/var/lib/wiki-mcp/hr`. Il lock di default è `<checkout>.lock`, quindi sincronizzazioni di wiki diverse non si bloccano a vicenda.
2. Con systemd, una coppia di unit per wiki: copia `wiki-sync.service` e `wiki-sync.timer` in `wiki-sync-<nome>.service` / `.timer`, cambia `EnvironmentFile=` con `sync-<nome>.env` e `Unit=`/`Description=` di conseguenza, poi `systemctl enable --now wiki-sync-<nome>.timer`. Le unit condividono `StateDirectory=wiki-mcp`, quindi i checkout stanno tutti sotto `/var/lib/wiki-mcp` e restano leggibili dal server (`ReadOnlyPaths`). Il webhook (passo 7) lancia un solo `sync-wiki.sh`: con più wiki resta valido per quella del suo `sync.env`, per le altre basta il timer (o un secondo receiver con la sua porta e il suo `.env`).
3. Con Docker, un servizio `sync` per wiki nel compose, ciascuno con `WIKI_CHECKOUT` e `WIKI_REPO_URL` propri e un proprio volume (o la stessa radice con sottocartelle), tutti montati in sola lettura nel servizio `mcp`.
4. Un `wikis.json` accanto a `http.env` (es. `/etc/wiki-mcp/wikis.json`) con i percorsi dei checkout, e `WIKI_CONFIG=/etc/wiki-mcp/wikis.json` in `http.env` al posto di `WIKI_PATH`/`RAW_PATH`/`WIKI_DOMAIN`/`WIKI_TZ`:

```json
[
  { "name": "hr", "wikiPath": "/var/lib/wiki-mcp/hr/wiki", "domain": "...", "tz": "Europe/Rome" },
  { "name": "it", "wikiPath": "/var/lib/wiki-mcp/it/wiki" }
]
```

Il reverse proxy non cambia (stessa porta). I client usano `https://wiki.example.com/mcp/<name>`. Con i token per utente (`MCP_HTTP_TOKENS_FILE`) ogni token vede solo le wiki che gli sono abilitate; il token unico legacy vale per tutte, quindi con wiki a riservatezza diversa non usarlo. Il Dockerfile resta com'è: `WIKI_PATH`/`RAW_PATH` impostate nell'immagine vengono semplicemente ignorate quando `WIKI_CONFIG` è presente.

## Scritture e proposte da remoto (token GitHub)

> **Migrazione del `wikis.json`.** Il repository ora si dichiara nel blocco `github`, condiviso da scritture e proposte; `proposals` contiene solo i limiti. Prima: `"proposals": { "repo": "org/wiki", "baseBranch": "main", "labels": ["x"] }`. Ora: `"github": { "repo": "org/wiki", "branch": "main" }, "proposals": { "labels": ["x"] }`. Con il formato vecchio il servizio non parte e l'errore indica il campo.

Se una wiki abilita `writes` o `proposals` in `wikis.json` (vedi «Scrittura remota» e «Proposte di modifica da remoto» nel README principale), il server fa commit (scritture) o apre pull request (proposte) sul repo della wiki. Serve un **token GitHub dedicato**, diverso dalla deploy key del sync: la deploy key resta di sola lettura e serve solo a `wiki-sync`; il token è un'altra credenziale, con un altro scopo, e va tenuta a parte.

1. Crea un account (o una GitHub App) per il bot e un **fine-grained personal access token** limitato al solo repo della wiki, con **Contents: Read and write** (scritture e proposte) e **Pull requests: Read and write** (solo se ci sono le proposte), e scadenza breve.
2. Mettilo in `/etc/wiki-mcp/http.env`, con il nome indicato da `tokenEnv` (default `GITHUB_TOKEN`). Il file contiene ora un segreto di scrittura: permessi stretti, leggibile solo da root e dal gruppo del servizio.

```bash
# /etc/wiki-mcp/http.env
GITHUB_TOKEN=github_pat_...
```

```bash
sudo chown root:wikimcp /etc/wiki-mcp/http.env && sudo chmod 0600 /etc/wiki-mcp/http.env   # root lo legge comunque; systemd carica EnvironmentFile come root
```

   `EnvironmentFile=` lo legge systemd (come root) prima di avviare il processo come `wikimcp`: lo `0600` basta e il servizio non ha bisogno di leggere il file. Se invece usi `0640 root:wikimcp` per altre ragioni va bene, ma niente `others`. Non copiare il token in unit, nel `wikis.json` o nel repo. Con Docker passalo con `env_file` o un secret, non con `environment:` nel compose committato.
3. Nel `wikis.json` indica il blocco `github`: `repo`, `branch` (lo stesso seguito dal sync, `WIKI_BRANCH`) e `pathPrefix` (la cartella delle pagine dentro il repo: se `WIKI_PATH` è `<checkout>/wiki` è `wiki/`, che è il default); poi `writes: {}` e/o `proposals: {}`. Riavvia con `sudo systemctl restart wiki-mcp-http.service`: il log di avvio dice `scrittura attiva` e/o `wikiProposePage attivo` per ogni wiki abilitata. Se la variabile manca, il servizio non parte e l'errore la nomina.
4. Dai il permesso ai singoli token: `node dist/cli/token.js create --user alice --wikis hr --write hr` (scrittura diretta) o `--propose hr` (proposte). Senza, nessuno scrive né propone.
5. **Con `writes` attiva il webhook** (sezione 7): GitHub invia l'evento `push` anche per i commit fatti via API, quindi il checkout si riallinea in pochi secondi dopo ogni scrittura. Senza webhook funziona lo stesso (il timer passa ogni 90 secondi circa e nel frattempo il server mostra le pagine scritte da una copia in memoria), ma i client che leggono da altre repliche o dopo un riavvio vedono la versione vecchia più a lungo.

**Rotazione.** Crea il nuovo token su GitHub, sostituisci il valore in `http.env`, `sudo systemctl restart wiki-mcp-http.service` (la variabile si legge solo all'avvio; il riavvio non perde dati: le sessioni MCP si riaprono), poi revoca il vecchio token. Se il token è trapelato revocalo subito su GitHub: le proposte si fermano con l'errore «il server non riesce ad accedere al repository delle proposte», le PR già aperte restano. Controlla anche i branch `proposta/...` e le PR aperte dal bot.

**Il merge e il sync.** Il tool non fa merge. La PR la unisce una persona; il timer (o il webhook) del sync porta poi `main` nel checkout, e solo allora la pagina è visibile da `wikiReadPage`. Il ritardo tra merge e visibilità è quello del sync: finché non è passato, un'altra proposta sulla stessa pagina nuova viene rifiutata come «percorso non consentito» (`not-synced` nell'audit).

**Consigliato sul repo della wiki** (impostazioni GitHub, non del server):

- *Branch protection* su `main`: PR obbligatoria con almeno una revisione approvata, nessun push diretto del bot (il bot scrive solo branch `proposta/...`). Senza protezione chiunque abbia scrittura sul repo può unire senza revisione. **Con `writes` questa regola blocca le scritture**: il bot deve poter aggiornare `main` direttamente, quindi va messo nella lista di eccezioni (bypass) della protezione o del ruleset, oppure si rinuncia a `writes` e si resta sulle proposte. Il tool, se il branch rifiuta il commit, risponde con un messaggio «branch protetto».
- Un file `CODEOWNERS` che assegni la revisione delle pagine riservate (e di `.github/`) a chi ne è responsabile, con «Require review from Code Owners». Il server controlla solo che il proponente possa scrivere la pagina: la sostanza la giudica chi rivede.
- Una regola sui nomi dei branch o un'azione che chiuda le PR di proposta rimaste ferme da troppo tempo: il tetto `maxOpenPulls` si libera solo quando le PR vengono chiuse o unite.
- La rete in uscita del server deve poter raggiungere `api.github.com` (o il tuo `apiUrl`) in HTTPS; l'unit systemd esistente lo consente (`AF_INET`/`AF_INET6`).

## Collegare un client MCP remoto

Il server parla MCP su HTTP e richiede `Authorization: Bearer <token>` (il proprio token, o il legacy `MCP_HTTP_TOKEN`) su ogni richiesta, all'URL `https://wiki.example.com/mcp/<name>`. Con una sola wiki configurata (anche senza `WIKI_CONFIG`, dove si chiama `default`) vale anche l'alias `https://wiki.example.com/mcp`; con più wiki l'alias risponde 404. Gli esempi di configurazione del client qui sotto usano l'alias.

Claude Code:

```bash
claude mcp add --transport http wiki-remota https://wiki.example.com/mcp \
  --header "Authorization: Bearer $MCP_HTTP_TOKEN"
```

Oppure in `.mcp.json`:

```json
{
  "mcpServers": {
    "wiki-remota": {
      "type": "http",
      "url": "https://wiki.example.com/mcp",
      "headers": { "Authorization": "Bearer ${MCP_HTTP_TOKEN}" }
    }
  }
}
```

Tieni il token in una variabile d'ambiente, non nel file. Da remoto sono disponibili solo i tool di lettura delle pagine (più quelli sulle sorgenti se hai impostato `MCP_HTTP_EXPOSE_RAW=true`).

## Log, audit e metriche

Il server scrive su stdout una riga JSON per evento: log applicativi, `audit` (chi ha chiamato quale tool) e `auth` (accessi rifiutati). Schema degli eventi e variabili sono nel [README principale](../README.md#operatività-log-audit-e-metriche).

### Default: journald (systemd) e Docker

Senza altre impostazioni non c'è nulla da configurare: con systemd le righe finiscono in `journalctl -u wiki-mcp-http`, con Docker in `docker compose logs mcp`. La rotazione è quella di journald (`SystemMaxUse=`, `MaxRetentionSec=` in `/etc/systemd/journald.conf`) o del logging driver di Docker:

```yaml
    logging:
      driver: json-file
      options: { max-size: "20m", max-file: "10" }
```

```bash
journalctl -u wiki-mcp-http -o cat | jq -c 'select(.event=="audit") | {ts, user:.principal.user, wiki, tool, outcome}'
journalctl -u wiki-mcp-http -o cat --since "1 hour ago" | jq -c 'select(.event=="auth")'
```

Il journal non è un archivio di audit: se serve conservare l'audit a lungo o separarlo dai log applicativi, usa il file.

### Audit su file (`AUDIT_LOG_FILE`)

Il file è creato dal processo con permessi `0600` (proprietario `wikimcp`). La cartella la prepari tu, e con `ProtectSystem=strict` va dichiarata scrivibile nella unit:

```bash
sudo install -d -o wikimcp -g wikimcp -m 0750 /var/log/wiki-mcp
echo 'AUDIT_LOG_FILE=/var/log/wiki-mcp/audit.log' | sudo tee -a /etc/wiki-mcp/http.env
sudo sed -i 's|^#ReadWritePaths=/var/log/wiki-mcp|ReadWritePaths=/var/log/wiki-mcp|' /etc/systemd/system/wiki-mcp-http.service
sudo systemctl daemon-reload && sudo systemctl restart wiki-mcp-http
```

Solo in questo caso la unit cambia (`ReadWritePaths`); senza `AUDIT_LOG_FILE` resta com'è. Se il percorso non è scrivibile il servizio non parte e `journalctl -u wiki-mcp-http` dice quale file e perché (`AUDIT_LOG_FILE: non riesco a scrivere in ...`). Con il file, audit ed eventi `auth` vanno **solo** lì (sul journal restano i log applicativi); se il file dà errore a runtime il server lo segnala e ripiega su stdout, per non perdere righe.

Con Docker monta una cartella (non un singolo file, per la rotazione) scrivibile dall'uid 1000: `- /var/log/wiki-mcp:/var/log/wiki-mcp` e `AUDIT_LOG_FILE=/var/log/wiki-mcp/audit.log`.

### Rotazione (logrotate + SIGHUP)

Il servizio riapre il file quando riceve SIGHUP (`ExecReload` nella unit lo manda anche con `systemctl reload`). `/etc/logrotate.d/wiki-mcp`:

```
/var/log/wiki-mcp/audit.log {
    weekly
    rotate 12
    compress
    delaycompress
    missingok
    notifempty
    create 0600 wikimcp wikimcp
    sharedscripts
    postrotate
        systemctl kill -s HUP wiki-mcp-http.service
    endscript
}
```

`logrotate` rinomina il file e manda il segnale: il servizio chiude il vecchio (dopo aver scritto la coda) e apre `audit.log` nuovo, senza perdere righe. Provala con `sudo logrotate -f /etc/logrotate.d/wiki-mcp` e controlla che `audit.log` continui a crescere e `audit.log.1` no. Alternativa senza segnali, `copytruncate` al posto di `create`/`postrotate`: funziona (il file è in append) ma può perdere le righe scritte tra la copia e il troncamento. Con Docker, e dove non c'è systemd, `docker kill -s HUP <container>` o `kill -HUP <pid>` nel `postrotate`.

### Metriche

Con `MCP_METRICS_TOKEN` in `http.env`, `GET /metrics` risponde (Bearer) ed è raggiungibile dal proxy come qualunque altro percorso. Se Prometheus sta sulla stessa macchina, scrape su `127.0.0.1:3000` senza passare dal proxy; se passa dal proxy, `/metrics` è raggiungibile da chi ha il token, quindi nel Caddyfile limitalo agli IP di Prometheus (`@metrics path /metrics` + `remote_ip`). Esempio di scrape nel README principale.

## Verificare lo stato

```bash
# server vivo (non richiede token)
curl -fsS http://127.0.0.1:3000/healthz            # {"status":"ok"}
curl -fsS https://wiki.example.com/healthz         # attraverso il proxy

# autenticazione: 401 senza token, non-401 con token
curl -s -o /dev/null -w '%{http_code}\n' https://wiki.example.com/mcp/<name>
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $MCP_HTTP_TOKEN" https://wiki.example.com/mcp/<name>

# sincronizzazione
systemctl list-timers wiki-sync.timer
journalctl -u wiki-sync.service -n 20 --no-pager
git -C /var/lib/wiki-mcp/checkout log -1 --format='%h %cd %s'

# servizi
systemctl status wiki-mcp-http.service wiki-webhook.service
journalctl -u wiki-mcp-http.service -f

# metriche (se MCP_METRICS_TOKEN è impostato)
curl -fsS -H "Authorization: Bearer $MCP_METRICS_TOKEN" http://127.0.0.1:3000/metrics | head
```

Per confrontare il checkout con il remoto: `git -C /var/lib/wiki-mcp/checkout rev-parse --short HEAD` deve coincidere con `git ls-remote <url> refs/heads/main`.

## Risoluzione problemi

| Sintomo | Causa probabile e rimedio |
| --- | --- |
| `wiki-sync.service` fallisce con `Permission denied (publickey)` | la deploy key non è stata aggiunta al repo, o `WIKI_SSH_KEY` non è leggibile da `wikisync` (`ls -l /etc/wiki-mcp/deploy_key`). |
| `il checkout ... non esiste e WIKI_REPO_URL non è impostato` | manca `WIKI_REPO_URL` in `sync.env`. |
| `git fetch fallito ... branch inesistente` | `WIKI_BRANCH` non esiste nel remoto. |
| `lock ... non ottenuto` | un'altra sincronizzazione è bloccata (rete lenta?). Cerca `git` in esecuzione con `ps`; il lock si libera da solo quando il processo termina. |
| `wiki-mcp-http` esce subito con `Nessuna credenziale configurata` | né `MCP_HTTP_TOKENS_FILE`, né `MCP_HTTP_TOKEN`, né il JWT (`MCP_JWT_*`) in `http.env` (mancante o non leggibile da `wikimcp`). |
| `wiki-mcp-http` esce con `File dei token non valido` | il file ha un errore (JSON, campo sconosciuto, wiki inesistente in `WIKI_CONFIG`): l'errore indica la voce. A runtime lo stesso errore non ferma il servizio, che tiene l'ultima versione valida. |
| Un utente riceve `404` con il token giusto | la wiki non è tra le sue `wikis` (è voluto: è indistinguibile da una wiki inesistente). `list` mostra cosa è abilitato. |
| Il server parte ma le pagine non ci sono | `WIKI_PATH` non punta a `<checkout>/wiki`, oppure la prima sincronizzazione non è mai riuscita. |
| `wiki-mcp-http` esce con «proposals è configurato ma la variabile d'ambiente ... manca» | manca `GITHUB_TOKEN` (o il nome in `tokenEnv`) in `http.env`, o il file non è letto dall'unit. |
| `wikiProposePage` risponde «non riesce ad accedere al repository» | il token GitHub è scaduto, revocato o senza permessi Contents/Pull requests in scrittura sul repo; guarda `proposal-failed` nel journal (stato e tipo, mai il token). |
| `404` con il token giusto | con più wiki `/mcp` senza nome non esiste, e un nome non presente in `wikis.json` è sconosciuto: usa `/mcp/<name>`. |
| `wiki-mcp-http` esce subito con `WIKI_CONFIG non valido` | l'errore elenca la voce sbagliata (nome non valido o duplicato, campo sconosciuto, fuso inesistente). |
| `401` anche con il token | token diverso da quello in `http.env`, o il proxy non inoltra l'header `Authorization`. |
| Una modifica fatta a mano nel checkout sparisce | è voluto: ogni sincronizzazione fa `reset --hard`. Le modifiche si fanno in locale e si pushano. |
| Il push c'è ma il server non si aggiorna | guarda `journalctl -u wiki-sync.service`; per il webhook, in GitHub → Webhooks → Recent Deliveries (401 = segreto diverso, 202 `ignored` = branch diverso) e `journalctl -u wiki-webhook.service`. |
| Il server non si raggiunge dall'esterno | è voluto che ascolti solo su loopback: serve il proxy. Controlla `systemctl status caddy` e le porte 80/443. |

Per escludere il timer durante una manutenzione: `sudo systemctl stop wiki-sync.timer`.
