import { abortIfSubAgentMisLaunched } from "./tools/subagent-guard";
import { prepareTermuxOpenTui } from "./tools/termux-opentui";

abortIfSubAgentMisLaunched({ entry: "tui" }); // a sub-agent is never allowed to be a TUI

// Must run before `@opentui/core` is evaluated. This module is the first import
// in `index.tsx`, and ESM evaluates (and awaits) dependencies before the
// importing module, so this is what lets native Termux find its bionic library.
await prepareTermuxOpenTui();
