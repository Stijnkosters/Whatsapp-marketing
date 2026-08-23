# Drivemax Recovery — Railway Setup

WhatsApp abandoned checkout recovery in 4 talen (NL/DE/PL/EN) + live dashboard met instellingen.
Vervangt CK: WhatsApp (€42/mnd). Kosten: Railway ~$5/mnd + Meta per bericht (~€0,05–0,10).

Het bericht bevat een knop naar de winkelwagen (via een korte link op je eigen domein)
en een afmeldknop. Kliks worden geteld, afmeldingen worden gerespecteerd.

---

## STAP 1 — GitHub repo

De repo staat al op GitHub: https://github.com/Stijnkosters/Whatsapp

Platte structuur (geen submappen):

```
package.json
server.js
db.js
recovery.js
index.html
.gitignore
.env.example
```

## STAP 2 — Railway

1. Ga naar https://railway.app → log in met GitHub
2. **New Project → Deploy from GitHub repo** → kies de repo
3. In het project: **+ New → Database → PostgreSQL** (Railway koppelt `DATABASE_URL` automatisch aan je service — check bij de service onder Variables of hij er staat; zo niet: voeg een Variable Reference toe naar Postgres)
4. Klik op je service → **Variables** → voeg toe:

| Variable | Waarde |
|---|---|
| `SHOPIFY_STORE` | `ji4svd-yf.myshopify.com` |
| `SHOPIFY_TOKEN` | `shpat_...` (zie stap 6) |
| `META_PHONE_ID` | uit Meta (zie stap 4) |
| `META_TOKEN` | system user token uit Meta |
| `META_VERIFY_TOKEN` | zelf verzinnen, willekeurige string. Alleen nodig om de webhook te koppelen |
| `META_APP_SECRET` | Meta app → Settings → Basic → App Secret |
| `PUBLIC_URL` | `https://go.drivemax.nl` (zie stap 3) |
| `ADMIN_USER` | `stijn` |
| `ADMIN_PASSWORD` | sterk wachtwoord — dit is de login van je dashboard |

Optioneel (alleen zetten als je wilt afwijken van de defaults):

| Variable | Default | Waarvoor |
|---|---|---|
| `SHOPIFY_API_VERSION` | `2026-07` | Shopify verwijdert API-versies na 12 maanden. Loopt hij af, zet hier de nieuwe versie in — geen code-wijziging nodig. |
| `META_API_VERSION` | `v23.0` | Idem voor de Meta Graph API. |
| `TEMPLATE_1` / `TEMPLATE_2` | `checkout_reminder_1` / `_2` | Andere template-namen in Meta. |

5. **Settings → Networking → Generate Domain** → je krijgt een URL zoals `drivemax-recovery.up.railway.app`. Dat is je dashboard.

Deploy gaat automatisch bij elke push naar GitHub.

## STAP 3 — Eigen domein voor de link in het bericht

De knop in het WhatsApp-bericht wijst naar `go.drivemax.nl/r/xxxxxxx`. De app zet die
korte code om naar de echte Shopify-checkout van die klant.

Waarom een subdomein en niet `drivemax.nl` zelf: dat hoofddomein wijst naar Shopify.

1. Railway → je service → **Settings → Networking → Custom Domain** → `go.drivemax.nl`
2. Railway geeft je een CNAME-doel. Zet dat bij je domeinprovider als CNAME-record voor `go`
3. Wacht tot Railway het domein groen zet (meestal minuten)
4. Zet `PUBLIC_URL` op exact `https://go.drivemax.nl`

> `PUBLIC_URL` moet kloppen met wat er in je template-knop staat. Wijkt het af, dan
> komen klanten op een dode link uit.

## STAP 4 — Meta WhatsApp Business API

1. https://developers.facebook.com/apps → **Create App** → naam + e-mail
2. Kies de use case **"Connect with customers through WhatsApp"**
3. Kies je business portfolio van Drivemax (of maak er een)
4. **WhatsApp → API Setup** → koppel of maak een WhatsApp Business Account
5. **Add phone number** → apart zakelijk nummer dat SMS of spraak kan ontvangen, en dat
   **niet al op WhatsApp in gebruik is** (zo ja: eerst dat account verwijderen in de app)
6. Verifieer met de code, stel een **two-step verification PIN** in en bewaar die
7. Noteer de **Phone Number ID** (een lang getal, niet het telefoonnummer) → `META_PHONE_ID`
8. Zet je **display name** op `Drivemax` en upload je logo als profielfoto. Dat is wat
   klanten boven het bericht zien.

### Permanent token

1. https://business.facebook.com/latest/settings → **Users → System users → Add**
2. Naam bv. `recovery`, rol **Admin**
3. **Add assets** → full control over **zowel je app als je WhatsApp Business Account**
4. **Generate new token** → je app → expiration **Never** → permissions:
   `whatsapp_business_messaging`, `whatsapp_business_management`, `business_management`
5. Kopieer direct (wordt één keer getoond) → `META_TOKEN`

### Webhook koppelen (voor de afmeldknop)

Zonder dit werkt de afmeldknop niet: klanten tikken erop en je hoort het nooit.

1. Meta app → **WhatsApp → Configuration → Webhook → Edit**
2. Callback URL: `https://go.drivemax.nl/webhook`
3. Verify token: dezelfde waarde als `META_VERIFY_TOKEN` in Railway
4. **Verify and save** (de app moet dan al draaien, anders faalt de check)
5. Klik **Manage** en abonneer op het veld **`messages`**

## STAP 5 — Templates indienen

> **Beide templates indienen als categorie Marketing.** Meta rekent een
> "kom terug naar je winkelwagen"-bericht tot Marketing, niet tot Utility —
> Utility is voor follow-ups op iets wat de klant al gedaan heeft. Dien je hem
> toch als Utility in, dan hercategoriseert Meta hem zelf, en een patroon van
> verkeerd gelabelde templates verlaagt je account-kwaliteit, wat je verzendlimiet
> dichtknijpt. Marketing-berichten kosten per stuk en vereisen opt-in.

In Meta maak je **één template-naam** aan en voegt daar **taalversies** aan toe
(WhatsApp Manager → Message Templates → Create Template → daarna per taal "Add language").

### Body

**`checkout_reminder_1`** — categorie **Marketing**, één variabele: `{{1}}` = voornaam

| Taal | Body |
|---|---|
| Nederlands (nl) | `Hoi {{1}}, je bestelling bij Drivemax staat nog voor je klaar. Tik hieronder om hem af te ronden.` |
| Duits (de) | `Hallo {{1}}, deine Bestellung bei Drivemax wartet noch auf dich. Tippe unten, um sie abzuschließen.` |
| Pools (pl) | `Cześć {{1}}, Twoje zamówienie w Drivemax wciąż na Ciebie czeka. Kliknij poniżej, aby je dokończyć.` |
| Engels (en_GB) | `Hi {{1}}, your Drivemax order is still waiting for you. Tap below to complete it.` |

**`checkout_reminder_2`** — categorie **Marketing**, twee variabelen: `{{1}}` = voornaam, `{{2}}` = kortingscode

| Taal | Body |
|---|---|
| Nederlands (nl) | `Hoi {{1}}, je winkelwagen bij Drivemax staat nog steeds klaar. Met code {{2}} krijg je 5% extra korting. Tik hieronder om je bestelling af te ronden.` |
| Duits (de) | `Hallo {{1}}, dein Warenkorb bei Drivemax ist noch da. Mit dem Code {{2}} erhältst du 5% Extra-Rabatt. Tippe unten, um deine Bestellung abzuschließen.` |
| Pools (pl) | `Cześć {{1}}, Twój koszyk w Drivemax wciąż czeka. Z kodem {{2}} otrzymasz dodatkowe 5% rabatu. Kliknij poniżej, aby dokończyć zamówienie.` |
| Engels (en_GB) | `Hi {{1}}, your Drivemax cart is still there. Use code {{2}} for an extra 5% off. Tap below to complete your order.` |

> De body eindigt bewust op tekst en niet op een variabele: Meta keurt templates af
> die beginnen of eindigen op `{{x}}` ("dangling parameter").
>
> **Voorbeeldwaarden:** Meta vraagt bij indiening een voorbeeld per variabele.
> Gebruik `Jan` en `TERUG5`. Zonder ingevulde voorbeelden kun je niet indienen.

### Knoppen — bij beide templates, in deze volgorde

**De volgorde is niet vrijblijvend.** De code stuurt de linkcode naar knop 0 en de
afmelding naar knop 1. Draai je ze om, dan komt de code in de verkeerde knop terecht.

**Knop 1 — Visit website, type Dynamic**

URL: `https://go.drivemax.nl/r/{{1}}` · voorbeeldwaarde voor `{{1}}`: `abc23xy`

| Taal | Knoptekst |
|---|---|
| nl | `Naar mijn winkelwagen` |
| de | `Zum Warenkorb` |
| pl | `Do koszyka` |
| en_GB | `Go to my cart` |

**Knop 2 — Quick reply**

| Taal | Knoptekst |
|---|---|
| nl | `Geen berichten meer` |
| de | `Keine Nachrichten mehr` |
| pl | `Nie chcę wiadomości` |
| en_GB | `Stop these messages` |

> Laat WhatsApp Manager de combinatie van een linkknop en een antwoordknop niet toe,
> zet dan in het dashboard **"Afmeldknop meesturen"** uit en dien de templates in met
> alleen de linkknop. Klanten die zelf `stop` terugtypen worden dan nog steeds afgemeld.

### Taalbepaling (automatisch)

Land van klantadres → taal: NL/BE → Nederlands · DE/AT/CH → Duits · PL → Pools · GB/IE/US en al het overige → Engels.
Frans toevoegen voor RouteGuard later = 1 regel code + 1 template-vertaling.

## STAP 6 — Shopify custom app

1. Shopify Admin → Settings → Apps and sales channels → **Develop apps** → Create app
2. Naam: "Recovery" → Admin API scopes: **`read_orders`** EN **`read_customers`**
   (zonder `read_customers` geeft Shopify een permission-fout op het telefoonnummer en gaat er nooit een bericht uit)
3. Install → kopieer Admin API token (`shpat_...`) → `SHOPIFY_TOKEN` in Railway
4. Maak de kortingscode aan: Discounts → bv. `TERUG5`, 5%. Bestaat die niet, dan slaat
   reminder 2 zichzelf over.

## STAP 7 — Testen

1. Check `https://go.drivemax.nl/health` — moet zonder login `{"ok":true,...}` geven
2. Open je dashboard → log in met `ADMIN_USER` / `ADMIN_PASSWORD`
3. **▶ Run nu handmatig** → moet "Run klaar: 0 verstuurd (X checkouts gecheckt)" geven
4. Doe een test-checkout op drivemax.nl met je 06-nummer, reken niet af
5. Klik "Run nu" (of wacht de ingestelde wachttijd af)
6. Bericht binnen? Check dan achter elkaar:
   - staat je logo en `Drivemax` boven het bericht
   - opent de knop je eigen winkelwagen
   - verschijnt de klik in het dashboard onder "Kliks"
   - tik op de afmeldknop → "Afgemeld" in het dashboard gaat omhoog
   - klik nog eens "Run nu" → je krijgt niets meer

## Dashboard — wat je kunt instellen

- Reminder 1 en 2 aan/uit
- Wachttijden per reminder (minuten)
- Kortingscode (live aanpasbaar)
- Talen aan/uit per markt
- **Knoppen in bericht** aan/uit — moet kloppen met hoe je template in Meta staat
- **Afmeldknop meesturen** aan/uit
- **Alleen met opt-in** — alleen versturen aan klanten met marketing-toestemming in Shopify
- **Aanhef zonder voornaam** per taal — wat er in `Hoi {{1}}` komt als de klant geen naam invulde
- Handmatige run-knop
- Alles live: berichten per dag, per taal, cartwaarde, kliks, afmeldingen, recovered revenue

## Techniek (voor referentie)

- Cron: elke 15 min checkt open abandoned checkouts (laatste 3 dagen)
- Dedup via Postgres: per checkout max 1× reminder 1 en 1× reminder 2 — ook na herstart/downtime nooit dubbel
- Grace-window: carts ouder dan wachttijd + 12u worden niet meer benaderd (geen blast na downtime)
- Checkouts die alsnog afgerekend zijn verdwijnen uit Shopify's abandoned lijst → geen bericht
- Telefoonnummers per land genormaliseerd (06→+31, 0151→+49, etc.) en gemaskeerd opgeslagen
- Korte link per checkout+reminder, zodat kliks per reminder te tellen zijn
- Afmeldingen komen binnen via de Meta-webhook (knop of getypte `stop`) en gelden voor altijd,
  ongeacht welke instellingen er verder aanstaan
- Webhook-calls worden gecontroleerd op Meta's handtekening via `META_APP_SECRET`

## CK: WhatsApp pas opzeggen als

1. Alle taalversies van beide templates goedgekeurd zijn
2. Testbericht ontvangen, knop getest, afmelding getest
3. 1–2 dagen parallel gedraaid zonder fouten (Railway → service → Logs)
