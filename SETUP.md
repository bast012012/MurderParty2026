# Murder Party 2026 : mise en ligne

## 1. Firebase (base de données en direct)
1. Va sur https://console.firebase.google.com, connecte-toi avec ton compte Google, **Ajouter un projet** (nom libre, désactive Google Analytics).
2. Dans le projet : **Build > Firestore Database > Créer une base de données**. Région `eur3` (Europe), mode **test**.
3. Onglet **Règles**, remplace tout par ce qui suit puis **Publier** :
```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read, write: if request.time < timestamp.date(2027, 1, 10);
    }
  }
}
```
4. Roue dentée **Paramètres du projet > Général > Vos applications > icône `</>` (Web)**. Donne un nom, ne coche pas Hosting. Copie l'objet `firebaseConfig` affiché.
5. Colle ses valeurs dans `config.js`.

## 2. GitHub Pages
1. Crée un dépôt public (ex. `murder-party`) sur github.com.
2. Dans le dossier du projet : `git init`, `git add .`, `git commit -m "Murder Party"`, `git branch -M main`, `git remote add origin https://github.com/<pseudo>/murder-party.git`, `git push -u origin main`.
3. Dans le dépôt : **Settings > Pages > Source : Deploy from a branch > main / (root)**. L'adresse du site apparaît après une minute.

Le dossier `private/` (scénario en clair et codes) est ignoré par git : il ne part jamais en ligne.

## 3. Avant la soirée
- Les codes sont dans `private/codes.txt`. Donne un code par joueur, garde `MAITRE-…` pour toi.
- Teste avec ton téléphone (code MJ) et un second appareil (code joueur) : envoie une demande, vérifie qu'elle arrive dans « À traiter », puis « Remettre la partie à zéro ».
- Après la soirée, supprime le projet Firebase ; les règles expirent de toute façon le 10 janvier 2027.

## Modifier le scénario
Édite `private/scenario.json`, puis `perl private/build.pl` (Git Bash) pour regénérer `data/`. Les codes restent identiques tant que `private/codes.json` existe.
