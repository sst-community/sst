import {
  type CustomResourceOptions,
  type Input,
  type Resource,
  all,
  output,
} from "@pulumi/pulumi";
import { iam } from "@pulumi/aws";
import { plain } from "../../args";
import { VisibleError } from "../../error";
import { Link } from "../../link";
import { physicalName } from "../../naming";
import type { FunctionArgs } from "../function";
import type { Permission } from "../permission";

/**
 * What `linkPermissions.managed` takes out of a function's links: the grants
 * of each group, and the links in no group, whose grants stay inline.
 *
 * @param links The function's `link`.
 * @param groups `linkPermissions.managed`, resolved.
 * @param owner The function, as `the "MyFunction" function`.
 */
export function linkGroups(
  links: any[],
  groups: Record<string, any[]>,
  owner: string,
) {
  const grouped = new Set<any>();
  const permissions: Record<string, Permission[]> = {};
  for (const [group, members] of Object.entries(groups)) {
    permissions[group] = [];
    for (const member of members) {
      // A linkable that's a plain object is copied as Pulumi resolves each
      // input, so it's found again by its URN. The grants are always read
      // from what's in `link`.
      const linked = links.find(
        (link) =>
          link === member ||
          (typeof member?.urn === "string" && link?.urn === member.urn),
      );
      if (!linked || !Link.isLinkable(linked))
        throw new VisibleError(
          `The "${group}" group in the "linkPermissions.managed" of ${owner} has something that isn't in its "link". Put the resources it links in a group.`,
        );
      if (grouped.has(linked))
        throw new VisibleError(
          `A resource is in more than one group in the "linkPermissions.managed" of ${owner}, the last in "${group}". Put each in one group.`,
        );
      grouped.add(linked);
      permissions[group].push(
        ...((linked.getSSTLink().include ?? []).filter(
          (item) => item.type === "aws.permission",
        ) as Permission[]),
      );
    }
    if (!permissions[group].length)
      throw new VisibleError(
        `The "${group}" group in the "linkPermissions.managed" of ${owner} grants nothing. Leave what a function only reads the properties of out of the groups.`,
      );
  }
  return {
    permissions,
    ungrouped: links.filter((link) => !grouped.has(link)),
  };
}

/**
 * The names of the groups in `linkPermissions.managed`, checked, in the order
 * their policies are created.
 *
 * @param groups `linkPermissions.managed`.
 * @param owner The function, as `the "MyFunction" function`.
 */
export function linkGroupNames(groups: object, owner: string) {
  const names = Object.keys(groups).sort();
  if (!names.length)
    throw new VisibleError(
      `The "linkPermissions.managed" of ${owner} has no groups. Name at least one, or leave "linkPermissions" out.`,
    );
  for (const name of names)
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name))
      throw new VisibleError(
        `The "${name}" group in the "linkPermissions.managed" of ${owner} needs a name that starts with a letter and has only letters and numbers.`,
      );
  return names;
}

/**
 * A group's policy document, checked against IAM's limit for a managed
 * policy. Its ARNs may only be known once the deploy runs, so it's checked
 * then.
 *
 * @param group The group's name.
 * @param json The document.
 * @param owner The function, as `the "MyFunction" function`.
 */
export function linkPolicyDocument(group: string, json: string, owner: string) {
  const document = JSON.stringify(JSON.parse(json));
  if (document.length > 6144)
    throw new VisibleError(
      `The "${group}" group in the "linkPermissions.managed" of ${owner} grants ${document.length} characters, and IAM takes 6,144 in a managed policy. Split it into smaller groups.`,
    );
  return document;
}

/**
 * The managed policies a role is given, each once, checked against IAM's
 * most for a role.
 *
 * @param arns The policies' ARNs.
 * @param owner The function, as `the "MyFunction" function`.
 */
export function linkPolicyAttachments(arns: string[], owner: string) {
  const unique = [...new Set(arns)];
  if (unique.length > 25)
    throw new VisibleError(
      `The role of ${owner} would have ${unique.length} managed policies, and IAM takes 25 at most. Put the links in fewer groups, or give it fewer "policies".`,
    );
  return unique;
}

/**
 * What `linkPermissions` makes for a role: a managed policy of each group's
 * grants, created with `part` by the group's name, and what's granted inline
 * beside them. The `Function` and the `WebFunction` take it.
 *
 * ```ts
 * createLinkPolicies({
 *   name, owner, link: args.link, config, option, parent: self,
 *   part: (group, args, opts) => self.part("linkPolicy", group, args, opts),
 * });
 * ```
 */
export function createLinkPolicies(input: {
  /** The component's name, which each policy is named after. */
  name: string;
  /** The component, as `the "MyFunction" function`. */
  owner: string;
  link: Input<any[]> | undefined;
  /** `linkPermissions`, a plain value. */
  config: NonNullable<FunctionArgs["linkPermissions"]>;
  option: (arg: string) => string;
  parent: Resource;
  part: (
    group: string,
    args: iam.PolicyArgs,
    opts: CustomResourceOptions,
  ) => iam.Policy;
}) {
  const { name, owner, link, config, option, parent } = input;
  const groups = linkGroupNames(
    plain(config.managed, option("linkPermissions.managed")),
    owner,
  );
  const selected = all([output(link ?? []), output(config.managed)]).apply(
    ([links, managed]) =>
      linkGroups(links, managed as Record<string, any[]>, owner),
  );
  // Each group's policy has a name of its own, which isn't changed once
  // it's created, as SST 4's isn't
  const policies = groups.map((group) => {
    const document = selected.apply(({ permissions }) =>
      iam.getPolicyDocumentOutput(
        {
          statements: permissions[group].map((item) => ({
            effect: output(item.effect ?? "allow").apply(
              (effect) => effect.charAt(0).toUpperCase() + effect.slice(1),
            ),
            actions: item.actions,
            resources: item.resources,
            conditions: item.conditions,
          })),
        },
        { parent },
      ),
    );
    return input.part(
      group,
      {
        name: physicalName(128, `${name}Link${group}Policy`),
        policy: document.json.apply((json) =>
          linkPolicyDocument(group, json, owner),
        ),
      },
      { ignoreChanges: ["name"] },
    );
  });
  return {
    owner,
    groups,
    policies,
    arns: policies.map((policy) => policy.arn),
    inline: config.retainInline
      ? Link.getInclude<Permission>("aws.permission", link)
      : selected.apply(({ ungrouped }) =>
          Link.getInclude<Permission>("aws.permission", ungrouped),
        ),
    // The first grant of the first group, kept inline when nothing else
    // is: IAM keeps an inline policy a deploy gives nothing in place of,
    // and it would keep granting what's unlinked. It grants nothing the
    // group's policy doesn't.
    copy: selected.apply(({ permissions }) =>
      permissions[groups[0]].slice(0, 1),
    ),
  };
}
