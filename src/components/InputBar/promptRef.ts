import type { TextareaRenderable } from "@opentui/core";

// Lives at module level (not inside a component) so it can be imported anywhere.
// A plain object instead of createRef() avoids the @types/react 18 vs 19 typing differences.
// `current` is null whenever the prompt textarea isn't mounted, so always use `?.`.
export const textareaInputRef: { current: TextareaRenderable | null } = {
  current: null,
};
