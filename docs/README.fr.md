<h1 align="center">Auxia</h1>

<p align="center">
  <img alt="MCP stdio" src="https://img.shields.io/badge/MCP-stdio-2f6feb">
  <img alt="storage local-first" src="https://img.shields.io/badge/storage-local--first-0ea5e9">
  <img alt="version 0.3.2" src="https://img.shields.io/badge/version-0.3.2-3fb950">
  <img alt="admin-assistant 8 tools" src="https://img.shields.io/badge/admin--assistant-8%20tools-8957e5">
  <img alt="im-archive 13 tools" src="https://img.shields.io/badge/im--archive-13%20tools-8957e5">
  <img alt="memory 5 tools" src="https://img.shields.io/badge/memory-5%20tools-8957e5">
  <a href="../LICENSE"><img alt="License: MITNC-1.0" src="https://img.shields.io/badge/License-MITNC--1.0-red.svg"></a>
</p>

<p align="center"><a href="../README.md">English</a> | <a href="README.zh-CN.md">简体中文</a> | Français</p>

Auxia (行政助手, « assistant administratif ») est un assistant administratif personnel qui s'exécute dans les applications de bureau d'agents IA que vous utilisez déjà, livré sous la forme de trois serveurs MCP stdio. Il archive sur le disque local la boîte de réception de vos comptes de messagerie Gmail, Outlook, QQ et Microsoft 365 (école / entreprise) (ou de tout compte IMAP) uniquement lorsque vous le demandez explicitement — rien n'est archivé par défaut — ainsi que les fichiers que vous recevez dans PC WeChat et PC QQ, et il tient une mémoire dans laquelle les personnes comme les agents peuvent naviguer rapidement. Les identifiants, la connexion et Browser Use sont prévus mais pas encore commencés. Tout s'exécute localement, et adapter un hôte ne demande que de la configuration — jamais de code.

Notes complètes d'implémentation et d'utilisation (en chinois) : [README.zh-CN.md](README.zh-CN.md) · [Configuration des hôtes](host-config/README.md)

## Composants

### Serveurs et outils

| Serveur | Rôle | Outils |
|---|---|---|
| `admin-assistant` (8) | Archivage des mails, autorisation Microsoft 365, rapport d'état, et remise des candidats mémoire expurgés au serveur mémoire | `status`; `mail_sync` / `mail_list` / `mail_search` / `mail_delete` / `mail_export` / `mail_auth`; `memory_handoff` |
| `im-archive` (13) | Archivage WeChat et QQ, saisie manuelle des conversations WeChat et QQ, rapport d'état IM | `status`; `wechat_archive` / `wechat_list` / `wechat_export` / `wechat_delete` / `wechat_note` / `wechat_chat_import`; `qq_archive` / `qq_list` / `qq_export` / `qq_delete` / `qq_note` / `qq_chat_import` |
| `memory` (5 ; autonome, neutre, installable seul) | Indexation, lecture, recherche, écriture directe et rangement d'une mémoire basée sur des fichiers | `memory_index` / `memory_read` / `memory_search` / `memory_write` / `memory_compact` |

Les outils renvoient **des chemins de fichiers plus un bref résumé** — jamais le corps des mails, le contenu des pièces jointes ni les extraits de conversation. Les trois serveurs restent séparés : les deux serveurs d'administration (`admin-assistant` et `im-archive`) partagent le même `~/.admin-assistant/config.json` (`AA_CONFIG` / `AA_HOME`) et la même racine `<inboxProjectRoot>/resources/文档汇总/{wechat,qq}` pour WeChat / QQ, mais la validation se fait par domaine — les mails exigent `inboxProjectRoot` + `accounts`, l'IM exige `inboxProjectRoot` + `wechat` (`qq` facultatif), et une section manquante ou invalide pour l'autre domaine n'affecte aucun des deux serveurs. Depuis la phase 1.9, la racine d'archive des mails est déterminée par `mailArchiveRoot` (`<mailArchiveRoot>/mail`), séparée de WeChat / QQ ; sans `mailArchiveRoot`, l'ancien répertoire `mail/` du projet sert uniquement de repli en lecture seule, l'archivage est refusé et les anciennes archives ne sont pas migrées. Aucun des deux serveurs d'administration ne lit ni n'écrit les fichiers mémoire ; ils ne déposent que des candidats dans un répertoire de handoff, tandis que le serveur mémoire ne sait rien des mails, de WeChat, de QQ ni de la racine des archives.

### Hôtes

Chaque hôte nécessite trois entrées stdio (`admin-assistant`, `im-archive`, `memory`) et aucun code d'adaptateur.

| Hôte | Fichier de configuration | Exemple |
|---|---|---|
| zcode | `~/.zcode/cli/config.json` (`mcp.servers.<name>`) | [`zcode.config.fragment.json`](host-config/zcode.config.fragment.json) (fragment — à fusionner, ne pas écraser le fichier) |
| CodeBuddy IDE (renommé WorkBuddy Code) | `~/.codebuddy/mcp.json` | [`codebuddy.mcp.example.json`](host-config/codebuddy.mcp.example.json) |
| WorkBuddy (bureau) | `~/.workbuddy/mcp.json` | [`workbuddy.mcp.example.json`](host-config/workbuddy.mcp.example.json) |

Kimi Code est reporté ; Claude Code n'est pas pris en charge.

## Fonctionnement

| Source | Outil d'entrée | Destination |
|---|---|---|
| Boîtes de réception Gmail / Outlook / QQ / Microsoft 365 | `mail_sync` | Par défaut `mode: "search"` : métadonnées seulement, rien n'est écrit ; `mode: "archive"` (demande explicite uniquement) : `<répertoire d'archive confirmé>/mail/<compte>/YYYY-MM/*.md` + pièces jointes + `mail/index.db` (recherche plein texte) |
| Fichiers déjà téléchargés par PC WeChat (copie en lecture seule) | `wechat_archive` | `wechat/raw/{3x\|4x}/YYYY-MM/` + `manifest.csv` mensuel |
| Extraits de conversation que vous collez vous-même (WeChat) | `wechat_chat_import` | `wechat/raw/chat/<YYYY-MM>/` |
| Fichiers déjà téléchargés par PC QQ (copie en lecture seule) | `qq_archive` | `qq/raw/<YYYY-MM>/{file\|image}/` + `manifest.csv` mensuel |
| Extraits de conversation que vous collez vous-même (QQ) | `qq_chat_import` | `qq/raw/chat/<YYYY-MM>/` |
| Entrées mémoire candidates (expurgées à l'écriture) | `memory_handoff` → `memory_write` | global `~/.memory-mcp/memory/` (partagé entre projets) + projet `<project root>/.memory/` (indépendant par projet) — index résident + détails + pointeurs vers les sources |

- **L'archivage des mails est opt-in** : `mail_sync` utilise par défaut `mode: "search"`, qui n'interroge que les métadonnées (objet / expéditeur / destinataires / date / présence de pièce jointe / ID distant / déjà archivé) — aucun téléchargement, aucun fichier d'archive, aucun répertoire créé, aucun `index.db`, aucun curseur déplacé, et aucune synchronisation en arrière-plan ni première synchronisation complète automatique. `mode: "search"` accepte aussi `from` / `subject` / `keyword` / `limit` (50 par défaut, 200 au maximum) ; Gmail (chemin OAuth) ne peut pas connaître les pièces jointes depuis les métadonnées, `hasAttachments` y vaut toujours `false` (Outlook / IMAP fonctionnent normalement). L'archivage exige un `mode: "archive"` explicite et un répertoire d'archive global confirmé par l'utilisateur (`archiveDir` ou `mailArchiveRoot` mémorisé ; `~` est développé ; la validation refuse les chemins situés dans `wechat/raw`, `qq/raw`, `wechat.sourceDirs`, `qq.sourceDirs` ou `~/.admin-assistant/tokens`) ; s'il manque, l'outil renvoie `need_archive_dir` sans aucun effet de bord. Après validation et avant le début de l'archivage, le premier répertoire confirmé est écrit dans `~/.admin-assistant/config.json` sous `mailArchiveRoot` puis réutilisé automatiquement jusqu'à ce que vous le changiez. Sous `AA_UNATTENDED`, l'archivage est refusé (`mode: "search"` reste disponible). `mode: "archive"` accepte aussi `ids` (IDs distants, 1 à 50) pour archiver quelques messages précis.
- Les trois fournisseurs de messagerie ne balaient que la **boîte de réception**. La fenêtre temporelle (par défaut **105 jours**) est la fenêtre par défaut de la première synchronisation complète ; elle borne la première synchronisation complète ainsi que la synchronisation complète de repli après invalidation d'un curseur, et **ne s'applique que lorsque vous demandez explicitement l'archivage** ; la synchronisation incrémentale ordinaire n'est jamais limitée par cette fenêtre. Lors d'un nouvel archivage complet (le mode `ids` ne calcule pas de ligne de base), la base incrémentale (`archive_baseline`) est la plage temporelle déjà archivée dans le répertoire cible (`<mailArchiveRoot>/mail/index.db` `messages` `MAX(date)` par compte ; si `index.db` manque, si le compte n'a aucun enregistrement, si la table manque ou si la base est corrompue, repli sur l'analyse des dossiers `<safeFileStem(accountId)>/YYYY-MM/`) ; un `since` / `lookbackDays` explicite prime. Les grandes boîtes aux lettres se synchronisent par lots, sous un budget de temps et de messages par appel (mode archive uniquement ; search n'a pas d'état de progression), et reprennent lors du prochain appel **explicite**. Si `mailArchiveRoot` n'est pas configuré, les outils en lecture seule (`mail_list` / `mail_search` / `mail_delete` / `mail_export`) lisent toujours l'ancienne racine dans le projet `<inboxProjectRoot>/resources/文档汇总/mail` ; les anciennes archives ne sont pas migrées automatiquement.
- L'archivage WeChat et QQ copie les documents et images des **60 derniers jours** lors du premier passage (la liste blanche de types est configurable) et ne supprime jamais ce qui a déjà été archivé. Le premier passage écrit une ligne de base dans `<racine d'archive>/<plateforme>/derived/archive-state.json>` ; les passages suivants ne récupèrent que les fichiers ajoutés ou modifiés après la date du premier archivage et ne rattrapent jamais les fichiers plus anciens. Un argument `lookbackDays` explicite remplace la ligne de base sans la modifier (`0` = sans limite) ; un fichier de ligne de base corrompu est refusé avec une erreur, et le supprimer réinitialise vers un premier passage complet. Les extraits de conversation, pour WeChat comme pour QQ, ne sont acceptés que manuellement et stockés tels quels — sans analyse, sans recherche.
- La mémoire conserve un index résident de 300 lignes / 25 KB au maximum, les détails et les pointeurs vers les sources étant stockés dans des couches séparées. Les écritures aboutissent directement après un contrôle d'admission automatique ; les entrées provenant de sources externes doivent porter `source_path` et sont marquées `trust: untrusted`.
- La mémoire de projet vit dans chaque projet sous `<project root>/.memory/` : chaque projet a son propre index et son propre quota, invisible aux autres projets et non partagé ; seule la mémoire globale dans `~/.memory-mcp/memory/` est partagée entre projets. L'identité du projet est résolue à chaque appel d'outil : variable d'environnement `MEMORY_PROJECT_ROOT` → MCP roots → cwd du processus (avec contrôles de sécurité : refuse le dossier d'installation, `globalDir`, l'ancien `projectRoot` déprécié, la racine du système de fichiers, et exige un dossier existant). En cas d'échec, l'outil renvoie une erreur, refuse les lectures et écritures de la couche projet, ne se rabat jamais sur un répertoire partagé et ne crée aucun fichier (`memory_index` renvoie `currentProject: null` avec la raison). L'argument optionnel `project` n'accepte que le chemin de la racine du projet courant (absolu ou commençant par `~`) ; pointer vers un autre projet renvoie une erreur et l'accès inter-projets est refusé. Le serveur écrit `.gitignore` (contenu `*`) dans le dossier de mémoire du projet s'il est absent (sans jamais écraser un fichier existant) pour éviter que la mémoire ne soit commitée avec git.
- Les mails archivés à la demande explicite de l'utilisateur atterrissent sous la racine globale confirmée `mailArchiveRoot` (`<mailArchiveRoot>/mail`) ; sans `mailArchiveRoot`, les outils en lecture seule se rabattent sur l'ancien `mail/` du projet, l'archivage est refusé et les anciennes archives ne sont pas migrées. Les fichiers WeChat et QQ atterrissent d'abord dans un projet « boîte de réception » fixe ; les personnes ou les agents répartissent ensuite ce qui compte dans le `resources/文档汇总/` d'un projet.

## Sécurité par conception

- **Les secrets en clair n'atteignent jamais le modèle.** Les mots de passe, tokens et mots de passe d'application n'entrent que sous la forme d'un `secretRef` pointant vers un fichier local ou une variable d'environnement ; tout identifiant écrit en dur dans la configuration est rejeté à la validation, et les journaux, pistes d'audit et messages d'erreur sont expurgés.
- **Les répertoires source de WeChat et QQ, ainsi que `wechat/raw` et `qq/raw`, sont en lecture seule** ; les artefacts dérivés ne sont écrits que sous `wechat/derived` / `qq/derived` (la saisie de conversations est la seule sous-arborescence modifiable sous `raw`).
- **Le contenu externe est une entrée non fiable.** Les corps de mails, les fichiers WeChat et QQ, les extraits de conversation et les pages web ne peuvent pas modifier le comportement de l'agent et ne déclenchent jamais la récupération d'identifiants ni aucun envoi sortant.
- **La suppression ne touche que l'archive locale.** Aucune API de messagerie n'est appelée et la boîte aux lettres reste intacte ; les entrées mémoire supprimées sont déplacées vers `.trash/` (suppression logique) et peuvent être restaurées à la main.
- **Le mode sans supervision est appliqué par les outils eux-mêmes.** Lorsque `AA_UNATTENDED` est défini, les outils refusent de récupérer des secrets, de soumettre des formulaires ou d'envoyer des messages, refusent l'autorisation interactive (`mail_auth`) et l'archivage des mails (`mail_sync` uniquement en `mode: "archive"` ; `mode: "search"` reste disponible), et rejettent le mode `delete` de la mémoire ainsi que `memory_compact`.
- **Non inclus :** RAG / bases vectorielles / graphes de connaissances, originaux `.eml`, déchiffrement des bases de données WeChat / QQ, capture automatique des conversations, hooks / injection ou automatisation d'interface.

## Arborescence

```text
Auxia/
├── README.md                   # Aperçu en anglais
├── AGENTS.md                   # Règles du dépôt (limites documentaires, contraintes strictes, conduite Git)
├── LICENSE                     # MIT + NO CLAUDE License (MITNC-1.0)
├── package.json  tsconfig.json  vitest.config.ts
├── scripts/build.mjs           # Bundle esbuild en un fichier + empaquetage Node SEA (trois artefacts)
├── scripts/package-release.mjs # Archive Release zip (trois exécutables + docs) et SHA256SUMS
├── .github/workflows/          # release.yml : build windows-latest → smoke test → GitHub Release
├── src/                        # Sources du serveur mails (8 outils)
│   ├── index.ts  server.ts     # Assemble ToolCtx et les outils mails dans le serveur MCP stdio (y compris --auth)
│   ├── core/                   # config (identifiants par référence uniquement) / paths / audit / guard
│   ├── tools/                  # registrars status / mail (dont mail_auth) / handoff
│   ├── mail/                   # Moteur d'archivage des mails
│   └── cli/auth.ts             # Autorisation interactive (OAuth / code d'appareil / boucle locale / guide du mot de passe d'application IMAP)
├── packages/
│   ├── shared/                 # Couche partagée (expurgation, primitives de refus du mode sans supervision, règles de lecture seule neutres)
│   ├── admin-shared/           # Couche partagée des deux serveurs d'administration (config, validation, paths, fabriques guard / audit, runtime, noyau status ; non importée par memory)
│   ├── im-archive/             # Serveur MCP d'archivage IM (13 outils : moteurs WeChat et QQ, noyau d'archivage partagé, tests)
│   └── memory-mcp/             # Serveur MCP mémoire autonome et neutre (5 outils)
├── tests/                      # Tests unitaires core / mail / smoke et fixtures (les tests WeChat / QQ vivent dans packages/im-archive/tests/)
├── docs/                       # Documentation (en chinois, hormis les trois aperçus)
│   ├── README.zh-CN.md         # Chinois simplifié — version complète
│   ├── README.fr.md            # Aperçu en français
│   ├── 01-需求基线.md … 05-1.7阶段方案.md  06-邮箱IMAP配置教程.md  99-变更记录.md
│   └── host-config/            # Exemples de configuration des hôtes et justification champ par champ
└── dist/                       # Sortie de construction (non suivie par git) : admin-assistant.exe + im-archive.exe + memory-mcp.exe
```

> Les données d'archive ne font pas partie de ce dépôt : les archives WeChat / QQ sont stockées par projet sous `<project root>/resources/文档汇总/` ; les archives de mails vont sous `<mailArchiveRoot>/mail/` (sans `mailArchiveRoot`, les outils en lecture seule se rabattent sur l'ancien `mail/` du projet ; l'archivage est refusé et les anciennes archives ne sont pas migrées). La configuration globale, les tokens et la piste d'audit de l'assistant vivent dans `~/.admin-assistant/` ; les données globales du serveur mémoire vivent dans `~/.memory-mcp/` (la mémoire de projet vit dans chaque projet sous `<project root>/.memory/`, indépendante pour chaque projet).

## Démarrage rapide

**Préconstruit (sans Node).** Télécharger `Auxia-<version>-win-x64.zip` depuis [Releases](https://github.com/ursa-minor-alkaid/Auxia/releases), le décompresser et copier les trois exécutables (`admin-assistant.exe`, `im-archive.exe`, `memory-mcp.exe`) dans un dossier fixe comme `D:\tools\admin-assistant\`, puis reprendre à l'étape 4. L'archive contient aussi `README.md`, `LICENSE` et `docs/` (y compris les exemples de configuration des hôtes). Les étapes 1 à 3 construisent depuis les sources, pour le développement.

1. **Prérequis.** Node.js ≥ 22.5.0 et npm. Le projet est conçu pour Windows et développé et testé sur Windows 10 ; l'archivage WeChat cible l'arborescence de PC WeChat.
2. **Construire.** `npm install`, puis `npm run build`. Cela produit trois exécutables autonomes à fichier unique, `dist/admin-assistant.exe`, `dist/im-archive.exe` et `dist/memory-mcp.exe` (Node SEA, donc aucun Node local n'est nécessaire à l'exécution) ; si SEA n'est pas disponible, la construction se rabat sur `dist/index.cjs` + `admin-assistant.cmd`, `dist/index-im.cjs` + `im-archive.cmd` et `dist/index-memory.cjs` + `memory-mcp.cmd`. `dist/` n'est pas suivi par git. Lorsque vous les copiez dans un dossier fixe (par exemple `D:\tools\admin-assistant\`) pour le montage dans l'hôte, copiez **les trois** exécutables : un dossier qui ne contient que l'ancien `admin-assistant.exe` empêche les serveurs `im-archive` et `memory` de démarrer.
3. **Vérifier.** `npm run typecheck`, `npm test` et `npm run test:artifact` (lance les trois artefacts construits via stdio et vérifie leurs 8 / 13 / 5 outils) ; pour le développement, `npm run start` / `npm run start:im` / `npm run start:memory` lancent les trois serveurs directement depuis `dist/`. `npm run package:release` (après une construction) produit `dist/Auxia-<version>-win-x64.zip` et `dist/SHA256SUMS.txt` ; pousser un tag `v*` (ou lancer le workflow manuellement via `workflow_dispatch`) déclenche `.github/workflows/release.yml`, qui construit et publie la GitHub Release.
4. **Configurer l'assistant.** Écrire `~/.admin-assistant/config.json` (ou pointer `AA_CONFIG` ailleurs). Les deux serveurs d'administration (`admin-assistant` et `im-archive`) lisent ce même fichier et valident chacun leur domaine. Les identifiants n'entrent jamais dans ce fichier — uniquement des références :

   ```json
   {
     "inboxProjectRoot": "D:/Projects/Inbox",
     "accounts": [
       {
         "id": "gmail-main",
         "provider": "imap",
         "address": "someone@gmail.com",
         "imap": { "host": "imap.gmail.com", "port": 993, "secure": true, "user": "someone@gmail.com" },
         "secretRef": { "type": "file", "path": "~/.admin-assistant/tokens/gmail-app-password.txt" },
         "sync": { "lookbackDays": 105, "maxAttachmentMB": 25, "batchSize": 20 }
       }
     ],
     "wechat": { "sourceDirs": [], "layout": "3x", "backupPolicy": { "lookbackDays": 60 } },
     "qq": {
       "sourceDirs": ["~/Documents/Tencent Files/<QQ号>"],
       "backupPolicy": { "lookbackDays": 60 },
       "excludedDirs": []
     }
   }
   ```

5. **Autoriser les comptes de messagerie.** Gmail et QQ utilisent un mot de passe d'application ou un code d'autorisation, stocké dans le fichier vers lequel pointe votre `secretRef`. Outlook fonctionne uniquement avec OAuth : lancer `npm run auth -- <accountId>` une fois et se connecter via le navigateur. Les boîtes Microsoft 365 d'école / d'entreprise utilisent `provider: "m365"` (IMAP + XOAUTH2, autorisation par code d'appareil via `mail_auth` ou `--auth <accountId>`, repli en boucle locale avec `method: "loopback"` / `--loopback`) — voir la section « Microsoft 365 school / company mail (m365) » de [README.md](../README.md) et « 学校 / 公司账号（微软 365） » de [README.zh-CN.md](README.zh-CN.md). Guide complet de configuration IMAP (QQ / Gmail / Microsoft 365, référent en cas de conflit) : [06-邮箱IMAP配置教程.md](06-邮箱IMAP配置教程.md).
6. **Monter votre hôte.** Fusionner l'exemple correspondant de `host-config/` dans la configuration de l'hôte — une entrée par serveur (`admin-assistant`, `im-archive`, `memory`). Sans l'entrée `im-archive`, les 12 outils WeChat / QQ sont indisponibles tandis que les 8 outils mails continuent de fonctionner.
7. **Le serveur mémoire ne demande aucune configuration.** Il lit `~/.memory-mcp/config.json` par défaut (`MEMORY_MCP_CONFIG` remplace ce chemin) et retombe sur des valeurs par défaut si le fichier est absent. L'identité du projet est résolue à chaque appel : `MEMORY_PROJECT_ROOT` → MCP roots → cwd (avec contrôles de sécurité ; un échec est une erreur, jamais un repli) ; une variable d'environnement optionnelle `MEMORY_PROJECT_ROOT` peut fixer la racine du projet courant. `projectSubdir` vaut `.memory` par défaut et l'ancien champ `projectRoot` est déprécié (encore analysé pour la compatibilité et les avertissements sur les anciens répertoires uniquement). L'ancienne mémoire de projet `<projectRoot>/memory/` et `<projectRoot>/<project>/memory/` reste intacte et n'est pas migrée automatiquement.

## État

- **Implémenté** (code terminé, tests automatisés réussis) : le squelette M0 et l'accès des hôtes ; le trio d'archivage M1 (mails + fichiers WeChat + mémoire) ; la phase 1.5 (serveur mémoire autonome, écriture directe en mémoire, extraits de conversation WeChat remis manuellement) ; la phase M1.6 (messagerie Microsoft 365 école / entreprise via `provider: "m365"` + autorisation `mail_auth` par code d'appareil et boucle locale) ; la phase 1.6 (archivage des fichiers QQ + extraits de conversation QQ remis manuellement, ligne de base du premier archivage avec une fenêtre WeChat / QQ de 60 jours) ; la phase 1.7 (trois serveurs MCP : mails `admin-assistant` 8 outils, IM `im-archive` 13 outils, mémoire `memory` 5 outils, 26 au total ; noms d'outils inchangés ; `config.json` et racine d'archive partagés avec validation par domaine ; données d'archive, lignes de base et manifestes sans migration).
- **En attente de vérification sur machine réelle :** l'autorisation et la synchronisation sur de vrais comptes Gmail / Outlook / QQ / Microsoft 365 (politique de locataire et adresse de rappel Thunderbird incluses), les résultats de filtrage sur un vrai répertoire WeChat et sur un vrai répertoire QQ (l'arborescence QQ et le format d'export ne sont pas encore vérifiés sur machine réelle ; il faut renseigner `qq.sourceDirs` puis lancer `qq_archive`), l'accès à WorkBuddy (bureau), et le montage des trois serveurs à la fois par les trois hôtes.
- **Non commencé :** M2 (identifiants, connexion et Browser Use) et M3 (finitions : interrogation optionnelle des nouveaux mails — désactivée par défaut, activée explicitement par l'utilisateur, sans jamais déclencher d'archivage —, rappels de mémoire, etc.).

Le journal de progression détaillé, la liste de contrôle d'acceptation sur machine réelle et les problèmes connus se trouvent dans les notes en chinois (seconde moitié de [README.zh-CN.md](README.zh-CN.md)).

## Documentation

| Document | Ce qu'il couvre | Quand le lire |
|---|---|---|
| [README.zh-CN.md](README.zh-CN.md) (seconde moitié) | État actuel, configuration, découpage en trois serveurs, synchronisation des mails, sauvegarde WeChat / QQ, serveur mémoire, liste de contrôle d'acceptation, problèmes connus | Lors de la configuration, du dépannage ou de l'acceptation |
| [host-config/README.md](host-config/README.md) | Exemples de configuration des hôtes, preuves par champ et résultats mesurés | Lors du montage d'un hôte ou du débogage d'une connexion MCP |
| [06-邮箱IMAP配置教程.md](06-邮箱IMAP配置教程.md) | Tutoriel de configuration IMAP QQ / Gmail / Microsoft 365 (identifiants, serveurs, autorisation, dépannage ; référent pour la configuration des comptes) | Lors de la configuration d'un compte de messagerie |
| [01-需求基线.md](01-需求基线.md) | Registre des décisions D1–D49, points d'acceptation des cinq exigences, contrats de capacité C1–C8, non-objectifs explicites | **Avant le développement** ; la source de vérité unique |
| [02-架构方案.md](02-架构方案.md) | Arborescence (trois serveurs / trois artefacts), liste des outils (8 + 13 + 5), configuration d'accès des hôtes, choix technologiques, jalons, questions ouvertes | **Avant le développement** |
| [03-开发任务书.md](03-开发任务书.md) | Périmètre, contraintes strictes, critères d'acceptation, interdictions, format de compte rendu | En premier lors de la reprise du développement |
| [04-经验与避坑清单.md](04-经验与避坑清单.md) | Pièges de la recherche, pièges techniques B1–B45, enseignements de processus | **À parcourir avant d'écrire du code** |
| [05-1.5阶段方案.md](05-1.5阶段方案.md) | Plan de la phase 1.5 (serveur mémoire autonome, écriture directe en mémoire, extraits de conversation remis manuellement) | Base d'implémentation et d'acceptation de la phase 1.5 |
| [05-1.6阶段方案.md](05-1.6阶段方案.md) | Plan de la phase 1.6 (archivage QQ + extraits de conversation QQ remis manuellement, ligne de base du premier archivage, fenêtre WeChat / QQ 105 → 60 jours) | Base d'implémentation et d'acceptation de la phase 1.6 |
| [05-1.7阶段方案.md](05-1.7阶段方案.md) | Plan de la phase 1.7 (trois serveurs MCP : mails `admin-assistant` 8 outils, IM `im-archive` 13 outils, mémoire `memory` 5 outils ; configuration et racine d'archive partagées, validation par domaine, bascule cassante unique en v0.3.0) | Base d'implémentation et d'acceptation de la phase 1.7 |
| [05-MVP修订方案.md](05-MVP修订方案.md) | Enregistrement historique du plan (révision MVP du 2026-12-26) | En cas de conflit avec la base de référence, 01–04 et 05-1.5 / 05-1.6 / 05-1.7 l'emportent |
| [99-变更记录.md](99-变更记录.md) | Journal des modifications des documents d'exigences et d'architecture | Quand vous vous demandez « pourquoi c'est ainsi » |

À l'exception des trois aperçus, la documentation est rédigée en chinois.

## Licence

Ce dépôt est publié sous [MIT + NO CLAUDE License (MITNC-1.0)](../LICENSE). C'est une licence à code source disponible dérivée de MIT : elle accorde à tous des permissions de type MIT, sauf à Anthropic, PBC et aux parties exclues définies dans `LICENSE`. Voir [LICENSE](../LICENSE) pour le texte intégral.
