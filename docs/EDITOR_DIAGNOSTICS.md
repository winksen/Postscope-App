# Editor diagnostics

`postscope diagnostics` prints one line per problem, so an editor task can jump to it:

```bash
postscope diagnostics api.postman_collection.json openapi.yaml bruno/payments
```

```text
<file>:<line>:<column>: <error|warning|info> <RULE>: <title>. <remediation>
```

Critical findings are `error`. Values are never printed. Postman exports and Bruno folders are audited with the project
policy; OpenAPI documents are checked for examples that break their schema. `--json` prints the same data as JSON.
Exit code 1 means at least one `error`, 2 a usage or input error.

## VS Code task

```json
{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "PostScope diagnostics",
      "type": "shell",
      "command": "npm run --silent scan -- diagnostics \"${file}\"",
      "problemMatcher": {
        "owner": "postscope",
        "fileLocation": ["autoDetect", "${workspaceFolder}"],
        "pattern": {
          "regexp": "^(.*?):(\\d+):(\\d+): (error|warning|info) (\\S+): (.*)$",
          "file": 1,
          "line": 2,
          "column": 3,
          "severity": 4,
          "code": 5,
          "message": 6
        }
      }
    }
  ]
}
```
