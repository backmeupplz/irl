# IRL

Plan real-life meetups with friends anywhere in Canada: anyone signed in with their email can start a meetup, suggest times and places, vote on them, see the weather for each time, RSVP and comment. No profiles, just emails.

- `web/index.html`: the whole frontend, one static page, live at https://irl.webly.site (Webly). Weather and city search come from [Open-Meteo](https://open-meteo.com) straight from the browser.
- `api/`: Bun + SQLite API (hosted on Hetzner through Tugport at `irl-api.borodutch.com`, behind Cloudflare). Sign-in is a 6-digit code mailed through Mailgun.

## Deploys

Pushing to `main` deploys whatever changed:

- `web/**`: `.forgejo/workflows/web.yml` uploads `web/` to the Webly site and publishes it (repo secret `WEBLY_API_KEY`, a key scoped to that one site).
- `api/**`: Tugport rebuilds and restarts the `irl.api` service on its own (Forgejo push hook); `.forgejo/workflows/api.yml` runs the tests.

## Run locally

```sh
cd api && bun test && bun server.ts   # API on :8080; without MAILGUN_API_KEY the code is printed to the console
cd web && python3 -m http.server 8000 # open http://localhost:8000
```

API env: `DATA_DIR`, `PORT`, `ORIGINS` (comma-separated allowed frontend origins), `MAILGUN_API_KEY`, `MAILGUN_DOMAIN`, `MAIL_FROM`.

Times are stored as wall-clock strings in the meetup city's own time zone, which is also the time zone Open-Meteo's hourly forecast uses, so the two line up without conversion.

## License

MIT
