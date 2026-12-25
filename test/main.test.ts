import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, test } from "vitest";
import { parse } from "yaml";
import { MyStack } from "../src/main.ts";

describe("MyStack", () => {
    let template: Template;

    beforeAll(() => {
        template = Template.fromStack(new MyStack(new App(), "test"));
    });

    test("runs the honk image on Fargate with 256 CPU and 512 MB", () => {
        template.resourceCountIs("AWS::ECS::Service", 1);
        template.hasResourceProperties("AWS::ECS::TaskDefinition", {
            Cpu: "256",
            Memory: "512",
            RequiresCompatibilities: ["EC2", "FARGATE"],
            ContainerDefinitions: Match.arrayWith([
                Match.objectLike({
                    Image: "nikovirtala/honk",
                    PortMappings: [Match.objectLike({ ContainerPort: 8080 })],
                }),
            ]),
        });
    });

    test("puts the service behind a public load balancer and outputs its DNS name", () => {
        template.hasResourceProperties("AWS::ElasticLoadBalancingV2::LoadBalancer", {
            Scheme: "internet-facing",
        });
        template.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", {
            Port: 80,
            Protocol: "HTTP",
        });
        /* the deploy workflow reads this output to set the deployment URL */
        template.hasOutput("serviceloadbalancerdnsoutput", {});
    });
});

describe("preview workflows", () => {
    const workflow = (name: string) =>
        parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8"));

    test("deploy and destroy carry the same condition", () => {
        const deploy = workflow("deploy").jobs.deploy.if;
        expect(deploy).toBeTypeOf("string");
        expect(workflow("destroy").jobs.destroy.if).toBe(deploy);
    });

    test("the condition names the branch the upgrade workflow pushes to", () => {
        const upgrade = workflow("upgrade");
        const branch = upgrade.jobs.pr.steps.find((step: { id?: string }) => step.id === "create-pr").with.branch;
        expect(workflow("deploy").jobs.deploy.if).toContain(`head.ref == '${branch}'`);
        expect(workflow("deploy").jobs.deploy.if).toContain("head.repo.full_name == github.repository");
    });

    test("lint and build are not skipped for upgrade pull requests", () => {
        expect(workflow("lint").jobs.lint.if).toBeUndefined();
        for (const job of Object.values<{ if?: string }>(workflow("build").jobs)) {
            expect(job.if ?? "").not.toContain("github-actions/");
        }
    });
});
