import { AsyncLocalStorage } from 'node:async_hooks';
import type { Language } from '@cocoon/protocol';

type Params = Record<string, string | number>;

/** Server-side messages shown to users (errors, activity log, setup checklist), in both UI languages. */
export const messages = {
  // errors
  'error.jiraChanged': { de: 'Die Jira-Verbindung hat sich geändert. Öffne den Import erneut.', en: 'The Jira connection changed. Reopen the import dialog.' },
  'error.jiraAuth': { de: 'Prüfe E-Mail, API-Token, Token-Typ und Jira-Leserechte.', en: 'Check the email, API token, token type and Jira read permissions.' },
  'error.jiraSite': { de: 'Die Jira-Cloud-Site wurde nicht gefunden. Prüfe die Adresse.', en: 'Jira Cloud site not found. Check the site address.' },
  'error.jiraQuery': { de: 'Jira hat die Suche abgelehnt. Prüfe die JQL-Abfrage oder starte die Suche neu.', en: 'Jira rejected the search. Check the JQL query or restart the search.' },
  'error.jiraRate': { de: 'Zu viele Anfragen an Jira. Versuche es später erneut.', en: 'Too many requests to Jira. Try again later.' },
  'error.jiraUnavailable': { de: 'Jira ist nicht erreichbar oder hat eine ungültige Antwort geliefert.', en: 'Jira is unreachable or returned an invalid response.' },
  'error.jiraMissing': { de: 'Ein Vorgang ist nicht mehr verfügbar. Aktualisiere die Suche und wähle erneut.', en: 'An issue is no longer available. Refresh the search and select again.' },
  'error.notFound': { de: '{what} {id} nicht gefunden', en: '{what} {id} not found' },
  'error.unauthorized': { de: 'Ungültiger oder fehlender Zugangs-Token', en: 'Invalid or missing access token' },
  'error.forbidden': { de: 'Dafür fehlt dir die Berechtigung. Frag einen Admin.', en: 'You do not have permission for this. Ask an admin.' },
  'error.internal': { de: 'Unerwarteter Fehler. Bitte später erneut versuchen.', en: 'Unexpected error. Please try again later.' },
  'error.bodyTooLarge': { de: 'Die Anfrage ist zu groß.', en: 'The request is too large.' },
  'error.shareTarget': { de: 'Gib den Benutzernamen eines anderen aktiven Kontos ein.', en: 'Enter the username of another active account.' },
  'error.memberProvider': {
    de: 'Mitglieder können öffentliche Vorlagen und vom Server freigegebene Anbieter-URLs verwenden.',
    en: 'Members can use public presets and provider URLs approved by the server.',
  },
  'error.rateLimited': { de: 'Zu viele Versuche. Bitte in {seconds} Sekunden erneut versuchen.', en: 'Too many attempts. Please try again in {seconds} seconds.' },
  'error.busy': { de: 'Der Server ist gerade ausgelastet. Bitte gleich noch einmal versuchen.', en: 'The server is busy right now. Please try again in a moment.' },
  'error.loginFailed': { de: 'Benutzername oder Passwort ist falsch.', en: 'Wrong username or password.' },
  'error.setupInvalid': {
    de: 'Der Link ist ungültig oder abgelaufen. Bitte einen Admin um einen neuen Link.',
    en: 'The link is invalid or has expired. Please ask an admin for a new one.',
  },
  'error.passwordTooShort': { de: 'Das Passwort braucht mindestens {min} Zeichen.', en: 'The password needs at least {min} characters.' },
  'error.passwordTooLong': { de: 'Das Passwort darf höchstens {max} Zeichen lang sein.', en: 'The password can be at most {max} characters long.' },
  'error.passwordCommon': {
    de: 'Dieses Passwort ist zu leicht zu erraten. Nimm eine längere, zufällige Wortfolge.',
    en: 'This password is too easy to guess. Use a longer, random phrase.',
  },
  'error.passwordUsername': { de: 'Das Passwort darf den Benutzernamen nicht enthalten.', en: 'The password must not contain the username.' },
  'error.passwordWrong': { de: 'Das aktuelle Passwort stimmt nicht.', en: 'The current password is wrong.' },
  'error.noPassword': {
    de: 'Nur Benutzerkonten haben ein Passwort. Du bist mit einem API-Token angemeldet.',
    en: 'Only user accounts have a password. You are signed in with an API token.',
  },
  'error.usernameTaken': { de: 'Der Benutzername „{name}“ ist schon vergeben.', en: 'The username "{name}" is already taken.' },
  'error.userSelf': {
    de: 'Das eigene Konto lässt sich nicht löschen, sperren, herabstufen oder zurücksetzen. Bitte einen anderen Admin darum.',
    en: 'You cannot delete, disable, demote or reset your own account. Ask another admin.',
  },
  'error.unknownMethod': { de: 'Unbekannte Methode {method}', en: 'Unknown method {method}' },
  'error.invalidParams': { de: 'Ungültige Eingabe: {details}', en: 'Invalid input: {details}' },
  'error.buildContextMissing': { de: 'Build-Verzeichnis {path} nicht gefunden', en: 'Build directory {path} not found' },
  'error.imageMissing': {
    de: 'Image „{image}“ ist nicht vorhanden – bitte zuerst bauen (Einstellungen → Sandbox-Standards).',
    en: 'Image "{image}" does not exist – please build it first (Settings → Sandbox defaults).',
  },
  'error.taskPublishFailed': {
    de: 'Die Änderungen konnten nicht hochgeladen werden – die Aufgabe bleibt in „Prüfen“ und die Sandbox bleibt erhalten: {error}',
    en: 'The changes could not be pushed – the task stays in "Review" and the sandbox is kept: {error}',
  },
  'error.portsUnavailable': {
    de: 'Ports nach außen freigeben geht derzeit nur mit Docker oder Podman (aktiv: {name}).',
    en: 'Opening ports to the outside currently needs Docker or Podman (active: {name}).',
  },
  'error.portNoNetwork': { de: 'Die Sandbox hat kein Netzwerk („Kein Netzwerk“) – ihre Ports lassen sich nicht freigeben.', en: 'The sandbox has no network ("No network") – its ports cannot be opened.' },
  'error.portShareDisabled': {
    de: 'Freigeben im Netzwerk ist ausgeschaltet (COCOON_PORTS_SHARE_BIND ist leer). Nutze die Vorschau.',
    en: 'Sharing on the network is turned off (COCOON_PORTS_SHARE_BIND is empty). Use the preview instead.',
  },
  'error.previewPathModeOff': {
    de: 'Vorschau-Links für den Zugriff von einem anderen Rechner brauchen eine eigene Origin: setze COCOON_PREVIEW_DOMAIN (Wildcard-Domain). Nur im Notfall: {env}=1 aktiviert die pfadbasierte Vorschau auf der Admin-Origin (eingeschränkt, siehe README).',
    en: 'Preview links for access from another machine need their own origin: set COCOON_PREVIEW_DOMAIN (wildcard domain). As a last resort, {env}=1 enables path-based previews on the admin origin (restricted, see README).',
  },
  'error.envKeyInvalid': { de: 'Ungültiger Name der Umgebungsvariable „{key}“ (erlaubt: Buchstaben, Ziffern und _, nicht mit Ziffer beginnend).', en: 'Invalid environment variable name "{key}" (allowed: letters, digits and _, not starting with a digit).' },
  'error.portNotOpen': { de: 'Port {port} ist nicht geöffnet.', en: 'Port {port} is not open.' },
  'error.portRangeFull': { de: 'Alle Host-Ports im Bereich {range} sind belegt. Schließe einen offenen Port.', en: 'All host ports in the range {range} are in use. Close an open port first.' },
  'error.workspaceKeyTaken': { de: 'Das Kürzel „{key}“ ist ungültig oder wird schon von einem anderen Workspace benutzt (2–6 Großbuchstaben/Ziffern).', en: 'The key "{key}" is invalid or already used by another workspace (2–6 capital letters/digits).' },
  'error.updateRunning': { de: 'Es läuft bereits ein Update.', en: 'An update is already running.' },
  'error.restartUnsupported': {
    de: 'CoCoon kann sich nicht selbst neu starten – bitte von Hand neu starten (mit „pnpm start“ gestartet, startet CoCoon selbst neu).',
    en: 'CoCoon cannot restart itself – please restart it by hand (when started with "pnpm start", CoCoon restarts itself).',
  },
  'update.upToDate': { de: 'CoCoon ist aktuell.', en: 'CoCoon is up to date.' },
  'update.commitMismatch': {
    de: 'Das Update wurde nicht gestartet: bestätigt war Commit {expected}, der Upstream steht inzwischen auf {actual}. Bitte erneut prüfen.',
    en: 'The update was not started: commit {expected} was confirmed, but upstream is now at {actual}. Please check again.',
  },
  'update.commitRequired': {
    de: 'Das Update wurde nicht gestartet: bei aktivierter Signaturprüfung muss der Ziel-Commit ({commit}) bestätigt werden (update.apply mit „commit“, CLI: --commit).',
    en: 'The update was not started: with signature verification enabled the target commit ({commit}) must be confirmed (update.apply with "commit", CLI: --commit).',
  },
  'update.verifyFailed': {
    de: 'Das Update wurde nicht gestartet: die Signatur von {commit} konnte nicht geprüft werden ({error}).',
    en: 'The update was not started: the signature of {commit} could not be verified ({error}).',
  },
  'update.verifyConfigInvalid': {
    de: 'COCOON_UPDATE_VERIFY hat den ungültigen Wert „{value}“ (erlaubt: commit, tag, off). Das Update wurde nicht gestartet.',
    en: 'COCOON_UPDATE_VERIFY has the invalid value "{value}" (allowed: commit, tag, off). The update was not started.',
  },
  'update.blocked.notGit': {
    de: 'CoCoon ist nicht aus einem git-Klon installiert und kann sich nicht selbst aktualisieren.',
    en: 'CoCoon is not installed from a git clone and cannot update itself.',
  },
  'update.blocked.noUpstream': {
    de: 'Der aktuelle git-Branch folgt keinem Remote-Branch („git branch --set-upstream-to origin/main“).',
    en: 'The current git branch does not track a remote branch ("git branch --set-upstream-to origin/main").',
  },
  'update.blocked.dirty': {
    de: 'Im CoCoon-Ordner gibt es lokale Änderungen an Dateien – bitte erst committen oder verwerfen.',
    en: 'There are local changes to files in the CoCoon folder – please commit or discard them first.',
  },
  'update.blocked.diverged': {
    de: 'Lokale Commits und neue Commits im Remote-Branch – bitte von Hand zusammenführen („git pull“).',
    en: 'Local commits and new commits on the remote branch – please merge them by hand ("git pull").',
  },
  'error.timeout': { de: 'Befehl hat das Zeitlimit von {ms} ms überschritten', en: 'Command exceeded the time limit of {ms} ms' },
  'error.pathNotFound': { de: '{path} nicht gefunden', en: '{path} not found' },
  'error.exitCode': { de: 'Exit-Code {code}', en: 'exit code {code}' },
  'error.agentStartFailed': { de: 'Agent konnte nicht gestartet werden: {error}', en: 'Could not start the agent: {error}' },
  'error.agentExited': { de: 'Agent {id} ist beendet', en: 'Agent {id} has exited' },
  'error.codexLoginInvalid': {
    de: 'Das ist keine ChatGPT-Anmeldung von Codex. Erwartet wird der Inhalt von auth.json nach „codex login“ (mit „tokens“, „account_id“ und „refresh_token“).',
    en: 'This is not a Codex ChatGPT login. Paste the contents of auth.json after "codex login" (with "tokens", "account_id" and "refresh_token").',
  },
  'error.codexLoginExpired': {
    de: 'Die ChatGPT-Anmeldung für Codex ist abgelaufen oder wurde widerrufen. Melde dich neu an und ersetze sie unter Einstellungen → Zugangsdaten – oder lösche sie, dann nutzt Codex wieder den OpenAI API-Key.',
    en: 'The ChatGPT sign-in for Codex has expired or was revoked. Sign in again and replace it under Settings → Credentials, or delete it to run Codex on the OpenAI API key.',
  },
  'error.codexDeviceDisabled': {
    de: 'OpenAI bietet die Anmeldung per Gerätecode gerade nicht an. Füge stattdessen die auth.json ein.',
    en: 'OpenAI does not offer device-code sign-in right now. Paste auth.json instead.',
  },
  'error.codexDeviceFailed': {
    de: 'Die Anmeldung bei ChatGPT ist fehlgeschlagen ({error}). Bitte erneut versuchen.',
    en: 'Signing in to ChatGPT failed ({error}). Please try again.',
  },
  'error.unknownAgentKind': {
    de: 'Unbekannter Agent-Typ „{kind}“ (verfügbar: {available})',
    en: 'Unknown agent type "{kind}" (available: {available})',
  },
  'error.toolMissing': {
    de: '{tool} ist in dieser Sandbox nicht installiert – installiere es unter Einstellungen → Sandbox-Standards → Agent-Werkzeuge.',
    en: '{tool} is not installed in this sandbox – install it under Settings → Sandbox defaults → Agent tools.',
  },
  'error.adapterNoProviders': { de: '{agent} unterstützt keine eigenen API-Anbieter.', en: '{agent} does not support custom API providers.' },
  'error.providerIncompatible': {
    de: '{agent} kann „{provider}“ nicht nutzen: Der Anbieter spricht nur {apis}. Wähle einen anderen Agenten (z. B. OpenCode, Pi oder Qwen Code) oder einen passenden Anbieter.',
    en: '{agent} cannot use "{provider}": the provider only speaks {apis}. Pick another agent (e.g. OpenCode, Pi or Qwen Code) or a matching provider.',
  },
  'error.translationNeedsProxy': {
    de: '{agent} braucht für diesen Anbieter die API-Übersetzung von CoCoon. Dafür muss der Schutz für API-Keys aktiv sein und die Sandbox Netzwerkzugang haben.',
    en: '{agent} needs CoCoon\'s API translation for this provider. That requires the API key protection to be on and the sandbox to have network access.',
  },
  'error.modelRequired': {
    de: 'Für „{provider}“ ist kein Modell festgelegt. Wähle beim Start ein Modell oder trage eins beim Anbieter ein.',
    en: 'No model is set for "{provider}". Pick a model when starting or set one on the provider.',
  },
  'error.unknownProvider': { de: 'Unbekannter API-Anbieter „{id}“', en: 'Unknown API provider "{id}"' },
  'error.serviceNeedsContainers': {
    de: 'Von CoCoon verwaltete Dienste und eigene Container brauchen Docker oder Podman. Mit bubblewrap oder Kubernetes kannst du nur einen eigenen Datenbank-Server verbinden.',
    en: 'Services and custom containers managed by CoCoon need Docker or Podman. With bubblewrap or Kubernetes you can only connect your own database server.',
  },
  'error.bwrapHostNetwork': {
    de: 'bubblewrap kann den Netzwerkzugriff nicht begrenzen: Sandboxes mit Netzwerk teilen das Netzwerk des Servers (Localhost-Dienste, CoCoon selbst, Metadaten-Endpunkte). Wähle „Kein Netzwerk“, nutze Docker oder Podman, oder setze auf dem Server bewusst COCOON_BWRAP_HOST_NETWORK=1.',
    en: 'bubblewrap cannot restrict network access: sandboxes with network share the server\'s network (localhost services, CoCoon itself, metadata endpoints). Choose "No network", use Docker or Podman, or deliberately set COCOON_BWRAP_HOST_NETWORK=1 on the server.',
  },
  'error.serviceMockManagedOnly': {
    de: 'Mock-Dienste und eigene Container startet CoCoon selbst – ein externer Server ist dafür nicht vorgesehen.',
    en: 'CoCoon runs mock services and custom containers itself – external servers are not supported for them.',
  },
  'error.serviceHostRequired': { de: 'Bitte die Adresse des Servers angeben.', en: 'Please enter the server address.' },
  'error.serviceOtherWorkspace': {
    de: 'Der Dienst {service} ist an einen anderen Workspace gebunden. Lege für diesen Workspace einen eigenen Dienst an.',
    en: 'The service {service} is bound to another workspace. Add a service of its own for this workspace.',
  },
  'error.serviceWorkspaceMockOnly': {
    de: 'Nur Mock-Dienste und eigene Container lassen sich an einen Workspace binden. Datenbanken trennen die Sandboxes über eigene Zugänge.',
    en: 'Only mock services and custom containers can be bound to a workspace. Databases separate sandboxes with credentials of their own.',
  },
  'error.serviceIdTaken': { de: 'Es gibt schon einen Dienst mit der Kennung {id}.', en: 'A service with the id {id} already exists.' },
  'error.invalidImage': { de: 'Ungültiger Image-Name: {image}', en: 'Invalid image name: {image}' },
  'error.serviceConnectFailed': { de: 'Verbindung zum Server fehlgeschlagen: {error}', en: 'Could not connect to the server: {error}' },
  'error.serviceNotManaged': { de: 'Nur von CoCoon verwaltete Dienste lassen sich starten und stoppen.', en: 'Only services managed by CoCoon can be started and stopped.' },
  'error.serviceNoNetwork': { de: 'Die Sandbox hat kein Netzwerk („Kein Netzwerk“) und kann keine Dienste nutzen.', en: 'The sandbox has no network ("No network") and cannot use services.' },
  'error.serviceProvisionFailed': { de: 'Datenbank für die Sandbox in {service} konnte nicht angelegt werden: {error}', en: 'Could not create the sandbox database in {service}: {error}' },
  'error.serviceNotAttached': { de: '{service} ist dieser Sandbox nicht zugeordnet.', en: '{service} is not attached to this sandbox.' },
  'error.serviceUnavailable': { de: '{service} ist nicht erreichbar: {error}', en: '{service} is not reachable: {error}' },
  'error.serviceNotReady': { de: 'Dienst ist nicht rechtzeitig bereit geworden: {error}', en: 'Service did not become ready in time: {error}' },
  'error.serviceContainerConfig': { de: 'Ein eigener Container braucht ein Image und einen Port.', en: 'A custom container needs an image and a port.' },
  'error.serviceContainerOnly': { de: 'Container-Einstellungen gibt es nur für eigene Container.', en: 'Container settings only apply to custom containers.' },
  'error.serviceScopeFixed': {
    de: 'Ob ein Container pro Sandbox oder für alle Sandboxes läuft, lässt sich nicht ändern. Entferne den Dienst und lege ihn neu an.',
    en: 'Whether a container runs per sandbox or for all sandboxes cannot be changed. Remove the service and add it again.',
  },
  'error.serviceFilesSandboxOnly': {
    de: 'Dateien aus der Sandbox lassen sich nur in Container kopieren, die pro Sandbox laufen.',
    en: 'Files from the sandbox can only be copied into containers that run per sandbox.',
  },
  'error.servicePortsDuplicate': { de: 'Port {port} ist doppelt angegeben.', en: 'Port {port} is listed twice.' },
  'error.serviceFilesDuplicate': { de: 'Das Ziel {path} ist doppelt angegeben.', en: 'The target {path} is listed twice.' },
  'error.servicePortTaken': { de: 'Port {port} belegt in dieser Sandbox schon {service}.', en: 'Port {port} is already used by {service} in this sandbox.' },
  'error.servicePortInSandbox': {
    de: 'Port {port} ist in dieser Sandbox schon belegt (von einem Prozess in der Sandbox).',
    en: 'Port {port} is already in use in this sandbox (by a process in the sandbox).',
  },
  'error.serviceSandboxScoped': {
    de: '{service} läuft pro Sandbox – es gibt keinen gemeinsamen Zugang vom Server aus.',
    en: '{service} runs per sandbox – there is no shared connection from the server.',
  },
  'error.serviceNoReset': {
    de: '{service} läuft für alle Sandboxes gemeinsam und lässt sich nicht für eine Sandbox zurücksetzen.',
    en: '{service} is shared by all sandboxes and cannot be reset for one sandbox.',
  },
  'error.serviceSandboxRuntime': {
    de: 'Container pro Sandbox brauchen die Laufzeit runc oder crun (diese Sandbox nutzt {runtime}).',
    en: 'Per-sandbox containers need the runc or crun runtime (this sandbox uses {runtime}).',
  },
  'error.serviceCopyTooLarge': { de: '{path}: größer als 100 MB', en: '{path}: larger than 100 MB' },
  'error.serviceCopyFailed': { de: 'Kopieren von {path} in den Container fehlgeschlagen: {error}', en: 'Copying {path} into the container failed: {error}' },
  'error.serviceContainerExited': {
    de: 'Der Container {name} hat sich beendet (Exit-Code {code}). Letzte Ausgabe:\n{logs}',
    en: 'The container {name} exited (exit code {code}). Last output:\n{logs}',
  },
  'error.serviceReadyCommandFailed': { de: 'Die Bereitschaftsprüfung ist noch nicht erfolgreich.', en: 'The readiness check has not succeeded yet.' },
  'error.serviceNotListening': { de: 'Noch nichts lauscht auf Port {port}.', en: 'Nothing is listening on port {port} yet.' },
  'error.serviceRetainedImage': {
    de: 'Die Daten von {service} wurden mit {image} angelegt. Lösche die Daten oder wähle eine andere Kennung.',
    en: 'The data of {service} was created with {image}. Delete the data or use another id.',
  },
  'error.repoPathTaken': { de: 'Im Arbeitsordner gibt es schon „{path}“ – bitte einen anderen Ordner wählen.', en: '“{path}” already exists in the workspace – please choose another folder.' },
  'error.repoCloneFailed': { de: 'Repository {url} konnte nicht geklont werden: {error}', en: 'Could not clone repository {url}: {error}' },
  'error.repoNotFound': { de: 'Kein Repository im Ordner „{path}“. Vorhanden: {repos}', en: 'No repository in folder “{path}”. Available: {repos}' },
  'error.repoRequired': { de: 'Diese Sandbox hat mehrere Repositories – bitte eines angeben ({repos}).', en: 'This sandbox has several repositories – please specify one ({repos}).' },
  'error.repoRootRemove': { de: 'Das Repository im Arbeitsordner selbst lässt sich nicht entfernen.', en: 'The repository in the workspace folder itself cannot be removed.' },
  'error.sandboxNotRunning': { de: 'Sandbox {name} läuft nicht (Status: {status})', en: 'Sandbox {name} is not running (status: {status})' },
  'error.sandboxLimit': { de: 'Maximale Anzahl Sandboxes erreicht ({max})', en: 'Maximum number of sandboxes reached ({max})' },
  'error.repoNeedsNetwork': {
    de: 'Zum Klonen eines Repositories braucht die Sandbox Internetzugang (nicht „Kein Internet“).',
    en: 'Cloning a repository requires internet access (not "No internet").',
  },
  'error.skillInvalid': { de: 'Ungültiger Skill „{skill}“ – erwartet wird ein GitHub-Eintrag wie owner/repo oder owner/repo/pfad@ref.', en: 'Invalid skill "{skill}" – expected a GitHub reference like owner/repo or owner/repo/path@ref.' },
  'error.skillNeedsNetwork': { de: 'Zum Installieren von Skills braucht die Sandbox Internetzugang (nicht „Kein Internet“).', en: 'Installing skills requires internet access (not "No internet").' },
  'error.skillInstallFailed': { de: 'Skill {skill} konnte nicht installiert werden: {error}', en: 'Could not install skill {skill}: {error}' },
  'error.sandboxNameTaken': { de: 'Es gibt schon eine Sandbox namens „{name}“', en: 'A sandbox named "{name}" already exists' },
  'error.sandboxCreateFailed': { de: 'Sandbox konnte nicht erstellt werden: {error}', en: 'Could not create the sandbox: {error}' },
  'error.sandboxNoContainer': { de: 'Sandbox {name} hat keinen Container', en: 'Sandbox {name} has no container' },
  'error.creationInterrupted': { de: 'Erstellung wurde unterbrochen', en: 'Creation was interrupted' },
  'error.dirNotFound': { de: 'Ordner {path} nicht gefunden', en: 'Folder {path} not found' },
  'error.fileNotFound': { de: 'Datei {path} nicht gefunden', en: 'File {path} not found' },
  'error.cannotDeleteDir': { de: 'Dieser Ordner kann nicht gelöscht werden', en: 'This folder cannot be deleted' },
  'error.nothingToCommit': { de: 'Keine Änderungen zum Committen', en: 'No changes to commit' },
  'error.noRemote': {
    de: 'Diese Sandbox hat kein Repository (kein „origin“) – Push nicht möglich',
    en: 'This sandbox has no repository ("origin") – cannot push',
  },
  'error.pushNeedsToken': {
    de: 'Für den Push zu GitHub wird ein GitHub-Token benötigt (Einstellungen → Zugangsdaten)',
    en: 'Pushing to GitHub requires a GitHub token (Settings → Credentials)',
  },
  'error.prGithubOnly': { de: 'Pull Requests werden nur für GitHub-Repositories unterstützt', en: 'Pull requests are only supported for GitHub repositories' },
  'error.prNeedsToken': {
    de: 'Für Pull Requests wird ein GitHub-Token benötigt (Einstellungen → Zugangsdaten)',
    en: 'Pull requests require a GitHub token (Settings → Credentials)',
  },
  'error.issuesNeedToken': {
    de: 'Für private Repositories wird ein GitHub-Token benötigt (Einstellungen → Zugangsdaten)',
    en: 'Private repositories require a GitHub token (Settings → Credentials)',
  },
  'error.github': { de: 'GitHub: {message}', en: 'GitHub: {message}' },

  // setup checklist
  'setup.docker': { de: 'Sandbox-Technik ({name}) ist bereit', en: 'Sandbox backend ({name}) is ready' },
  'setup.image': { de: 'Sandbox-Umgebung und Agent-Werkzeuge sind bereit', en: 'Sandbox environment and agent tools are ready' },
  'setup.toolboxMissing': { de: 'Agent-Werkzeuge (z. B. Claude Code, Codex, OpenCode, Pi) sind noch nicht installiert', en: 'Agent tools (e.g. Claude Code, Codex, OpenCode, Pi) are not installed yet' },
  'setup.imageBuilding': { de: 'Wird gerade gebaut …', en: 'Building …' },
  'setup.proxy': { de: 'Netzwerk-Schutz (Egress-Proxy) läuft', en: 'Network protection (egress proxy) is running' },
  'setup.credentials': { de: 'Zugangsdaten für einen KI-Agenten hinterlegt', en: 'Credentials for an AI agent are set up' },
  'setup.credentialsHint': {
    de: 'z. B. Anthropic API-Key für Claude Code oder ein eigener API-Anbieter',
    en: 'e.g. an Anthropic API key for Claude Code or a custom API provider',
  },
  'setup.sandbox': { de: 'Erste Sandbox erstellt', en: 'First sandbox created' },
  'setup.agent': { de: 'Ersten Agenten gestartet', en: 'First agent started' },

  // activity log
  'activity.agentStarted': { de: 'Agent {kind} ({id}) gestartet', en: 'Agent {kind} ({id}) started' },
  'activity.agentWorking': { de: 'Agent {kind} ({id}) arbeitet', en: 'Agent {kind} ({id}) is working' },
  'activity.agentBlocked': { de: 'Agent {kind} ({id}) wartet auf deine Entscheidung', en: 'Agent {kind} ({id}) is waiting for your decision' },
  'activity.agentDone': { de: 'Agent {kind} ({id}) ist fertig', en: 'Agent {kind} ({id}) is done' },
  'activity.agentExited': { de: 'Agent {kind} ({id}) wurde beendet', en: 'Agent {kind} ({id}) exited' },
  'activity.agentExitedCode': { de: 'Agent {kind} ({id}) wurde beendet (Exit-Code {code})', en: 'Agent {kind} ({id}) exited (exit code {code})' },
  'activity.sandboxCreating': { de: 'Sandbox „{name}“ wird erstellt', en: 'Creating sandbox "{name}"' },
  'activity.sandboxRunning': { de: 'Sandbox „{name}“ läuft', en: 'Sandbox "{name}" is running' },
  'activity.sandboxStopped': { de: 'Sandbox „{name}“ wurde gestoppt', en: 'Sandbox "{name}" was stopped' },
  'activity.sandboxError': { de: 'Sandbox „{name}“ hat einen Fehler: {error}', en: 'Sandbox "{name}" failed: {error}' },
  'activity.sandboxMissing': { de: 'Sandbox „{name}“ ist verschwunden (Container fehlt)', en: 'Sandbox "{name}" disappeared (container missing)' },
  'activity.sandboxDeleted': { de: 'Sandbox {id} gelöscht', en: 'Sandbox {id} deleted' },
  'activity.imageBuilt': { de: '„{kind}“ erfolgreich gebaut bzw. installiert', en: '"{kind}" built / installed successfully' },
  'activity.imageFailed': { de: 'Image „{kind}“ konnte nicht gebaut werden: {error}', en: 'Image "{kind}" could not be built: {error}' },
  'activity.imageAutoBuild': {
    de: 'Sandbox-Image fehlt – wird jetzt automatisch gebaut (dauert einige Minuten)',
    en: 'Sandbox image missing – building it now (takes a few minutes)',
  },
  'activity.toolboxAutoInstall': {
    de: 'Agent-Werkzeuge (Claude Code, Codex, OpenCode, Pi) werden jetzt installiert (dauert einige Minuten)',
    en: 'Installing the agent tools (Claude Code, Codex, OpenCode, Pi) now (takes a few minutes)',
  },
  'activity.toolboxRuntimeInstall': {
    de: 'Die Agent-Werkzeuge werden neu installiert, jetzt mit eigenem Node.js (das schlanke Sandbox-Image enthält keins mehr)',
    en: 'Reinstalling the agent tools, now with their own Node.js (the slim sandbox image no longer contains it)',
  },
  'activity.updatesAvailable': {
    de: 'Updates verfügbar ({items}) – siehe Einstellungen → Updates',
    en: 'Updates available ({items}) – see Settings → Updates',
  },
  'activity.cocoonUpdated': { de: 'CoCoon wurde auf {version} ({commit}) aktualisiert', en: 'CoCoon was updated to {version} ({commit})' },
  'activity.cocoonUpdateFailed': { de: 'CoCoon-Update fehlgeschlagen: {error}', en: 'CoCoon update failed: {error}' },
  'activity.portsFailed': { de: 'Port-Gateway konnte nicht gestartet werden: {error}', en: 'The port gateway could not be started: {error}' },
  'activity.portOpened': { de: 'Port {port} von „{sandbox}“ als Vorschau geöffnet', en: 'Port {port} of "{sandbox}" opened as a preview' },
  'activity.portShared': { de: 'Port {port} von „{sandbox}“ im Netzwerk freigegeben', en: 'Port {port} of "{sandbox}" shared on the network' },
  'activity.portClosed': { de: 'Port {port} von „{sandbox}“ geschlossen', en: 'Port {port} of "{sandbox}" closed' },
  'activity.restarting': { de: 'CoCoon startet neu', en: 'CoCoon is restarting' },
  'activity.proxyFailed': { de: 'Egress-Proxy konnte nicht gestartet werden: {error}', en: 'Egress proxy could not be started: {error}' },
  'activity.secretSaved': { de: 'Zugangsdaten „{name}“ gespeichert', en: 'Credential "{name}" saved' },
  'activity.secretDeleted': { de: 'Zugangsdaten „{name}“ gelöscht', en: 'Credential "{name}" deleted' },
  'activity.codexLoginRenewFailed': {
    de: 'Die ChatGPT-Anmeldung für Codex konnte nicht erneuert werden (HTTP {status}) – bitte neu anmelden.',
    en: 'The ChatGPT sign-in for Codex could not be renewed (HTTP {status}) – please sign in again.',
  },
  'activity.envChanged': { de: 'Umgebungsvariablen ({level} „{label}“) geändert: {count}', en: 'Environment variables ({level} "{label}") changed: {count}' },
  'activity.envFileFailed': { de: 'Die .env-Datei in „{sandbox}“ konnte nicht geschrieben werden: {error}', en: 'The .env file in "{sandbox}" could not be written: {error}' },
  'error.envReserved': { de: '„{name}“ wird von CoCoon selbst gesetzt und lässt sich nicht überschreiben.', en: '"{name}" is set by CoCoon itself and cannot be overridden.' },
  'error.envFilePath': {
    de: 'Ungültiger Pfad „{path}“ für die .env-Datei: erlaubt sind relative Pfade aus Buchstaben, Ziffern, „.“, „_“ und „-“ (ohne „..“ und „.git“).',
    en: 'Invalid .env file path "{path}": only relative paths of letters, digits, ".", "_" and "-" are allowed (no ".." or ".git").',
  },
  'error.envKeepHidden': {
    de: 'Nur Admins können „{name}“ sichtbar machen oder den Proxy-Host ändern, ohne den Wert neu einzugeben.',
    en: 'Only admins can make "{name}" visible or change its proxy host without entering the value again.',
  },
  'error.envProxyHost': { de: '„{host}“ ist kein gültiger Hostname für den Credential-Proxy (z. B. api.stripe.com).', en: '"{host}" is not a valid host name for the credential proxy (e.g. api.stripe.com).' },
  'error.envProxyName': {
    de: 'Variablen für den Credential-Proxy brauchen einen Namen aus Großbuchstaben, Ziffern und „_“ (z. B. STRIPE_API_KEY): {name}',
    en: 'Variables for the credential proxy need a name of capital letters, digits and "_" (e.g. STRIPE_API_KEY): {name}',
  },
  'error.envNoValue': { de: 'Für „{name}“ fehlt der Wert.', en: 'The value of "{name}" is missing.' },
  'error.envValueUnreadable': { de: 'Der Wert von „{name}“ lässt sich nicht entschlüsseln (Schlüsseldatei env.key fehlt oder wurde ersetzt) – bitte neu setzen.', en: 'The value of "{name}" cannot be decrypted (key file env.key is missing or was replaced) – please set it again.' },
  'env.skippedProxy': {
    de: 'Nicht eingefügt: Der Credential-Proxy ist für diese Sandbox nicht verfügbar (Netzwerk „kein Netz“ oder Schutz für API-Keys aus) – der Wert würde sonst im Klartext in die Sandbox gelangen.',
    en: 'Not injected: the credential proxy is not available for this sandbox (network "none" or API key protection off) – the value would otherwise reach the sandbox in plain text.',
  },
  'env.fileTracked': { de: '{path} ist im Repository versioniert – CoCoon schreibt dort nichts hinein, damit keine Secrets in Diffs landen.', en: '{path} is tracked in the repository – CoCoon does not write to it so that no secrets end up in diffs.' },
  'env.fileForeign': { de: '{path} existiert und stammt nicht von CoCoon – sie wird nicht überschrieben.', en: '{path} exists and was not created by CoCoon – it is not overwritten.' },
  'env.fileNoGit': { de: 'Der Ordner ist kein git-Repository – ohne git-Ausschluss wird keine .env-Datei geschrieben.', en: 'The folder is not a git repository – no .env file is written without a git exclude.' },
  'activity.tokenCreated': { de: 'API-Token „{name}“ erstellt', en: 'API token "{name}" created' },
  'activity.userCreated': { de: 'Benutzer „{name}“ angelegt', en: 'User "{name}" created' },
  'activity.userDeleted': { de: 'Benutzer „{name}“ gelöscht', en: 'User "{name}" deleted' },
  'activity.userDisabled': { de: 'Benutzer „{name}“ gesperrt', en: 'User "{name}" disabled' },
  'activity.userEnabled': { de: 'Benutzer „{name}“ wieder freigegeben', en: 'User "{name}" enabled again' },
  'activity.userAdmin': { de: '„{name}“ ist jetzt Admin', en: '"{name}" is now an admin' },
  'activity.userMember': { de: '„{name}“ ist jetzt Mitglied', en: '"{name}" is now a member' },
  'activity.userReset': { de: 'Passwort von „{name}“ zurückgesetzt, neuer Einrichtungs-Link erstellt', en: 'Password of "{name}" reset, new setup link created' },

  // provider test
  'provider.ok': { de: 'Verbindung erfolgreich', en: 'Connection successful' },
  'provider.okModels': { de: 'Verbindung erfolgreich – {count} Modelle gefunden', en: 'Connection successful – {count} models found' },
  'provider.authFailed': {
    de: 'Anmeldung abgelehnt (HTTP {status}) – bitte den API-Key prüfen',
    en: 'Authentication rejected (HTTP {status}) – please check the API key',
  },
  'provider.httpError': { de: 'Der Server antwortet mit HTTP {status}: {message}', en: 'The server responded with HTTP {status}: {message}' },
  'provider.keyNotBound': {
    de: 'Der Key {secret} wird nicht an diese URL gesendet: Speichere den Provider zuerst (der Key ist an die gespeicherte URL gebunden) oder hinterlege den Key neu.',
    en: 'The key {secret} is not sent to this URL: save the provider first (the key is bound to the stored URL) or store the key again.',
  },
  'provider.unreachable': { de: 'Nicht erreichbar: {error}', en: 'Not reachable: {error}' },
  'provider.missingKey': { de: 'Kein API-Key hinterlegt ({secret})', en: 'No API key stored ({secret})' },

  // tasks & workspaces
  'error.attachmentTooMany': { de: 'Eine Aufgabe kann höchstens {max} Dateien haben', en: 'A task can have at most {max} files' },
  'error.attachmentTooLarge': { de: 'Die Datei ist größer als {mb} MB', en: 'The file is larger than {mb} MB' },
  'error.attachmentNotImage': {
    de: 'Dateityp wird nicht unterstützt (PNG, JPEG, GIF, WebP, SVG, HTML oder Markdown, Text als UTF-8)',
    en: 'Unsupported file type (PNG, JPEG, GIF, WebP, SVG, HTML or Markdown, text as UTF-8)',
  },
  'error.taskBusy': { de: 'Die Aufgabe „{title}“ wird gerade abgeschlossen', en: 'Task "{title}" is being finished right now' },
  'error.taskDependencyCycle': { de: 'Die Abhängigkeiten würden einen Kreis bilden: die Aufgaben würden gegenseitig aufeinander warten', en: 'These dependencies would form a cycle: the tasks would wait for each other forever' },
  'error.cronNeverFires': { de: 'Der Zeitplan „{cron}“ löst nie aus (zum Beispiel 31. Februar)', en: 'The schedule "{cron}" never fires (for example February 31)' },
  'error.taskRunning': { de: 'Die Aufgabe „{title}“ läuft bereits', en: 'Task "{title}" is already running' },
  'error.taskNotInReview': { de: 'Die Aufgabe „{title}“ wartet gerade nicht auf ein Review', en: 'Task "{title}" is not waiting for a review' },
  'error.taskNotFailed': { de: 'Die Aufgabe „{title}“ ist nicht fehlgeschlagen', en: 'Task "{title}" has not failed' },
  'error.taskDependencies': { de: 'Die Aufgabe wartet noch auf: {titles}', en: 'The task is still waiting for: {titles}' },
  'error.taskUseApprove': {
    de: 'Die Aufgabe „{title}“ wurde schon gestartet: Sie wird über „Prüfen“ abgeschlossen (fehlgeschlagen: erst „Doch fertig“, dann „Freigeben“), damit Review und Veröffentlichung nicht übersprungen werden.',
    en: 'The task "{title}" was already started: it is closed through "Review" (failed: "Finished after all" first, then "Approve"), so that review and publishing are not skipped.',
  },
  'error.taskUseStart': { de: 'Zum Starten bitte „Starten“ verwenden', en: 'Use "Start" to run a task' },
  'error.taskNotBacklog': { de: 'Nur Aufgaben im Backlog können geplant werden („{title}“ ist es nicht)', en: 'Only backlog tasks can be planned ("{title}" is not in the backlog)' },
  'error.planShellAgent': { de: '„{kind}“ führt Befehle aus und kann nicht planen: wähle einen Coding-Agenten', en: '"{kind}" runs commands and cannot plan: choose a coding agent' },
  'error.taskNoPlan': { de: 'Die Aufgabe „{title}“ hat keinen Planvorschlag', en: 'Task "{title}" has no plan to apply' },
  'note.planStarting': { de: 'Planungsagent wird gestartet …', en: 'Starting the planning agent …' },
  'note.planFailed': { de: 'Planungsagent konnte nicht starten: {error}', en: 'The planning agent could not start: {error}' },
  'error.unknownWorkflow': { de: 'Unbekannter Ablauf „{id}“', en: 'Unknown workflow "{id}"' },
  'error.unknownDependency': { de: 'Abhängigkeit {id} gehört nicht zu diesem Workspace', en: 'Dependency {id} does not belong to this workspace' },
  'note.preparingSandbox': { de: 'Sandbox wird vorbereitet …', en: 'Preparing sandbox …' },
  'note.startingStage': { de: 'Starte „{stage}“ …', en: 'Starting "{stage}" …' },
  'error.workflowInUse': { de: 'Der Ablauf „{id}“ wird noch verwendet (Aufgaben oder Zeitpläne: {users})', en: 'Workflow "{id}" is still in use (tasks or schedules: {users})' },
  'note.workflowGone': { de: 'Der Ablauf „{id}“ existiert nicht mehr', en: 'Workflow "{id}" no longer exists' },
  'note.interrupted': { de: 'Start wurde durch einen Neustart des Servers unterbrochen', en: 'Start was interrupted by a server restart' },
  'note.exitCode': { de: 'Der Agent wurde mit Exit-Code {code} beendet', en: 'The agent exited with code {code}' },
  'note.agentGone': { de: 'Der Agent wurde beendet, bevor er fertig war', en: 'The agent ended before it finished' },
  'note.markedFinished': { de: 'Von dir als fertig markiert – prüfe das Ergebnis und gib es frei.', en: 'Marked as finished by you – check the result and approve it.' },
  'note.published': { de: 'Übernommen: Branch „{branch}“ hochgeladen ({repos}), Sandbox entfernt', en: 'Accepted: pushed branch "{branch}" ({repos}), sandbox removed' },
  'note.publishedNothing': { de: 'Übernommen: keine Änderungen, Sandbox entfernt', en: 'Accepted: no changes, sandbox removed' },
  'note.reviewing': { de: 'Code-Review läuft ({step}/{total}) …', en: 'Code review running ({step}/{total}) …' },
  'note.reviewChanges': { de: 'Code-Review: Änderungen nötig – {summary}', en: 'Code review: changes requested – {summary}' },
  'note.reviewFixExhausted': { de: 'Code-Review: Änderungen weiterhin nötig, auch nach {rounds} automatischen Korrekturrunden. {summary}', en: 'Code review: changes still requested after {rounds} automatic fix rounds. {summary}' },
  'note.loopIteration': { de: 'Durchlauf {n} von {max}', en: 'Iteration {n} of {max}' },
  'note.loopChecking': { de: 'Prüfe die Anforderung nach Durchlauf {n} von {max} …', en: 'Checking the requirement after iteration {n} of {max} …' },
  'note.loopExhausted': { de: 'Anforderung nach {iterations} Durchläufen nicht erfüllt. Letzte Ausgabe: {output}', en: 'Requirement not met after {iterations} iterations. Last output: {output}' },
  'note.loopTimeout': { de: 'Zeitlimit von {minutes} Minuten erreicht, Anforderung nach {iterations} Durchläufen nicht erfüllt. Letzte Ausgabe: {output}', en: 'Time limit of {minutes} minutes reached, requirement not met after {iterations} iterations. Last output: {output}' },
  'note.loopStuck': { de: 'Kein Fortschritt: Die Prüfung scheitert nach {iterations} Durchläufen mit derselben Ausgabe. Letzte Ausgabe: {output}', en: 'No progress: the check fails with the same output after {iterations} iterations. Last output: {output}' },
  'note.loopCheckError': { de: 'Die Anforderung konnte nicht geprüft werden: {error}', en: 'The requirement could not be checked: {error}' },
  'note.loopNoSandbox': { de: 'Die Aufgabe hat keine Sandbox.', en: 'The task has no sandbox.' },
  'note.reviewNoResult': { de: 'Der Review-Agent hat kein Ergebnis hinterlassen. „Freigeben“ startet das Review erneut.', en: 'The review agent left no result. "Approve" runs the review again.' },
  'note.reviewNoToken': { de: 'Der Review-Agent soll selbst hochladen, aber es ist kein GitHub-Token hinterlegt (Einstellungen → Zugangsdaten → GITHUB_TOKEN).', en: 'The review agent is supposed to push, but no GitHub token is stored (Settings → Credentials → GITHUB_TOKEN).' },
  'note.reviewNoSandbox': { de: 'Für das Code-Review fehlt die Sandbox der Aufgabe.', en: 'The task has no sandbox for the code review.' },
  'note.reviewPublishFailed': { de: 'Review bestanden, aber Hochladen/Pull Request fehlgeschlagen: {error}', en: 'Review passed, but pushing / the pull request failed: {error}' },
  'note.prOpened': { de: 'Review bestanden: Branch „{branch}“ hochgeladen, Pull Request: {urls}', en: 'Review passed: pushed branch "{branch}", pull request: {urls}' },
  'note.prOpenedRemoved': { de: 'Review bestanden: Branch „{branch}“ hochgeladen, Pull Request: {urls} – Sandbox entfernt', en: 'Review passed: pushed branch "{branch}", pull request: {urls} – sandbox removed' },
  'note.reviewPushed': { de: 'Review bestanden: Branch „{branch}“ hochgeladen ({repos})', en: 'Review passed: pushed branch "{branch}" ({repos})' },
  'note.reviewApprovedNothing': { de: 'Review bestanden – keine Änderungen zum Hochladen', en: 'Review passed – no changes to push' },
  'note.scheduledOk': { de: 'Geplanter Lauf: alles in Ordnung – {summary}', en: 'Scheduled run: all good – {summary}' },
  'note.scheduledActionNeeded': { de: 'Geplanter Lauf: bitte ansehen – {summary}', en: 'Scheduled run: needs your attention – {summary}' },
  'note.scheduledNoReport': {
    de: 'Geplanter Lauf: Der Agent hat keinen Bericht hinterlassen – sieh dir seine Ausgabe an.',
    en: 'Scheduled run: the agent left no report – have a look at its output.',
  },
  'schedule.previousOpen': { de: 'Der vorherige Lauf {handle} ist noch nicht abgeschlossen', en: 'The previous run {handle} is not finished yet' },
  'error.invalidCron': { de: 'Ungültiger Zeitplan „{cron}“: {error}', en: 'Invalid schedule "{cron}": {error}' },
  'error.invalidTimezone': { de: 'Unbekannte Zeitzone „{timezone}“ (z. B. Europe/Berlin)', en: 'Unknown time zone "{timezone}" (e.g. Europe/Berlin)' },
  'activity.scheduleCreated': { de: 'Geplanter Agent „{name}“ angelegt', en: 'Scheduled agent "{name}" created' },
  'activity.scheduleStarted': { de: 'Geplanter Agent „{name}“ gestartet: {handle}', en: 'Scheduled agent "{name}" started: {handle}' },
  'activity.scheduleSkipped': { de: 'Geplanter Agent „{name}“ übersprungen: {reason}', en: 'Scheduled agent "{name}" skipped: {reason}' },
  'activity.scheduleFailed': { de: 'Geplanter Agent „{name}“ konnte nicht starten: {error}', en: 'Scheduled agent "{name}" could not start: {error}' },
  'note.failed': { de: 'Start fehlgeschlagen: {error}', en: 'Start failed: {error}' },
  'activity.taskCreated': { de: 'Aufgabe „{title}“ erstellt', en: 'Task "{title}" created' },
  'activity.taskRunning': { de: 'Aufgabe „{title}“ läuft', en: 'Task "{title}" is running' },
  'activity.taskReview': { de: 'Aufgabe „{title}“ ist bereit zum Review', en: 'Task "{title}" is ready for review' },
  'activity.taskDone': { de: 'Aufgabe „{title}“ erledigt', en: 'Task "{title}" done' },
  'activity.taskFailed': { de: 'Aufgabe „{title}“ fehlgeschlagen: {note}', en: 'Task "{title}" failed: {note}' },
  'activity.workspaceCreated': { de: 'Workspace „{name}“ erstellt', en: 'Workspace "{name}" created' },

  // notifications (webhook)
  'notify.agentBlocked': { de: '⏳ Agent {kind} in „{sandbox}“ wartet auf deine Entscheidung', en: '⏳ Agent {kind} in "{sandbox}" is waiting for your decision' },
  'notify.loopStopped': { de: '🔁 Schleife bei Aufgabe „{title}“ gestoppt: {reason}', en: '🔁 Loop of task "{title}" stopped: {reason}' },
  'notify.taskReview': { de: '👀 Aufgabe „{title}“ ist bereit zum Review', en: '👀 Task "{title}" is ready for review' },
  'notify.taskFailed': { de: '❌ Aufgabe „{title}“ ist fehlgeschlagen: {note}', en: '❌ Task "{title}" failed: {note}' },
  'notify.scheduledReview': { de: '🔔 Geplanter Lauf „{title}“ braucht dich: {summary}', en: '🔔 Scheduled run "{title}" needs you: {summary}' },
  'notify.taskDone': { de: '✅ Aufgabe „{title}“ ist erledigt', en: '✅ Task "{title}" is done' },
  'notify.test': { de: '🐛 Testnachricht von CoCoon – Benachrichtigungen funktionieren.', en: '🐛 Test message from CoCoon – notifications work.' },
  'notify.noWebhook': { de: 'Keine Webhook-URL eingetragen', en: 'No webhook URL configured' },
  'notify.sent': { de: 'Nachricht gesendet', en: 'Message sent' },
  'notify.blockedTarget': {
    de: 'Webhook-Ziele in privaten Netzen (Loopback, LAN, Link-Local) sind gesperrt. Für einen internen Empfänger {env}=1 setzen.',
    en: 'Webhook targets on private networks (loopback, LAN, link-local) are blocked. Set {env}=1 for an internal receiver.',
  },
  'notify.httpError': { de: 'Der Webhook antwortet mit HTTP {status}', en: 'The webhook responded with HTTP {status}' },

  // console
  'console.running': { de: 'CoCoon läuft', en: 'CoCoon is running' },
  'console.login': { de: 'Anmelden', en: 'Log in' },
  'console.tokenFile': { de: 'Token liegt auch in {file}', en: 'The token is also stored in {file}' },
  'console.envToken': { de: 'Anmelden mit dem Token aus COCOON_TOKEN.', en: 'Log in with the token from COCOON_TOKEN.' },
  'console.dockerDown': { de: 'Docker ist nicht erreichbar ({error}). Läuft Docker?', en: 'Docker is not reachable ({error}). Is Docker running?' },
  'console.driverDown': {
    de: 'Keine Sandbox-Technik verfügbar. Installiere Docker, Podman oder (Linux) bubblewrap, oder setze COCOON_DRIVER.\n{error}',
    en: 'No sandbox backend available. Install Docker, Podman or (Linux) bubblewrap, or set COCOON_DRIVER.\n{error}',
  },
  'console.driver': { de: 'Sandbox-Technik', en: 'Sandbox backend' },
  'console.bwrapHostNetwork': {
    de: 'WARNUNG: COCOON_BWRAP_HOST_NETWORK=1: bubblewrap-Sandboxes mit Netzwerk teilen das Netzwerk des Servers (Localhost-Dienste, CoCoon selbst, Metadaten-Endpunkte). Der Egress-Proxy wird nicht erzwungen.',
    en: 'WARNING: COCOON_BWRAP_HOST_NETWORK=1: bubblewrap sandboxes with network share the server\'s network (localhost services, CoCoon itself, metadata endpoints). The egress proxy is not enforced.',
  },
} satisfies Record<string, Record<Language, string>>;

export type MessageKey = keyof typeof messages;

const storage = new AsyncLocalStorage<Language>();
let fallbackLanguage: () => Language = () => 'en';

/** Language used when no request context is active (configured in settings.general.language). */
export function setFallbackLanguage(fn: () => Language): void {
  fallbackLanguage = fn;
}

export const currentLanguage = (): Language => storage.getStore() ?? fallbackLanguage();

export const withLanguage = <T>(lang: Language, fn: () => T): T => storage.run(lang, fn);

export function t(key: MessageKey, params: Params = {}, lang: Language = currentLanguage()): string {
  return messages[key][lang].replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match));
}

export function isMessageKey(key: string): key is MessageKey {
  return Object.hasOwn(messages, key);
}

/** Explicit choice (header / query) wins, then Accept-Language, then the server default. */
export function resolveLanguage(explicit?: string, acceptLanguage?: string): Language {
  const pick = (value?: string) => (value?.toLowerCase().startsWith('de') ? 'de' : value?.toLowerCase().startsWith('en') ? 'en' : undefined);
  return pick(explicit) ?? pick(acceptLanguage?.split(',')[0]) ?? fallbackLanguage();
}
