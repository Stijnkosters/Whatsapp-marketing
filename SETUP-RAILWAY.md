# Drivemax WhatsApp-herinnering: opzetten en overstappen van CK

**Wat de app doet (net als CK nu):** 15 minuten nadat iemand de checkout verlaat, krijgt die klant
één WhatsApp-bericht van "Max van Drivemax". Er staat een knop in die zijn eigen winkelwagen opent.
Alleen klanten uit **Nederland en België**, allebei in het Nederlands. Andere landen krijgen niets.

**Korting:** standaard 20% met Shopify-code **`20`** (Stijn, 23 okt). Vlak vóór elk bericht kijkt de
app in Shopify of de code bestaat, **actief** is en hoeveel procent hij geeft. Alleen dan gaat de versie
**met** korting de deur uit, en de knop zet de code automatisch op de checkout. Werkt de code niet, of
twijfelt de app, dan gaat de versie **zonder** korting (of, als je dat kiest, helemaal niets).
De app belooft dus alleen een korting die Shopify op dat moment als werkend meldt en die nog een tijd
geldig is (standaard minstens 24 uur, instelbaar). Zet je de code daarna zelf uit, dan krijgt wie later klikt geen korting meer.

> **Stand 23 okt 19:20:** Stijn heeft code `20` opnieuw aangemaakt: **ACTIEF**, 20% op alle producten,
> geen einddatum, niet combineerbaar met andere kortingen, niet 1x per klant, geen minimumbedrag.
> Daarmee gaat de versie **met** korting de deur uit. Kijk bij de test (stap 5) wel echt na dat de 20%
> in de checkout op de bestelling staat.

Een tweede herinnering zit er nog in, maar staat standaard **uit**.

---

## Wie doet wat

| Claude doet | Stijn doet zelf |
|---|---|
| Code, tests, deze handleiding | Inloggen en tweestapsverificatie (Shopify, Meta, Railway, GoDaddy) |
| Railway-project, database en domein klaarzetten | Sleutels en tokens aanmaken en **zelf** in Railway → Variables plakken |
| DNS-regel voor `go.drivemax.nl` voorbereiden | Eigen **betaalmethode** in Meta zetten (vóór CK opzeggen) |
| Templates klaarzetten en indienen in WhatsApp Manager | Shopify-app installeren en de rechten goedkeuren |
| Webhook koppelen en de app aan de WABA hangen | Beslissen over opt-in (zie onderaan) |
| Proefrun en de testcontrole hieronder nalopen | Testcheckout doen met je eigen 06-nummer |
| | CK-automatisering uitzetten, ons aanzetten, CK opzeggen |

Sleutels staan **alleen** in Railway → Variables. Nooit in GitHub, nooit in een chat.

---

## Stap 1 — Shopify-app (Stijn, met Claude ernaast)

Shopify laat geen nieuwe "custom apps" meer maken in de admin. Het gaat nu via het **Dev Dashboard**.
De app vraagt zelf elke 24 uur een nieuwe token aan; jij hoeft alleen Client ID en Client secret te geven.

- [ ] Ga naar https://dev.shopify.com/dashboard/ → **Create app** → naam `Drivemax Recovery`
- [ ] Zet op de app-versie deze rechten (scopes): **`read_orders`**, **`read_customers`**, **`read_discounts`**
      (zonder `read_discounts` kan de app de code niet controleren en gaat alles zonder korting)
- [ ] **Installeer** de app op de Drivemax-winkel en keur de rechten goed
- [ ] App → **Settings** → kopieer **Client ID** en **Client secret** → zelf in Railway plakken
      (`SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`)
- [ ] `SHOPIFY_STORE` = het adres van de winkel dat eindigt op `.myshopify.com`

> Krijg je de fout `shop_not_permitted`: volgens Shopify's handleiding moeten de app en de winkel in
> dezelfde Shopify-organisatie staan. Heb je nog een oude vaste token (`shpat_…`), dan mag die in `SHOPIFY_TOKEN`; dan zijn Client ID
> en secret niet nodig.

## Stap 2 — Meta / WhatsApp (bestaand account, geen nieuw nummer)

We gebruiken de **bestaande** WhatsApp Business Account **"Drivemax"** (id `1563192401528762`) in
business portfolio **"Drivemax"** (id `1169637691346194`), en één van de twee nummers die daar al staan:
`+1 555-891-9009` of `+1 555-836-6973` (weergavenaam Drivemax). Geen nieuw nummer aanvragen.

- [ ] **Meta-app** (Claude, Stijn logt in): https://developers.facebook.com/apps → Create App →
      use case WhatsApp → business portfolio **Drivemax** → koppel aan de bestaande WABA "Drivemax"
- [ ] **System user + token** (Stijn): https://business.facebook.com/latest/settings → Users →
      System users → Add (`recovery`, Admin) → Add assets: **de app** én **de WABA "Drivemax"** (full control)
      → Generate token → kies bij de vervaldatum de langste optie (bijv. "Never" als Meta die toont;
      anders de datum noteren, dan moet hij op tijd vernieuwd) → rechten `whatsapp_business_messaging`,
      `whatsapp_business_management` → zelf in Railway plakken als `META_TOKEN`
- [ ] **App Secret** (Stijn): Meta-app → App settings → Basic → App Secret → `META_APP_SECRET`.
      **Verplicht:** zonder App Secret verstuurt de app niets, want dan komen afmeldingen niet binnen
- [ ] **Phone Number ID** (Claude zoekt op): WhatsApp Manager → Phone numbers → het nummer waar CK nu
      vanaf stuurt → het lange getal "Phone number ID" → `META_PHONE_ID`
- [ ] **Betaalmethode** (Stijn): nu betaalt een kredietlijn van een partner (Qiping International Co., Limited).
      Of die blijft na het opzeggen van CK is onbekend. Zet daarom **vóór het opzeggen** een eigen
      betaalmethode op de WABA "Drivemax" (bij de betaalinstellingen van dat WhatsApp-account in Meta;
      Claude zoekt de juiste plek op als je ingelogd bent)
- [ ] Weergavenaam laten zoals hij is: "Drivemax" is goedgekeurd, "DRIVEMAX" werd afgekeurd

### Webhook (voor afmelden)

Zonder webhook komt de afmeldknop nooit binnen.

- [ ] `META_VERIFY_TOKEN` = zelf een willekeurige lange tekst verzinnen, in Railway zetten
- [ ] Meta-app → WhatsApp → Configuration → Webhook → Callback URL `https://go.drivemax.nl/webhook`,
      Verify token = dezelfde tekst → **Verify and save** (de app moet dan al draaien)
- [ ] Abonneer op het veld **`messages`** (en **`user_preferences`** als Meta dat aanbiedt)
- [ ] Claude hangt de app aan de WABA (`subscribed_apps`) zodra de token in Railway staat

## Stap 3 — Templates indienen (Claude, in WhatsApp Manager)

WhatsApp Manager → Message templates → Create template. **Twee** templates, allebei **Marketing**,
taal **Dutch (`nl`)**. De body eindigt bewust op vaste tekst en niet op een variabele (dat geeft de minste kans op afkeuring).

### Template 1: `drivemax_winkelwagen_korting` (met korting)

| Veld | Waarde |
|---|---|
| Naam | `drivemax_winkelwagen_korting` |
| Categorie | Marketing |
| Taal | Dutch (`nl`) |
| Body | `Hoi {{1}}, je spreekt met Max van Drivemax! Ik zag dat je nog iets in je winkelwagen had liggen. Goed nieuws: als je via de knop hieronder je aankoop voltooit, krijg je automatisch {{2}}% korting! 👇` |
| Voorbeeld `{{1}}` | `Jan` |
| Voorbeeld `{{2}}` | `20` |
| Knop 1 | **Visit website**, type **Dynamic**, tekst `Naar mijn winkelwagen`, URL `https://go.drivemax.nl/r/{{1}}`, voorbeeld `https://go.drivemax.nl/r/abc23xy` |
| Knop 2 | **Quick reply** (custom), tekst `Geen berichten meer` |

### Template 2: `drivemax_winkelwagen` (zonder korting)

| Veld | Waarde |
|---|---|
| Naam | `drivemax_winkelwagen` |
| Categorie | Marketing |
| Taal | Dutch (`nl`) |
| Body | `Hoi {{1}}, je spreekt met Max van Drivemax! Ik zag dat je nog iets in je winkelwagen had liggen. Je winkelwagen staat nog voor je klaar: via de knop hieronder voltooi je je aankoop in een paar tikken. 👇` |
| Voorbeeld `{{1}}` | `Jan` |
| Knop 1 | **Visit website**, type **Dynamic**, tekst `Naar mijn winkelwagen`, URL `https://go.drivemax.nl/r/{{1}}`, voorbeeld `https://go.drivemax.nl/r/abc23xy` |
| Knop 2 | **Quick reply** (custom), tekst `Geen berichten meer` |

**Volgorde van de knoppen ligt vast:** eerst de linkknop, dan de afmeldknop. De app stuurt de link
naar knop 1 en de afmelding naar knop 2. Omgedraaid = elk bericht mislukt.
Staat de afmeldknop niet in het template, zet dan in het dashboard **"Afmeldknop meesturen"** uit.
Wie zelf terugtypt dat hij wil stoppen ("stop", "geen berichten meer", "afmelden", "unsubscribe" …)
wordt dan nog steeds afgemeld.

`{{2}}` is het percentage uit Shopify. Wordt code `20` ooit 15%, dan staat er vanzelf 15%.

<details>
<summary>Dezelfde templates als API-verzoek (voor Claude)</summary>

`POST https://graph.facebook.com/v26.0/1563192401528762/message_templates`

```json
{
  "name": "drivemax_winkelwagen_korting",
  "language": "nl",
  "category": "MARKETING",
  "components": [
    {
      "type": "BODY",
      "text": "Hoi {{1}}, je spreekt met Max van Drivemax! Ik zag dat je nog iets in je winkelwagen had liggen. Goed nieuws: als je via de knop hieronder je aankoop voltooit, krijg je automatisch {{2}}% korting! 👇",
      "example": { "body_text": [["Jan", "20"]] }
    },
    {
      "type": "BUTTONS",
      "buttons": [
        { "type": "URL", "text": "Naar mijn winkelwagen", "url": "https://go.drivemax.nl/r/{{1}}", "example": ["https://go.drivemax.nl/r/abc23xy"] },
        { "type": "QUICK_REPLY", "text": "Geen berichten meer" }
      ]
    }
  ]
}
```

```json
{
  "name": "drivemax_winkelwagen",
  "language": "nl",
  "category": "MARKETING",
  "components": [
    {
      "type": "BODY",
      "text": "Hoi {{1}}, je spreekt met Max van Drivemax! Ik zag dat je nog iets in je winkelwagen had liggen. Je winkelwagen staat nog voor je klaar: via de knop hieronder voltooi je je aankoop in een paar tikken. 👇",
      "example": { "body_text": [["Jan"]] }
    },
    {
      "type": "BUTTONS",
      "buttons": [
        { "type": "URL", "text": "Naar mijn winkelwagen", "url": "https://go.drivemax.nl/r/{{1}}", "example": ["https://go.drivemax.nl/r/abc23xy"] },
        { "type": "QUICK_REPLY", "text": "Geen berichten meer" }
      ]
    }
  ]
}
```
</details>

## Stap 4 — Railway en `go.drivemax.nl` (Claude)

- [ ] Railway → New Project → Deploy from GitHub repo `Stijnkosters/Whatsapp`
- [ ] + New → Database → **PostgreSQL** (controleer dat `DATABASE_URL` bij de app staat)
- [ ] Settings → Networking → Custom Domain → `go.drivemax.nl` → Railway geeft een CNAME-doel
- [ ] DNS staat bij **GoDaddy**: CNAME-record `go` → dat doel. `go.drivemax.nl` bestaat nu nog niet
- [ ] `PUBLIC_URL` = precies `https://go.drivemax.nl` (moet gelijk zijn aan de knop in het template)

Variables in Railway:

| Naam | Wie vult in | Waarde |
|---|---|---|
| `SHOPIFY_STORE` | Claude | adres eindigend op `.myshopify.com` |
| `SHOPIFY_CLIENT_ID` | Stijn | uit Dev Dashboard |
| `SHOPIFY_CLIENT_SECRET` | Stijn | uit Dev Dashboard |
| `META_PHONE_ID` | Claude | Phone number ID van het bestaande nummer |
| `META_WABA_ID` | Claude | `1563192401528762`; bij de start abonneert de app zich zelf op de webhooks van dit WhatsApp-account (`subscribed_apps`) |
| `META_TOKEN` | Stijn | system user token |
| `META_APP_SECRET` | Stijn | App Secret van de Meta-app (verplicht) |
| `META_VERIFY_TOKEN` | Stijn | zelf verzonnen tekst |
| `PUBLIC_URL` | Claude | `https://go.drivemax.nl` |
| `ADMIN_USER` | Claude | `stijn` |
| `ADMIN_PASSWORD` | Stijn | sterk wachtwoord voor het dashboard |

Optioneel (alleen zetten om af te wijken): `SHOPIFY_API_VERSION` (standaard `2026-10`, volgens Shopify
bruikbaar tot 16 okt 2027), `META_API_VERSION` (standaard `v26.0`), `TEMPLATE_KORTING`,
`TEMPLATE_ZONDER`, `CRON_SCHEDULE` (standaard elke 5 minuten), `ALLOWED_COUNTRIES` (standaard `NL,BE`;
pas uitbreiden als er een goedgekeurd template in die taal is en de winkel daar verkoopt).

## Stap 5 — Testen met je eigen nummer (samen)

Na de eerste start staat **versturen uit** en **testmodus aan**. Er gaat dus niets naar klanten.

- [ ] `https://go.drivemax.nl/health` geeft `{"ok":true,…}` (zonder login)
- [ ] Dashboard openen (login `stijn` + wachtwoord). Geen rode meldingen over ontbrekende instellingen
- [ ] Kortingscode `20` staat groen op **ACTIEF · 20%** (rood = de code werkt niet → eerst in Shopify → Kortingen nakijken)
- [ ] **Proefrun** → laat zien wie een bericht zou krijgen en met of zonder korting; er gaat niets uit
- [ ] Testnummer invullen (je eigen 06), **Versturen aan** + **Testmodus aan** → Opslaan
- [ ] Testcheckout op drivemax.nl met dat 06-nummer en een NL-adres, niet afrekenen, 15–20 min wachten
- [ ] Bericht binnen? Controleer:
  - [ ] "Drivemax" en het logo boven het bericht, tekst klopt
  - [ ] knop **Naar mijn winkelwagen** opent je eigen checkout
  - [ ] **de 20% staat er in de checkout al op** (dit moet echt gezien zijn vóór live)
  - [ ] klik verschijnt in het dashboard
  - [ ] tik op **Geen berichten meer** → "Afgemeld" gaat omhoog → een nieuwe testcheckout krijgt niets meer

## Stap 6 — Overstappen (in deze volgorde)

> **Eerdere afmeldingen bij CK:** of CK afmeldingen heeft bewaard, is onbekend; deze app kent ze niet.
> Vraag CK/Carthike om een export van afgemelde nummers (die kunnen dan in de afmeldlijst van de app).
> **"Alleen met opt-in"** aanzetten verkleint het risico (alleen klanten met sms-toestemming in Shopify),
> maar vervangt die export niet: of een afmelding bij CK die Shopify-toestemming intrekt, is onbekend.

1. [ ] Test hierboven helemaal goed
2. [ ] In CK: de automatische **Abandoned cart**-berichten **uit**
3. [ ] In ons dashboard: **Testmodus uit** → Opslaan (vanaf dat moment telt de klok: alleen checkouts
       van daarna krijgen een bericht, dus niemand krijgt er twee)
4. [ ] 1–2 dagen kijken: dashboard (verstuurd, mislukt) en Railway → Logs. Geen fouten?
5. [ ] Eigen betaalmethode in Meta staat erop (stap 2) → **CK opzeggen**

Terug naar CK kan altijd: ons **Versturen aan** uit, CK weer aan.

---

## Opt-in: wat Meta vraagt (Stijn beslist)

Meta's regel voor WhatsApp: je mag een klant alleen berichten sturen als die daar **eerst toestemming**
voor gaf (opt-in). Die toestemming moet duidelijk zeggen dat het om berichten **van Drivemax** gaat.
Dat mag via de website of de checkout. Een herinnering aan een winkelwagen telt bij Meta als
**marketing**.

Nu doet CK het zonder die controle: elk verlaten checkout met een telefoonnummer krijgt een bericht.
Deze app doet standaard hetzelfde. Wil je op veilig: zet **"Alleen met opt-in"** aan. Dan krijgen
alleen klanten een bericht die in Shopify toestemming voor marketing via sms gaven, en dan alleen op
precies dát nummer. Dat zijn er waarschijnlijk veel minder.

Of dat sms-vinkje in jouw checkout genoeg is voor Meta, hangt af van de tekst erbij: die moet duidelijk
zeggen dat het om berichten **van Drivemax** gaat. Dat is nog niet nagekeken.

Wat er kan gebeuren zonder opt-in: klanten blokkeren of melden het nummer. Volgens Meta kan een
blijvend lage kwaliteit ertoe leiden dat Meta het aantal berichten beperkt. De kwaliteit staat in
WhatsApp Manager bij het nummer (nu: High).

---

## Dashboard

- **Versturen aan** (hoofdschakelaar) en **Testmodus** met testnummers
- Herinnering 1 (aan, 15 min) en herinnering 2 (uit, 24 uur), wachttijden instelbaar
- **Kortingscode** met live status uit Shopify; keuze wat er gebeurt als hij niet werkt
  (bericht zonder korting / geen bericht); hoeveel uur de code nog minstens geldig moet zijn (24)
- **Landen**: alleen NL en BE. Een ander land kan niet met een klik; daarvoor moet `ALLOWED_COUNTRIES`
  in Railway bewust worden aangepast (en het template in die taal goedgekeurd zijn)
- Afmeldknop, opt-in, hetzelfde nummer hooguit 1x per 24 uur, aanhef zonder voornaam ("Hoi daar,")
- Cijfers 30 dagen: verstuurd, met korting, getikt, teruggekomen (afgerekend na ons bericht), mislukt
- **Proefrun** (verstuurt niets) en **Run nu**

## Techniek (naslag)

- Elke 5 minuten een run: het bericht gaat 15–20 minuten na de laatste activiteit in de checkout
- Nooit dubbel: per checkout wordt het bericht eerst vastgelegd en dan pas verstuurd; mislukt = niet
  opnieuw. Hetzelfde nummer krijgt hooguit 1 bericht per 24 uur, ook bij meerdere checkouts. Is het
  antwoord van Meta onduidelijk (time-out, netwerkfout, geen duidelijke foutcode), dan telt het bericht
  als **verstuurd** ("onduidelijk" in het dashboard): het telt mee voor die 24 uur en wordt nooit opnieuw
  geprobeerd. Alleen een duidelijke afwijzing door Meta staat als "mislukt". Er draait
  altijd maar één run tegelijk (slot in de database), ook als er tijdens een deploy even twee kopieën zijn
- Vlak vóór elk bericht kijkt de app nog één keer of de klant zich niet net heeft afgemeld en of er
  tijdens de run iets aan de instellingen is veranderd; zo ja, dan stopt de run en geldt vanaf de
  volgende run (5 minuten later) de nieuwe instelling
- Geen bericht als: checkout afgerekend, klant intussen al besteld, ander land, geen mobiel nummer
  (NL 06 / BE 04), afgemeld, of checkout ouder dan wachttijd + 12 uur (geen inhaalactie na een storing)
- Checkouts van vóór het aanzetten (of vóór testmodus uit) krijgen nooit een bericht
- Kortingscheck vlak vóór elk bericht in Shopify (vers, niet onthouden): bestaat, ACTIEF, procentkorting
  op alles, voor alle klanten, limiet niet bereikt, nog minstens 24 uur geldig, minimumbedrag gehaald,
  klant heeft geen andere code. Staat de code op **"1x per klant"**, dan belooft de app hem niet:
  Shopify laat apps standaard alleen orders van de laatste 60 dagen zien, dus de app kan niet zeker
  weten of de klant hem al eens gebruikte. Twijfel = zonder korting
- De knop wijst naar `go.drivemax.nl/r/<code>`; die stuurt door naar
  `drivemax.nl/discount/20?redirect=<eigen checkout>`. Dat is Shopify's eigen kortingslink: de code komt
  op de winkelwagen en de klant landt in zijn eigen checkout
- Afmelden: knop, een getypte afmeldzin (Nederlands of Engels, ook in een zin: "stop alsjeblieft",
  "ik wil geen berichten meer", "hoe meld ik me af", "unsubscribe" …; hoofdletters en leestekens tellen
  niet; bij twijfel = afmelden), of klant zette marketing van ons uit in WhatsApp (Meta-fout 131050 of
  webhook `user_preferences`). Geldt voor altijd
- Webhook alleen met geldige handtekening van Meta (`META_APP_SECRET`); zonder secret weigert de app alles
  en verstuurt hij ook niets. De app antwoordt Meta pas "ok" als de afmelding is opgeslagen; lukt dat
  niet, dan probeert Meta het opnieuw
- Dashboard: wijzigingen alleen als JSON vanaf het dashboard zelf; na 20 foute logins 15 minuten op slot
- Telefoonnummers worden gemaskeerd getoond (3161•••678)
- Tests: `npm test` (Shopify en Meta nagebootst, er gaat niets de deur uit)

## Bronnen (nagekeken 23 okt 2026)

- Shopify API-versies: https://shopify.dev/docs/api/usage/versioning
- Shopify-app voor je eigen winkel (client credentials, `shop_not_permitted`): https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant
- Verlaten checkouts: https://shopify.dev/docs/api/admin-graphql/2026-10/queries/abandonedCheckouts
- Kortingscode opzoeken: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/DiscountCodeBasic
- Orders-rechten (60 dagen): https://shopify.dev/docs/api/usage/access-scopes
- Deelbare kortingslink: https://help.shopify.com/en/manual/discounts/managing-discount-codes/sharing-discount-codes
- Meta API-versies: https://developers.facebook.com/docs/graph-api/changelog
- Meta opt-in en kwaliteit: https://developers.facebook.com/docs/whatsapp/overview/getting-opt-in
- Meta foutcodes (131050): https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes
- Meta: winkelwagen-herinnering = marketing: https://developers.facebook.com/docs/whatsapp/updates-to-pricing/new-template-guidelines
