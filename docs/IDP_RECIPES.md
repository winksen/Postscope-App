# Identity provider recipes

Two worked setups for team sign-in with OpenID Connect: Keycloak and Microsoft Entra ID. Any provider that supports the authorization code flow with PKCE, publishes `/.well-known/openid-configuration` and can put a groups claim in the ID token works the same way. Provider setup is optional: browser only use and the CLI need none of this.

Both recipes use the same PostScope settings (see the OIDC rows in [DEPLOYMENT.md](DEPLOYMENT.md)). Put the secret in your orchestrator's secret store, not in a committed file; the values below are placeholders.

```text
LOGGING_MODE=on
OIDC_ISSUER=https://idp.example.com/realms/team
OIDC_CLIENT_ID=postscope
OIDC_CLIENT_SECRET=change-me-from-your-secret-store
OIDC_PUBLIC_URL=https://postscope.example.com
OIDC_GROUPS_CLAIM=groups
TEAM_ADMINS=first.admin@example.com
```

## What both setups need

- **TLS in front of PostScope.** `OIDC_PUBLIC_URL` must be an https address (plain http is accepted for `localhost` only). The proxy that terminates TLS forwards to PostScope on port 3010; PostScope marks its cookies `Secure` and `__Host-` because of the https public URL.
- **The callback address** `https://postscope.example.com/auth/callback` registered exactly at the provider (scheme, host, port and path must match).
- **A confidential client** with a client secret, the authorization code flow and PKCE (S256).
- **Scopes** `openid email profile`. The email claim becomes the person's display name and the address administrators use to add them to a project.
- **A groups claim** in the ID token if you want to map groups to project roles.
- **A first administrator.** Set `TEAM_ADMINS` to their email, or set `BOOTSTRAP_TOKEN` once and call `POST /api/bootstrap` with it while signed in. That administrator creates projects and adds people on the Team page (`/team`).

## Keycloak

1. Create a realm (for example `team`) or use an existing one. The issuer is `https://<keycloak host>/realms/<realm>`.
2. **Clients > Create client.** Client type `OpenID Connect`, client ID `postscope`. Turn **Client authentication** on and keep only **Standard flow** enabled.
3. **Valid redirect URIs:** `https://postscope.example.com/auth/callback`. **Valid post logout redirect URIs:** `https://postscope.example.com/`. **Web origins:** leave empty.
4. **Credentials** tab: copy the client secret into `OIDC_CLIENT_SECRET`.
5. **Advanced > Proof Key for Code Exchange Code Challenge Method:** `S256`.
6. **Client scopes > postscope-dedicated > Add mapper > By configuration > Group Membership.** Token claim name `groups`, **Full group path** off, **Add to ID token** on. Without this mapper PostScope sees no groups.
7. Create groups (for example `payments-dev`) and assign people. In PostScope, a project administrator maps the group to a role on the Team page (Add > Group).

Logout: PostScope ends its own session and then offers Keycloak's end-session address, so the Keycloak session ends too and the person returns to the PostScope address.

## Microsoft Entra ID

1. **App registrations > New registration.** Supported account types: your directory only. Redirect URI, platform **Web**: `https://postscope.example.com/auth/callback`.
2. **Certificates & secrets > New client secret.** Copy the secret value (not the secret ID) into `OIDC_CLIENT_SECRET`.
3. The issuer is `https://login.microsoftonline.com/<tenant id>/v2.0`. The client ID is the **Application (client) ID**.
4. **Token configuration > Add optional claim > ID > email.** Then **Add groups claim**, choose **Groups assigned to the application** and emit group IDs (object IDs) or, if your tenant allows, cloud-only group names. Use the same value you will type on the Team page.
5. **Manifest:** set `"requestedAccessTokenVersion": 2` under the app's API settings if you also see v1 issuers in tokens; PostScope requires the issuer in the token to equal `OIDC_ISSUER` exactly.
6. **Enterprise applications > Users and groups:** assign the groups that may sign in. Unassigned people are refused by Entra before PostScope sees them.

Entra sends at most 200 groups in a token. A person above that limit gets a "group overage" token without the list; PostScope then sees no groups, so assign only the groups the application needs (step 4).

Logout: Entra supports the end-session address from its discovery document, so signing out of PostScope also ends the Entra session.

## Checking the setup

1. Start PostScope; a wrong setting stops it with an `OIDC_INVALID` message that names the setting and never prints the secret.
2. Open `https://postscope.example.com/team`. You are sent to the provider, sign in, and come back signed in.
3. As the first administrator, create a project and add a colleague by email. Have them sign in: they see the project with the role you gave. Someone not added sees nothing and cannot tell the project exists.
4. Remove the colleague. Their sessions end at once; their next sign-in shows no project.
5. Disable the account at the provider. The existing session lasts until the claims interval (`OIDC_CLAIMS_MAX_AGE_MINUTES`, 15 minutes by default) runs out, then the app asks for a new sign-in, which the provider refuses.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| PostScope refuses to start with `OIDC_INVALID` | A setting is missing or not https; the message names it. `OIDC_ISSUER` and `OIDC_PUBLIC_URL` must be https unless they point at `localhost`. |
| After sign-in: "rejected by the identity provider or failed validation" | The ID token's issuer, audience or nonce did not match. The issuer must equal `OIDC_ISSUER` character for character (watch the trailing slash and the Entra v1 and v2 issuers). The client ID must be the token's audience. |
| The provider shows "invalid redirect URI" | The registered callback differs from `<OIDC_PUBLIC_URL>/auth/callback`. Register exactly that. |
| Signed in, but "the sign-in attempt does not belong to this browser" | The login cookie was lost between starting and finishing sign-in: a proxy that strips `Set-Cookie`, a second PostScope instance behind a load balancer without sticky routing (sessions live in one process), or a different host name than `OIDC_PUBLIC_URL`. |
| Signed in but projects are empty | The groups claim is missing. Check the mapper (Keycloak) or the groups claim (Entra), and `OIDC_GROUPS_CLAIM`. Add people by email instead of by group to confirm the rest works. |
| Sign-in loops back to the provider | Cookies are not stored: `OIDC_PUBLIC_URL` says https but the browser reaches PostScope over http, or a proxy removes the `Secure` cookie. Use https end to end at the browser. |
| 401 with `reason: refresh` | Normal: the claims interval ran out and the app signs the person in again. |
| Clock errors on the ID token | The server clock is off by more than a few minutes. Fix time synchronization. |

PostScope keeps sessions in memory, so a restart signs everyone out and run a single instance until a shared session store exists.
