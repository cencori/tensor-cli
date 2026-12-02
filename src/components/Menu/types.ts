export type Command<TContext = unknown> = {
  title: string;
  value: string;
  description: string;
  category?: string;
  aliases?: string[];
  action: (ctx: TContext) => void | Promise<void>;
};
