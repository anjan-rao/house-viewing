# House Viewing

A phone app for scoring houses during viewings. Data lives in a Google Sheet (the House Viewing Scorecard). Edits are saved on the phone first and sync when online; clashing edits are never overwritten, the app asks which to keep. Every change is logged in the Sheet's **Sync log** tab with who, when and which phone.

## One-time setup

1. **Google Sheet**: the scorecard, converted to Google Sheets, shared (Editor) with everyone who uses the app.
2. **Google Cloud sign-in key** (once, by the Sheet's owner):
   1. Go to https://console.cloud.google.com, create a project (e.g. "House Viewing").
   2. *APIs & Services → Library*: enable **Google Sheets API** and **Google Drive API**.
   3. *APIs & Services → OAuth consent screen*: type **External**, app name "House Viewing", your email; add both of your Google accounts under **Test users**.
   4. *APIs & Services → Credentials → Create credentials → OAuth client ID*: type **Web application**; under **Authorised JavaScript origins** add `https://anjan-rao.github.io`.
   5. Copy the **Client ID** (ends in `apps.googleusercontent.com`).
3. **On each phone**: open the app in Chrome, paste the Client ID and the Sheet link, name the phone, tap *Save and sign in*. Then Chrome menu → *Add to Home screen* (or *Install app*).

## Good to know

- The compass works in Chrome on Android. Without it, tap the squares or add a floor-plan photo.
- Floor-plan photos are saved to the uploader's Google Drive and readable by anyone with the link, so both phones can show them.
- Google sign-in lasts about an hour; after that the app asks you to tap *Sign in* before it can sync. Edits made meanwhile wait safely on the phone.
- New houses: duplicate the Template tab in the Sheet and name it "House 4", "House 5"…
