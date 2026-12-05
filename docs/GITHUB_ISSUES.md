# GitHub issue handoff

A project administrator can turn selected findings into GitHub issues. It is always an explicit act, it sends no evidence, and whatever GitHub does, the finding in PostScope stays as it is. The code is `server/githubIssues.ts` and `src/lib/issueHandoff.ts`.

## Setting it up (operator)

```text
GITHUB_ISSUE_REPOS=acme/api-specs
GITHUB_ISSUE_TOKENS=prj_0123456789abcdef:acme/api-specs:<fine-grained token>
```

- The allowlist names the repositories issues may go to. A repository that is not on it is refused.
- The credential is per project and repository. Create a fine-grained personal access token or a GitHub App installation token restricted to that one repository, with only the **Issues** read and write permission. Nothing else is needed, and a broader token should not be used.
- Both are held in the environment of the server. They are never stored in the database, shown or returned.
- Only `https://api.github.com` is contacted, redirects are not followed, requests time out after 15 seconds, and the token is removed from any error text.

## Publishing (administrator)

1. `POST /api/projects/<id>/issues/preview` with `{repo, workflowIds}` (at most 25 findings). The answer lists, for each finding, the exact title and body and what would happen: `create`, `update`, `unchanged` or `closed-remotely`. It returns a `digest`.
2. `POST /api/projects/<id>/issues/publish` with the same `repo` and `workflowIds` and the `previewDigest`. If what would be published differs from what was previewed, the answer is 409 and nothing is sent.

`GET /api/projects/<id>/issues` lists the links between findings and issues.

## What an issue contains

The title and body come from the rule catalog: severity, category, the rule and why it matters, the recommended fix, and the finding reference (`fo1_...`). There is no request name, no location, no evidence preview, no value and no collection name, and the text is refused if it matches a secret pattern. People working the issue sign in to PostScope to see where it occurs. A hidden marker ties the issue to the finding.

## One issue per finding

- The link is kept per project, repository and finding. Publishing again updates the same issue (`updated`), or leaves it (`unchanged`), and never opens a second one.
- If a response was lost after GitHub created the issue, the next publication finds it by its marker among the issues labelled `postscope` and links it (`adopted`) instead of creating another.
- An issue that was closed on GitHub is left closed. It is not reopened or recreated, and the outcome says so (`closed-remotely`).
- An issue that was deleted on GitHub is reported as failed; the link and the finding are kept.

## When something goes wrong

A refused credential or missing permission, a rate limit (with the retry time when GitHub gives one), a missing repository or an outage stops the run and says why; what was already done is reported. None of this changes a finding, its status, owner or history, and a rerun continues without duplicates.
