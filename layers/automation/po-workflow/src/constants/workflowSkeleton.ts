export const WORKFLOW_SKELETON = `# Po workflow definition
# Every commented field below is supported by the workflow schema. Remove comments
# and replace the examples with values for this workflow.

name: Untitled workflow
description: Describe the workflow purpose and when to use it.
tags: []

# workspace: default
# runner: codex
# imports:
#   - ./shared.workflow.yml
# system-prompt: |
#   Shared instructions for every workflow job.
# max-workflows: 1
# keybindings:
#   STOP: ctrl+c

# on:
#   workflow_dispatch:
#     inputs:
#       target:
#         description: Optional target name.
#         required: false
#         default: default
#         type: string
#         options: [default, staging]
#   agent_decision:
#     steps:
#       - name: Decide whether to run
#         run: echo "Define the decision command here."

# commands:
#   claude: ./claude.sh --model {{ model | shell }} --append-system-prompt {{ systemPrompt | shell }} {{ prompt | shell }}
#   pi:
#     inProcess: true
#     run: ./pi.sh --model {{ model | shell }} --thinking {{ thinking | shell }} {{ prompt | shell }}
# choices:
#   default:
#     model: openai-codex/gpt-6-sol
#     thinking: medium
#     claude: { model: sonnet }

# env:
#   SHARED_VALUE: example

# run-directory:
#   description: Durable outputs produced while this workflow runs.
#   entries:
#     - path: reports/result.md
#       kind: file
#       description: Final result for the example job.
#       produced-by: [example]
#       initial-content: |
#         # Result
#     - path: evidence
#       kind: directory
#       description: Supporting evidence files.

# pre:
#   services:
#     - name: local-service
#       run: pnpm dev
#       env:
#         NODE_ENV: development
#       working-directory: apps/example
#       ready-check: http://127.0.0.1:3000/health
#       ready-timeout: 30
#       host: 127.0.0.1
#       port: 3000
#       port-range:
#         min: 3000
#         max: 3010
#       service-type: service
#   steps:
#     - name: Prepare the workflow
#       run: pnpm install
#       timeout-minutes: 10

# post:
#   services: []
#   steps:
#     - name: Clean up
#       run: pnpm cleanup

# repair:
#   description: Triage an issue created by an earlier job.
#   steps:
#     - name: Repair triage
#       interactiveRun: ./codex.sh "$JOB_SYSTEM_PROMPT"
#       timeout-minutes: 30

# Run in its own checkout. The engine only reports this; an isolating launcher
# such as po-git worktrees.startWorkflow creates the checkout.
# isolation: checkout

jobs:
  example:
    description: Replace this example job with the workflow work.
    # runs-on: macos-latest
    # needs: other-job
    # extends: .shared-job-template
    # strategy:
    #   fail-fast: true
    #   matrix:
    #     include:
    #       - runner: codex
    #         target: web
    # env:
    #   JOB_VALUE: example
    # if: inputs.target == 'default'
    # system-prompt: |
    #   Job-specific agent instructions.
    # context: |
    #   Job-specific context supplied to the runner.
    # preJob:
    #   steps:
    #     - name: Prepare this job
    #       run: pnpm prepare
    # postJob:
    #   steps:
    #     - name: Record job completion
    #       run: pnpm record
    steps:
      - name: Example command
        run: echo "Replace this command."
        # uses: actions/checkout@v4
        # interactiveRun: |
        #   ./codex.sh "$JOB_SYSTEM_PROMPT"
        # interactiveRun: [{ command: claude }, { command: pi }]
        # Managed agent steps finish by calling workflow.complete / workflow.fix / workflow.fail.
        # prompt: \${{ env.WORKFLOW_CONTEXT }}
        # systemPrompt: \${{ env.JOB_SYSTEM_PROMPT }}
        # choice: default
        # restart-from: example
        # artifacts:
        #   - reports/result.md
        # timeout-minutes: 30
        # timeout-retries: 1
        # env:
        #   STEP_VALUE: example
        # with:
        #   input: value
        # working-directory: apps/example
        # if: success()
        # continue-on-error: false
        # id: example-command
      # - name: Example checks
      #   parallel:
      #     - { name: typecheck, run: pnpm typecheck, restart-from: example }
      #     - { name: test, run: pnpm test, restart-from: example }
`;
export const WORKFLOW_SKELETONS = {
  dag: WORKFLOW_SKELETON,
  'child-review': `# One producer, independently attested acceptance. Po server only.
# Set preset to a configured preset containing the workflow layer.
# Pin available producer/reviewer models under each job's runConfig if needed.
name: Produce with independent reviews
runConfig: { preset: copilot }
run-directory:
  description: Producer output reviewed as immutable snapshots.
  entries:
    - path: result.md
      kind: file
      description: The deliverable and its supporting evidence.
      produced-by: [producer]
jobs:
  producer:
    children: [content-review, quality-review]
    acceptance-criteria:
      accurate:
        description: Claims are supported by inspectable evidence in the deliverable.
        verified-by: content-review
        artifacts: [result.md]
      useful:
        description: The deliverable answers the brief with concrete, usable results.
        verified-by: quality-review
        artifacts: [result.md]
    completion:
      max-continuations: 3 # Additional settled attempts, not job retries.
    steps:
      - name: Produce, request reviews, and repair
        timeout-minutes: 120 # Includes time spent waiting for children.
        artifacts: [result.md]
        customRun:
          prompt: |
            Replace this example brief with the requested deliverable.
            Load codemode-how-to-workflow and discover workflow.
            You are the sole producer. Write result.md in WORKFLOW_RUN_DIR,
            including the evidence needed to assess both acceptance criteria.
            Explicitly request both independent reviews after writing the output:
            await workflow.spawnChild({ job: 'content-review', prompt: 'Review accurate against the immutable result.md snapshot.' });
            await workflow.spawnChild({ job: 'quality-review', prompt: 'Review useful against the immutable result.md snapshot.' });
            Use workflow.children() and workflow.childStatus({ invocationId }) to
            inspect settlement and feedback. Do not change reviewed bytes while
            children run. Repair not-met findings yourself, then request fresh
            reviews for changed artifacts. Do not self-attest or use Team runs,
            PASS files, step-complete commands, or exit code 0 as acceptance.
            No child is spawned automatically. Finish only after both criteria
            are checked for the current bytes and all children have settled.
child-jobs:
  content-review:
    steps:
      - name: Review accuracy independently
        timeout-minutes: 30
        customRun:
          prompt: |
            Load codemode-how-to-workflow and discover workflow.
            Read await workflow.reviewArtifacts() and inspect its immutable result.md.
            Assess only accurate. Do not edit the producer's artifacts or accept
            the producer's assertions as proof. Report supported findings with:
            await workflow.reportCriteria({ results: { accurate: { status: 'checked', feedback: 'Describe the evidence actually verified.' } } });
            Use status 'not-met' with concrete feedback when evidence is missing
            or incorrect. A not-met report is feedback, not an execution failure.
  quality-review:
    steps:
      - name: Review usefulness independently
        timeout-minutes: 30
        customRun:
          prompt: |
            Load codemode-how-to-workflow and discover workflow.
            Read await workflow.reviewArtifacts() and inspect its immutable result.md.
            Assess only useful. Do not edit the producer's artifacts or accept
            the producer's assertions as proof. Report supported findings with:
            await workflow.reportCriteria({ results: { useful: { status: 'checked', feedback: 'Describe the evidence actually verified.' } } });
            Use status 'not-met' with concrete feedback when the brief is not met.
            Do not claim rendered, functional, or audio checks you did not perform.
`,
  'dynamic-fanout': `# Runtime-discovered item work inside one fixed YAML step. Po server only.
# Set preset to a configured preset containing both workflow and Team layers.
# This is tracked item work, not independently attested acceptance.
name: Process discovered items
runConfig: { preset: copilot }
run-directory:
  description: Results of bounded runtime item processing.
  entries:
    - path: results.md
      kind: file
      description: Per-item outcomes, evidence, and any failures.
      produced-by: [process]
jobs:
  process:
    steps:
      - name: Discover items and process them with bounded concurrency
        timeout-minutes: 60
        artifacts: [results.md]
        customRun:
          prompt: |
            Load codemode-how-to-workflow and codemode-how-to-team. Discover
            dynamicWorkflow and team. Discover the actual item list before running;
            replace the example items and read-only inspection task below.
            Run this script through exec with background: true and await its terminal result:
            \`\`\`ts
            const { z, createStep, createWorkflow } = dynamicWorkflow;
            const inspect = createStep({
              id: 'inspect',
              inputSchema: z.string(),
              outputSchema: z.string(),
              execute: async ({ inputData }) => {
                const child = await team.run({
                  systemPrompt: 'Inspect the assigned item read-only. Report findings and evidence. Do not change files or perform external effects.',
                  task: inputData,
                });
                if (child.status !== 'completed') throw new Error('Item inspection failed');
                return child.output;
              },
            });
            const item = createWorkflow({
              id: 'item', inputSchema: z.string(), outputSchema: z.string(),
            }).then(inspect).commit();
            const items = createWorkflow({
              id: 'items', inputSchema: z.array(z.string()), outputSchema: z.array(z.string()),
            }).foreach(item, { concurrency: 3 }).commit();
            const result = await (await items.createRun()).start({
              inputData: ['first item', 'second item'],
            });
            if (result.status !== 'success') throw new Error('Item fan-out failed');
            return result.result;
            \`\`\`
            Write the actual per-item results and limitations to results.md in
            WORKFLOW_RUN_DIR before completing this YAML step. On failure, record
            the failure and fail the step rather than claiming success. A script's
            return value alone is not a persisted workflow deliverable.
            Keep effects inside tracked steps if they need replay protection.
            Interrupted steps can repeat effects; successful outputs must be JSON.
            On restart use the exact saved source and dynamicWorkflow.resume
            instructions, not a fresh launch. Do not use Team findings as authority
            for managed acceptance criteria; use child-review for that contract.
`,
} as const;
