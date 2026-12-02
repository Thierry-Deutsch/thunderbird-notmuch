# notmuch pour Thunderbird

Extension Thunderbird (128 ou plus récent) qui utilise [notmuch](https://notmuchmail.org)
pour indexer et chercher dans les dossiers Maildir de Thunderbird :

- un bouton **notmuch new** dans la barre d'outils (popup), relancé aussi
  automatiquement à l'arrivée du courrier ou à intervalle régulier ;
- une **page de recherche** acceptant toute la syntaxe notmuch
  (`from:alice and date:1w..`, `thread:{id:"…"}`, `folder:Archives`, …),
  qui affiche les **commandes notmuch envoyées** et les tags de chaque message ;
- deux présentations : **par message** ou **par fil** (un fil se déplie pour
  montrer tous ses messages, du plus ancien au plus récent) ;
- pour chaque résultat : ouverture du message, **affichage dans son dossier**,
  ou recherche de **tout le fil** ;
- **tags notmuch** : bouton « Tags » sur chaque message ou fil (ajout, retrait
  par la croix, autocomplétion), et modification groupée des éléments cochés
  avec la syntaxe `+à-suivre -inbox` ; sur un fil, les tags s'appliquent à tous
  ses messages ;
- dans le menu contextuel de la liste des messages : *notmuch : rechercher le fil*
  et *notmuch : messages de cet expéditeur* ;
- raccourci **Alt+Maj+N** pour ouvrir la page de recherche.

Les tags notmuch sont indépendants des étiquettes et de l'état « lu » de
Thunderbird (`synchronize_flags=false`) : `unread` signifie seulement que
le message n'a pas été retagué depuis son indexation.

La recherche intégrée de Thunderbird n'est pas remplacée : les API des
extensions ne le permettent pas. On peut en revanche désactiver
l'indexation globale de Thunderbird pour ne pas indexer deux fois
(préférence `mailnews.database.global.indexer.enabled` à `false`, dans
l'éditeur de configuration).

## Principe

```
Thunderbird ──(native messaging, JSON)──> host/notmuch_host.py ──> notmuch new / search
     ▲                                                                     │
     └──── messages.query({headerMessageId}) <──── liste de Message-ID ────┘
```

Une extension ne peut pas lancer de programme elle-même. Elle passe donc par
un *hôte natif* : un petit script Python déclaré à Thunderbird par un
manifeste JSON.

La liste des résultats est construite uniquement avec les données de notmuch
(`notmuch search` puis `notmuch show --body=false`) : elle s'affiche tout de
suite, quelle que soit la taille de la boîte. Le message n'est cherché dans
Thunderbird qu'au clic, et **seulement dans le dossier déduit du chemin du
fichier** (`ImapMail/serveur/INBOX.sbd/Projets` → dossier `/INBOX/Projets`).

> Ne jamais appeler `messages.query({ headerMessageId })` sans dossier :
> Thunderbird parcourt alors un à un tous les messages de tous les dossiers,
> ce qui peut prendre des heures et le faire planter. Si le dossier ne peut
> pas être déduit, la page propose un bouton « Chercher dans tous les
> dossiers », lancé seulement à la demande.

## Prérequis

- Les comptes Thunderbird utilisent le stockage **« un fichier par message »**
  (Maildir). Pour IMAP, la synchronisation hors ligne doit être active.
- notmuch est configuré avec `database.path` sur le répertoire de courrier de
  Thunderbird. Points importants dans la configuration notmuch :

  ```ini
  [maildir]
  # Indispensable : Thunderbird garde ses drapeaux dans les .msf et ne
  # supporte pas que notmuch renomme les fichiers.
  synchronize_flags=false

  [new]
  # Exemple : ignorer les fichiers d'index de Thunderbird.
  # Ne pas ignorer les répertoires « .sbd » : ils contiennent les sous-dossiers.
  ignore=/.*[.]msf$/
  ```

- Python 3 (Linux ou macOS).

## Installation

1. Installer l'hôte natif :

   ```sh
   ./host/install.sh
   ```

   Le script copie l'hôte dans `~/.local/share/thunderbird-notmuch/`, écrit
   le manifeste natif (`~/.mozilla/native-messaging-hosts/` sous Linux,
   `~/Library/Application Support/Mozilla/NativeMessagingHosts/` sous macOS)
   et crée `~/.config/thunderbird-notmuch/config.json` :

   ```json
   {
     "notmuch": "/usr/bin/notmuch",
     "env": { "NOTMUCH_CONFIG": "~/.notmuch-config-thunderbird" },
     "new_args": []
   }
   ```

   `env` permet d'utiliser une configuration notmuch dédiée à Thunderbird ;
   `new_args` ajoute des options à `notmuch new` (par exemple `["--quiet"]`).

2. Construire l'extension et l'installer dans Thunderbird
   (*Modules complémentaires* → roue dentée → *Installer depuis un fichier*) :

   ```sh
   ./build.sh            # produit dist/thunderbird-notmuch-<version>.xpi
   ```

   Pour le développement, on peut aussi charger `extension/manifest.json`
   comme module temporaire (*Outils → Outils de développement → Déboguer
   des modules*).

3. Dans les options de l'extension, **Tester la connexion** doit afficher la
   version de notmuch et le chemin de la base.

Désinstallation de l'hôte : `./host/install.sh --uninstall`.

> Thunderbird installé en Flatpak ou Snap ne peut pas lancer d'hôte natif
> situé hors de son bac à sable sans configuration supplémentaire.

## Tests

```sh
npm test        # tests du script d'arrière-plan (Node) + de l'hôte (Python, notmuch requis)
```

## Structure

```
extension/          l'extension (Manifest V2, arrière-plan persistant)
  background.js     hôte natif, indexation automatique, résolution des résultats
  popup/            bouton de la barre d'outils
  search/           page de résultats
  options/          préférences
host/
  notmuch_host.py   hôte natif (commandes ping, new, search)
  install.sh        installation pour l'utilisateur courant
tests/
```

Le Manifest V2 est choisi volontairement : son script d'arrière-plan
persistant garantit qu'un `notmuch new` lancé depuis le popup va jusqu'au
bout même quand le popup se ferme.
