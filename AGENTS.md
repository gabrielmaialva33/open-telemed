# Repository Guidelines

open-telemed is a pre-1.0, multi-clinic, white-label 1:1 teleconsultation platform for Brazil
(CFM 2.314/2022, Lei 14.510/2022, LGPD). AdonisJS 7 + Lucid/PostgreSQL + Redis, React 19 + Inertia 3,
video on LiveKit. Auth, tenants, RBAC, files and the admin shell come from the author's
`adonis-web-kit`; the product lives in `consultations`, `headless`, `consents` and `professionals`.

## Commands

Node 24 (`.nvmrc`) and pnpm 11. AdonisJS runs TypeScript directly, so ace is **`pnpm ace <cmd>`**,
never `node ace`.

```bash
docker compose up -d postgres redis mailpit livekit   # 5434, 6381, 1026/8026, 7880-7882
docker compose exec -T postgres createdb -U postgres open_telemed_test   # once, for tests
pnpm ace migration:run && pnpm ace db:seed   # seeds two demo clinics and prints logins/links/tokens
pnpm dev                                     # http://localhost:3333, HMR

pnpm lint && pnpm typecheck                  # typecheck covers backend and inertia/
pnpm test                                    # Japa unit suite only
pnpm test:e2e                                # all Japa suites: unit + functional + browser
pnpm test:ui                                 # Vitest (inertia/**); cap with --maxWorkers=4
pnpm build
```

Running a subset:

```bash
pnpm ace test functional --files="clinical_record"      # by file name or path
pnpm ace test functional --tests="<exact test title>"   # also --groups, --tags, --failed
pnpm test:ui inertia/tests/telemed/consent_form.test.tsx -t "<name>"
```

- **Every Japa run, unit included, migrates the test database and rolls it all back at the end**;
  functional and browser suites also `flushdb` Redis. Point `.env.test` (or the git-ignored
  `.env.test.local`, or shell variables, which win) only at disposable instances.
- The browser suite needs `pnpm exec playwright install chromium`, and
  `tests/browser/telemed/` needs a reachable LiveKit server (it uses fake media devices).
- Suites running at the same time each need their own database, Redis, `PORT`, LiveKit server (room
  names repeat across databases) and `VITE_HMR_PORT`. A shared Vite port fails the browser suite with
  "WebSocket closed without opened."
- `pnpm format` rewrites the whole repo; prefer `pnpm exec prettier --write <files>`.
  `lint:fix` skips `inertia/`, `commands/` and `database/`.
- `typescript` is aliased to TS 6 because typescript-eslint cannot use the TS 7 API; TS 7 is
  installed as `typescript-native` and owns the `tsc` binary. Do not merge the two entries until
  typescript-eslint supports TS 7.

Operational commands (`commands/`): `permission:sync`, `telemed:dispatch-webhooks`,
`telemed:close-videos`, `telemed:configure-headless`, `telemed:map-doctor`,
`telemed:prune-assertions`. `telemed:maintenance` runs the recovery ones together (`--interval=60` keeps
it running). Webhook delivery needs a worker: `pnpm ace queue:listen --queue=consultation-webhooks`.

## Code layout rules

- Backend code is modular: `app/modules/<domain>/{controllers,services,repositories,models,validators}`
  plus a `routes.ts` imported by `start/routes.ts`. Cross-cutting code is in `app/shared/`, typed
  errors in `app/exceptions/`. Flow is controller → service → repository → model with `@inject()`.
- `make:*` generators write to the default Adonis layout, which is wrong here. Move the output into
  the module and fix its imports, or copy a sibling module's shape.
- Import through the `package.json` aliases (`#modules/*`, `#shared/*`, `#exceptions/*`, `#start/*`,
  `#config/*`, `#database/*`, `#providers/*`, `#tests/*`), never `../../`. In `inertia/` use `~/`.
  Per-layer aliases such as `#models/*` and `#controllers/*` were removed;
  `.github/copilot-instructions.md` still shows them and is outdated.
- **Migrations before 1.0:** change the original `create_*` migration and recreate the dev/test
  database (`pnpm ace migration:fresh --force`). Add a migration only for a genuinely new table.
  Trigger functions survive `migration:fresh`, so always use `CREATE OR REPLACE FUNCTION`.
- PostgreSQL is required in practice (triggers, `jsonb` operators), despite the `sqlite` connection
  in `config/database.ts`.
- API changes go in `docs/openapi.yaml` (served at `/docs`); tests check responses against it with
  `assertAgainstApiSpec`. `README.md` and the `docs/*.md` files have a `.pt.md` twin to keep in sync.
- User-facing text and clinical error messages are in pt-BR.

## Consultation core

State machine: `scheduled → waiting → in_progress → ended`, or `cancelled`. The patient's consent
moves it to `waiting`, the doctor's admission to `in_progress`, and ending requires an outcome
(`completed`, `referred_in_person`, `patient_declined`, `no_show`). Cancelling is refused once in
progress. `ConsultationService` owns the transitions, except consent (`PatientService.accept`).

Every transition follows the same pattern, and new ones must too:

1. Open a transaction and load the consultation through `ConsultationRepository.find(tenantId, id, trx)`,
   which takes `FOR UPDATE`. The consultation row is always the first lock (closures come after).
2. For doctor and patient actions, **re-authorize inside the lock** with an `authorize(locked, trx)`
   callback; the check made before the transaction can be stale.
3. Mutate, then call `ConsultationEventService.status()` in the same transaction. It bumps
   `revision`, writes the audit log and inserts the webhook into the `webhook_deliveries` outbox.
4. After commit, call `dispatchPending({ consultationId })`. It never throws and waits at most 2 s for
   the queue; what is left stays in the outbox for `telemed:maintenance`. Deliveries that used up
   `WEBHOOK_MAX_ATTEMPTS` are skipped until `telemed:dispatch-webhooks --exhausted`.

**Immutable records.** `ClinicalRecordService` freezes `professional_snapshot` at admission (or at a
no-show decision) and `outcome_author` at the end. PostgreSQL triggers reject changes to those, to
`consents`, to `consent_texts` and to consultation rows in `audit_logs`. A new consent text is a new
version (`ConsentTextService.publish`), never an edit.

**Video.** `VideoService` (`app/shared/services/`) issues 60 s tokens for room
`t{tenantId}-{consultationId}`, only when the consultation is in progress, admitted and consented.
LiveKit receives nothing but the first name and the role. Ending inserts a `video_closures` row in
the same transaction, then tries to close the room; failures are retried by `telemed:close-videos`.
`LIVEKIT_REVOCATION_MODE=self_hosted` only deletes the room, so `tokens_revoked` stays false; `cloud`
revokes tokens explicitly. LiveKit webhooks (`LivekitWebhookService`) are operational evidence and
never set a clinical outcome.

## Who can do what

Four entry points share the same services:

| Entry           | Routes                                   | Authentication                                                         |
| --------------- | ---------------------------------------- | ---------------------------------------------------------------------- |
| Panel           | `/consultations/*` (Inertia)             | `jwt` guard (cookie) + tenant                                          |
| Patient         | `/c`, `/patient/*` (dev: `/t/:slug/...`) | No account: link secret in the URL `#fragment` swapped for a cookie    |
| Integrator API  | `/api/v1/consultations/*`                | `api` guard; needs both the token ability and the permission           |
| Headless engine | `/api/v1/headless/{doctor,patient}/*`    | Integrator token + doctor assertion (RS256 JWT) or `X-Patient-Session` |

- `ConsultationAccessService` is the gate. **Only the assigned professional can attend**
  (admit, get a video token, end): being owner, admin or root is not enough, and an API token alone
  never is. Managers (`owner`/`admin` in `user_tenants`) see the whole
  clinic; doctors see their own consultations.
- **Headless clinics** (a row in `headless_connections`) are served by the integrator's own UI.
  Patient links point to its URL, `doctor_url` is `null`, and panel attendance and the public patient
  flow are blocked. Doctor assertions live at most 60 s, are bound to one consultation and action,
  and are single use (`headless_nonces`). Patient code takes a `PatientTransport` when headless.
- Clinical default permissions are in `permissions/support/clinical_role_permissions.ts`. After
  changing defaults, run `permission:sync`. Existing API tokens do not gain new abilities.

## Tenancy

- A tenant is a clinic. Users and tenants are N:N (`user_tenants.role`); roles, permissions and audit
  logs are global.
- Tenant tables have a non-null `tenant_id`, and every query must filter by `ctx.tenant.id`. Use
  `middleware.tenant({ required: true })`. It resolves `x-tenant-id`, then the JWT `tenantId` claim,
  then the user's first active tenant, and always checks membership. Another clinic's resource
  answers 404.
- Public pages have no user, so `PublicClinicService` resolves the clinic from the `Host` header
  against `tenants.custom_hosts` and `PLATFORM_HOSTS`. `X-Forwarded-Host` counts only with
  `TRUST_PROXY=true`.

## Patient data

- Never log or return raw database or provider errors: they can carry patient data or tokens.
  `app/exceptions/handler.ts` sanitizes clinical routes through a URL regex, so **add new clinical
  route prefixes to `isClinicalRequest`**. Patient and headless routes also send `no-store` and
  `no-referrer`.
- `InertiaMiddleware.share` returns no shared props on patient pages; keep account data out of them.
- Link and session secrets are stored only as SHA-256 hashes; webhook secrets are encrypted.
- Webhook destinations must be in `WEBHOOK_ALLOWED_ORIGINS`, which is set by the operator, not the clinic.

## Frontend

- Telemed pages are in `inertia/pages/telemed/`, their components in `inertia/components/telemed/`.
  Call the backend there with `telemedRequest` (handles CSRF), not `useApi`/`ApiClient`, which target
  `/api/v1`.
- Pages are server-rendered (`inertia/app/ssr.tsx`): do not touch `window` during render.
- Prefer `inertia/components/ui/` (kebab-case, shadcn-style); `ui/core/` is legacy.
- `inertia/components/metronic/` and `inertia/css/metronic/` derive from Metronic, which has a
  commercial license not covered by the AGPL. Keep derived code inside those folders.

## Style, tests and commits

- TypeScript is strict. Two-space indentation, LF, snake_case filenames, PascalCase classes and React
  components, camelCase functions and variables. Follow neighboring modules.
- Backend tests are `*.spec.ts` under `tests/{unit,functional,browser}/`; frontend tests are
  `*.test.ts(x)` under `inertia/tests/`. Add regression coverage in the closest matching suite.
- Conventional Commits with a scope: `feat(ui): ...`, `fix(auth): ...`, `chore(ci): ...`. Pull requests
  explain impact, call out migrations and environment changes, include screenshots for UI work and
  report lint, typecheck, test and build results.

## Further reading

`docs/spec-telemed.md` (product spec), `docs/brazil-telemedicine-rules.md` (regulation),
`docs/clinicafacil-integration.md` (integrator contract), `docs/headless-report.md` (headless threat
model and decisions), `CONTRIBUTING.md` (PR and commit conventions).
