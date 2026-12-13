# CoCoon – Server-Konzept

> Self-hosted Infrastruktur, um Coding-Agenten (Claude Code, Codex, Shell, …) in isolierten
> Sandboxes auf einem Server laufen zu lassen und sie von außen zu steuern.
> Vorbild: [herdr](https://vercel.com/docs/sandbox/ecosystem/herdr) – Terminal-Multiplexer für Agenten
> mit Socket-API, Agent-Status-Erkennung und Sandbox-Plugins.

## 1. Ziele

| Ziel | Umsetzung |
|---|---|
| Agenten laufen isoliert | Jede Sandbox = eigener gehärteter Container; optional gVisor (`runsc`) oder Kata/Firecracker-microVM (`kata-fc`) |
| Agenten überleben Disconnects/Restarts | Agent-Prozesse laufen in **tmux im Sandbox-Container**, nicht im Control-Plane-Prozess |
| Von außen steuerbar | Web-Oberfläche, HTTP-RPC, WebSocket (RPC + Events), Terminal-Attach, MCP-Server, CLI – alles mit Token-Auth oder Benutzer-Anmeldung (Rollen Admin und Mitglied) |
| Einsteigerfreundlich | Ersteinrichtung automatisch (Admin-Token, Netzwerk, Proxy, Image), alles in der UI konfigurierbar |
| Agenten-agnostisch | Agent = beliebige CLI mit TTY; Verhalten über **Profile** konfigurierbar |
| Maschinenlesbar | Jede Operation liefert JSON → auch andere Agenten/Skripte können orchestrieren |
| Ergebnisse kontrolliert zurückholen | Workspace-Änderungen nur als **Git-Patch** gegen eine Baseline (`sandbox.diff`) |

## 2. Überblick

```
  Browser (Management-UI)   CLI / Skripte   Claude Code & Co. (MCP)
            │                     │                   │
            └──────────── HTTPS (Reverse-Proxy) ──────┘
                                  │
 ┌────────────────────────────────▼──────────────────────────────────────────────────────┐
 │ cocoond  (127.0.0.1:7420)                                                             │
 │   /            Web-UI (packages/web/dist)                                             │
 │   /v1/rpc/:m   /v1/ws (RPC + Events)   /v1/agents/:id/attach (TTY)   /mcp (MCP-Tools)  │
 │   /v1/sandboxes/:id/archive (Download)                                                │
 │                                                                                       │
 │   RPC-Registry (packages/protocol) ─► SandboxManager · WorkspaceService · AgentManager │
 │   SettingsService · SecretsService · TokenService · ImageService · EgressManager       │
 │   ActivityLog · EventBus · Store (.data/state.json, 0600)                              │
 └───────────┬───────────────────────────────────────────────────────────────┬───────────┘
             │ Docker API                                                    │ policy.json
             ▼                                                               ▼
  ┌─ Netz „cocoon-internal“ (internal, kein Internet) ─────────┐   ┌──────────────────────┐
  │  sandbox sb_… (network=egress)                             │   │ cocoon-egress-proxy  │
  │   tmux -L cocoon ─ ag_… claude  ─ ag_… bash                │──►│ :3128 Allowlist-Proxy├──► Internet
  │   /workspace (git, Baseline-Tag)   /opt/cocoon (Hooks)     │   │ :8080 Credential-Prx │   (nur erlaubte
  └────────────────────────────────────────────────────────────┘   └──────────────────────┘    Domains)
     sandbox (network=open) ─► bridge ─► Internet      sandbox (network=none) ─► kein Netz
```

## 3. Begriffe

- **Sandbox** – isolierte Umgebung (Container) mit `/workspace` als Git-Repo (geklont oder leer) und Baseline-Tag
  `cocoon-baseline`. Lebenszyklus: `creating → running ⇄ stopped`, `error`, `missing`.
- **Agent** – ein Prozess (CLI) in einer tmux-Session innerhalb einer Sandbox. Mehrere Agenten pro Sandbox möglich.
- **Agent-Typ / Profil** – wie ein Agent gestartet wird (`command`, `promptMode`), welche Secrets er bekommt, ob Status-Hooks
  installiert werden und wie der Bildschirm interpretiert wird. Standard: `claude-code`, `codex`, `shell`; in der UI editierbar.
- **Settings** – zur Laufzeit änderbare Konfiguration (Sandbox-Standards, Netzwerk-Allowlist, Profile, Zeiten, Git-Autor),
  gespeichert im Store. `COCOON_CONFIG` dient nur als Startwert beim allerersten Start.
- **Geplanter Agent (Schedule)** – Cron-Ausdruck (5 Felder, IANA-Zeitzone) + Anweisungen in einem Workspace. Zu jedem Termin
  legt `ScheduleService` eine Aufgabe (`task.scheduleId`) an und startet sie sofort. Der letzte Agent des Laufs schreibt einen
  Bericht (`<workdir>/.cocoon/report/<taskId>.json`, Pfad auch in `$COCOON_REPORT_FILE`): `ok` + `autoClose` → Aufgabe erledigt,
  eigene Sandbox entfernt; sonst `review` mit Benachrichtigung. `overlap: skip` startet nichts, solange ein Lauf offen ist;
  verpasste Termine werden beim Start einmal nachgeholt; ältere abgeschlossene Läufe werden samt Sandbox aufgeräumt (`keepRuns`).
- **Secrets** – API-Keys/Tokens, serverseitig gespeichert (Fallback: Umgebungsvariablen), nie im Klartext an Clients zurück.

## 4. Agent-Status

| Status | Bedeutung |
|---|---|
| `working` | arbeitet |
| `blocked` | wartet auf eine menschliche Entscheidung (Berechtigungsabfrage, y/n …) |
| `done` | hat die Aufgabe abgeschlossen |
| `idle` | wartet, keine offene Aufgabe |
| `exited` | Prozess beendet (Exit-Code) |
| `unknown` | nicht ermittelbar |

**Zwei Quellen** (Feld `statusSource`):
1. **Hooks** (`hook`): Beim Erstellen einer Sandbox werden native Hooks installiert, die `/opt/cocoon/bin/cocoon-status <status>` aufrufen:
   Claude Code über `~/.claude/settings.json` (`UserPromptSubmit`/`PreToolUse`/`PostToolUse` → working, `Notification[permission_prompt]` → blocked,
   `Stop` → done), Codex über `notify` in `~/.codex/config.toml` (→ done). Das Skript schreibt in `/opt/cocoon/status/<agentId>` –
   **kein Netzwerkzugriff zur Control-Plane nötig**. Das Verzeichnis gehört dem Agent-User (0755, nicht mehr 1777). Alle Agents einer Sandbox
   laufen unter derselben UID und können einander weiterhin Status melden; die Snapshot-Ausgabe (Status-Datei, Prozessname, Bildschirm)
   wird von Steuerzeichen befreit, damit ein Agent keine Records anderer Agents fälschen kann.
2. **Heuristik** (`heuristic`): Bildschirm ändert sich → working; ruhig + Blocked-Pattern → blocked; ruhig nach Aufgabe → done;
   bei Shell-Agenten zählt ein laufender Vordergrundprozess als working.

Hook-Meldungen gewinnen; nach neuer Eingabe zählen erst neue Meldungen. Meldet ein Hook „working“, der Bildschirm ist aber
15 s ruhig ohne Arbeitsanzeige (z. B. API-Fehler ohne `Stop`-Hook), übernimmt die Heuristik. Ein Poller macht **einen** `exec` pro Sandbox
und Tick (Status-Datei, tmux-Zustand, Vordergrundprozess, Bildschirm).

Claude Codes Onboarding-, Theme- und Trust-Dialoge werden per `~/.claude.json` übersprungen; API-Keys werden vorab bestätigt.

## 5. API

Alle Methoden stehen in `packages/protocol/src/methods.ts` (zod-Schemas + Beschreibung) und werden identisch über HTTP,
WebSocket und – soweit als agentenseitig markiert – MCP angeboten.

```
POST /v1/rpc/<method>     body = params          → { result } | { error: { code, message, details } }
WS   /v1/ws               { id, method, params } → { id, result } | { id, error }
                          "events.subscribe" { types?, sandboxId?, agentId? } → { subscription, event }…
WS   /v1/agents/:id/attach?cols&rows   Binary = Terminal-Bytes, Text-JSON {type:"resize",cols,rows}
GET  /v1/sandboxes/:id/archive?path=   Tar-Download
POST /mcp                 MCP Streamable HTTP (stateless), Tools = API-Methoden (sandbox_create, agent_spawn, …)
GET  /healthz             ohne Auth
```
Auth: `Authorization: Bearer <token>` oder `?token=` (für Browser-WebSockets/Downloads). Das ist ein API-/Admin-Token oder das Sitzungs-Token eines
Benutzers. Ohne Token gehen nur `POST /v1/auth/login`, `/v1/auth/setup-info` und `/v1/auth/setup` (Anmelden, Passwort per Einrichtungs-Link festlegen).

| Bereich | Methoden |
|---|---|
| System | `system.info`, `system.setup_status`, `activity.list` |
| Images | `image.status`, `image.build` (Fortschritt als `image.build`-Events) |
| Verwaltung | `settings.get/update/reset`, `secrets.list/set/delete`, `tokens.list/create/revoke`, `providers.test`, `egress.denied` |
| Konto, Benutzer | `auth.me/logout/change_password`; `users.list/create/update/reset_password/delete` (nur Admins) |
| Sandbox | `sandbox.create/list/get/start/stop/delete/exec/diff/apply_patch` |
| Dateien | `files.list/read/write/mkdir/delete` |
| Git | `git.status/commit/push/create_pr` (GitHub, via `GITHUB_TOKEN`) |
| Agent | `agent.spawn/list/get/send_input/send_keys/read/wait/kill` |
| Geplante Agenten | `schedule.list/get/create/update/delete/run/preview` |
| Events (WS) | `sandbox.updated/deleted`, `agent.updated`, `schedule.updated/deleted`, `settings.updated`, `image.build`, `activity` |

Konfigurationsmethoden (Settings, Secrets, Tokens, Images) sind **nicht** als MCP-Tools verfügbar – ein steuernder Agent kann Sandboxes und
Agenten bedienen, aber keine Keys auslesen oder Sicherheitseinstellungen ändern.

**Benutzerbereiche und Rollen**

`spaces.ts` wählt für HTTP, WebSocket, MCP, Terminal und Archiv den Bereich anhand der authentifizierten Benutzer-ID.
Die Installation behält die bisherigen Daten, den Admin-Token und Tokens ohne Benutzer-ID. Jedes Konto hat unter
`spaces/<id>/` einen eigenen Store, einen Schlüssel, Anhänge, einen EventBus und eigene Dienste. Aufgaben, Zeitpläne,
Agenten und die Erneuerung der Codex-Anmeldung verwenden auch im Hintergrund dieselben Abhängigkeiten. Die Installation
verwaltet die Konten, Images, Updates und die Einstellungen für Sandbox, Netzwerk und Statusintervalle.
`rpc.ts` prüft Rolle und Bereich. Die vollständige Methodentabelle in `src/auth/access.ts` wird beim Kompilieren geprüft.

`task-sharing.ts` speichert Freigaben als Empfänger-IDs beim Original. Der Empfänger sieht über `task.shared` nur die
freigegebenen Felder. Bei Änderungen signalisiert `task.shares_changed` ohne Inhalt, dass neu geladen werden soll.
`task.copy_shared` prüft die Freigabe erneut und legt eine unabhängige Aufgabe im eigenen Backlog an.
Docker und Podman trennen die Netzwerke und Proxy-Container der Bereiche. Im gemeinsamen Prozess für Kubernetes
und bubblewrap wählt die Sandbox die passende Routentabelle. Der Port-Gateway prüft für Vorschauen eine an die
Zuordnung gebundene HMAC, bevor er Daten an eine Sandbox weiterleitet.

**Jira Cloud**

`jira.ts` verbindet pro Bereich eine Jira-Cloud-Site. Der Store verschlüsselt die gesamte Verbindung separat mit
`EnvVault`. Der Token erscheint weder in `secrets.list` noch in Agentenprofilen. Die Suche verwendet die Jira-API v3
und Cursor-Paginierung. Der Import prüft die Verbindungs-ID, lädt die ausgewählten Vorgänge erneut anhand ihrer
numerischen IDs und prüft vor dem Anlegen auf Duplikate im Ziel-Workspace. Die Quelle bleibt als `Task.jira` erhalten
und ist von der Lesefreigabe ausgenommen.

## 6. Netzwerk & Secrets

| Modus | Umsetzung |
|---|---|
| `none` | Docker `NetworkMode: none` |
| `egress` (Standard) | Sandbox hängt nur im `internal`-Netz `cocoon-internal` (kein Gateway, kein DNS nach außen). Einziger Weg nach draußen ist der Egress-Proxy (`HTTP(S)_PROXY` ist gesetzt): nur Domains der Allowlist, nur Ports 80/443, nur bekannte Sandbox-IPs. Blockierte Versuche landen in `egress.denied` → in der UI mit einem Klick erlaubbar. Zusätzlich prüft der Proxy das Ziel (siehe unten). |
| `open` | Docker-Bridge, freies Internet |

**Zielprüfung im Egress-Proxy** (`images/egress-proxy/guard.mjs`): Ein erlaubter Name reicht nicht.
- Auflösung: Der Proxy löst den Namen selbst auf und lehnt ab, wenn eine Adresse privat, Loopback, Link-Local, Unique-Local,
  Multicast oder reserviert ist (inkl. `169.254.169.254`, Host-Gateway, IPv4-mapped/NAT64/6to4-IPv6). Verbunden wird nur mit den
  geprüften Adressen (keine zweite Auflösung, also kein DNS-Rebinding). IP-Literale werden direkt geprüft.
- Ausnahmen gibt es nur explizit: `egress.allowPrivate` (Hosts der Allowlist, die intern auflösen dürfen, z. B. ein interner
  Git-Server) und `targets` in der Policy (exakter Host und Port eines konfigurierten API-Anbieters, z. B. Ollama auf dem Host).
- Plain HTTP: Der Upstream-`Host` ist das geprüfte Ziel, nicht der Header des Clients. Verbindungen werden nicht wiederverwendet.
- CONNECT: Nach dem Verbindungsaufbau liest der Proxy das ClientHello (auch über mehrere Records verteilt) und leitet erst dann
  Daten weiter, wenn die SNI genau dem CONNECT-Host entspricht (bei IP-Literalen: keine SNI). Sonst wird der Tunnel geschlossen
  (Domain-Fronting über erlaubte CDN-Hosts, Nicht-TLS über 443). CONNECT-Tunnel müssen immer mit TLS beginnen, auch auf Port 80.
- Grenzen: Encrypted Client Hello (ECH) wird abgelehnt, weil nur der äußere Name sichtbar ist. Nach dem ClientHello wird der
  Tunnel nicht mehr inspiziert (kein TLS-Aufbruch). Der Credential-Proxy leitet an feste, vom Admin konfigurierte Upstreams
  weiter und nutzt diese Prüfung nicht.

**Credential-Proxy** (`egress.credentialProxy`, Standard an): Agenten bekommen für `ANTHROPIC_API_KEY` und `OPENAI_API_KEY`
(experimentell und standardmäßig aus, mit `COCOON_PROXY_EXTRA_SECRETS=1`: auch `CLAUDE_CODE_OAUTH_TOKEN` nur für Claude Code und
`GEMINI_API_KEY` nur für Gemini CLI; deren Verhalten ist nicht gegen die echten CLIs geprüft) nur einen Platzhalter `cocoon_<sandboxToken>_<NAME>`;
`ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` / `GOOGLE_GEMINI_BASE_URL` zeigt auf den Proxy. Der Proxy tauscht den Platzhalter
(auch in `Authorization: Bearer` und `x-goog-api-key`) gegen den echten Wert und leitet per TLS weiter. Für diese Secrets gelangt
der echte Wert nie in die Sandbox (getestet für die API-Keys: weder in Env, Dateien noch `/proc`). Die ChatGPT-Anmeldung für
Codex läuft nicht über den Proxy: Sandboxes bekommen den Zugangs-Token (≤10 Tage), nie den Erneuerungs-Token.

**Restrisiko:** Was nicht in `PROXIED_SECRETS` (`packages/server/src/egress.ts`) steht, wird im Klartext als Env-Variable in die Sandbox
gegeben. Das gilt vor allem für `GITHUB_TOKEN` (`gh`, `git` und die meisten GitHub-Clients sprechen `api.github.com` / `github.com`
direkt per TLS an; es gibt keine Basis-URL, die man umbiegen könnte, und der Proxy terminiert kein TLS). Ein Agent kann dieses Token
lesen und, solange `github.com` auf der Allowlist steht, darüber exfiltrieren (z. B. per Gist). Gegenmaßnahmen: Token mit minimalen
Rechten (Fine-grained, einzelne Repositories), `github.com` aus der Allowlist nehmen, wenn kein Push gebraucht wird. Ebenso
`GEMINI_API_KEY` und `CLAUDE_CODE_OAUTH_TOKEN`, solange `COCOON_PROXY_EXTRA_SECRETS` nicht gesetzt ist, und auch dann bei anderen
Agenten als Gemini CLI (z. B. Pi) bzw. Claude Code, da deren Base-URL-Verhalten nicht bekannt ist.

**Isolation der Dienste:** Jeder verwaltete Dienst (`cocoon-svc-<id>`) hängt in einem eigenen internen Netz `cocoon-svc-<id>-net`
(Alias = Dienst-ID), dem nur Sandboxes beitreten, die den Dienst haben (`attach`/`detach`/`started`, Start des Dienstes). Alte
Dienst-Container wechseln beim nächsten Start vom gemeinsamen `cocoon-internal` ins eigene Netz (erst Dienst und Sandboxes verbinden,
dann das alte Netz verlassen). Mock-Dienste (WireMock, Mailpit) und eigene Container werden nur dann an einen Workspace gebunden, wenn `services.add` eine `workspaceId` bekommt
(`ServiceRecord.workspaceId`; nur per API/CLI, `cocoon services add wiremock --workspace <id>`, die Einstellungsseite sendet keine).
Es gibt keine implizite Bindung. Ein gebundener Dienst lässt nur Sandboxes dieses Workspaces zu (`attach` lehnt andere ab, `attach: 'all'`
überspringt sie, `link` verbindet sie nie mit dem Dienst-Netz); `ServiceInfo.workspaceId` zeigt die Bindung. Eine Bindung an einen nicht mehr
vorhandenen Workspace gilt als ungebunden, und eine Sandbox, die per `sandbox.update` in einen anderen Workspace wechselt, verliert die
Dienste des alten Workspaces (Hook `moved`). Ungebundene Mock-Dienste verhalten sich wie vorher: Sie bedienen jede Sandbox, die sie angehängt
hat, auch workspaceübergreifend. Workspace-Trennung für Mock-Dienste ist damit Opt-in: je Workspace ein gebundener Dienst, ungebundene auf
`manual` stellen oder entfernen. Datenbanken werden nicht gebunden (eigene Zugänge je Sandbox).
Offen: Alle Sandboxes teilen weiter `cocoon-internal` (Egress-Proxy, Port-Gateway). Sandboxes erreichen dort die Ports anderer Sandboxes
und die TCP-Relays externer Dienste. Ein Netz je Sandbox oder Workspace würde Proxy, Gateway, Relay-Bind und alle Dienste dynamisch an
jedes Netz hängen und wurde ohne echte Docker-Tests nicht umgesetzt.

**Eigene Container (`kind: container`):** Scope `server` läuft wie die übrigen verwalteten Dienste (`cocoon-svc-<id>`, eigenes Netz,
Port auf `127.0.0.1`, Idle-Pause). Bereit ist er, wenn der `readyCommand` per `exec` mit 0 endet, sonst wenn eine Verbindung auf den
veröffentlichten Port offen bleibt. Scope `sandbox` startet je Sandbox einen Sidecar `cocoon-svc-<id>-<sandbox>` mit
`NetworkMode: container:<sandbox>` (`services/sidecars.ts`): gleicher Netz-Namespace, also `localhost`, IP und Egress der Sandbox, aber
eigene PID-, IPC- und Dateisysteme. Docker lehnt in diesem Modus veröffentlichte Ports, Aliasse und Hostname ab. Der Sidecar hat
`RestartPolicy: no`, weil er ohne den Namespace der Sandbox nicht starten kann; cocoond startet ihn nach der Sandbox.
- Lebenszyklus über die Sandbox-Hooks: `created`/`started` starten die Sidecars im Hintergrund (höchstens 3 gleichzeitig,
  `sandbox.create` wartet nicht), `stopping` (vor `driver.stop`) stoppt sie (scheitert `driver.stop`, holen die
  `started`-Hooks sie zurück), `deleting` entfernt alle Sidecars dieser Instanz mit dem Label
  `cocoon.service-sandbox=<sandbox>` samt Volume, unabhängig von der Zuordnung (Podman entfernt keine Sandbox mit abhängigen Containern).
  Ein explizites `services.attach` wartet auf das Ergebnis und erstellt einen schon angehängten Sidecar neu (Retry).
- `ensure` läuft je (Dienst, Sandbox) unter einer Promise-Kette als Lock. Gesund heißt: läuft, `StartedAt` ≥ `StartedAt` der Sandbox
  (sonst hängt er an einem alten Namespace) und das Label `cocoon.config` passt zum Hash aus Image, Einstellungen und Speicher.
  Sonst wird er neu erstellt, nach jedem Sandbox-Start also immer. Unmittelbar vor `start` prüft `ensure` erneut `wanted()` (Dienst an,
  Sandbox läuft, angehängt, nicht in `closing`) und den Zustand der Sandbox, damit Podman keine gestoppte Sandbox als Abhängigkeit
  mitstartet. Fehlt das Image (z. B. nach einem Prune), wird es gezogen.
- Vor dem Erstellen: Sperren in `sidecarBlocked()` (Netz `none`, Runtime außer runc, crun und `io.containerd.runc.*` – der Sidecar
  läuft unter der Standard-Runtime, gVisor/Kata haben ein eigenes Netz –, Port-Konflikt mit anderen Sidecars der Sandbox,
  Workspace-Bindung) und eine Port-Prüfung in der Sandbox (`/proc/net/tcp`). Dateien packt `tar` als Sandbox-User in der Sandbox (nur, was
  dieser User lesen darf; der Daemon löst keinen Pfad auf, den der Agent kontrolliert); der Strom geht per `putArchive` in den Sidecar.
  Über 100 MB (`du --apparent-size`, dünnbesetzte Dateien in voller Größe) wird vorher abgelehnt; der Strom wird nach 200 MB
  abgebrochen (Puffer für tar-Header, fängt nach der Prüfung gewachsene Dateien ab). Bereit: `readyCommand` im Sidecar,
  sonst `/proc/net/tcp` aus der Sandbox, höchstens 120 s. Scheitert das Kopieren, beendet sich der Sidecar oder wird er nicht
  bereit, wird er entfernt (das Volume bleibt) und der Fehler gespeichert, bei einem beendeten Sidecar mit den letzten 20 Log-Zeilen
  (Werte aus `container.env` ab 4 Zeichen als `***` maskiert, auch bei Scope `server`).
  Ist der Docker-Daemon beim Fehler nicht erreichbar (`ping`), wird kein Fehler gespeichert: Das Paar bleibt gesund, und der nächste
  Tick versucht es erneut, sobald Docker wieder läuft.
- Abgleich: Beim Start von cocoond versucht `services.start()` alle Paare erneut (auch fehlerhafte) und räumt verwaiste Sidecars auf
  (Labels `cocoon.service-sandbox` und `cocoon.instance`, Paar ist keine aktuelle Zuordnung). Der Idle-Tick (höchstens alle 60 s) heilt
  abgestürzte oder veraltete Sidecars und räumt ebenfalls auf; fehlerhafte Paare versucht er nicht erneut, das tun nur
  `services.attach`, der Sandbox-Start und der cocoond-Start. `closing: Set<sandboxId>` verhindert, dass ein Tick zwischen
  `stopping`/`deleting` und dem Driver-Aufruf neu erstellt. Detach und Delete entfernen erst die Zuordnung, dann den Container.
- Härtung beider Scopes: `CapDrop: ALL` plus `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETUID`, `SETGID`, `KILL`, `NET_BIND_SERVICE`
  (für Entrypoints mit gosu/su-exec), `no-new-privileges`, `PidsLimit: 1024`, Speicher standardmäßig 1024 MiB. Über kopierte Dateien
  kann Code aus der Sandbox im Sidecar laufen, dort ggf. als root.
- Env: `COCOON_<ID>_URL` ist `localhost:<port>` (Scope `sandbox`) bzw. `<id>:<port>`, dazu `sandboxEnv` (ohne `COCOON_*` und
  `*_PROXY`). In `agents/manager.ts` folgt die Dienst-Env direkt auf die injizierte Env, Profil, Secrets und Provider-Verdrahtung gewinnen.
  `container.env` sehen Mitglieder nur mit leeren Werten (`auth/access.ts`). `services.update` schreibt bei geänderten
  Container-Einstellungen oder Label `services.env` und die Agent-Notizen aller angehängten Sandboxes neu; laufende Agents behalten
  ihre Env bis zum Neustart.

**GitHub-Token bei Push/Clone (gehärtet):** `git push`, Klonen und Skill-Installation laufen per `exec` als Agent-User, der Token steht
dabei im Env des Kommandos. `githubAuthEnv()` (`sandbox/git-auth.ts`) schaltet dafür einen gehärteten Modus ein: `GIT_CONFIG_GLOBAL=/dev/null`,
`GIT_CONFIG_NOSYSTEM=1`, `GIT_ASKPASS=/bin/false` und die Shell-Funktion `cgit` mit `-c core.hooksPath=/dev/null`, `core.fsmonitor=false`,
`core.sshCommand=false`, leerem `credential.helper`/`core.askPass`, `http.sslVerify=true`, geleertem `http.curloptResolve` und fest auf den
`HTTPS_PROXY` der Sandbox gesetztem `http.proxy`. Der Push läuft mit `--no-verify` direkt gegen die URL (nicht über `remote.origin`, dessen
`pushurl`/`proxy` der Agent ändern kann). Bewusste Einschränkung: Pre-Push-Hooks (z. B. husky) laufen dabei nicht, globale Filter und `safe.directory` greifen nicht, und git-lfs-Objekte werden nicht hochgeladen; solche Repositories pusht man selbst aus der Sandbox. Ein Push vom Host aus einem Bundle wurde erwogen und verworfen: Prerequisites und Größe der Bundles,
Remotes außerhalb von GitHub und fehlende Testbarkeit gegen GitHub. Restrisiko: Ein im selben Container bereits laufender Agent kann den Token
während des Push (Sekunden) über `/proc/<pid>/environ` lesen. Das gilt bei gleicher UID, und eine andere UID hilft mit bwrap nicht, weil dort
alle UIDs auf denselben Host-User abgebildet werden. Repo-lokale Einstellungen wie `http.sslCAInfo` lassen sich nicht überschreiben.
Gegenmaßnahme: feingranularer Token nur für die nötigen Repos.

Der Proxy läuft als eigener Container (`images/egress-proxy`, ohne Abhängigkeiten), read-only, ohne Capabilities, mit der UID von cocoond.
cocoond schreibt `.data/egress/policy.json`; der Proxy lädt Änderungen sofort und bestätigt die Version (`ack`) – das Klonen eines Repos
beginnt erst, wenn der Proxy die neue Sandbox kennt.

Git-Zugangsdaten für GitHub werden nur pro Befehl als `GIT_CONFIG_*`-Variablen übergeben, nie in die Git-Konfiguration geschrieben.

### Eigene API-Anbieter (`settings.providers`)

Agenten können statt (oder zusätzlich zu) den Standard-Keys eigene Endpunkte nutzen. Ein Anbieter hat `kind`, `baseUrl`,
den Namen eines Secrets mit dem Key, die Art der Authentifizierung (`bearer`, `x-api-key`, eigener Header, keine) sowie Modelle.
Agent-Typen (`providers`, `model`) oder einzelne Starts (`agent.spawn { providers, model }`) wählen Anbieter aus.

| Typ | Der Agent bekommt | Typische Ziele |
|---|---|---|
| `anthropic` | `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` bzw. `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_MODEL` | Firmen-Gateway, LiteLLM, DeepSeek, Bedrock-Proxy – für Claude Code |
| `openai` | Codex: `-c model_providers.cocoon` (Key in `COCOON_LLM_API_KEY`) + `-m`; andere Agenten je nach Typ, z. B. `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL` | OpenRouter, Groq, Mistral, Ollama, vLLM |
| `http` | `<PREFIX>_BASE_URL`, `<PREFIX>_API_KEY` | beliebige (interne) REST-APIs |

Im egress-Modus zeigt die Base-URL auf den Credential-Proxy (`http://cocoon-proxy:8080/p-<id>`); der Proxy **setzt den Auth-Header
selbst** und tauscht Platzhalter – der echte Key bleibt auf dem Server. Eine Sandbox darf eine Route erst nutzen, wenn darin ein Agent
mit diesem Anbieter gestartet wurde (Grants pro Sandbox). `localhost` in der Base-URL wird automatisch zu `host.docker.internal`, sodass
Dienste auf dem Server selbst (z. B. Ollama) erreichbar sind. Anbieter sind über den Egress-Proxy automatisch erreichbar, aber nur auf ihrem Host und Port (`targets` in der Policy), nicht über
den Host auf 80/443: Ein lokaler Anbieter wie Ollama (`localhost:11434`) öffnet nur `host.docker.internal:11434`, andere Dienste
des Servers bleiben unerreichbar. Anbieter-Hosts landen nicht in der Allowlist.
`providers.test` prüft Erreichbarkeit, Anmeldung und liest die Modellliste – direkt vom Server, auch vor dem Speichern.

### Mehrsprachigkeit

Die Weboberfläche gibt es auf Deutsch und Englisch (folgt der Browsersprache, Fallback Englisch; Umschalter in der Seitenleiste, die Wahl wird im Browser gespeichert).
Der Server übersetzt Fehlermeldungen, Aktivitätsprotokoll und Setup-Checkliste in die Sprache der Anfrage:
Header `x-cocoon-lang` bzw. `?lang=` → `Accept-Language` → `settings.general.language` (Standard für CLI/API).
Aktivitätseinträge werden als Schlüssel + Parameter gespeichert und pro Client gerendert.

### Sandbox-Techniken (Driver)

Der Server spricht Sandboxes nur über `SandboxDriver` an. Implementiert sind:

| Driver | Umsetzung | Fähigkeiten |
|---|---|---|
| `docker` | Docker Engine API | Images, Ressourcenlimits, erzwungener Egress, Runtimes (gVisor, Kata) |
| `podman` | Podman über die Docker-kompatible API (rootless, ohne Daemon); Host-Alias `host.containers.internal`, Proxy-Container als Container-root (= Benutzer); der Proxy hängt zusätzlich im Netz `cocoon-egress` (nicht intern, mit DNS), weil Podmans DNS im internen Netz keine externen Namen auflöst, Sandboxes hängen dort nie | wie Docker, zusätzlich z. B. `krun` |
| `bwrap` | bubblewrap: Sandbox = Ordner unter `.data/sandboxes/<id>`, Host-System schreibgeschützt, eigene User/PID/IPC/UTS-(Netz-)Namespaces, keine Capabilities, tmux-„Keeper“ pro Sandbox, Egress-Proxy als lokaler Prozess, PTY über node-pty, Optionen per `--args FD` (nicht in `ps` sichtbar), Datei-Transfers (`putArchive`/`getArchive`) laufen mit `tar` **innerhalb** von bwrap (Symlinks des Agenten führen nicht auf Host-Dateien) | keine Images, keine Ressourcenlimits, Egress nicht erzwingbar: nur `none` hat ein eigenes Netz-Namespace; `egress`/`open` teilen das Host-Netz und werden ohne `COCOON_BWRAP_HOST_NETWORK=1` abgelehnt |

Auswahl über `COCOON_DRIVER` (`auto`: Podman-Socket → Docker; bubblewrap nur explizit mit `COCOON_DRIVER=bwrap` oder mit `COCOON_BWRAP_HOST_NETWORK=1`). `system.info` liefert `driverKind` und `capabilities`,
die UI blendet nicht verfügbare Optionen aus bzw. weist auf Einschränkungen hin.

**Werkzeugkiste:** Agent-CLIs (Claude Code, Codex, …) samt Node.js-Laufzeit werden einmal in ein Volume (`cocoon-agents`) bzw.
`.data/agents` installiert und schreibgeschützt unter `/opt/agents` eingehängt – das Basis-Image (Debian slim, ohne Node.js) bleibt
unter 260 MB (Variante `db` mit Datenbank-Clients, `full` zusätzlich mit Compilern/Python), Updates brauchen keinen Image-Neubau. **Agent-Secrets** gehen über eine private Env-Datei (0600), die der Agent-Start einliest und
löscht – nie über Kommandozeilen.

## 7. Sicherheit

**Control Plane**
- Bindet standardmäßig nur an `127.0.0.1`; von außen nur über TLS-Reverse-Proxy (`deploy/Caddyfile`) oder VPN (WireGuard/Tailscale).
- Tokens: Beim ersten Start wird ein Admin-Token erzeugt (`.data/admin-token.txt`); weitere Tokens in der UI. Gespeichert werden nur
  SHA-256-Hashes; Vergleich timing-safe. Optional zusätzlich `COCOON_TOKEN` aus der Umgebung. Persönliche API-Tokens übernehmen Bereich und Rolle des Kontos.
- Benutzer (`src/auth/`): Anmeldung mit Benutzername und Passwort. Neue Benutzer bekommen einen Einrichtungs-Link (einmalig, 72 Stunden, Token im
  URL-Fragment, nur der Hash wird gespeichert) und wählen ihr Passwort selbst. Passwörter: scrypt (N=2^17, r=8, p=1), timing-safe, mindestens 12 Zeichen,
  höchstens zwei Hashes gleichzeitig. Falsche Versuche werden pro Konto (exponentielle Sperre bis 15 Minuten, auch für unbekannte Namen) und pro
  Client-Adresse gedrosselt (`X-Forwarded-For` wird nur von Loopback geglaubt, sonst `COCOON_TRUST_PROXY`). Sitzungen sind 256-Bit-Tokens, serverseitig nur als SHA-256-Hash gespeichert, mit Leerlauf-
  und Höchstdauer (8 Stunden / 7 Tage). Abmelden, Sperren, Rollenwechsel, Zurücksetzen und Löschen beenden Sitzungen sofort und schließen offene WebSockets
  (Close-Code 4401). Das Token liegt im Browser im Local Storage, nicht in einem Cookie: kein CSRF, und Previews auf anderen Origins kommen nicht daran.
- `.data/state.json` (Datei 0600, Verzeichnis 0700) enthält API-Secrets und Env-Werte nur verschlüsselt (AES-256-GCM, Schlüssel `.data/env.key`, AAD `secret:<name>`); ältere Klartext-Dateien werden beim Start umgeschrieben. `env.key` gehört in jedes Backup. Für höhere Ansprüche: Festplattenverschlüsselung / Secret-Manager.
- cocoond braucht den Docker-Socket ⇒ root-äquivalent. Eigener System-User, Host nur für CoCoon nutzen.

**Sandboxes**
- Non-root-User, `CapDrop: ALL`, `no-new-privileges`, Limits für CPU/RAM/PIDs, `/tmp` als tmpfs, Init-Prozess.
- Runtimes: `runsc` (gVisor, eigener User-Space-Kernel) oder `kata-fc` (Kata Containers mit Firecracker → echte microVM) –
  müssen auf dem Host installiert und in Docker registriert sein; die UI zeigt nur verfügbare Runtimes an.
- Änderungen verlassen die Sandbox nur kontrolliert: Patch (`sandbox.diff`), Download, oder Push auf einen Branch + PR.

## 8. Persistenz & Robustheit

- Store wird atomar geschrieben; `reconcile()` gleicht beim Start mit Docker ab (Status, IPs).
- Container: `RestartPolicy: unless-stopped`; Agenten in tmux ⇒ ein Neustart von cocoond beendet keine Agenten.
- Stoppen einer Sandbox / Host-Reboot beendet tmux und damit laufende Agenten (→ `exited`); Dateien bleiben erhalten.
- Gemeinsame Dienste und eigene Container: keine eigene Persistenz außer dem Dienst-Datensatz (`container` mit den Einstellungen).
  Die Zuordnung steht in `services`/`serviceDbs[id]` der Sandbox; bei Containern mit Scope `sandbox` ist `serviceDbs[id]` nur die
  Markierung, `serviceDbs[id].error` der letzte Fehler des Sidecars (`ServiceInfo.failing` listet diese Sandboxes). Alte `state.json`
  ohne diese Felder laden unverändert.
- Ersteinrichtung im Hintergrund: internes Netz + Proxy (Image wird bei Bedarf gebaut), Sandbox-Image wird beim ersten Start automatisch gebaut.

## 9. Code-Struktur

```
packages/protocol   zod-Schemas: Modelle, Settings, Methoden-Registry, Events, Wire-Format, Cron-Parser
packages/server     cocoond
  src/main.ts               Wiring, Ersteinrichtung, Start
  src/http.ts               Fastify: Auth, /v1/rpc, /v1/ws, Attach, Archive, /mcp, Web-UI
  src/rpc.ts                Methode → Handler (+ Setup-Checkliste)
  src/mcp.ts                MCP-Server (Tools aus der Registry generiert)
  src/settings.ts · secrets.ts · tokens.ts · providers.ts · activity.ts · images.ts · egress.ts · store.ts
  src/codex-login.ts        ChatGPT-Anmeldung für Codex: Geräte-Code, zentrale Erneuerung, Sandbox-Kopie
  src/auth/                 Benutzer und Sitzungen, Passwort-Hashing, Anmelde-Drosselung, Zugriffsregeln (access.ts)
  src/i18n.ts               Server-Texte (de/en), Sprache pro Anfrage
  src/sandbox/driver.ts     SandboxDriver-Interface
  src/sandbox/docker.ts     Docker-Implementierung (Netzmodi, Runtimes, exec, TTY, Archive)
  src/sandbox/manager.ts    Lebenszyklus, Bootstrap (/opt/cocoon, Hooks, Git-Baseline, Clone)
  src/sandbox/workspace.ts  Dateien, Patches, Git, Pull Requests
  src/agents/manager.ts     Spawn (Secrets/Credential-Proxy), Input, Read, Wait, Kill, Status-Poller
  src/agents/status.ts      Statuserkennung (Hooks + Heuristik)
  src/agents/hooks.ts       Hook-Konfiguration für Claude Code / Codex
  src/agents/tmux.ts        tmux-Kommandos und Snapshot-Parser
  src/tasks.ts              Aufgaben-Engine (Lebenszyklus, Workflows, Reviews, Auto-Run, Berichte geplanter Läufe)
  src/schedules.ts          Geplante Agenten (fällige Termine → Aufgaben, Überlappung, Nachholen, Aufräumen)
  src/services/manager.ts   Gemeinsame Dienste: Container, Zuordnung zu Sandboxes, Env, Idle-Pause
  src/services/engines.ts   Je Art: Container-Spezifikation, Zugänge anlegen/löschen, Verbindungs-Env
  src/services/sidecars.ts  Eigene Container pro Sandbox (Netz-Namespace der Sandbox, Dateien, Bereitschaft, Aufräumen)
packages/web        Management-UI (React, Vite, Tailwind, xterm.js)
packages/cli        cocoon – Remote-CLI + typisierter Client
images/sandbox      Basis-Image (Node, Git, tmux, Claude Code, Codex)
images/egress-proxy Allowlist- und Credential-Proxy
deploy/             systemd-Unit, Caddyfile
```

## 10. Roadmap

Erledigt: Status-Hooks, Egress-Proxy mit Allowlist, Credential-Proxy, Dateien/Patches/Push/PR, Runtime-Auswahl (gVisor, Kata/Firecracker),
Management-UI mit Browser-Terminal, MCP-Server, Settings/Secrets/Tokens in der UI, automatische Ersteinrichtung,
Mehrsprachigkeit (de/en), eigene API-Anbieter, Benutzer mit Passwort-Anmeldung und Rollen.

Offen:
1. **Remote-Driver** (Vercel Sandbox, E2B) als weitere `SandboxDriver`-Implementierung.
2. **Multi-User, Rest**: Benutzer und Rollen (Admin, Mitglied) gibt es; offen sind Zwei-Faktor/SSO, feinere Token-Berechtigungen, Quotas, Audit-Log; SQLite/Postgres statt JSON-Store.
3. **Credential-Proxy für weitere Dienste** (GitHub, OAuth-Token) und kurzlebige Tokens.
4. **Templates/Snapshots** für schnellen Sandbox-Start; persistente Volumes.
5. **Benachrichtigungen** (E-Mail/Slack/Push), wenn ein Agent blockiert oder fertig ist.
