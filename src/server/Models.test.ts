import { describe, expect, test } from "bun:test";
import {
  catalogModelTypes,
  isOfferedModel,
  type Model,
  mergeOfferedModels,
  UNLISTED_OFFERED_MODELS,
} from "./Models";

const catalogModel = (id: string, name: string): Model => ({
  id,
  object: "model",
  owned_by: "cencori",
  name,
});

describe("mergeOfferedModels", () => {
  test("adds offered models the gateway does not list", () => {
    const merged = mergeOfferedModels([catalogModel("maximo-atlas-1.2", "Maximo Atlas 1.2")]);
    const ids = merged.map((model) => model.id);
    expect(ids).toContain("glm-5.3-flash");
    expect(ids).toContain("deepseek-v4-flash");
    expect(ids).toContain("maximo-atlas-1.2");
  });

  test("puts unlisted models first so the 5-row picker can reach them", () => {
    const merged = mergeOfferedModels([catalogModel("maximo-atlas-1.2", "Maximo Atlas 1.2")]);
    expect(merged.slice(0, 2).map((model) => model.id)).toEqual([
      "glm-5.3-flash",
      "deepseek-v4-flash",
    ]);
  });

  // Otherwise this file pins stale metadata in the picker the day the gateway
  // starts serving one of these properly.
  test("the catalog entry wins once the gateway lists the id", () => {
    const merged = mergeOfferedModels([catalogModel("glm-5.3-flash", "GLM 5.3 Flash (gateway)")]);
    const matches = merged.filter((model) => model.id === "glm-5.3-flash");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.name).toBe("GLM 5.3 Flash (gateway)");
  });

  test("keeps the gateway ordering of the catalog itself", () => {
    const catalog = [catalogModel("a", "A"), catalogModel("b", "B"), catalogModel("c", "C")];
    const merged = mergeOfferedModels(catalog);
    expect(merged.slice(UNLISTED_OFFERED_MODELS.length).map((model) => model.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  test("does not mutate the catalog it was given", () => {
    const catalog = [catalogModel("a", "A")];
    mergeOfferedModels(catalog);
    expect(catalog).toHaveLength(1);
  });
});

describe("isOfferedModel", () => {
  test("keeps an available chat model", () => {
    expect(isOfferedModel({ ...catalogModel("x", "X"), type: ["chat"] })).toBe(true);
  });

  test("drops registry entries the plan cannot invoke", () => {
    expect(isOfferedModel({ ...catalogModel("x", "X"), type: ["chat"], available: false })).toBe(
      false,
    );
  });

  test("reads the registry's types array when the legacy type is absent", () => {
    expect(isOfferedModel({ ...catalogModel("x", "X"), types: ["reasoning"] })).toBe(true);
  });

  test("accepts a legacy single type string", () => {
    const legacy = { ...catalogModel("x", "X"), type: "code" } as unknown as Model;
    expect(isOfferedModel(legacy)).toBe(true);
  });

  test("drops image, search, and judgment models", () => {
    for (const type of ["image", "search", "judgment"]) {
      expect(isOfferedModel({ ...catalogModel(type, type), type: [type] })).toBe(false);
    }
  });

  test("drops entries with no capability tags", () => {
    expect(isOfferedModel(catalogModel("x", "X"))).toBe(false);
  });
});

describe("catalogModelTypes", () => {
  test("prefers the types array and normalizes a single type", () => {
    expect(
      catalogModelTypes({ ...catalogModel("x", "X"), types: ["chat"], type: ["code"] }),
    ).toEqual(["chat"]);
    const legacy = { ...catalogModel("x", "X"), type: "code" } as unknown as Model;
    expect(catalogModelTypes(legacy)).toEqual(["code"]);
  });
});
