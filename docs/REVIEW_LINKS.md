# Shared review links

A review link opens the exact collection revision, and optionally one finding, that a teammate looked at.

```text
/review/prj_<16 hex>/<revision id>?finding=HARDCODED_TOKEN
```

## What a link contains

Only opaque identifiers: the project id, the revision id and, optionally, a rule id. It never contains a collection name, request name, location, evidence or value, so a link is safe to paste into chat or a ticket. `buildReviewPath` throws for anything that is not an opaque id, and `parseReviewPath` rejects extra segments and unknown parameters. Individual occurrences are not addressable from a link; after opening the revision the person picks one.

## What opening it does

1. The page asks the server whether the signed-in person may open the revision (`GET /api/projects/:id/review-link/:revisionId`, read access to the project required).
2. With access, it selects the project, asks the analyzer to open that revision and lands on the Security page filtered to the rule when one was shared. The person sees the revision as saved, with the same findings, because the analysis is deterministic for the same input and policy.
3. Without a session, the page offers sign in and returns to the same link afterwards.

## No leakage

A person who is not a member, a project that does not exist, a revision that does not exist, a revision of another project and a malformed id all receive the same `404 {"error":"This review link is not available."}`. The recipient sees one page titled "This review link is not available" with three recovery steps (check the account, ask to be added or to get a fresh link, open the project library), and learns no title, count or metadata. Access follows membership: removing a member closes the link immediately.

The response for a member says whether the revision is the current one, so the page can offer the newer revision.
