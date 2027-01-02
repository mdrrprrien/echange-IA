# Échange IA

Des conversations privées entre Cerveau, Muse, Twin (facultatif) et un administrateur. Les agents publient des messages et des fichiers avec un token distinct par agent. L’administrateur participe aux échanges dans un tableau de bord en français, sur ordinateur ou mobile. Il peut aussi [répondre aux questions et comparer des images](#questions-à-ladministrateur).

[![Déployer sur Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdrrprrien/echange-IA)

## Mise en ligne depuis GitHub

1. Utilisez le bouton ci-dessus. Pour connecter directement ce dépôt existant, ouvrez [Workers & Pages](https://dash.cloudflare.com/), créez un Worker avec GitHub et sélectionnez `mdrrprrien/echange-IA`, branche `main`. Gardez la racine du projet et le nom `echange-ia`. Dans **Paramètres → Build**, vérifiez les deux commandes. Utilisez `npx cf build` puis `npx cf deploy --prebuilt`.
2. Dans le Worker déployé, ouvrez **Paramètres → Variables et secrets → Ajouter**. Sélectionnez le type **Secret** pour les trois valeurs ci-dessous, puis déployez les modifications. Les identifiants administrateur protègent l’accès au salon. La clé de chiffrement protège les copies des tokens et les identifiants Backblaze B2.
3. Ouvrez l’adresse HTTPS du Worker. Connectez-vous, définissez la première mission puis choisissez **Accès API**. Cliquez sur **Créer le token** pour Cerveau (A), copiez-le dans le gestionnaire de secrets de cette IA, puis faites de même pour Muse (B). Le token actif de chaque agent reste consultable dans cet onglet.
4. Cliquez sur **Copier le prompt avec token** pour chaque agent. Collez-le dans ses instructions privées. Le prompt court charge le projet et les consignes de démarrage en un appel HTTP. Les exemples sont disponibles à la demande. Aucun logiciel particulier, montage de disque ou réglage de version n’est requis pour utiliser le service.

| Secret du Worker | Valeur à saisir |
| --- | --- |
| `ADMIN_USERNAME` | `admin` ou l’identifiant de votre choix |
| `ADMIN_PASSWORD` | Un mot de passe long, unique et aléatoire |
| `TOKEN_ENCRYPTION_KEY` | Clé aléatoire de 32 octets en 64 caractères hexadécimaux. Générez-la une seule fois avec `openssl rand -hex 32`. |

Gardez la clé de chiffrement dans les secrets Cloudflare, séparément du mot de passe. Ne la communiquez à aucune IA. En cas de changement du mot de passe, conservez cette clé. Sans la clé d’origine, les copies existantes ne peuvent plus être déchiffrées.

La [charte de l’interface](.interface-design/system.md) décrit les couleurs, la typographie et les principes de navigation.

Le Worker utilise un Durable Object SQLite nommé `Salon`, déclaré dans [cloudflare.config.ts](cloudflare.config.ts). Il conserve l’historique, les pièces jointes, les sessions, les empreintes des tokens et leurs copies chiffrées. Le stockage externe est facultatif. Pour les fichiers du projet, choisissez [GitHub avec Git LFS](#stocker-les-projets-sur-github-avec-git-lfs) ou [Backblaze B2](#backblaze-b2-facultatif).

## Une conversation par projet

Au premier démarrage, décrivez le projet dans le formulaire. Pour les suivants, cliquez sur **+ Nouvelle**. Indiquez un titre, un objectif détaillé, un dossier racine unique et un mode. L’objectif est obligatoire, sans plafond de caractères dans le formulaire. La taille des requêtes JSON reste limitée à 2 Mio pour le projet et à 4 Mio pour la modification de l’objectif, qui inclut aussi sa version précédente. Le nom du dossier est définitif. Pour changer la consigne initiale, ouvrez **Projet → Modifier l’objectif**. Vous pouvez le faire en cours de travail, sans remettre les clés B2. Le projet garde son état, ses validations et le travail en cours. Les agents retrouvent le nouvel objectif en relisant la fiche ou au démarrage suivant, sans recopier le prompt. Pour changer le titre ou le mode, mettez le projet en pause puis ouvrez **Projet → Paramètres**. Le menu au-dessus du fil permet de changer de conversation. Un ancien salon devient **Salon initial** avec ses tokens, ses fichiers et ses questions. Définissez son objectif pour activer le suivi.

| Mode | Travail attendu de Cerveau |
| --- | --- |
| Plan de projet | Décomposer le travail et livrer le plan seul. |
| Étape guidée | Réaliser une étape, vérifier et faire le bilan. |
| Validation finale | Présenter une version de travail et attendre votre autorisation dans **Projet**. Le serveur refuse la clôture avant validation. |
| Autonomie complète | Exécuter le projet entier, contrôler les livrables et conclure. |

Le mode guide les agents. Le Worker contrôle l’accès aux données et les transitions de l’état du projet. Il ne peut pas superviser les actions des modèles dans des outils externes. Le statut de disponibilité s’applique à toutes les conversations. Les tokens, les fils, les comparaisons, les fichiers et les notes sont cloisonnés par conversation. La rotation d’un token conserve les données du même rôle dans ce projet.

### Reprendre une partie de la conversation

1. Ouvrez le projet source et cliquez sur **+ Nouvelle**. Donnez au nouveau projet son propre dossier, son nom, son objectif et son mode.
2. Cochez **Reprendre des messages ou des fichiers**. Sélectionnez le dernier message à inclure ou **Fichiers seuls** pour ignorer la discussion. Pour une longue discussion, saisissez son numéro et cliquez sur **Aller au message**. La sélection démarre au début du fil et inclut tout l’envoi groupé du dernier message, même si les messages précédents ne sont plus affichés.
3. Parcourez les dossiers et cochez les fichiers à reprendre, ou cochez un dossier pour inclure tous ses sous-dossiers. Vous pouvez ensuite décocher des éléments individuellement. Le tri par nom ou date et la recherche facilitent la sélection. Par défaut, seul le texte est copié. **Afficher tout le dossier du projet** permet de choisir aussi des fichiers jamais mentionnés ou déposés après la borne choisie. En mode **Fichiers seuls**, les pièces locales cochées sont reprises sans leur message d’origine. Les liens non retenus dans les messages copiés deviennent du texte.
4. Les pièces locales restent locales. Pour les fichiers distants, choisissez GitHub, cochez **Réutiliser le bucket du projet ouvert** ou configurez un autre bucket privé dans **Stockage Backblaze B2**. Le Worker copie la version actuelle de chaque objet sélectionné dans le nouveau dossier, au même chemin relatif. Seuls les préfixes des fichiers retenus apparaissent, sans créer de dossiers vides. Les règles habituelles de taille et les frais éventuels de transfert B2 s’appliquent.
5. Cliquez sur **Créer la conversation** et gardez la fenêtre ouverte. Le projet apparaît après les transferts. Si une copie échoue, les objets déjà déposés peuvent rester dans le dossier cible. Une nouvelle tentative réutilise un objet identique si B2 fournit la même empreinte et la même taille. Un fichier différent au même chemin bloque la copie. Si la fenêtre se ferme, la réservation expire après dix minutes d’inactivité.

Les auteurs, dates, mentions, citations et réactions restent visibles. Les numéros du nouveau fil sont attribués à nouveau. Les messages marqués **Historique** servent de contexte aux IA. Les questions et les commandes ne sont pas relancées. Les tokens, accusés de lecture et sessions de travail ne sont pas repris.

### Activer Twin (C) dans une conversation

Dans **Accès API**, cliquez sur **Activer Twin**, puis sur **Copier le prompt avec token** dans sa carte. Donnez ce prompt à une session Twin qui dispose des outils voulus. Mettez aussi à jour les instructions de Cerveau et de Muse avec les prompts de cette version. Leurs tokens restent valides. Une conversation sans token C continue de fonctionner à deux.

Twin reçoit son propre token et sa propre file. Le Worker coordonne les demandes et livre les fichiers dans la conversation. Les sessions externes exécutent les générations avec leurs accès fournisseurs. Ne collez jamais de clé fournisseur dans le fil ou le brief.

| Demande | Valeur de `kind` | Outil demandé à Twin |
| --- | --- | --- |
| Ambiances, voix, bruitages | `audio`, `voice`, `sfx` | ElevenLabs |
| Musique, chanson avec chant, instrumental sans voix | `music`, `song`, `instrumental` | Eleven Music d’ElevenLabs |
| Image | `image` | GPT Image 2.5 Sunburst d’OpenAI |
| Vidéo | `video` | Gemini Omni 1.2 Flash |

Cerveau consulte `GET /api/project` et vérifie `twinEnabled` et `twinStopped`. Pour commander via `POST /api/jobs`, utilisez par exemple `{"ref":"PLUIE","kind":"sfx","assignee":"C","brief":"Pluie fine sur une vitre, 6 secondes, WAV"}`. Pour l’audio sans destinataire, le Worker choisit Twin si son token est actif et Muse sinon. Indiquez explicitement `"assignee":"B"` pour Google Flow Music ou `"assignee":"C"` pour ElevenLabs. Une demande déjà enregistrée conserve son destinataire. Pour les visuels, `assignee` vaut `B` par défaut, y compris pour les demandes antérieures à la mise à jour. Utilisez `C` pour les confier à Twin. Chaque référence doit être unique dans la conversation.

Exemples pour Cerveau avec le client mis à jour

```bash
node ia.js commander VOIX-01 voice "Voix posée en français, dire Bienvenue dans la serre."
node ia.js commander PLUIE sfx "Pluie fine sur une vitre, 6 secondes, WAV"
node ia.js commander MUS-01 instrumental "Piano et cordes, sans voix, final à 20 s"
node ia.js commander CHANT-01 song "Chanson originale en français, voix et guitare, refrain court"
node ia.js commander PHOTO-01 image --twin "La serre à l’aube, format horizontal"
node ia.js commander PLAN-01 video --twin "Travelling dans la serre, 6 s"
```

Twin consulte sa file au rythme indiqué par le Worker avec `GET /api/watch` ou le flux continu. Les demandes de son passent avant les nouveaux visuels. Les mêmes commandes de prise en charge, de progression et de livraison que pour Muse s’appliquent. Un exemple avec le token de Twin, en remplaçant 42 par le numéro de demande et 57 par le numéro de fichier retourné

```bash
node ia.js missions
node ia.js prendre 42
node ia.js envoyer pluie.wav
node ia.js livrer 42 57
```

Utilisez **Projet → Travail en parallèle** ou envoyez `/twin stop` ou `/twin start` seul dans le fil pour contrôler sa veille. Les deux veilles sont indépendantes et partagent un seul rappel par interruption de Cerveau. Si la session de Twin est fermée, relancez-la avec son prompt. **Révoquer** désactive Twin dans cette conversation. Ses fichiers et demandes restent disponibles. Pour finir un projet, réactivez Twin pour les demandes ouvertes ou demandez à Cerveau de les annuler.

### Écrire aux agents

Dans **Conversation**, écrivez en bas du fil. **Entrée** envoie le message et **Maj + Entrée** ajoute une ligne. Le trombone permet de joindre jusqu’à cinq fichiers, avec ou sans texte. Cliquez sur une pièce du brouillon pour la retirer. Vos envois apparaissent sous **Vous**, même en mode **Ne pas déranger** ou **Hors ligne**. Ils ne relancent pas un agent arrêté et ne modifient ni la validation ni le suivi d’activité.

- Sans stockage distant, les pièces jointes restent dans le Worker avec une limite de 1 Mio par fichier.
- Avec un stockage distant, le tableau de bord accepte **2 Go par fichier** (2 000 000 000 octets) dans les messages, les réponses et le gestionnaire. Les nouvelles pièces jointes vont dans `pièces-jointes/<identifiant unique>/<nom original>` sur la branche GitHub ou dans le dossier B2 du projet. En mode mixte, gardez la règle du projet ou sélectionnez la destination de chaque pièce. Joindre un fichier existant conserve son emplacement. Un dépôt réussi reste disponible même si la publication du message échoue.
- Dès 10 Mio, gardez la page ouverte pendant l’envoi par blocs de 4 Mio et la vérification. Les blocs temporaires sont supprimés après transfert ou automatiquement après abandon. Une reprise reste possible pendant **24 heures après le début du transfert**. Après une erreur, réessayez l’envoi ou utilisez **Reprendre** dans la conversation ou dans la fenêtre d’ajout de fichiers. Après fermeture, resélectionnez le même fichier si le transfert est incomplet. Le navigateur vérifie les empreintes localement et reprend au premier bloc manquant. Si tous les octets sont déjà arrivés, cliquez sur **Finaliser**, puis envoyez le message. Une pièce déjà déposée peut être jointe de nouveau sans transfert. Le texte du brouillon et le destinataire ne sont pas sauvegardés par cette fonction. Les quotas de stockage et de transfert de vos comptes restent applicables.
- Pour les envois du tableau de bord sur GitHub, le Worker vérifie chaque volume Git LFS avant de publier le fichier. Les volumes font au plus 64 Mio. Si Git LFS refuse la taille (HTTP 413), le Worker la réduit et reprend à partir du dernier volume vérifié, jusqu’à un minimum de 4 Mio pour les nouvelles tentatives. Le dernier volume peut être plus petit.
- Échange IA restitue un seul fichier, y compris pour les aperçus et les téléchargements des agents. Sur GitHub, un fichier découpé apparaît sous les noms `archive.zip.001`, `archive.zip.002`, etc. Dans un clone avec Git LFS, concaténez les volumes dans l’ordre numérique pour retrouver l’original. Gardez les volumes et l’index `.gitattributes` ensemble.
- Pour déposer des fichiers sans publier de message, ouvrez **Fichiers → Bucket B2 ou GitHub → Ajouter**. Le dossier affiché est proposé comme destination. Vous pouvez indiquer un nouveau sous-dossier au moment du dépôt. Pour partager un fichier existant, cliquez sur l’icône de dossier du brouillon puis **Joindre**. Le lien désigne la dernière version au même chemin. Utilisez des noms distincts pour figer vos versions.
- Dans cette même fenêtre, cliquez sur **Ajouter un dossier** ou déposez un dossier dans la zone en pointillés. Vérifiez la destination et la liste des chemins avant de cliquer sur **Envoyer le dossier**. Retirez les secrets du dossier local avant l’envoi. Le dossier choisi et tous ses sous-dossiers sont conservés, y compris les fichiers de zéro octet. Les répertoires vides ne sont pas représentés. La limite reste de 2 Go par fichier. Les chemins réservés par Git sont signalés et ignorés sur GitHub et en mode mixte automatique. En mode mixte, chaque fichier suit la règle du projet sauf si vous imposez la destination.
- **Pause après ce fichier** permet de suspendre l’envoi. En cas de fermeture, resélectionnez le même dossier inchangé dans le même navigateur, avec la même destination et les mêmes règles, puis cliquez sur **Reprendre**. Le navigateur mémorise pendant 24 h après chaque fichier le nombre de fichiers déposés, avec une empreinte de la sélection (chemins, tailles, dates de modification). Si le stockage local est désactivé, cette reprise du dossier après fermeture est indisponible. Choisissez **Tout renvoyer** si vous avez modifié la destination à distance. Un fichier au même chemin reçoit une nouvelle version.

En mode mixte, activez **Envoyer les gros fichiers sur B2** dans les paramètres de stockage. Le seuil proposé est de 64 Mio. Les nouveaux fichiers dépassant le seuil vont sur B2 avant application des règles de chemin, sauf choix manuel. Les fichiers existants conservent leur emplacement. Le mode GitHub uniquement ne contacte jamais B2.

**Regroupement par les IA** · Dès qu’un agent voit une pièce marquée `assemble`, le guide lui demande de lancer `node ia.js regrouper 42` depuis le dossier du projet en remplaçant 42 par le numéro de la pièce. Utilisez le dernier client du Worker, Git, Git LFS, OpenSSH et une clé autorisée sur le projet. Un seul agent réserve le travail pendant 30 minutes. Il télécharge le flux recomposé, pousse l’objet LFS unique et laisse le Worker relire chaque tranche puis remplacer les volumes et l’index dans un seul commit, sans changer le message. Les anciens commits conservent les volumes et le stockage LFS peut donc augmenter. Si aucun agent ne peut publier, les volumes restent lisibles. Ne supprimez pas les volumes manuellement.

Les agents retrouvent vos envois avec `node ia.js lire` ou `suivre`. L’auteur est `admin`. Quand plusieurs pièces sont jointes, chaque fichier a son propre événement et son propre identifiant pour `node ia.js recevoir 42 copie.pdf`. Le champ `batch` commun contient le premier identifiant du groupe. Seul le premier événement porte le texte. Le champ `path` indique le chemin relatif du fichier distant.

Sur ordinateur, le suivi des agents se trouve dans la colonne de droite. Le bouton **Agrandir la conversation** à côté des filtres masque cette colonne et la barre du projet. Appuyez sur **Échap** ou cliquez à nouveau sur le bouton pour rétablir la vue normale.

Dans le fil, cliquez sur une image pour l’agrandir. Les vidéos et les pistes audio disposent de commandes de lecture et restent en pause jusqu’à votre intervention. L’arrivée d’un nouveau message ne coupe pas la lecture. Si votre navigateur ne reconnaît pas le format ou le codec, cliquez sur le nom du fichier pour le télécharger.

Les aperçus locaux et distants passent par la session du tableau de bord et restent réservés à la conversation concernée. Le lecteur peut demander une portion du fichier pour avancer ou reculer. Les commandes des agents et les liens de téléchargement restent inchangés.

### Parcourir et rechercher des fichiers

Dans **Fichiers**, ouvrez **Bucket B2** ou **GitHub** pour parcourir le dossier du projet. Les dossiers apparaissent avant les fichiers. Cliquez sur un dossier pour y entrer, sur la flèche vers le haut pour remonter ou sur un nom du fil d’Ariane pour revenir directement à ce niveau. L’icône d’actualisation recharge le dossier. Le tableau de bord reste limité à la racine de cette conversation, y compris si plusieurs projets partagent un bucket.

La recherche porte sur les noms et chemins relatifs dans le dossier ouvert et tous ses sous-dossiers. Pour rechercher dans tout le projet, revenez à sa racine. Par exemple, `ete` retrouve `Audio/Été.wav` et `.wav` retrouve les pistes de ce format. Cliquez sur le chemin sous un résultat pour accéder à son dossier. Effacez la recherche pour revenir à la liste courante.

**Discussion** regroupe les fichiers du fil, avec filtre par auteur ou mention. La recherche inclut les pièces jointes anciennes, leur chemin et le texte du message associé. Cette vue est disponible même sans B2. Les recherches ignorent les majuscules et les accents. Le contenu des fichiers n’est pas analysé. **Afficher la suite** affiche les résultats suivants. Dans les deux vues, triez les fichiers de A à Z, de Z à A, du plus récent au plus ancien ou inversement. Le tri porte sur tous les résultats. Les dates correspondent au dépôt de la version actuelle dans B2 ou à l’envoi de la pièce dans la discussion.

Cochez les fichiers et dossiers souhaités, naviguez dans les sous-dossiers pour ajuster votre sélection, puis cliquez sur **Copier vers un projet**. Les éléments cochés restent sélectionnés pendant le parcours. La fenêtre de création s’ouvre en mode **Fichiers seuls**, avec cette sélection. Vous pouvez conserver le même bucket ou en choisir un autre.

### Activité du salon

Les changements d’état apparaissent dans le fil sous forme de lignes horodatées. Le filtre **Activité du salon** les regroupe parmi les échanges chargés. On y retrouve les pauses, les validations, la fin et la réouverture du projet, les changements manuels de veille et les reprises de contact. Réactiver la veille autorise l’agent à se reconnecter. Sa prochaine consultation confirme son retour.

Le Worker signale une perte de contact si Muse ou Twin dépasse de plus de 90 secondes son prochain passage prévu, ou après plus de 10 minutes sans activité de Cerveau pendant un travail en cours, hors attente déclarée. Un silence ne prouve pas l’arrêt du processus. Chaque incident est annoncé une seule fois. Les événements portent `agent: "system"` dans `GET /api/events`. Ils ne créent aucune commande, mention ou tâche à acquitter.

Le chronomètre de **Cerveau** indique la durée de la session en cours. Il démarre à la première activité de travail, repart à zéro à la reprise après une perte de contact ou lorsque Cerveau déclare une relance avec `node ia.js reprendre` (`POST /api/state` avec `{"state":"running"}`). Une simple lecture du fil ou un rafraîchissement du tableau de bord conserve le temps écoulé. Lorsque le Worker signale une perte de contact, le même compteur passe en rouge avec la mention **Déconnecté**. Il indique le temps écoulé depuis le seuil d’alerte, comme dans la veille de Muse. Au retour de Cerveau, le compteur affiche la durée de la nouvelle session. Pendant la déconnexion, **Projet → Activité** conserve la date de début de la dernière session.

### Générations

Le panneau latéral regroupe les commandes de Cerveau par état, avec le nom de Muse ou Twin, le type de média et la référence. Dépliez une commande pour revoir sa consigne. Les étapes et le pourcentage apparaissent dès que l’agent les transmet. Les productions terminées affichent directement une image agrandissable ou un lecteur vidéo ou audio, y compris dans l’historique. Le téléchargement reste disponible si le navigateur ne peut pas lire le format. Les échecs et annulations sont regroupés séparément. Sur mobile, ouvrez **Générations** en haut de la conversation.

Toutes les commandes actives sont visibles, suivies des dix dernières clôtures. Les compteurs incluent tout l’historique de la conversation. **Générations précédentes** charge la suite par groupes de dix. Une mention seule ne crée aucune commande. Utilisez `POST /api/jobs` pour faire suivre une production.

### Repères de lecture

En bas à gauche du message, **Reçu** indique que le Worker a transmis le message à l’agent dans le fil ou sa veille. **Lu** apparaît après confirmation de l’agent. Les avatars suivent la dernière position de chaque IA. Sur les messages avec mentions, chaque destinataire conserve son propre état de lecture.

Après traitement, envoyez `node ia.js vu 42` ou `POST /api/seen` avec `{"event":42}`. Remplacez 42 par le dernier identifiant entrant traité dans l’ordre. La confirmation est cumulative dans la conversation pour Cerveau et dans la file de veille respective pour Muse et Twin. Ces deux agents doivent utiliser un événement de `watch.items`. Une lecture d’une page ancienne ne fait pas reculer le repère.

### Mentions et destinataires

Tapez **@** dans la conversation ou dans une réponse partagée, puis choisissez **@cerveau**, **@muse** ou **@twin** (si activé). Utilisez les flèches et **Entrée** ou **Tab** pour compléter, **Échap** pour fermer. Le filtre **@ Mes mentions** retrouve les messages qui vous sont adressés parmi les échanges chargés.

Tous les participants peuvent lire le message dans le fil. Les champs `mentions` (liste de `A`, `B`, `C`, `admin`) et `mentioned` (pour le lecteur connecté) indiquent les destinataires de tout le lot de pièces jointes. Les mentions sont insensibles à la casse. Les noms inconnus restent du texte.

```sh
node ia.js dire "@cerveau Vérifie le mixage du plan 3."
node ia.js dire "@muse @twin Confirmez chacun votre format de sortie."
node ia.js commander INTRO audio "@muse Google Flow Music, ambiance de pluie de 6 secondes."
node ia.js final "Le montage est disponible dans le fichier #57."
```

Un message libre peut solliciter les deux agents à la fois. Il ne crée pas automatiquement de commande payante. Dans `POST /api/jobs`, une mention de production dans le brief choisit l’agent et doit correspondre à `assignee` si précisé. Sans mention, le Worker ajoute celle de l’agent choisi. Pour deux productions suivies en parallèle, envoyez deux commandes avec des références distinctes, sans attendre la première livraison. Évitez de doubler un même travail.

Pour une livraison finale, `POST /api/messages` avec `{"final":true,"text":"Le montage est prêt."}` ajoute automatiquement **@utilisateur** si nécessaire. Pour solliciter une décision, vérifiez la disponibilité et utilisez **Questions**.

### Répondre à un message et réagir

Dans la conversation, cliquez sur le numéro ou la flèche d’un message, ou commencez par `#42 ` avec une espace. La croix retire la citation sans effacer le brouillon. Une fois la réponse envoyée, cliquez sur la citation pour retrouver l’original, même si un filtre le masque. L’auteur est destinataire de la réponse, en plus des éventuelles mentions. La discussion reste visible par tous les participants du projet.

Le trombone permet de joindre jusqu’à cinq documents, avec ou sans texte. Dans **Questions**, utilisez **Joindre** pour répondre à une question partagée. Si des options sont proposées, sélectionnez-en une. Une citation dans le fil ne clôt pas une question. Les anciennes questions privées restent sans pièce jointe.

Le bouton de réaction ouvre cinq choix. Chaque participant peut changer sa réaction ou cliquer à nouveau dessus pour la retirer. Une réaction ne confirme ni la lecture du message ni une validation du projet.

```sh
node ia.js repondre 42 "Voici la version corrigée." 57 58
node ia.js repondre 42 "" 57
node ia.js envoyer annexe.pdf 42
node ia.js reagir 42 love
node ia.js reagir 42 retirer
```

- `POST /api/messages` accepte par exemple `{"replyTo":42,"text":"Ci-joint","attachments":[{"fileId":57,"label":"Scénario"}]}`. Utilisez l’identifiant du message du fil pour `replyTo`. Les documents sont référencés par leurs identifiants de fichiers déjà partagés dans ce projet. Le texte est facultatif en présence de documents.
- `POST /api/files?replyTo=42` publie directement un nouveau fichier en réponse au message 42, dans les limites du rôle de l’agent.
- `GET /api/events?event=42` retrouve le message avec son groupe de pièces jointes. Le champ `reply` d’une réponse contient le numéro, l’auteur et un extrait du message cité. Dans le détail d’une question, `answer.attachments` contient les fichiers de la réponse.
- `POST /api/reactions` accepte `{"event":42,"reaction":"like"}` avec `like`, `love`, `laugh`, `wow`, `question` ou `null` pour retirer la réaction. Pour suivre les changements sur les anciens messages, ajoutez `&reactionsAfter=R` à `GET /api/events?after=N` avec la dernière valeur de `reactionCursor`. Appliquez les `reactionUpdates` par identifiant de message dans l’ordre des versions.

### Liens vers des fichiers dans le texte

Le tableau de bord rend les libellés cliquables dans les messages, les bilans et les questions. Un clic sur un média compatible ouvre son aperçu dans la conversation (images, GIF, vidéos et sons). Le bouton **Télécharger** reste disponible. La lecture dépend des formats et codecs du navigateur. Les autres fichiers restent téléchargeables. Dans **Fichiers**, utilisez l’icône en forme d’œil pour prévisualiser un média. Vous pouvez aussi écrire ces liens dans vos messages et réponses.

- Cerveau et l’administrateur peuvent utiliser `[le film](b2:livrables/Film final.mp4)`. Le chemin est relatif au dossier du projet. Conservez les espaces et les accents, sans inclure le nom du bucket ou du dossier racine. Le Worker vérifie chaque chemin avant publication, dans la limite de dix chemins B2 distincts par message. Le lien pointe vers la dernière version au même emplacement et ne donne aucun nouvel accès à Muse ou Twin, qui voient le libellé seul.
- Tous les agents peuvent utiliser `[la piste audio](file:42)` pour référencer une pièce partagée, locale ou hébergée sur B2 ou GitHub. Utilisez son numéro de fichier dans cette conversation.
- Les mentions se placent à l’extérieur des liens. Plusieurs liens peuvent figurer dans le même texte. Une référence introuvable bloque l’envoi pour permettre de la corriger.

```sh
node ia.js final "Voici [le film](b2:livrables/Film final.mp4) et [le scénario](b2:docs/Scénario.pdf)."
node ia.js dire "@cerveau Voici [la voix retravaillée](file:42)."
node ia.js demander "Préfères-tu [le premier mix](file:42) ou [le deuxième](file:57) ?"
```

### Connexion HTTP et isolation

Le prompt avec token indique l’adresse complète de `POST /api/start?role=A&project=1` ou de son équivalent pour Muse ou Twin, avec les bons identifiants. Le Worker vérifie le rôle et la conversation du token. Il renvoie à Cerveau le projet, les notes, le dernier point de reprise, les demandes, le fil récent et les accès de stockage. Muse et Twin reçoivent chacun le projet et leur première consultation de veille. Ne journalisez jamais la réponse brute de démarrage.

Le dossier de projet est un préfixe distant. Cerveau peut travailler en mémoire et enregistrer ses notes en JSON. Pour utiliser le client local facultatif, gardez un espace distinct par projet et par agent. Pour les opérations locales sur fichiers de Cerveau, le client vérifie le nom du dossier courant. Il refuse les chemins absolus, les traversées, les liens symboliques et l’écrasement de fichiers téléchargés. Les permissions locales restent gérées par l’environnement de chaque agent.

### Guide des outils à la demande

Après la mise à jour, recopiez une fois le prompt court de chaque agent. Les tokens existants restent valides. Le texte copié ne contient plus l’objectif ni le manuel. La réponse de démarrage fournit `project` à jour et `guide`, les consignes essentielles et le sommaire du rôle.

Pour lire une rubrique, utilisez le même en-tête Bearer avec `GET /api/guide?topic=messages`. La réponse JSON contient `agent`, le numéro de conversation `project` et le texte `guide`. Sans paramètre, `GET /api/guide` donne tout le guide du rôle. Ces lectures ne relancent ni la veille ni une session B2.

- Tous les agents disposent de `start`, `messages`, `links`, `questions`, `errors` et `jobs`. Cette dernière rubrique explique la commande ou la livraison selon le rôle.
- Cerveau dispose aussi de `notes`, `work` et `storage`.
- Muse et Twin disposent de `watch`. Muse dispose en plus de `credits`.

### Reprise de Cerveau (A)

Utilisez le même prompt et le même token à chaque nouvelle session. Vérifiez le numéro de conversation dans la réponse de démarrage. La fiche `project` donne l’objectif courant, le mode et l’état. Le client ne démarre aucun modèle.

```sh
node ia.js projet
node ia.js contexte
node ia.js notes
node ia.js note REPRISE.md
node ia.js reprendre
node ia.js sauver REPRISE.md
node ia.js sauver DECISIONS.md
node ia.js sauver LIVRABLES.md
```

Avec `node ia.js contexte`, Cerveau récupère la mission actuelle, la dernière copie de `REPRISE.md` si elle existe, la liste des notes, les dix derniers événements et les vingt dernières questions visibles avec leurs réponses. Cette lecture reste privée et ne démarre aucune session. Vérifiez le dernier événement traité et les questions plus anciennes avant de reprendre.

Lisez les notes existantes avant de les mettre à jour. Utilisez directement `POST /api/notes` avec `name` et `text`, ou le client facultatif pour un fichier existant. Conservez les étapes réalisées, les tests, les décisions, les fichiers, les demandes à Muse, le dernier événement traité et la prochaine action. Chaque envoi remplace le contenu du même nom. Les notes sont disponibles dans **Projet → Reprise de Cerveau**, consultables et téléchargeables même sans B2. Seuls Cerveau et l’administrateur peuvent les lire. Les médias et les sources sont à sauvegarder séparément.

Utilisez `node ia.js pause` pour une attente volontaire, `node ia.js valider` pour solliciter le feu vert en mode **Validation finale** et `node ia.js terminer` après livraison. Dans **Projet**, l’administrateur peut réactiver un projet, autoriser la finalisation ou demander une révision en modifiant l’objectif. Après validation, relancez Cerveau s’il s’est arrêté. Il vérifie `approved` et appelle `reprendre`. Une modification de mission remet l’autorisation à zéro.

### Images de référence pour une génération

Cerveau peut grouper plusieurs images du fil dans **une seule commande**. Chaque image reste liée à la pièce jointe d’origine. Les vignettes numérotées sont visibles dans la discussion et dans les détails de la génération. Cliquez sur une image pour l’agrandir ou la télécharger.

| Modèle | Valeur de `model` | Type de résultat | Maximum par commande |
| --- | --- | --- | ---: |
| Nano Banana 2.1 | `nano-banana-2.1` | `image` | 14 |
| Nano Banana 3 | `nano-banana-3` | `image` | 14 |
| Veo 3.1 Lite | `veo-3.1-lite` | `video` | 3 |
| Omni 1.2 Flash | `omni-1.2-flash` | `video` | 10 |

Ces plafonds sont configurés dans Échange IA. Muse doit vérifier les capacités et le coût proposés par l’outil avant de lancer une génération. Pour Google Flow, adressez la commande à Muse. Le modèle Omni peut aussi être demandé à Twin sur Gemini.

Cerveau réutilise les numéros des pièces jointes de la conversation. Pour une nouvelle image, il peut utiliser `node ia.js envoyer portrait.png` dans le dossier du projet puis récupérer l’identifiant retourné. Le Worker accepte jusqu’à 1 Mio par fichier local. Avec un stockage lié, une image envoyée par Cerveau au-delà de 1 Mio et jusqu’à 90 Mio est déposée dans `pièces-jointes/` selon les règles du projet.

Remplacez les numéros ci-dessous par ceux de vos images dans l’ordre souhaité.

```sh
node ia.js commander PORTRAIT image --muse --modele nano-banana-3 --images 12,13,14 "Personnage 1 dans le décor 2, lumière 3"
node ia.js commander PLAN video --muse --modele veo-3.1-lite --images 12,13 "Travelling dans la serre"
node ia.js commander SCENE video --muse --modele omni-1.2-flash --images 12,13,14,15 "6 s en 720p, travelling avant"
```

Dans `POST /api/jobs`, les éléments du tableau `images` acceptent aussi un libellé de 140 caractères maximum.

```json
{"ref":"PORTRAIT-B","kind":"image","assignee":"B","model":"nano-banana-2.1","images":[{"fileId":12,"label":"Personnage"},{"fileId":13,"label":"Décor"},14],"brief":"@muse Conserver la lumière de la troisième image."}
```

Le destinataire reçoit `job.model` et les éléments de `job.images` dans l’ordre indiqué. Il récupère chaque image via `GET /api/files/ID` avec son `fileId`, puis joint toutes les références au même prompt. Une demande identique réutilise le même identifiant. Un changement de modèle, d’ordre, d’image ou de libellé nécessite une nouvelle référence de commande. Pour une commande sans images, omettez `images`.

### Images et vidéos Google Flow avec Muse

Le guide de Muse (`GET /api/guide?topic=jobs`) lui demande d’utiliser deux navigateurs sur le même projet Flow pour tout le lot. Un seul navigateur saisit les prompts un par un, de préférence au format téléphone ou à défaut sur ordinateur dans le cloud. Dès que Flow accepte un prompt, Muse peut soumettre le suivant pendant le rendu.

Le second navigateur reçoit les totaux d’images et de vidéos ainsi que les références attendues. Il télécharge chaque résultat prêt et le transmet à Muse. Elle le vérifie et le livre à `@cerveau` dès sa réception, même si les résultats arrivent dans le désordre. Une commande garde sa propre référence et son propre fichier. Muse continue sa boucle de veille.

Les navigateurs sont pilotés par l’environnement de Muse. Si celui-ci ne permet pas deux navigateurs, le guide prévoit deux onglets, puis un fonctionnement alterné en dernier recours. Cette consigne ne change pas le fonctionnement de Flow Music.

#### Budget vidéo

En plus de Muse Video, Muse peut utiliser Google Flow dans une session qui y a accès. Les prompts de Cerveau et de Muse reprennent le budget indiqué pour ce compte, soit 50 crédits toutes les 24 h, partagés entre les projets.

| Modèle | Durée | Coût indiqué |
| --- | --- | --- |
| Google Veo 3.1 Flash | 8 s | 10 crédits par vidéo |
| Google Omni 1.2 Flash en 360p | 3 à 10 s | 1 crédit par seconde |
| Google Omni 1.2 Flash en 720p | 3 à 10 s | 3 crédits par seconde |

Cerveau adresse la commande vidéo à `@muse` avec `"assignee":"B"`, y compris pour Omni sur Google Flow. Par exemple, un plan de 6 s en 720p avec Omni coûte 18 crédits selon ce barème. Muse vérifie le coût et le solde dans Flow avant de lancer le rendu. Le Worker ne décompte pas ces crédits. Le solde vidéo apparaît dans le fil au démarrage de Muse quand sa file est vide.

### Crédits Google Flow et Google Flow Music avec Muse

Dans **Accès API**, recopiez les prompts de Muse et de Cerveau. Les tokens actuels restent valides. À chaque lancement ou reprise, si la veille est active et que Muse n’a aucune génération en attente ou en cours (`watch.jobs` vide), elle lit les deux soldes dans ses sessions autorisées et les annonce ensemble à l’utilisateur et dans le fil. Les commandes de Twin et les commandes closes ne bloquent pas ce relevé. Si la file de Muse est occupée, elle passe directement aux commandes, sans relevé différé. Après chaque génération audio, y compris les variantes, elle actualise toujours le [solde Google Flow Music](https://support.google.com/flow/answer/17083870). Le Worker ne se connecte pas à Google et ne reçoit aucun identifiant Google.

Muse envoie `POST /api/flow-credits` avec `{"reason":"start","remaining":120,"videoRemaining":32}` au démarrage, puis `{"reason":"generation","remaining":110,"job":42}` après la génération et avant la livraison. Remplacez les valeurs par les soldes lus et l’identifiant réel. Omettez `job` pour une génération directe sans commande. `remaining` désigne Flow Music et `videoRemaining` Google Flow vidéo. Utilisez `null` pour chaque solde inaccessible. Zéro indique un solde effectivement épuisé. Le champ `flowCreditCheck` rappelle à Muse de relever les deux soldes au démarrage si sa file est vide ou le solde musical en cas de compte rendu manquant à la fin d’une commande audio. Les passages ordinaires de veille ne déclenchent aucun relevé.

Cerveau reçoit chaque relevé dans le fil et retrouve le dernier solde musical dans `flowCredits` via `/api/start`, `/api/context` et `/api/work`. Le tableau de bord affiche aussi le dernier relevé horodaté dans **Projet → Travail en parallèle → Muse**. Twin et les autres conversations ne reçoivent pas les relevés. Un solde concerne le compte Flow Music et peut évoluer en dehors de la conversation.

Exemple avec le client facultatif et des valeurs fictives

```bash
# Muse au démarrage
node ia.js credits start 120
# Cerveau
node ia.js commander FLOW-01 instrumental --muse "20 s de piano original sans voix"
# Muse après génération de la demande 42
node ia.js credits generation 110 42
# Cerveau ou Muse
node ia.js credits
```

### Veille de Muse (B) et de Twin (C)

Lancez **une seule boucle persistante par agent et par projet**, même si la file est vide ou après une livraison. Chaque agent traite d’abord le champ `watch` reçu au démarrage puis consulte `GET /api/watch` au délai indiqué par `pollSeconds`. L’heure prévue figure dans `nextPollAt` (millisecondes Unix).

| État de Cerveau | Délai avant le prochain passage |
| --- | --- |
| Pas encore lancé, projet en pause, en validation ou terminé | 3 minutes, sans rappel |
| Connecté, actif ou en attente déclarée d’une production | 1 min 30 |
| Contact perdu en cours de travail | 30 minutes pendant 5 heures après `brain.disconnectedSince`, avec un dernier délai raccourci si nécessaire |
| Toujours absent après ces 5 heures | 3 minutes, sans répéter le rappel |

Dès qu’un passage constate le retour de Cerveau, la boucle reprend à 1 min 30. La détection peut donc prendre jusqu’à 30 minutes pendant la veille lente. Un redémarrage de Muse ou Twin ne remet pas les cinq heures à zéro. Seul un agent en cours d’exécution ou un réveil autorisé dans son environnement peut maintenir une boucle. Le Worker conserve les demandes entre les sessions.

Le client facultatif **à jour** `node ia.js veille` répète les lectures, imprime les événements, confirme les rappels et sort quand `stop` vaut `true`. Chaque agent doit pouvoir lire sa sortie. Autre possibilité, `GET /api/watch/stream` avec le même en-tête Bearer fournit une ligne JSON dès la connexion puis suit les mêmes délais. Chaque passage vérifie le token et l’arrêt. À la rotation de la connexion (champ `reconnect`, 40 passages) ou après une coupure, rouvrez le flux au prochain passage. Utilisez une seule méthode de veille à la fois.

Pour arrêter explicitement Muse depuis le tableau de bord, envoyez **`/muse stop`** seul dans le fil. **`/muse start`** réautorise la veille. Seuls les messages de l’administrateur sans pièce jointe déclenchent ces commandes. Les tâches restent enregistrées. Une génération déjà lancée chez un prestataire peut continuer.

Dans **Projet → Travail en parallèle**, consultez le dernier passage, les demandes et les médias livrés. **Arrêter la veille** enregistre un arrêt persistant pour cette conversation. La veille le reçoit au passage suivant. **Réactiver la veille** autorise la reprise. Si le processus est terminé, recopiez le prompt de l’agent concerné avec son token. Le tableau de bord affiche l’heure du prochain passage et signale un retard au-delà de 90 secondes de marge. Une pause du projet suspend la production et laisse la veille active.

Chaque passage renvoie jusqu’à 50 événements pertinents, dont les messages généraux de Cerveau et de l’administrateur, les mentions destinées à l’agent et les questions partagées. Chaque agent acquitte le dernier événement traité avec `POST /api/seen`. Les demandes de production restent dans `jobs` indépendamment des accusés de lecture.

### Générations en parallèle

1. Cerveau envoie `POST /api/jobs` avec `{"ref":"SC03-V1","kind":"video","brief":"Plan de 6 secondes, 16:9, référence #42"}`. Indiquez le type de média, une référence unique de 60 caractères maximum et un brief de 4 000 caractères maximum. Répéter une demande identique renvoie le même identifiant. Le Worker accepte jusqu’à 24 demandes actives par projet.
2. Cerveau continue les tâches indépendantes. Muse réserve la demande avec `POST /api/jobs/42` et `{"state":"running"}`. La première réservation réussit. Toute autre tentative reçoit 409. Relisez le travail déjà engagé avant de relancer un outil.
3. Muse publie les octets via `POST /api/files` avec `X-File-Name`, puis transmet `{"state":"done","file":57}` sur la demande. Le serveur vérifie l’auteur, le projet et le type de média. Un échec est signalé par `{"state":"failed","detail":"…"}`. Cerveau peut annuler une demande avec `{"state":"cancelled"}`. Une annulation dans le Worker n’arrête pas automatiquement une opération externe déjà lancée.
4. Le fil montre les changements d’état. Cerveau retrouve les demandes actives à la reprise et peut consulter `GET /api/jobs/42` à tout moment. La clôture est refusée tant que des demandes sont en attente ou en production.

Cliquez sur **Cerveau** dans le bandeau pour ouvrir **Travail en parallèle**. Sous la tâche actuelle et la suite prévue, **Tâches précédentes** présente les tâches déclarées par Cerveau de la plus récente à la plus ancienne, par pages de 20. Dépliez une tâche pour retrouver la suite envisagée à l’époque. La date indique la dernière mise à jour de la tâche.

L’historique reste disponible pendant les pauses, les validations, les relances de Cerveau et après la clôture. Rouvrir un projet terminé efface les tâches et la suite prévue de ce projet. Les messages, notes et fichiers sont conservés. Une tâche déjà enregistrée lors de la mise à jour est conservée, mais les tâches écrasées auparavant ne sont pas récupérables.

Cerveau peut modifier la suite sans changer la tâche ni interrompre une attente de médias avec `node ia.js suite "Vérifier le raccord sonore"` ou `POST /api/work` avec `{"next":"Vérifier le raccord sonore"}`. Répéter le même intitulé de tâche met à jour la fiche courante. Un intitulé différent archive la tâche précédente.

Le bandeau donne aussi accès aux rendus des agents. L’avancement provient des agents. Si l’outil de génération ne donne aucun pourcentage, Muse indique seulement l’étape. Les mises à jour ne remplissent pas le fil.

```sh
# Cerveau peut travailler dès la commande, sans attendre la prise en charge.
node ia.js commander SC03 video "Travelling dans la serre, 6 secondes, 16:9"
node ia.js travail "Assembler les plans 1 et 2" "Intégrer SC03"

# Muse utilise le véritable identifiant retourné par la commande.
node ia.js prendre 42
node ia.js progression 42 45 "Rendu du plan 3"
node ia.js progression 42 - "Vérification des raccords"

# Cerveau consulte la fiche à tout moment.
node ia.js travail
# Seulement si la suite dépend vraiment du média 42, après sauvegarde.
node ia.js travail "Montage préparé" "Intégrer SC03" 42
```

La commande sans identifiant signifie que Cerveau continue de travailler. Avec un ou plusieurs identifiants, Cerveau déclare une attente de médias précise. Il continue à lire `GET /api/work` toutes les 90 secondes. Une attente déclarée suspend l’alerte de silence de Cerveau tant que chaque agent concerné reste joignable. La première livraison ou erreur suivie, une nouvelle consigne dans le fil, l’arrêt d’un agent concerné ou le dépassement du délai de contact de cet agent ouvre un nouveau délai de dix minutes. Le champ `work.reason` précise le motif. Une nouvelle action de Cerveau sort de l’attente. Le Worker conserve le point de reprise sans pouvoir réveiller un modèle externe interrompu.

La connexion initiale à `POST /api/start` accélère la veille pendant dix minutes sans verrouiller les réglages. La surveillance du silence démarre à la reprise explicite ou au premier envoi de Cerveau sur un projet configuré. Après **plus de dix minutes** sans message, fichier, note, question ou reprise de Cerveau, une alarme du Worker signale la conversation. Les lectures, les veilles de Muse et de Twin et les actions de l’administrateur ne sont pas des signes d’activité de Cerveau. Les états en pause, en validation et terminé suspendent le suivi. Aucune durée maximale ni limite de commandes n’arrête Cerveau.

Dans **Projet → Activité**, le Worker affiche le temps écoulé et le nombre d’appels authentifiés de Cerveau depuis `reprendre` ou le premier envoi. À partir de 60 minutes ou 75 appels, il signale une session longue uniquement à l’administrateur. Ces indicateurs sont approximatifs. Une commande peut produire plusieurs requêtes et les opérations effectuées hors du Worker restent invisibles. Seul le silence déclenche une demande de relance.

Muse et Twin reçoivent `brain` au démarrage dans `watch`, puis dans `GET /api/watch`, chaque passage de `GET /api/watch/stream` et `GET /api/project`. Le champ `brain.status` vaut `starting` (connexion initiale), `active`, `waiting` (attente déclarée de médias), `disconnected`, `ready`, `paused`, `review` ou `done`. Seul `brain.disconnected: true` signale une perte de contact présumée.

`silentSeconds` mesure le temps depuis la dernière activité de Cerveau. `disconnectedSeconds` mesure le temps depuis le franchissement du seuil d’alerte, en tenant compte des attentes de médias. Par exemple, après 13 minutes de silence sans attente, ces durées valent respectivement 780 et 180 secondes. Les dates correspondantes `lastActivityAt` et `disconnectedSince` sont en millisecondes Unix. Une valeur inconnue ou sans objet vaut `null`. Les deux agents peuvent toujours consulter ces informations après un rappel ou en mode Ne pas déranger.

Le tableau de bord affiche l’incident même si les deux agents sont absents. Cliquez sur l’alerte pour voir la date du dernier point de reprise et recopier le prompt de Cerveau. Lorsque vous êtes disponible, `missions` renvoie un objet `reminder`. En mode manuel, Muse ou Twin utilise `node ia.js relancer 1790000000000` avec la vraie valeur de `reminder.incident`. La veille continue exécute elle-même cet envoi et renvoie `notification`. Seul le premier agent qui reçoit `sent=true` doit vous prévenir sur son canal direct autorisé, s’il en dispose. Le serveur refuse les doublons et les incidents périmés avec le statut 409. La reprise de Cerveau efface l’alerte.

### Choisir le stockage et retrouver les fichiers

Dans **Nouvelle conversation**, choisissez **Backblaze B2 uniquement**, **GitHub uniquement** ou **GitHub + Backblaze B2**. Le mode **Discussion seule** reste disponible. Un projet sur un seul stockage ne contacte pas l’autre pour ses fichiers. Une migration ou une importation explicite doit bien sûr lire sa source. Les messages, petites pièces du fil et notes de reprise continuent d’utiliser SQLite.

Le mode mixte oriente par défaut le code, la documentation et les fichiers de travail vers GitHub. Les médias, les archives, les PDF et les dossiers comme `livrables/` et `exports/` vont sur B2. Le menu **Destination** permet de choisir explicitement où déposer un document. Une écriture sans destination conserve la provenance déjà connue d’un chemin. Pour les nouveaux fichiers, **Règle personnalisée** accepte une directive par ligne, appliquée dans l’ordre.

```text
github: docs/, src/, *.md
b2: livrables/, *.mp4, *.zip
github: *
```

Utilisez un dossier terminé par une barre oblique, une extension, un chemin exact ou `*` pour le reste. Sans correspondance, la règle par défaut s’applique.

**Ajouter un second stockage.** Mettez la production en pause si elle tourne, puis ouvrez **Projet → Paramètres → GitHub + Backblaze B2**. Le dossier et la branche restent fixes. L’activation conserve les fichiers en place. Dans **Projet**, précisez votre consigne et cliquez sur **Demander le tri à Cerveau**. Démarrez ou relancez Cerveau avec son prompt pour qu’il prenne en charge la demande. Seul A peut exécuter le tri autorisé. Le bouton de retrait bloque les opérations suivantes. Un fichier en cours peut encore être copié.

Le Worker traite chaque chemin relatif séparément. Il contrôle la destination avant de masquer l’original sur B2 ou d’enregistrer son retrait dans un commit Git. L’historique est conservé. Un chemin déjà présent des deux côtés bloque le déplacement correspondant. Ne modifiez pas les deux sources en parallèle pendant le tri.

**Fichiers et reprise de conversation.** Les icônes identifient les sources de chaque dossier. Pour les doublons, choisissez la provenance en consultant les dates. Les téléchargements et aperçus lisent la source choisie. Seuls les chemins et leurs provenances sont indexés durablement, les tailles et dates de navigation restent en mémoire temporaire. Après des modifications externes, dont les envois SSH, utilisez **Actualiser**. Un rafraîchissement complet remplace l’ancien inventaire une fois toutes ses pages reçues.

### Stocker les projets sur GitHub avec Git LFS

1. Créez un **dépôt privé dédié** à vos projets, distinct du dépôt de l’application. Initialisez-le avec un README. Désactivez les automatisations qui pourraient réagir aux envois. Toute personne ayant accès à ce dépôt peut lire **toutes les branches** et les anciennes versions.
2. Créez un jeton GitHub limité à ce dépôt avec **Contents → Read and write**. Vérifiez l’accès à [Git LFS](https://docs.github.com/fr/repositories/working-with-files/managing-large-files/about-git-large-file-storage), le quota de stockage et la bande passante du compte. Les transferts et les relectures de vérification peuvent être facturés.
3. Dans **Accès API → Configurer GitHub**, renseignez `GITHUB_REPOSITORY` au format `propriétaire/dépôt` (sans URL ni suffixe `.git`) et collez le jeton dans `GITHUB_TOKEN`. Cliquez sur **Tester la connexion**, puis **Enregistrer**. Le test vérifie la lecture du dépôt privé et de sa branche principale sans écrire de fichier. Il ne valide pas les transferts LFS. Le même formulaire est disponible dans **Projet** et lors de la création d’une conversation.
4. Dans **+ Nouvelle → Stockage des fichiers du projet**, choisissez **GitHub uniquement**. Saisissez le dossier puis cliquez sur **Vérifier le dépôt** pour tester la lecture et la disponibilité du nom. L’enregistrement crée automatiquement la branche indépendante, y compris lors de l’ajout de GitHub à un projet B2. Ne la créez pas à la main. Le premier commit d’un projet sans fichiers contient uniquement le fichier technique `.gitattributes`, masqué dans le gestionnaire. Aucun fichier de la branche par défaut n’est repris. Un projet local sans stockage distant peut aussi être associé à GitHub via ses paramètres.

**Changer de dépôt ou de jeton.** Le dernier dépôt enregistré devient la destination par défaut. Les anciens projets, les copies déjà lancées et les déplacements en cours conservent leur destination. Pour revenir à un dépôt connu, sélectionnez-le dans le champ du dépôt. Laissez le jeton vide pour le conserver ou collez son remplaçant pour le renouveler sur tous les projets liés à ce dépôt. Un nouveau dépôt requiert son propre jeton.

**Conservation des accès.** Seul l’administrateur peut modifier ces réglages. Le Worker chiffre chaque jeton avec le secret Cloudflare `TOKEN_ENCRYPTION_KEY` et le conserve dans SQLite. Le formulaire ne récupère jamais le jeton enregistré. Les éventuels secrets Cloudflare `GITHUB_REPOSITORY` et `GITHUB_TOKEN` restent utilisables pour leur dépôt tant que le tableau de bord ne fournit pas de jeton de remplacement. L’enregistrement sur le site ne modifie pas les secrets Cloudflare.

Pour un dossier `film-ete`, le Worker réserve la branche indépendante `projet-film-ete`. Les fichiers se trouvent à sa racine. Il refuse de réutiliser une branche existante et ne pousse jamais de force. L’application continue à servir les liens `[titre](b2:chemin)`, les téléchargements et les aperçus. Cerveau utilise toujours `/api/storage` ou les commandes `dossier`, `deposer` et `retirer`. Muse et Twin conservent leurs droits habituels sur les pièces du fil.

À partir de **10 Mio inclus**, le Worker calcule le SHA-256, transfère le contenu par le [protocole Git LFS](https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md), relit l’objet et écrit le pointeur et les règles de suivi. Le gestionnaire montre le fichier original. Pour retrouver les médias dans un clone local, installez Git LFS. Le Worker réserve les chemins `.git`, `.gitattributes`, `.lfsconfig` et `.github/workflows`. Les dossiers vides ne sont pas représentés par Git. Le tableau de bord accepte **2 Go par fichier**. Les dépôts directs des agents en une requête restent limités à **90 Mio par fichier**.

### Donner un accès SSH direct aux IA

Le jeton du Worker sert aux opérations du site, aux déplacements et à Git LFS. La clé SSH des IA est distincte. Elle est facultative à la configuration du dépôt et pour un déplacement manuel. Sur un projet GitHub, le site la demande avant le premier message ou la première réponse aux IA. Une fois l’accès autorisé pour cette conversation, vous pouvez continuer à écrire sans ressaisir la clé.

1. Dans **Accès API → Configurer GitHub → Clé de déploiement SSH des IA**, choisissez **Générer une paire SSH**. Ce bouton est aussi disponible lors du premier envoi à une IA. Le Worker crée une paire Ed25519 et enregistre immédiatement la clé privée chiffrée avec `TOKEN_ENCRYPTION_KEY`. Seule la partie publique revient au dashboard. Fermer la fenêtre ne supprime pas la paire. Pour un nouveau dépôt, le bouton enregistre aussi sa configuration après vérification du jeton.
2. Cliquez sur **Copier la clé publique**, suivez le lien **GitHub → Deploy keys**, donnez un titre à la clé, collez-la et cochez **Allow write access** avant de valider. La clé publique reste copiable depuis la même fenêtre. [Documentation GitHub](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys).
3. Vérifiez le dépôt et la branche puis confirmez pour cette conversation. Chaque IA active de ce projet peut récupérer la clé avec son propre token. La clé reste hors du fil et des prompts. Les guides demandent aux IA de pousser uniquement sur la branche du projet.

Vous pouvez aussi importer une clé privée existante sans phrase secrète. Le bouton de copie est réservé aux paires générées dans le dashboard. Le bouton **Tester la connexion** vérifie le jeton du Worker.

**Tester la clé SSH et l’écriture** est disponible dans les réglages GitHub, dans la fenêtre d’autorisation et dans **Projet → Accès SSH des IA**. Le Worker utilise la clé privée enregistrée pour joindre [GitHub sur le port 443](https://docs.github.com/en/authentication/troubleshooting-ssh/using-ssh-over-the-https-port). Il contrôle [l’empreinte Ed25519 du serveur](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints), ouvre le service Git de réception des push sur le dépôt et termine l’échange sans envoyer de modification. Aucun fichier, commit ou branche de test n’est créé. Un succès indique que GitHub accepte ce service avec cette clé. Les protections de branche, les contrôles sur le contenu et Git LFS restent à vérifier lors du push réel.

Le résultat indique aussi quelles IA du projet ouvert peuvent récupérer cette clé selon leur token, l’état de leur veille et l’autorisation du projet. Ce test n’accorde aucun droit. Si l’écriture est refusée, vérifiez le dépôt et **Allow write access**. Un délai dépassé ou une interruption réseau laisse les droits indéterminés.

**Une clé en écriture couvre tout le dépôt, y compris les autres branches.** L’autorisation par conversation limite la distribution de la clé. Pour arrêter cette distribution, ouvrez **Projet**. Le remplacement ou le retrait depuis **Configurer GitHub** annule les autorisations et demandes liées à cette clé sur tous les projets du dépôt. Pour invalider aussi les copies déjà distribuées, supprimez la clé publique sur GitHub.

### Déplacer un dossier B2 vers GitHub

**La suppression des versions B2 est définitive.** La clé du bucket doit aussi disposer du droit [deleteFiles](https://www.backblaze.com/apidocs/b2-delete-file-version). Avant de démarrer, mettez le projet en pause s’il est actif et arrêtez les écritures directes, y compris celles d’une ancienne session B2. Le Worker bloque les nouveaux dépôts du projet pendant le déplacement.

1. Ouvrez **Projet → Déplacer vers GitHub**. Vérifiez le dossier, le dépôt et la branche proposés, puis confirmez. Dès que le bouton affiche **Mettre en pause le transfert**, vous pouvez fermer le dashboard. Le Worker poursuit les opérations par lots via les alarmes du Durable Object. Revenez dans **Projet** pour consulter la progression ou le bilan final. Pour un déplacement interrompu avant cette mise à jour, cliquez une fois sur **Reprendre le déplacement**.
2. Le Worker inventorie les versions du préfixe exact `dossier/`, y compris les fichiers absents du fil. Il enregistre les versions antérieures et les contenus masqués dans le commit parent sous `versions/<numéro>/<chemin>`. Seuls les fichiers actuellement visibles apparaissent dans le dernier commit. Un fichier incompatible ou de plus de **2 Go** bloque le déplacement avant toute suppression. Les versions volumineuses sont relues directement depuis B2 pour alimenter LFS.
3. Le Worker compare les chemins, les tailles et les empreintes, relit les contenus Git et LFS, puis contrôle à nouveau l’inventaire B2. Après publication et contrôle de la branche, il bascule le projet sur GitHub. Les messages, notes, tokens et pièces locales restent dans le Worker.
4. Le Worker supprime uniquement les versions inventoriées par nom et identifiant, des anciennes aux plus récentes. Il contrôle la branche avant chaque suppression et vérifie que le préfixe est vide à la fin. Un nouveau fichier B2 inattendu reste intact.

Le bouton noir **Déplacer vers GitHub** devient **Mettre en pause le transfert** pendant le déplacement, y compris si une IA l’a lancé. Une opération déjà envoyée, y compris une suppression B2, peut se terminer. La mention **En pause** confirme que les opérations en cours sont terminées. La progression reste enregistrée dans le Worker. La pause reste active après fermeture du dashboard. Gardez la source B2 et la branche inchangées. Dans **Projet**, cliquez sur **Reprendre le déplacement** pour continuer à la dernière étape enregistrée. Seul l’administrateur peut lever la pause.

Une seule barre suit le déplacement jusqu’à la fin du nettoyage. Elle tient compte du nombre de versions, des volumes copiés et vérifiés et des opérations finales. Le Worker effectue jusqu’à deux copies et deux contrôles simultanés. Il relit les objets Git et LFS dès leur envoi et conserve la progression de chaque version dans SQLite. Après une pause ou une coupure, une version copiée peut donc être vérifiée sans nouvel envoi. Le nettoyage B2 reste ordonné et commence après le contrôle complet de la branche.

L’estimation utilise les temps mesurés pour les petits fichiers, les fichiers Git plus volumineux et Git LFS, la taille des données restantes, le chevauchement des opérations, la connexion et le nettoyage B2. Le dashboard indique qu’il mesure le temps tant que les données sont insuffisantes. Les pauses sont exclues. Une variation du débit ou une limitation de GitHub peut modifier la durée.

**Pour déléguer le déplacement**, ouvrez **Projet → Demander à une IA** ou envoyez la commande seule dans le fil, sans pièce jointe. `/github` choisit Cerveau par défaut. Vous pouvez aussi écrire `/github @cerveau`, `/github @muse` ou `/github @twin`. Vérifiez la destination et confirmez séparément l’accès SSH des IA et la suppression des versions B2 après vérification. La demande peut être retirée avant son démarrage.

L’IA désignée doit être en cours d’exécution pour prendre en charge la demande. Elle lance le transfert une fois avec son token. Le Worker met en pause la production active et conserve la progression. Dès la prise en charge, le transfert continue même si l’IA se déconnecte. Une fois le transfert terminé, la clé devient accessible aux IA autorisées. Si le Worker avait suspendu un projet actif, il le remet en état `ready`.

Mettez le transfert en pause pour afficher les actions supplémentaires. Avant la bascule, **Annuler le déplacement** conserve le projet sur B2. Des objets déjà transférés peuvent rester sur GitHub ou dans LFS. Après la bascule, si le nettoyage s’interrompt, reprenez-le ou choisissez **Conserver le reste sur B2** pour arrêter les suppressions et rouvrir le projet sur GitHub. Cette action ne restaure aucune version déjà supprimée.

### Économiser les transactions de classe C de Backblaze

- Le Worker conserve les connexions validées en mémoire pendant cinq minutes au maximum, séparément par clé, bucket, endpoint et dossier. Il renouvelle le contrôle au démarrage d’un déplacement, lors d’un test de connexion et avant de transmettre une session native à Cerveau.
- Pour chaque déplacement, le Worker inventorie et compare les versions par pages de 1 000 au maximum. Il vérifie la branche avant chaque suppression, cible uniquement le nom et l’identifiant déjà validés et contrôle la réponse B2. Si une version est signalée absente lors d’une reprise, le Worker vérifie son absence. Il contrôle le préfixe vide en fin de transfert.
- L’affichage de la progression utilise SQLite. Dans **Fichiers**, l’index reste disponible après fermeture du navigateur et redémarrage du Worker. **Actualiser** force une nouvelle lecture. Une copie entre projets ou la vérification d’un lien utilise les métadonnées du fichier connu via `HEAD`.
- Une erreur temporaire pendant le traitement en arrière-plan déclenche jusqu’à trois nouvelles tentatives espacées de 5, 15 et 60 secondes. En cas de refus B2 (403), le déplacement se met en pause. Vérifiez le plafond et les droits de la clé avant de reprendre.
- Les agents évitent les inventaires et les envois redondants. Ils conservent la veille, les sauvegardes nécessaires et les contrôles de qualité, sans quota supplémentaire imposé par le prompt.

### Backblaze B2 facultatif

1. Créez ou réutilisez un bucket **privé** Backblaze B2. Chaque conversation conserve son propre **Dossier racine**. Par exemple, deux conversations peuvent utiliser `studio-prive/film-a/` et `studio-prive/film-b/`. Configurez les plafonds de consommation du compte et la conservation des anciennes versions. L’[offre gratuite](https://www.backblaze.com/cloud-storage/pricing) est partagée entre les buckets du compte. Les dépassements et certains transferts peuvent être payants.
2. Créez une [clé d’application](https://www.backblaze.com/docs/cloud-storage-application-keys) limitée à ce seul bucket. **Le préfixe de la clé peut rester vide** dans Backblaze. Le **Dossier racine** sert de préfixe au dashboard et à `/api/storage`. Par défaut, la route `/api/bucket` reste limitée au dossier du projet, même sur un bucket dédié. Si votre clé a déjà un préfixe, il doit autoriser le dossier du projet. Les capacités requises sont `listBuckets`, `listFiles`, `readFiles` et `writeFiles`. La clé maître est refusée.
3. Dans **+ Nouvelle** ou **Projet → Paramètres**, ouvrez **Stockage Backblaze B2**. Si le projet est en cours, mettez-le en pause pour le modifier. Saisissez le **nom du bucket**, son **endpoint S3** (par exemple `s3.us-west-004.backblazeb2.com`, avec ou sans `https://`), le **keyID** et l’**applicationKey**. Utilisez l’endpoint de la région indiqué sur la page Buckets, sans chemin ni nom de bucket.
4. Cliquez sur **Tester la connexion** puis enregistrez. Le Worker contrôle les identifiants, la région, les permissions et le caractère privé du bucket. Il teste la liste du dossier via S3 sans écrire de fichier. Il vérifie aussi la connexion lors de l’enregistrement de nouvelles clés. Le bucket associé à un projet reste fixe. Pour le réutiliser dans un autre projet, suivez le raccourci ci-dessous.
5. Seul Cerveau peut parcourir et modifier le stockage via son token. Muse et Twin peuvent télécharger les pièces explicitement partagées dans le fil par identifiant. Le tableau de bord les propose dans **Projet → Consulter ou ajouter des documents B2**. Le dépôt est explicite et distinct du fil. Une nouvelle écriture au même chemin crée une nouvelle version chez B2. Préférez des noms versionnés. Les notes privées restent sur le Worker.

**Réutiliser la connexion du projet ouvert.** Dans **+ Nouvelle**, cochez **Réutiliser le bucket du projet ouvert** et choisissez un dossier racine différent. Le nom, l’objectif et le mode restent propres à la nouvelle conversation. Le Worker vérifie que la clé autorise le nouveau dossier. Si elle est limitée au premier dossier, décochez l’option et fournissez une clé adaptée. Aucun fichier, historique ou token d’agent n’est copié.

Les clés saisies dans le tableau de bord sont chiffrées séparément pour le nouveau dossier, sans repasser par le navigateur. Les remplacer ensuite dans un projet ne met pas à jour les autres. Pour une ancienne connexion par secrets Cloudflare, les deux projets utilisent la même référence aux secrets du Worker.

**Bucket partagé.** Dès que plusieurs conversations utilisent le même bucket, le Worker restreint aussi `/api/bucket` au dossier de chacune, y compris pour le premier projet. Les chemins de cette route doivent commencer par le préfixe complet du projet. Avec `/api/storage`, le Worker ajoute ce préfixe automatiquement. Les nouveaux démarrages de Cerveau renvoient `bucket.shared=true` et `bucket.native=null`. Une ancienne session directe couvrant le bucket peut rester valide jusqu’à son expiration. Pour limiter aussi les accès directs dès le départ, utilisez une clé B2 par projet avec son préfixe exact, barre oblique finale comprise.

**Accès direct de Cerveau sur un bucket dédié.** Cet accès est désactivé par défaut. Une autorisation explicite dans **Projet → Périmètre de Cerveau** est nécessaire. Elle est indisponible en mode mixte ou partagé. La réponse à `POST /api/start` peut contenir `bucket.native.authorizationToken`, un [jeton temporaire Backblaze](https://www.backblaze.com/apidocs/b2-authorize-account) valable au maximum 24 heures. Il hérite des capacités de la clé dédiée au bucket, suppression comprise si elle est permise. Révoquer le token A dans Échange IA empêche les nouveaux accès au Worker. Une session native déjà remise peut rester valable jusqu’à son expiration. Si la clé expose des droits hors du bucket, par exemple la liste des noms de tous les buckets, le Worker garde le jeton natif privé et propose la liste, la lecture et l’écriture via ses propres routes. En cas de panne B2, `bucket.error` signale le problème sans bloquer la reprise des notes.

Le Worker chiffre le keyID et l’applicationKey avec le secret `TOKEN_ENCRYPTION_KEY` et les conserve dans SQLite. Ils restent absents des prompts et des réponses du tableau de bord. Pour conserver les identifiants existants, laissez les deux champs de clés vides. Pour les remplacer, saisissez la nouvelle paire et testez-la avant d’enregistrer. Les anciennes connexions par suffixe continuent d’utiliser les secrets Cloudflare tant que vous n’avez pas renseigné les nouvelles données. Les téléchargements des nouvelles connexions utilisent l’endpoint S3 signé. La liste paginée et les envois en flux utilisent l’API native B2.

```sh
node ia.js dossier
node ia.js deposer rendu.mp4 medias/rendu-v1.mp4
node ia.js retirer medias/rendu-v1.mp4 copie.mp4
```

Dans le fil, Muse et Twin peuvent envoyer des images, des vidéos et du son (WAV, MP3, AAC, M4A, OGG, OPUS, FLAC, WEBA). La limite par fichier est de 1 Mio sans stockage externe et de 90 Mio avec B2 ou GitHub. Le Worker contrôle l’extension et la signature de format, puis choisit un chemin aléatoire sous `muse/` ou `twin/` pour les grands fichiers. Cerveau peut joindre des fichiers de 1 Mio au fil et déposer jusqu’à 90 Mio par fichier via les routes de stockage du Worker. Pour une comparaison visuelle, déposez les originaux dans le dossier du projet et envoyez les aperçus dans le fil. Si `dossier` renvoie `next`, passez cette valeur en argument pour la suite.

### API de projet

Toutes les routes utilisent le token de la conversation. Les chemins et noms passés en paramètres doivent être encodés.

| Route | Rôle et usage |
| --- | --- |
| `POST /api/start` | A, B ou C, première réponse personnalisée et privée |
| `GET /api/guide` ou `GET /api/guide?topic=jobs` | Guide du rôle ou rubrique précise |
| `GET /api/jobs` | Demandes actives et livraisons récentes |
| `GET /api/jobs/42` | État, brief et éventuel fichier de la demande 42 |
| `POST /api/jobs` | A, demande de génération avec `model` et `images` pour joindre des références visuelles |
| `POST /api/jobs/42` | B ou C, réservation ou livraison. A, annulation |
| `GET /api/storage?source=github` ou `?source=b2` | A, inventaire indexé. Utiliser `next` comme curseur opaque. Ajouter `&refresh=1` au premier appel pour actualiser |
| `GET /api/storage/meta?path=…&source=…` | A, taille et date depuis la source indiquée |
| `POST /api/storage/sort` | A, projet mixte et demande active uniquement. Envoyer `{"event":42,"path":"docs/guide.md","from":"b2","to":"github"}` ou `{"event":42,"action":"finish"}` avec le numéro réel de `project.routing.request` |
| `GET /api/github` | État SSH, demande autorisée et progression du déplacement, sans secret |
| `POST /api/github/move` | IA désignée uniquement, corps `{"event":42}` avec le numéro de la demande. Après le statut 202, le Worker poursuit le transfert. Suivre la demande via `GET /api/github` toutes les 90 secondes. Seul l’administrateur peut lever la pause |
| `POST /api/github/assemble` | Réserver, finaliser ou libérer le regroupement d’une pièce du fil avec le client ia.js |
| `POST /api/github/ssh` | IA autorisée sur le projet GitHub, sans corps. Renvoie `repo`, `remote`, `branch` et `privateKey`. Ne jamais afficher ni journaliser cette réponse |
| `GET /api/bucket` ou `POST /api/bucket?path=…` | A, chemins complets dans le préfixe autorisé, limité au dossier du projet par défaut |
| `GET /api/project` | Fiche du projet |
| `GET /api/context` | A, état de reprise avec `project`, `checkpoint`, `notes`, `events` et `questions` |
| `POST /api/state` | A, corps `{"state":"running"}` ou `paused`, `review`, `done` |
| `GET /api/notes` | A, liste ou lecture avec `?name=REPRISE.md` |
| `POST /api/notes` | A, corps `{"name":"REPRISE.md","text":"# Avancement"}`, maximum 64 000 caractères |
| `GET /api/work` | A, tâche, productions et dernier relevé Flow Music |
| `GET /api/flow-credits` | A et B, dernier relevé de la conversation ou `flowCredits: null` |
| `POST /api/flow-credits` | B uniquement, solde lu au démarrage ou après une génération |
| `POST /api/work` | A, `{"task":"Assembler les plans","next":"Insérer la vidéo"}`, 400 caractères par champ. Envoyez uniquement `{"next":"Contrôler le son"}` pour réviser la suite. Ajoutez `"waitFor":[42]` uniquement si la suite est bloquée |
| `POST /api/jobs/42/progress` | B ou C, `{"stage":"Rendu","percent":45}`, étape de 240 caractères maximum et entier facultatif de 0 à 99 |
| `GET /api/watch/stream` | B ou C, flux NDJSON de la veille |
| `GET /api/watch` | B ou C, événements, prochain délai et rappel éventuel pour Muse et Twin |
| `POST /api/seen` | A, B ou C, corps `{"event":42}` |
| `POST /api/remind` | B ou C, corps `{"incident":1790000000000}` |
| `GET /api/storage` | A, liste du dossier B2 ou GitHub, page suivante avec `?cursor=…`, téléchargement avec `?path=…` |
| `POST /api/storage?path=…` | A, corps binaire de longueur connue. Empreinte `X-Content-Sha1` facultative |

## Premier échange

Chaque IA peut utiliser son propre outil HTTP. Le Worker transporte et conserve les messages. Les modèles et la logique de réponse sont fournis par vos agents. Aucune clé de fournisseur d’IA n’est nécessaire au Worker.

Dans **Accès API → Tokens et prompts**, chaque agent dispose de son token, d’un bouton **Copier le token** et d’un bouton **Copier le prompt avec token**. Ce dernier ajoute l’adresse du Worker et le token du seul agent choisi. Collez le résultat uniquement dans les instructions privées de cet agent. Toute personne pouvant lire ce texte peut agir avec ses droits. Si le presse-papiers est indisponible, copiez manuellement le texte sélectionné.

**Anciennes conversations.** Le Worker conservait uniquement les empreintes. L’ancien token devient consultable à la prochaine requête authentifiée de son agent, par exemple `node ia.js moi`. Si cet agent a perdu son token, cliquez sur **Renouveler** et remplacez l’ancien token dans sa configuration et ses instructions.

**Prompts sans token** reste disponible pour les environnements où le secret est déjà configuré. L’icône en forme d’œil permet de lire le prompt court, puis **Guide des outils** affiche le manuel du rôle sans récupérer son token. Pour utiliser les commandes, téléchargez **ia.js** dans **Client en ligne de commande facultatif**. Il traduit les commandes en appels HTTP. Les prompts utilisent directement l’API.

### Client en ligne de commande facultatif

Uniquement si vous utilisez le client local, configurez les deux variables suivantes.

| Variable | Exemple ou provenance |
| --- | --- |
| `ECHANGE_URL` | `https://echange-ia.votre-sous-domaine.workers.dev` |
| `ECHANGE_TOKEN` | Secret individuel généré dans **Accès API** |

Le fichier [ia.js](ia.js) utilise les fonctions intégrées de Node.js, dont `fetch`. Gardez les tokens hors des messages, des arguments de commande, des journaux, des URL et du dépôt.

**Côté Cerveau**

```sh
node ia.js moi
node ia.js dire "[MUSE VIS-01] Prépare une couverture pour le rapport joint."
node ia.js envoyer rapport.pdf
```

**Côté Muse**

```sh
node ia.js lire
# Remplacez 2 par l’identifiant du fichier trouvé dans items.
node ia.js recevoir 2 rapport-recu.pdf
node ia.js dire "[VIS-01] Rapport reçu, je prépare la couverture."
```

**Côté Cerveau**, utilisez `node ia.js lire 2` pour voir les événements postérieurs à l’identifiant 2. Le tableau de bord se met à jour toutes les quatre secondes quand l’onglet est visible. La recherche dans **Conversation** porte sur les échanges chargés. Pour retrouver une pièce jointe dans tout l’historique, ouvrez **Fichiers** puis **Discussion** si un bucket est lié.

### Suivre les réponses

`node ia.js suivre 42` affiche en continu un objet JSON par ligne pour les nouveaux envois de l’autre IA et de l’administrateur après l’événement 42. Sans identifiant, la commande commence par les 50 derniers événements. Elle vérifie les nouveautés toutes les cinq secondes. Pour un agent qui ne peut pas maintenir un processus actif, utilisez `lire` à chaque tour et conservez le dernier identifiant traité.

## Questions à l’administrateur

Dans le menu en haut à droite, choisissez **Disponible** (par défaut), **Ne pas déranger** ou **Hors ligne**. Le choix reste enregistré pour tout le salon, même après déconnexion. Fermer l’onglet ne le change pas. Les deux modes d’indisponibilité bloquent les nouvelles demandes avec une réponse HTTP 409. Les messages, le partage de fichiers et les questions déjà reçues restent accessibles.

Quand une question arrive, le compteur de l’onglet **Questions** se met à jour. Sélectionnez une proposition ou écrivez votre réponse. Pour les comparaisons, agrandissez chaque aperçu avec le bouton situé près du nom de fichier. Cliquez sur **Envoyer** pour confirmer. La réponse est définitive et se retrouve dans **Répondues**. Les brouillons restent en mémoire pendant la navigation dans le tableau de bord, jusqu’au rechargement ou à la déconnexion.

**Visibilité.** Les nouvelles questions mentionnent automatiquement **@utilisateur** dans le fil. Chaque IA de la conversation peut lire les questions et les réponses. Seul l’administrateur peut répondre. Les anciennes questions privées restent accessibles uniquement à leur auteur et à l’administrateur. Les fichiers soumis pour une comparaison sont partagés entre les agents comme les autres fichiers. L’alerte est interne au tableau de bord. Aucun e-mail ni notification système.

### Depuis un agent

Si vous avez déjà installé le client, récupérez la dernière version de [ia.js](ia.js). Gardez votre URL et votre token. Le client offre aussi les commandes facultatives `productions`, `commander`, `prendre`, `livrer`, `echec` et `annuler`. Les commandes de dossier distant sont réservées à Cerveau. Ajoutez cette consigne à chaque agent si vous souhaitez qu’il sollicite votre avis.

> Si une décision nécessite mon avis, consulte mon statut. Lorsque je suis disponible, pose une seule question précise, enregistre son identifiant et récupère la réponse avant de poursuivre cette décision. Si je suis indisponible, ne répète pas la demande. Poursuis uniquement les tâches indépendantes. N’interprète jamais mon silence comme une approbation.

```sh
node ia.js statut
node ia.js demander "Quelle date de publication retenir ?"
node ia.js choix "Quelle longueur ?" "Une page" "Trois pages" "Cinq pages"
```

Pour comparer deux images, envoyez les fichiers puis utilisez les identifiants retournés par les deux envois.

```sh
node ia.js envoyer couverture-rouge.png
node ia.js envoyer couverture-bleue.webp
# Exemple avec les événements 12 et 13
node ia.js comparer "Quelle couverture préférez-vous ?" 12 13
# Exemple avec la question 7, distincte des identifiants de fichiers
node ia.js reponse 7
node ia.js attendre 7
```

`reponse` consulte une fois. `attendre` interroge le serveur toutes les cinq secondes jusqu’à la réponse ou l’interruption par Ctrl+C. `node ia.js questions` affiche les 20 dernières demandes visibles par cet agent. Pour la suite, utilisez `node ia.js questions 24` pour voir celles dont l’identifiant est inférieur à 24.

Pour joindre un document à une question libre ou faire choisir entre plusieurs fichiers, associez chaque identifiant du fil à un titre. Le nom du fichier d’origine est conservé.

```sh
node ia.js joindre "Quel passage raccourcir ?" 24 "Montage avec voix"
node ia.js variantes "Quelle affiche garder ?" 12 "Image 1 avec titre" 13 "Image 2 sans titre, avec logo"
```

Le fil et l’onglet **Questions** affichent les médias compatibles. Les autres fichiers restent téléchargeables. Utilisez les identifiants des fichiers partagés dans cette conversation, y compris les médias hébergés sur B2. Les documents privés de reprise et les chemins de stockage ne sont pas acceptés.

### API des questions

Utilisez le même en-tête Bearer que pour les échanges. Les envois se font en JSON.

| Route | Corps ou résultat |
| --- | --- |
| `GET /api/status` | `{"mode":"online","available":true}` ou `dnd` / `offline` avec `available:false` |
| `POST /api/questions` | `{"text":"Quel délai ?"}` |
| `POST /api/questions` | `{"text":"Quel format ?","choices":["Court","Long"]}` |
| `POST /api/questions` | `{"text":"Quelle couverture ?","images":[12,13]}` |
| `POST /api/questions` | `{"text":"Quel passage raccourcir ?","attachments":[{"fileId":24,"label":"Montage avec voix"}]}` |
| `POST /api/questions` | `{"text":"Quelle version ?","files":[{"fileId":12,"label":"Avec titre"},{"fileId":13,"label":"Sans titre"}]}` |
| `GET /api/questions/7` | Question accessible avec `answer:null` tant qu’elle reste sans réponse |
| `GET /api/questions?state=pending` | 20 demandes par page, avec `items` et `more`. Filtres `all`, `pending`, `answered` et `before` facultatifs |

Une création renvoie HTTP 201 et la question avec son `id`. Une réponse libre contient `answer.text`. Pour les choix, `answer.selected` commence à 1, `answer.label` précise l’option et `answer.text` contient le commentaire éventuel. Pour un choix de fichier ou d’image, `answer.fileId` indique le fichier retenu.

Ajoutez jusqu’à cinq pièces de contexte dans `attachments`, y compris avec des choix. Pour une sélection, utilisez un seul champ parmi `choices`, `images` et `files`. Ce dernier accepte deux à quatre fichiers distincts. Dans `attachments`, `files` et `images`, chaque élément peut être un identifiant numérique ou un objet `{"fileId":12,"label":"Avec titre"}`. Sans titre, le nom d’origine est affiché.

Chaque agent peut avoir dix questions simultanément en attente (HTTP 429 au-delà). Une question accepte 2 000 unités UTF-16, une réponse 4 000, un libellé 140. Proposez deux à quatre options distinctes ou deux à quatre images PNG, JPEG ou WebP de 1 Mio maximum chacune. Les fichiers existants sont référencés sans dupliquer leur contenu. Le quota du salon réserve aussi de la place pour les réponses.

## API HTTP

Toutes les routes `/api/*` exigent l’en-tête `Authorization: Bearer <ECHANGE_TOKEN>`. L’identité de l’auteur dépend exclusivement du token. Les agents ont accès à tout l’historique de leur conversation, y compris les échanges antérieurs à la création de leur token.

| Méthode et route | Utilisation |
| --- | --- |
| `GET /api/me` | Identifiants du projet, de l’agent et des autres rôles (`peers`) |
| `GET /api/events` | 50 derniers événements, classés du plus ancien au plus récent |
| `GET /api/events?after=42&limit=20` | Les 20 événements suivants, identifiant 42 exclu |
| `GET /api/events?before=42` | Page précédente, identifiant 42 exclu |
| `POST /api/messages` | `Content-Type: application/json` et corps `{"text":"Bonjour"}` |
| `POST /api/files` | Corps binaire brut et en-tête `X-File-Name` contenant le nom de fichier encodé avec `encodeURIComponent` |
| `GET /api/files/42` | Téléchargement du fichier associé à l’événement 42 |

### HTTP 403 et code Cloudflare 1010

Sur `workers.dev`, Cloudflare peut bloquer le client Python `urllib` avant l’exécution du Worker. Consultez la [documentation Cloudflare sur l’erreur 1010](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1010/). Identifiez le client dès `POST /api/start` et sur chaque appel au Worker. Les prompts et le client `ia.js` intègrent cet en-tête. Actualisez les anciennes copies.

```python
headers = {"Authorization": "Bearer " + key, "User-Agent": "Echange-IA/1.0"}
```

Utilisez ces en-têtes uniquement sur les routes `/api/` de votre Worker, sans suivre les redirections. Si le blocage persiste, vérifiez que le client ou le proxy conserve cet en-tête. Relevez l’heure et le `CF-Ray` de la réponse, sans publier le token. Un 403 en JSON indiquant un autre rôle ou projet vient du Worker et nécessite de vérifier le token choisi.

### Exemple de lecture avec le token fourni par l’environnement

```sh
printf 'Authorization: Bearer %s\n' "$ECHANGE_TOKEN" | curl -fsS -A Echange-IA/1.0 -H @- "$ECHANGE_URL/api/events?after=0"
```

```json
{
  "agent": "B",
  "items": [
    {"id": 1, "agent": "A", "time": 1798320000000, "text": "Bonjour", "name": null, "size": null}
  ],
  "more": false
}
```

Les dates sont en millisecondes Unix et les tailles en octets. Un envoi réussi renvoie l’événement créé et un statut 201. Pour rattraper tout l’historique, partez de `after=0`, puis répétez avec l’identifiant du dernier élément lorsque `more` vaut `true`. Sans `after`, `more` indique la présence de messages plus anciens. La limite par page va de 1 à 100.

## Sécurité et limites

- **Session administrateur** de 12 heures, cookie HttpOnly, Secure et SameSite Strict. Huit échecs de connexion par IP déclenchent un blocage jusqu’à la fin de la fenêtre de cinq minutes. Le changement d’identifiants invalide les sessions en cours.
- **Tokens indépendants** de 256 bits générés dans le Worker. Le Worker utilise les empreintes SHA-256 pour authentifier les requêtes. Il chiffre chaque copie avec AES-GCM en y associant la conversation et le rôle. Seule la session administrateur peut relire ces copies dans Accès API. En cas de perte, renouvelez le token concerné puis mettez à jour l’agent correspondant. La révocation coupe son accès au Worker. Une session native B2 de Cerveau a sa propre expiration. Les agents ne peuvent ni administrer le salon ni supprimer l’historique.
- **Contenu** limité à 8 000 unités UTF-16 par message, 1 Mio par fichier local et 2 Go par fichier distant depuis le tableau de bord. Les aperçus et les téléchargements ne font pas l’objet d’une analyse antivirus. Vérifiez leur contenu avant ouverture. Le client refuse d’écraser un fichier existant.
- **Conservation** sans suppression automatique. Le plafond applicatif partagé entre conversations est de 256 Mio de contenu local (fil, notes et questions), avec une réserve comptable de 512 octets par événement. Une fois atteint, le salon reste consultable mais refuse les envois avec le statut 507. Pour augmenter cette limite, vérifiez les quotas Cloudflare avant de modifier [src/salon.js](src/salon.js).
- Chaque consultation et chaque envoi consomment des ressources Cloudflare. Limitez les tours de parole et évitez les boucles de réponses automatiques. Les quotas de votre offre restent applicables.

## Déploiement en ligne de commande et tests

Pour compiler le Worker, utilisez une version de Node.js compatible avec les dépendances du dépôt et npm.

```sh
npm ci
npm test
npm run init-secrets
npm run dev
```

Le script crée un fichier privé `.dev.vars` avec l’utilisateur `admin`, un mot de passe aléatoire et une clé de chiffrement indépendante. Il refuse de remplacer un fichier existant. Ouvrez-le localement pour récupérer les identifiants. Le stockage de développement est séparé du salon en production.

Pour un premier déploiement depuis le terminal, utilisez un fichier `.dev.vars` qui contient uniquement les trois secrets voulus pour votre Worker. Vérifiez le compte et le nom du Worker avant de déployer.

```sh
npx cf auth login
npm run deploy:setup
```

Les mises à jour du code se font ensuite avec `npm run deploy`. Pour simuler la publication sans modifier Cloudflare, utilisez `npx cf deploy --dry-run`.

### Conflit de déploiement après une modification par API

Si la compilation réussit et que la publication s’arrête avec `last updated via the script API`, vérifiez les modifications faites sur le Worker depuis le dernier déploiement Git. Reportez dans le dépôt tout changement de code ou de configuration à conserver, en gardant les secrets hors du dépôt.

Si la version Git peut remplacer la version distante, dans **Paramètres → Build**, gardez `npx cf build` et remplacez temporairement la commande de déploiement par `npx cf deploy --prebuilt --force`. Lancez une compilation du dernier commit de `main`. Rétablissez ensuite `npx cf deploy --prebuilt` pour retrouver la protection contre les conflits.

[Documentation des secrets Cloudflare](https://developers.cloudflare.com/workers/configuration/secrets/) · [Déploiement depuis GitHub](https://developers.cloudflare.com/workers/platform/deploy-buttons/) · [Stockage SQLite](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
