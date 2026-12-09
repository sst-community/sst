import { describe, expect, it } from "vitest";
import { output, type Output } from "@pulumi/pulumi";
import { transformPart } from "../../src/components/transform";

// A transform function is given copies of what's in the args, as SST 4's
// components gave copies made by `output()`: what it changes doesn't reach
// the app's config, or a default another part shares.
describe("transformPart", () => {
  it("gives a function copies of the arrays and plain objects inside the args", () => {
    const config = { allowedOrigins: ["https://a.example"] };
    const shared = ["s3:ObjectCreated:*"];
    const out = output("x");
    const args = { corsRules: [config], events: shared, value: out };

    const [, transformed] = transformPart(
      (args: any) => {
        args.corsRules[0].allowedOrigins.push("https://b.example");
        args.events.push("s3:ObjectRemoved:*");
      },
      "Cors",
      args,
      {},
    );

    expect((transformed as any).corsRules[0].allowedOrigins).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
    expect(config.allowedOrigins).toEqual(["https://a.example"]);
    expect(shared).toEqual(["s3:ObjectCreated:*"]);
    // What isn't an array or a plain object is handed over as it is
    expect((transformed as any).value).toBe(out);
    // The args themselves are the component's, changed in place, so it can
    // read what the function made of them
    expect(transformed).toBe(args);
  });

  it("copies an object that refers to itself once", () => {
    const node: any = { name: "a" };
    node.self = node;
    const [, transformed] = transformPart<any>(
      () => undefined,
      "N",
      { node },
      {},
    );
    expect((transformed as any).node.self).toBe((transformed as any).node);
    expect((transformed as any).node).not.toBe(node);
  });

  // SST reads its `sst:` tags back, as a `get` reads the `sst:ref:` ones, so a
  // transform that sets the part's tags keeps them (#362)
  describe("keeps SST's tags", () => {
    const tagsOf = (args: object) =>
      new Promise((resolve) =>
        ((args as any).tags as Output<unknown>).apply(resolve),
      );
    const defaults = () => ({
      name: "x",
      tags: { "sst:ref:version": "2", owner: "sst" },
    });

    it("when a function replaces the tags", async () => {
      const [, transformed] = transformPart<any>(
        (args: any) => {
          args.tags = { team: "web" };
        },
        "C",
        defaults(),
        {},
      );
      expect(await tagsOf(transformed)).toEqual({
        team: "web",
        "sst:ref:version": "2",
      });
    });

    it("when a function sets them to an output, or takes them out", async () => {
      const [, replaced] = transformPart<any>(
        (args: any) => {
          args.tags = output({ team: "web" });
        },
        "C",
        defaults(),
        {},
      );
      expect(await tagsOf(replaced)).toEqual({
        team: "web",
        "sst:ref:version": "2",
      });
      const [, removed] = transformPart<any>(
        (args: any) => {
          delete args.tags;
        },
        "C",
        defaults(),
        {},
      );
      expect(await tagsOf(removed)).toEqual({ "sst:ref:version": "2" });
    });

    it("when an object sets the tags to an output", async () => {
      const [, transformed] = transformPart<any>(
        { tags: output({ team: "web" }) },
        "C",
        defaults(),
        {},
      );
      expect(await tagsOf(transformed)).toEqual({
        team: "web",
        "sst:ref:version": "2",
      });
    });

    // As a component passes on what another's transform made of the tags
    it("when the component gives them as an output", async () => {
      const [, transformed] = transformPart<any>(
        (args: any) => {
          args.tags = { team: "web" };
        },
        "C",
        { ...defaults(), tags: output(defaults().tags) },
        {},
      );
      expect(await tagsOf(transformed)).toEqual({
        team: "web",
        "sst:ref:version": "2",
      });
      // Without SST's tags in them, it's what the transform made of them
      const [, plain] = transformPart<any>(
        (args: any) => {
          args.tags = { team: "web" };
        },
        "C",
        { name: "x", tags: output({ owner: "sst" }) },
        {},
      );
      expect(await tagsOf(plain)).toEqual({ team: "web" });
    });

    it("and changes nothing without a transform, or without SST's tags", () => {
      const args = defaults();
      expect(transformPart(undefined, "C", args, {})[1]).toBe(args);
      const plain = { name: "x", tags: { owner: "sst" } };
      expect(
        transformPart<any>(
          (args: any) => {
            args.tags = { team: "web" };
          },
          "C",
          plain,
          {},
        )[1],
      ).toBe(plain);
      expect(plain.tags).toEqual({ team: "web" });
    });
  });
});
