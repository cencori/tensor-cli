import type { CommandContext } from "../Menu/commands";

export type Command = {
  title: string;
  value: string;
  description: string;
  category?: string;
  aliases?: string[];
  action: (ctx: CommandContext) => void | Promise<void>;
};
