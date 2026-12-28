# Paiements DroitGPT

Les routes `/payments/mobile-money` et `/payments/card` exigent une session JWT
DroitGPT valide. Le serveur fixe le produit, le montant, la devise et le marchand.
Le retour navigateur et le callback ne suffisent jamais pour confirmer un paiement :
le serveur interroge l'API Check de FlexPaie. Une reservation atomique interdit
l'utilisation du meme paiement pour deux generations.

## Configuration du service businessplan sur Render

Les valeurs sont gerees dans **Environment** du service existant. Ne jamais
commettre les secrets. Les changements sont actifs apres deploiement.

- `FLEXPAY_TOKEN`, `FLEXPAY_MERCHANT` : identifiants du marchand.
- `JWT_ACCESS_SECRET` : meme cle que le service de connexion droitgpt-indexer.
- `PAYMENT_MONGODB_URI` : connexion a la base MongoDB existante de DroitGPT.
  `MONGODB_URI` est aussi accepte. MongoDB conserve les transactions et les
  reservations dans `droitgpt_payment_records` et `droitgpt_payment_claims`.
  Aucune expiration automatique n'est appliquee a ces collections.
- `REDIS_URL` : alternative existante pour les reservations. S'il est deja utilise,
  il reste prioritaire pour ne pas abandonner des reservations anterieures.
  Ne pas changer de stockage de reservations sans migration des anciennes cles.
- `FLEXPAY_ENABLED=true`, `FLEXPAY_PAYMENT_REQUIRED=true`.
- `FLEXPAY_CARD_ENABLED=false` : conserver la carte desactivee jusqu'a validation du marchand.
- `FLEXPAY_CARD_URL=https://corporateapi.flexpay.cd/api/rest/v1/paymentService`.
- `FLEXPAY_CARD_RETURN_URL=https://www.droitgpt.com/payments/return`.
- `FLEXPAY_MOBILE_URL=https://corporateapi.flexpay.cd/api/rest/v1/paymentService`.
- `FLEXPAY_CHECK_URL=https://apicheck.flexpaie.com/api/rest/v1/check`.
- `FLEXPAY_CALLBACK_URL=https://businessplan-v9yy.onrender.com/payments/flexpay/callback`.
- `FLEXPAY_CURRENCY=USD` et `PAYMENT_PRICE_<PRODUIT>_USD` : prix serveur.

FlexPaie 2.1 utilise le meme endpoint POST pour Mobile Money (type "1") et
carte (type "2"), avec `callback_url` et le jeton Bearer uniquement en en-tete.
Le code 0 a l'initialisation ne valide pas le paiement. Check doit confirmer
la commande et le montant marchand (`amount`, hors frais de `amountCustomer`).

La carte utilise une page hebergee chez le prestataire, ouverte dans un nouvel
onglet pour conserver le formulaire DroitGPT. Aucun numero de carte ou CVV n'est
envoye a DroitGPT. Le parametre `outcome` de l'URL de retour est informatif ; il
n'autorise aucune generation. Le paiement stocke dans le navigateur est toujours
reverifie par le serveur et seul son proprietaire peut consulter son statut.

`GET /payments/health` expose `configured` et `storageReady`, sans identifiant.
`GET /payments/config` expose les moyens disponibles et les prix, sans secret.
Une indisponibilite du stockage bloque les demandes de paiement et de generation.

## Verification

```powershell
node --test bp/test/flexpayPayments.test.js bp/test/cardPayments.test.js bp/test/paymentAccess.test.js
```

Ces tests utilisent exclusivement de faux identifiants et des reponses simulees.
Ils couvrent notamment les retours et callbacks falsifies, les erreurs du
prestataire, les prix, la propriete des commandes et les paiements reutilises.
Le test PDF verifie aussi qu'une generation payee ne s'execute qu'une seule fois.

`paymentMongo.integration.test.js` exige `PAYMENT_TEST_MONGODB_URI` vers une base
jetable dont le nom contient `droitgpt_payment_test_`. Il verifie la concurrence,
la reconnexion et la liberation des reservations. Ne pas utiliser une base client.

Un reglement reel doit ensuite etre valide par le titulaire du telephone ou de
la carte sur la page du prestataire. Une compilation ou un test simule ne prouve
pas l'encaissement effectif d'une transaction.
