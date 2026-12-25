import { type awscdk, Component, github } from "projen";

/* Import from the package root: Node.js's native TypeScript support (ES modules) can't resolve
 * projen's "projen/lib/..." subpaths, which have no file extension or point at directories. */
const { GithubWorkflow } = github;
const { JobPermission } = github.workflows;

/**
 * Condition that is true for every pull request except the nightly dependency upgrade.
 *
 * Upgrade pull requests are approved and merged as soon as `build` is green, which is before
 * a preview has finished deploying. The destroy workflow then deletes the stack while the
 * deploy job is still creating it, and the deploy job fails. Nobody looks at those previews,
 * so they are skipped. Deploy and destroy share this condition so they never disagree.
 *
 * The branch name is read from the project's upgrade workflow (projen pushes to
 * `github-actions/<workflow name>`). The head repository check keeps forks from matching.
 */
export function previewCondition(project: awscdk.AwsCdkTypeScriptApp): string {
    const upgradeWorkflow = project.upgradeWorkflow?.workflows[0];
    if (!upgradeWorkflow) {
        throw new Error("the project must have the upgrade workflow enabled!");
    }
    const upgradeBranch = `github-actions/${upgradeWorkflow.name}`;
    return [
        "${{ !(",
        `github.event.pull_request.head.ref == '${upgradeBranch}'`,
        " && github.event.pull_request.head.repo.full_name == github.repository",
        ") }}",
    ].join("");
}

export class DeploymentWorkflow extends Component {
    constructor(project: awscdk.AwsCdkTypeScriptApp) {
        super(project);

        if (!project.github) {
            throw new Error("the project must have GitHub enabled!");
        }

        const deployWorkflow = new GithubWorkflow(project.github, "deploy");

        deployWorkflow.on({
            pullRequest: {
                branches: ["main"],
            },
        });

        deployWorkflow.addJob("deploy", {
            if: previewCondition(project),
            runsOn: ["ubuntu-latest"],
            permissions: {
                contents: JobPermission.READ,
                deployments: JobPermission.WRITE,
                idToken: JobPermission.WRITE,
            },
            steps: [
                {
                    name: "Checkout",
                    uses: "actions/checkout@v4",
                },
                {
                    name: "Setup pnpm",
                    uses: "pnpm/action-setup@v6.0.10",
                    with: {
                        version: project.package.pnpmVersion,
                    },
                },
                {
                    name: "Setup Node.js",
                    uses: "actions/setup-node@v4",
                    with: {
                        "node-version": project.minNodeVersion,
                    },
                },
                {
                    name: "Configure AWS credentials",
                    uses: "aws-actions/configure-aws-credentials@v4",
                    with: {
                        "aws-region": "eu-west-1",
                        "role-to-assume": "${{ secrets.AWS_ROLE_TO_ASSUME }}",
                        "role-session-name": "github-actions-session",
                    },
                },
                {
                    name: "Install Dependencies",
                    run: "pnpm install --frozen-lockfile",
                },
                {
                    name: "Set CDK Application Stage",
                    id: "stage",
                    run: [
                        'if [[ "${{ github.ref }}" == "refs/heads/main" ]]; then',
                        '  echo ::set-output name=stage::"prod"',
                        "else",
                        '  echo ::set-output name=stage::"pr-${{ github.event.number }}"',
                        "fi",
                    ].join("\n"),
                },
                {
                    name: "Create GitHub Deployment",
                    id: "deployment",
                    uses: "bobheadxi/deployments@v1",
                    with: {
                        step: "start",
                        token: "${{ secrets.GITHUB_TOKEN }}",
                        env: "${{ steps.stage.outputs.stage }}",
                        ref: "${{ github.head_ref }}",
                    },
                },
                {
                    name: "Diff?",
                    run: "pnpm exec cdk diff --context stage=${{ steps.stage.outputs.stage }}",
                },
                {
                    name: "Deploy!",
                    id: "deploy",
                    run: [
                        "pnpm exec projen deploy \\",
                        "  --require-approval never \\",
                        "  --outputs-file outputs.json \\",
                        "  --context stage=${{ steps.stage.outputs.stage }} &&",
                        `echo ::set-output name=env_url::"http://$(jq -r '.[] | select(.serviceloadbalancerdnsoutput).serviceloadbalancerdnsoutput' outputs.json)"`,
                    ].join("\n"),
                },
                {
                    name: "Update GitHub Deployment Status",
                    uses: "bobheadxi/deployments@v1",
                    if: "always()",
                    with: {
                        step: "finish",
                        token: "${{ secrets.GITHUB_TOKEN }}",
                        status: "${{ job.status }}",
                        env: "${{ steps.stage.outputs.stage }}",
                        deployment_id: "${{ steps.deployment.outputs.deployment_id }}",
                        env_url: "${{ steps.deploy.outputs.env_url }}",
                    },
                },
            ],
        });
    }
}

export class DestroyWorkflow extends Component {
    constructor(project: awscdk.AwsCdkTypeScriptApp) {
        super(project);

        if (!project.github) {
            throw new Error("the project must have GitHub enabled!");
        }

        const destroyWorkflow = new GithubWorkflow(project.github, "destroy");

        destroyWorkflow.on({
            pullRequest: {
                branches: ["main"],
                types: ["closed"],
            },
        });

        destroyWorkflow.addJob("destroy", {
            if: previewCondition(project),
            runsOn: ["ubuntu-latest"],
            permissions: {
                contents: JobPermission.READ,
                deployments: JobPermission.WRITE,
                idToken: JobPermission.WRITE,
            },
            steps: [
                {
                    name: "Checkout",
                    uses: "actions/checkout@v4",
                },
                {
                    name: "Setup pnpm",
                    uses: "pnpm/action-setup@v6.0.10",
                    with: {
                        version: project.package.pnpmVersion,
                    },
                },
                {
                    name: "Setup Node.js",
                    uses: "actions/setup-node@v4",
                    with: {
                        "node-version": project.minNodeVersion,
                    },
                },
                {
                    name: "Configure AWS credentials",
                    uses: "aws-actions/configure-aws-credentials@v4",
                    with: {
                        "aws-region": "eu-west-1",
                        "role-to-assume": "${{ secrets.AWS_ROLE_TO_ASSUME }}",
                        "role-session-name": "github-actions-session",
                    },
                },
                {
                    name: "Install Dependencies",
                    run: "pnpm install --frozen-lockfile",
                },
                {
                    name: "Set CDK Application Stage",
                    id: "stage",
                    run: ['echo ::set-output name=stage::"pr-${{ github.event.number }}"'].join("\n"),
                },
                {
                    name: "Destroy",
                    run: [
                        "pnpm exec projen destroy \\",
                        "  --context stage=${{ steps.stage.outputs.stage }} \\",
                        "  --force",
                    ].join("\n"),
                },
                {
                    name: "Deactivate GitHub Deployment",
                    uses: "bobheadxi/deployments@v1",
                    with: {
                        step: "deactivate-env",
                        token: "${{ secrets.GITHUB_TOKEN }}",
                        env: "${{ steps.stage.outputs.stage }}",
                        desc: "environment deactivated after destroy",
                    },
                },
            ],
        });
    }
}

export class LintWorkflow extends Component {
    constructor(project: awscdk.AwsCdkTypeScriptApp) {
        super(project);

        if (!project.github) {
            throw new Error("the project must have GitHub enabled!");
        }

        const lintWorkflow = new GithubWorkflow(project.github, "lint");

        lintWorkflow.on({
            pullRequest: {
                branches: ["main"],
            },
        });

        lintWorkflow.addJob("lint", {
            runsOn: ["ubuntu-latest"],
            permissions: {
                contents: JobPermission.READ,
            },
            steps: [
                {
                    name: "Checkout",
                    uses: "actions/checkout@v4",
                },
                {
                    name: "Setup pnpm",
                    uses: "pnpm/action-setup@v6.0.10",
                    with: {
                        version: project.package.pnpmVersion,
                    },
                },
                {
                    name: "Setup Node.js",
                    uses: "actions/setup-node@v4",
                    with: {
                        "node-version": project.minNodeVersion,
                    },
                },
                {
                    name: "Install Dependencies",
                    run: "pnpm install --frozen-lockfile",
                },
                {
                    name: "Set CDK Application Stage",
                    id: "stage",
                    run: [
                        'if [[ "${{ github.ref }}" == "refs/heads/main" ]]; then',
                        '  echo ::set-output name=stage::"prod"',
                        "else",
                        '  echo ::set-output name=stage::"pr-${{ github.event.number }}"',
                        "fi",
                    ].join("\n"),
                },
                {
                    name: "Synth",
                    run: "pnpm exec cdk synth --context stage=${{ steps.stage.outputs.stage }}",
                },
                {
                    name: "Lint",
                    uses: "docker://ghcr.io/scottbrenner/cfn-lint-action:master",
                    with: {
                        args: "-t cdk.out/**template.json -i E3002,E3003,W3005",
                    },
                },
            ],
        });
    }
}
