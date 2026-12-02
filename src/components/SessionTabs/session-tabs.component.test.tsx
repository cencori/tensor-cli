import { describe, expect, mock, test } from "bun:test";
import path from "node:path";

const here = import.meta.dir;
const root = path.resolve(here, "../../..");
const calls: string[] = [];

const sessions = [
  { id: "s1", title: "first", createdAt: 1, updatedAt: 1 },
  { id: "s2", title: "second", createdAt: 2, updatedAt: 2 },
  { id: "s3", title: "third", createdAt: 3, updatedAt: 3 },
];

mock.module(path.join(root, "src/providers/SessionProvider.tsx"), () => ({
  useSessions: () => ({
    sessions,
    currentSessionId: "s2",
    selectSession: async (id: string) => {
      calls.push(`select ${id}`);
    },
    closeSession: async (id: string) => {
      calls.push(`close ${id}`);
    },
    newSession: async () => {
      calls.push("new");
    },
  }),
}));

mock.module(path.join(root, "src/providers/ModelProvider.tsx"), () => ({
  useModels: () => ({ runningSessionIds: [], handoffRunningSessionIds: [] }),
}));

mock.module(path.join(root, "src/providers/ThemePickerProvider.tsx"), () => ({
  useThemePicker: () => ({
    currentTheme: {
      inkFaint: "#666666",
      inkMuted: "#999999",
      inkStrong: "#ffffff",
      surface: "#222222",
      surfaceRaised: "#333333",
      accentGreen: "#00ff00",
      accentRed: "#ff0000",
    },
  }),
}));

mock.module(path.join(root, "src/providers/MinimalistProvider.tsx"), () => ({
  useMinimalist: () => ({ isMinimalist: false, setMinimalist: () => {} }),
}));

mock.module(path.join(root, "src/providers/DialogProvider/index.tsx"), () => ({
  useDialog: () => ({ currentDialog: null }),
}));

mock.module(path.join(root, "src/providers/ToastProvider.tsx"), () => ({
  useToast: () => ({ show: () => {} }),
}));

mock.module(path.join(root, "node_modules/@opentui/keymap/src/react/index.js"), () => ({
  useBindings: () => {},
}));

describe("SessionTabs mouse actions", () => {
  test("the plus button starts a new session", async () => {
    calls.length = 0;
    const { testRender } = await import("@opentui/react/test-utils");
    const { default: SessionTabs } = await import("./index");

    const setup = await testRender(<SessionTabs />, { width: 100, height: 10 });
    await setup.flush();
    const line = setup.captureCharFrame().split("\n")[1] ?? "";
    const plus = line.indexOf("+");
    expect(plus).toBeGreaterThan(-1);

    await setup.mockMouse.click(plus, 1);
    await setup.flush();

    expect(calls).toEqual(["new"]);
    setup.renderer.destroy();
  });

  test("clicking a tab switches to it and the close glyph closes it", async () => {
    calls.length = 0;
    const { testRender } = await import("@opentui/react/test-utils");
    const { default: SessionTabs } = await import("./index");

    const setup = await testRender(<SessionTabs />, { width: 100, height: 10 });
    await setup.flush();
    const line = setup.captureCharFrame().split("\n")[1] ?? "";
    const firstX = line.indexOf("×");
    const secondX = line.indexOf("×", firstX + 1);

    await setup.mockMouse.click(line.indexOf("first") + 1, 1);
    await setup.flush();
    expect(calls).toEqual(["select s1"]);

    await setup.mockMouse.click(secondX, 1);
    await setup.flush();
    expect(calls).toEqual(["select s1", "close s2"]);
    setup.renderer.destroy();
  });
});
