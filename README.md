# safe-audits — Audits gratuits S@FE

Tunnel d'audits gratuits publics : RGPD, SEO local, GEO (référencement IA),
usages de l'IA, cybersécurité, réseaux sociaux.

**URL** : https://audits.safe-digitalisation.fr

## Structure

```
safe-audits/
├── index.html              ← Hub des 6 audits
├── worker.js               ← Worker Cloudflare : /api/send-audit, /api/confirm-contact
├── wrangler.jsonc
├── core/
│   ├── audit/              ← Formulaires + moteur de scoring (côté navigateur)
│   │   ├── mission.html    ← Page de diagnostic (paramètre ?m=)
│   │   ├── mission-data.js ← Questions et scoring par domaine
│   │   ├── confirmer-contact.html ← Confirmation de la demande de contact (double opt-in)
│   │   └── referentiels/   ← Référentiels scoring (cyber, rgpd, seo)
│   └── design-system/      ← Tokens CSS, thème, composants partagés
├── robots.txt
└── sitemap.xml
```

## Fonctionnement

Le questionnaire, le score et le PDF sont calculés dans le navigateur.
À l'envoi, `mission.html` appelle `POST /api/send-audit` (Worker de ce même
site) qui :

1. vérifie le jeton Turnstile et applique les limites de débit (par IP et par
   destinataire) ;
2. borne et neutralise le contenu libre (lignes, recommandations, nom : liens
   retirés), pour que le formulaire ne serve pas de relais d'envoi ;
3. envoie le rapport au visiteur par Brevo, à la seule adresse saisie.

### Consentement à être contacté (RGPD 6.1.a, double opt-in)

- Le formulaire porte une case **facultative, non pré-cochée**, distincte de la
  demande de diagnostic : « J'accepte que S@FE me contacte à propos de mon
  diagnostic ». Elle est envoyée en booléen strict (`consent_contact`), avec la
  date du choix (`consent_date`).
- **Case non cochée** : rapport seul, aucune notification à contact@, aucune
  relance, aucune conservation par S@FE.
- **Case cochée** : le rapport contient un bouton « Je confirme ma demande de
  contact » (valable 7 jours). Il ouvre `confirmer-contact.html` ; le clic sur
  « Je confirme » appelle `POST /api/confirm-contact`, qui envoie alors la
  notification à contact@safe-digitalisation.fr (reply-to = visiteur), avec la
  date de la case cochée et celle de la confirmation.
- Le lien de confirmation porte un jeton chiffré (AES-GCM, clé `OPTIN_SECRET`)
  placé après le `#` : il n'est ni stocké, ni transmis au serveur dans l'URL, ni
  journalisé.
- Conservation : 3 ans après le dernier contact (la notification reçue à
  contact@ est le seul enregistrement). Retrait : réponse à contact@, arrêt de
  tout contact et suppression sous 30 jours.

Aucune donnée n'est stockée par le Worker : plus de Supabase, plus de CRM.

## Déploiement

Cloudflare Workers, domaine personnalisé `audits.safe-digitalisation.fr`.

```bash
npx wrangler secret put BREVO              # clé API Brevo
npx wrangler secret put TURNSTILE_SECRET   # clé secrète du widget Turnstile
openssl rand -base64 32 | npx wrangler secret put OPTIN_SECRET   # liens de confirmation (jamais affichée)
npx wrangler deploy
```
