/**
 * Setup files for one project: a CI job and a policy file, from four answers. Only names are ever asked for or written;
 * there is no field for a secret value.
 */
export const PLATFORMS = ['github', 'gitlab', 'azure'] as const
export type Platform = (typeof PLATFORMS)[number]
export const GATES = ['critical', 'warning', 'info', 'none'] as const
export type Gate = (typeof GATES)[number]

export interface SetupAnswers {
  platform: Platform
  /** Folder with the collections, relative to the repository root. */
  path: string
  gate: Gate
  /** GitHub only: code scanning needs a public repository or GitHub Advanced Security. */
  codeScanning: boolean
  /** Release tag the job pins, e.g. `v0.5.38`. */
  version: string
}

export interface SetupPlan {
  files: Array<{ path: string; content: string }>
  permissions: string[]
  /** Names only. */
  secrets: string[]
  notes: string[]
}

const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w ./-]{1,200}$/u

export function checkAnswers(answers: SetupAnswers): string[] {
  const errors: string[] = []
  if (!PLATFORMS.includes(answers.platform)) errors.push(`platform must be one of ${PLATFORMS.join(', ')}`)
  if (!SAFE_PATH.test(answers.path)) errors.push('path must be a folder inside the repository (letters, digits, spaces, . _ - /)')
  if (!GATES.includes(answers.gate)) errors.push(`gate must be one of ${GATES.join(', ')}`)
  if (!/^v\d+\.\d+\.\d+$/.test(answers.version)) errors.push('version must be a release tag such as v0.5.38')
  return errors
}

const quote = (value: string) => `'${value.replace(/'/g, "''")}'`

function github({ path, gate, codeScanning, version }: SetupAnswers): string {
  const reports = codeScanning
    ? `          sarif-output: postscope.sarif
          junit-output: postscope.xml
`
    : `          junit-output: postscope.xml
          html-output: postscope.html
`
  const upload = codeScanning
    ? `      - name: Upload to code scanning
        if: always() && hashFiles('postscope.sarif') != ''
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: postscope.sarif
          category: postscope
`
    : ''
  return `name: PostScope

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read
${codeScanning ? '  security-events: write\n' : ''}
jobs:
  postscope:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false

      - name: Scan Postman collections
        uses: winksen/Postscope-App@${version}
        with:
          path: ${quote(path)}
          fail-on: ${gate}
${reports}
${upload}
      - name: Keep the reports
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: postscope-report
          path: |
            postscope.*
          retention-days: 14
`
}

const BUILD = (version: string, dir: string) => [
  `git clone --depth 1 --branch ${version} https://github.com/winksen/Postscope-App.git ${dir}`,
  `npm --prefix ${dir} ci`,
  `npm --prefix ${dir} run build:node`,
]

function gitlab({ path, gate, version }: SetupAnswers): string {
  return `postscope:
  image: node:22-alpine
  stage: test
  script:
    - apk add --no-cache git
${BUILD(version, '/tmp/postscope')
  .map((line) => `    - ${line}`)
  .join('\n')}
    - ${quote(`node /tmp/postscope/dist-node/cli.js scan "${path}" --fail-on ${gate} --report junit=postscope.xml --report html=postscope.html`)}
  artifacts:
    when: always
    expire_in: 14 days
    paths:
      - postscope.html
    reports:
      junit: postscope.xml
`
}

function azure({ path, gate, version }: SetupAnswers): string {
  const dir = '"$(Agent.TempDirectory)/postscope"'
  return `trigger:
  branches:
    include: [main]

pool:
  vmImage: ubuntu-latest

steps:
  - task: NodeTool@0
    inputs:
      versionSpec: '22.x'

  - script: |
${BUILD(version, dir)
  .map((line) => `      ${line}`)
  .join('\n')}
    displayName: Build PostScope

  - script: ${quote(`node ${dir}/dist-node/cli.js scan "${path}" --fail-on ${gate} --report junit=postscope.xml --report html=postscope.html`)}
    displayName: Scan Postman collections

  - task: PublishTestResults@2
    condition: always()
    inputs:
      testResultsFormat: JUnit
      testResultsFiles: postscope.xml

  - task: PublishPipelineArtifact@1
    condition: always()
    inputs:
      targetPath: postscope.html
      artifact: postscope-report
`
}

export function planSetup(answers: SetupAnswers): SetupPlan {
  const errors = checkAnswers(answers)
  if (errors.length) throw new Error(errors.join('; '))
  const file = { github: '.github/workflows/postscope.yml', gitlab: '.gitlab-ci.postscope.yml', azure: 'azure-pipelines.postscope.yml' }
  const notes: string[] = []
  if (answers.platform === 'gitlab') notes.push('Include the file from .gitlab-ci.yml with `include: .gitlab-ci.postscope.yml`.')
  if (answers.platform === 'github' && !answers.codeScanning)
    notes.push('Code scanning is off, so results are kept as HTML and JUnit reports on the run.')
  const permissions =
    answers.platform === 'github'
      ? ['contents: read', ...(answers.codeScanning ? ['security-events: write'] : [])]
      : ['Read access to the repository']
  return {
    files: [
      { path: file[answers.platform], content: { github, gitlab, azure }[answers.platform](answers) },
      { path: '.postscope.json', content: `${JSON.stringify({ policyVersion: 1 }, null, 2)}\n` },
    ],
    permissions,
    secrets: [],
    notes,
  }
}
