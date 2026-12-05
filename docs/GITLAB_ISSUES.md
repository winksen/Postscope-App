# GitLab issue handoff

The same handoff as `GITHUB_ISSUES.md`, for GitLab.com and self-managed GitLab. The publisher, the redacted issue text, the preview digest, the marker and the rule that local findings never change are shared (`server/issuePublisher.ts`); this page covers what is specific to GitLab. The code is `server/gitlabIssues.ts` and `server/pinnedHttp.ts`.

## Setting it up (operator)

```text
GITLAB_ISSUE_TARGETS=[{"project":"prj_0123456789abcdef","host":"gitlab.corp.example","path":"platform/api-specs","token":"<project access token>"}]
```

- Each entry ties one PostScope project to one GitLab project. The list is the allowlist: nothing else is reachable.
- Use a project access token for that one GitLab project with the `api` scope and the Reporter role (enough to create and edit issues), not a personal or group token.
- `host` defaults to `gitlab.com`. A self-managed instance is named here.
- The token lives in the environment of the server. It is never stored in the database, shown or returned, and is removed from any error text.

## Using it

The API is the one in `GITHUB_ISSUES.md` with `"provider": "gitlab"` and the repository written `host/group/project` (nested groups are fine: `gitlab.com/group/sub/project`). Preview first, then publish with the preview digest.

## One issue per finding

Issues carry the `postscope` label and the hidden marker. A second publication updates the issue it made. A GitLab project is addressed by its issue `iid`. If a network failure or a rate limit hit after GitLab created an issue, the next publication finds it by its marker and adopts it, so no duplicate is made. A closed issue is left closed and a deleted one is reported; the finding here is unchanged either way.

## Network policy for self-managed hosts

A self-managed GitLab is often on a private network, so the outbound rules matter:

- https only, the configured host only, no credentials in the address, no redirects, a 15 second timeout and a 2 MB cap on answers.
- The host name is resolved once. Every address must be public, and a name with one public and one private answer is refused as a rebinding attempt. The connection is made to the address that was checked.
- A host in a private network is reachable only when the operator lists it in `WEBHOOK_INTERNAL_HOSTS`, the same explicit internal-integration policy webhooks use. Without that, publishing says "Not sent: ..." and makes no request.

## Failures

A refused credential (401, 403), a missing project (404), a rate limit (429, with the retry time when GitLab sends `Retry-After`), a rejected issue (400, 422), a redirect and an outage (5xx, no answer) each stop the run with the reason. Completed items are reported and a rerun continues without duplicates.
