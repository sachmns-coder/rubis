# Rubis 3DS

Émulateur 3DS dans le navigateur, pensé pour Chromebook (processeur ARM compris).
Projet personnel, sans lien avec Nintendo.

## Où en est le projet

**Prêt**
- Ouverture des jeux `.3ds` / `.cci` / `.cxi` et des archives `.7z` (LZMA, LZMA2, BCJ), par bouton ou glisser-déposer.
- Lecture du jeu sans le charger en entier en mémoire : titre, icône, éditeur, régions, code produit, chiffrement.
- Deux écrans (400×240 et 320×240), 4 dispositions, plein écran.
- Commandes : clavier remappable (AZERTY géré), manette USB/Bluetooth, boutons à l'écran, écran tactile.
- Boucle à 59,83 images/s, son, pause, sauvegarde rapide d'état.
- Threads WebAssembly activés sur GitHub Pages grâce à `coi-serviceworker.js`.

**Pas encore**
- Le vrai moteur d'émulation. Le « cœur démo » (`js/core-demo.js`) teste l'image, le son et les commandes, mais n'exécute pas le jeu.

## Mettre en ligne sur GitHub Pages (depuis un Chromebook, sans terminal)

1. Sur github.com, clique sur **New repository**. Nom : `rubis-3ds`. Choisis **Public** : avec un compte gratuit, GitHub Pages ne fonctionne qu'avec un dépôt public. Personne ne trouvera l'adresse si tu ne la donnes pas.
2. Dans le dépôt vide, clique sur **uploading an existing file**. Décompresse `rubis-3ds.zip`, ouvre le dossier `rubis-3ds` et glisse **son contenu** (pas le dossier lui-même) : `index.html`, `coi-serviceworker.js`, `.nojekyll`, `README.md` et le dossier `js`. Clique sur **Commit changes**.
   - Le fichier `.nojekyll` est caché dans l'appli Fichiers de ChromeOS : affiche les fichiers cachés (menu ⋮ → *Afficher les fichiers cachés*). S'il manque, le site marche quand même.
3. Va dans **Settings → Pages**. Sous *Build and deployment*, choisis **Deploy from a branch**, branche `main`, dossier `/ (root)`, puis **Save**.
4. Une à deux minutes plus tard, le site est à l'adresse `https://TON-PSEUDO.github.io/rubis-3ds/`.
5. Au premier chargement, la page se recharge une fois toute seule : c'est le service worker qui active les threads. Dans la carte « Cet appareil », *Threads WebAssembly* doit afficher **oui**.

Pour mettre à jour : ré-uploade les fichiers modifiés de la même façon (ils remplacent les anciens).

**Ne mets jamais de jeu (`.3ds`, `.7z`) dans le dépôt.** Les jeux restent sur ton Chromebook et s'ouvrent depuis la page : rien n'est envoyé sur Internet.

## Fichiers

| Fichier | Rôle |
|---|---|
| `index.html` | La page et tout le style |
| `js/app.js` | Interface : ouverture des fichiers, boucle de jeu, son, réglages |
| `js/rom.js` | Lecture des ROM (NCSD, NCCH, ExHeader, ExeFS, SMDH) |
| `js/sevenzip-worker.js` | Décompresseur 7z en JavaScript pur, dans un Web Worker |
| `js/input.js` | Clavier, manette, boutons à l'écran, tactile |
| `js/core-demo.js` | Contrat d'un cœur d'émulation + cœur de démonstration |
| `coi-serviceworker.js` | Ajoute les en-têtes COOP/COEP (threads) sur GitHub Pages |

## Plan pour le vrai moteur

**Choix : adapter Azahar, avec son interpréteur ARM.**

- Azahar (successeur de Citra) est l'émulateur 3DS qui lance le plus de jeux.
- Son processeur rapide (« dynarmic ») fabrique du code machine natif : c'est impossible dans un navigateur. Mais Azahar garde aussi un **interpréteur** (« dyncom ») en C++ ordinaire, qui peut être compilé en WebAssembly.
- La compilation se fera avec Emscripten **dans GitHub Actions** : ton Chromebook n'aura rien à installer.

Étapes prévues :
1. Compiler le noyau d'Azahar (sans son interface Qt) en WebAssembly avec l'interpréteur, dans GitHub Actions.
2. Afficher l'image : moteur de rendu logiciel d'abord (le plus simple à porter), puis WebGL 2.
3. Brancher les commandes (`input.poll()` donne déjà le registre HID, le stick et le tactile au bon format).
4. Brancher le son (`audio.push()` attend déjà de l'audio stéréo à 32 728 Hz).
5. Sauvegardes de jeu dans le navigateur (IndexedDB).
6. Optimiser. Plus tard peut-être : un compilateur ARM → WebAssembly à la volée, pour gagner beaucoup en vitesse.

Le nouveau cœur définira `window.RubisCore` en respectant le contrat décrit en haut de `js/core-demo.js`. L'interface n'aura pas à changer.

**À quoi s'attendre sur un Chromebook ARM :** avec l'interpréteur, les jeux tourneront nettement moins vite que sur la console, surtout les jeux en 3D. Le but des premières étapes est que les jeux *démarrent* ; la vitesse viendra ensuite.

**Licence :** Azahar est sous GPL v2 ou ultérieure. Le jour où son code entre dans le projet, Rubis devra être distribué sous la même licence (aucun problème pour un projet perso public).

## Jeux et légalité

Rubis ne contient aucun jeu, aucun fichier système ni aucune clé. Il faut des jeux **déchiffrés**, extraits de ta propre console.
