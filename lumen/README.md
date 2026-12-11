# Flashz

Spaced repetition flashcards, like Anki, in a flat black-and-white style. A plain website: it runs in any browser, works offline, and can be installed like an app.

## Run it on your computer

You need Node.js (already installed on this Mac in `~/.local/node`). Open Terminal in this folder:

```bash
npm install
```

```bash
npm run dev
```

Open the address it prints (usually http://localhost:5173). Changes to the files show up as you save.

To build the finished site into the `dist` folder and try it exactly as visitors will:

```bash
npm run build
```

```bash
npm run preview
```

## Where cards are saved

1. **On the device, always.** Cards live in the browser's database (IndexedDB), so studying is instant and works without internet. The app asks the browser to keep this data rather than clearing it to save space.
2. **Backup file, always available.** "Export backup" on the home screen saves a `.json` file. "Restore backup" loads it back, on this or any other browser. This is what protects people who clear their browser data when cloud backup isn't set up.
3. **Cloud backup, optional.** With Supabase set up (below), every visitor gets an account automatically, with no sign-up needed. Changes back up a couple of seconds after each review. "Add email" keeps that account so it can be restored after clearing the browser or on another device, using a sign-in link sent by email.

Without Supabase settings the app runs with options 1 and 2 only.

## Turn on cloud backup (Supabase, free tier)

1. Create a project at supabase.com.
2. Open **SQL Editor → New query**, paste the contents of `supabase/schema.sql`, and run it. This creates the `decks`, `cards` and `stats` tables. Each person can only read and write their own rows.
3. **Authentication → Sign In / Providers:** turn on **Allow anonymous sign-ins**. Leave **Email** on.
4. **Authentication → URL Configuration:** set **Site URL** to your site's address (for example `https://flashz.example.com`). Add `http://localhost:5173` and `http://localhost:4173` under **Redirect URLs** for testing.
5. Copy `.env.example` to `.env` and fill in the **Project URL** and the **publishable key** (`sb_publishable_…`) from **Project Settings → API Keys**. The publishable key is meant to be public, and row level security protects the data.
6. Run `npm run build` again. On your host, set the same two values as environment variables.

Consider turning on CAPTCHA in Supabase (Authentication → Attack Protection) if the site gets busy, since anonymous sign-ins let anyone create an account.

## Sign-in page (Google, email)

With Supabase set up, new visitors see a sign-in page first. People who already use the app go straight in, and "Continue without an account" keeps the old no-account option.

- **Email** works as soon as Supabase is set up. Supabase's built-in email sender only delivers to members of your Supabase organization and sends just a few emails an hour, so before real users sign up, add your own email service under **Authentication → Emails → SMTP Settings** (Resend, Postmark, Brevo and others work).
- The **Google** button says "isn't switched on yet" until you turn it on:
  - **Google:** in Google Cloud Console, go to **APIs & Services → Credentials → Create credentials → OAuth client ID** (type "Web application"). Add `https://<your-project>.supabase.co/auth/v1/callback` as an authorized redirect URI. Paste the client ID and secret into Supabase under **Authentication → Sign In / Providers → Google**.

## AI cards from notes (OpenRouter)

"Make cards from notes" sends pasted notes or a study guide to the `make-cards` Supabase Edge Function, which asks an AI model on OpenRouter to write the cards. The person checks the cards before they're added. Notes can be pasted or opened from a PDF, Word (.docx) or text file; the file is read in the browser with pdf.js and fflate, and only its text is sent. Scanned PDFs (pictures of pages, no text layer) and old .doc files aren't supported. It needs cloud backup (above) set up, and the person signed in or continuing as a guest.

1. At openrouter.ai, add credit and create a key under **Keys**. Set a **credit limit** on the key so a bug or misuse can't run up a bill.
2. In Supabase, go to **Edge Functions → Secrets** and add `OPENROUTER_API_KEY` with the key. Optionally add `OPENROUTER_MODEL` to use a different model (default `anthropic/claude-haiku-5.5`; any model id from openrouter.ai/models works).
3. Deploy the function. Either:
   - **Dashboard:** **Edge Functions → Deploy a new function → Via Editor**, name it `make-cards`, paste `supabase/functions/make-cards/index.ts`, and deploy. Or
   - **Command line:** `npx supabase login`, then `npx supabase functions deploy make-cards --project-ref <your-project-ref>`.

The key stays on Supabase's server and never reaches the browser. Long notes are split into parts of about 12,000 characters (up to 150,000 characters in all). Anonymous guests can use it too, so before the site goes public, consider a daily limit per person.

## Music panel

The 🎵 button opens a panel that plays Spotify or YouTube Music. Pasting a link works with no setup. Searching (YouTube only) goes through the `music-search` Supabase Edge Function, which needs a key from Google. It needs cloud backup (above) set up, and the person signed in or continuing as a guest.

1. **Spotify:** search is switched off (`SEARCHABLE` in `src/music.js`). Since December 2026 Spotify developer apps need Premium, and a public site needs Business access (a company and a review). Pasted Spotify links still play. If you get access, add `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` as secrets, show the Spotify logo and a link back on each result (Spotify's display rules), and set `spotify:true`.
2. **YouTube:** in Google Cloud Console (project FLASHZ), go to **APIs & Services → Library**, find **YouTube Data API v3** and click **Enable**. Then **Credentials → Create credentials → API key**. Edit the key and, under **API restrictions**, choose **Restrict key** and pick only **YouTube Data API v3**. (Don't add a website restriction: the key is used from Supabase's server, not the website.)
3. In Supabase, go to **Edge Functions → Secrets** and add `YOUTUBE_API_KEY` with the key.
4. In Supabase, open the **SQL Editor** and run the `music_search_cache` part at the end of `supabase/schema.sql`. This keeps search answers for a day. Search works without it, but YouTube's allowance runs out sooner.
5. Deploy the function the same way as `make-cards`: **Edge Functions → Deploy a new function → Via Editor**, name it `music-search`, paste `supabase/functions/music-search/index.ts`, and deploy.

YouTube's free allowance is 10,000 units a day and each search costs 100, so about 100 fresh searches a day for the whole site (repeat searches come from the cache). Each person can make 40 fresh searches an hour.

## Put it online

Any static host works. The build output is the `dist` folder.

- **Netlify:** run `npm run build`, then drag the `dist` folder onto app.netlify.com/drop. Or connect a Git repository with build command `npm run build` and publish folder `dist`.
- **Cloudflare Pages / Vercel:** connect the repository. The framework preset is "Vite", the build command is `npm run build` and the output is `dist`.

Add `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` as environment variables on the host if you use cloud backup.

## Moving cards from the Claude version

In the Claude artifact, open a deck, press **Copy all**, then in this app press **Import** and paste. The cards come across as new cards, so their review progress starts again.

## Files

- `index.html`: the page shell
- `src/main.js`: the app (screens, scheduler, storage and sync, globe)
- `src/style.css`: the design
- `supabase/schema.sql`: database setup for cloud backup
- `vite.config.js`: build and offline/install settings
- `public/`: app icons
