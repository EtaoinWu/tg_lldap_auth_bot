// Test doubles for the two external services the bot talks to: the Telegram
// Bot API and LLDAP. Both run as real HTTP servers on localhost, and the bot
// runs as a real process pointed at them, so tests see exactly what it sends.

import {
  Kind,
  parse,
  type SelectionSetNode,
  valueFromASTUntyped,
} from "graphql";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const BOT_TOKEN = "123456:TEST-TOKEN";
const MAIN = join(import.meta.dir, "..", "src", "main.ts");

export type TgUser = { id: number; is_bot: false; first_name: string };
export type TgChat =
  | { id: number; type: "private"; first_name: string }
  | { id: number; type: "group" | "supergroup"; title: string };
export type MemberStatus =
  | "creator"
  | "administrator"
  | "member"
  | "restricted"
  | "left"
  | "kicked";
export type SentMessage = { chat_id: number; text: string; parse_mode?: string };

export async function waitUntil(
  cond: () => boolean,
  timeoutMs: number,
  describe: () => string,
) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${describe()}`);
    await Bun.sleep(20);
  }
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status });
}

const now = () => Math.floor(Date.now() / 1000);

const HTML_TAGS = new Set([
  "a", "b", "strong", "i", "em", "u", "ins", "s", "strike", "del", "span",
  "tg-spoiler", "tg-emoji", "code", "pre", "blockquote",
]);

/**
 * Parses Telegram's HTML formatting the way Telegram does and returns the
 * text the reader sees. "<" must open a supported tag, tags must nest, and
 * "&" starts an entity only when one follows; otherwise it is a plain "&".
 */
function parseTelegramHtml(text: string): string {
  let shown = "";
  const open: string[] = [];
  for (let i = 0; i < text.length;) {
    const rest = text.slice(i);
    if (text[i] === "<") {
      const tag = /^<(\/?)([^\s>\/]*)[^>]*>/.exec(rest);
      const name = tag?.[2].toLowerCase() ?? "";
      if (!tag || !HTML_TAGS.has(name)) {
        throw new Error(`Unsupported start tag "${name}" at byte offset ${i}`);
      }
      if (tag[1] && open.pop() !== name) {
        throw new Error(`Unmatched end tag at byte offset ${i}`);
      }
      if (!tag[1]) open.push(name);
      i += tag[0].length;
      continue;
    }
    const entity = /^&(lt|gt|amp|quot|#\d+|#x[0-9a-f]+);/i.exec(rest);
    if (entity) {
      const e = entity[1].toLowerCase();
      shown += e === "lt" ? "<" : e === "gt" ? ">" : e === "amp" ? "&" : e === "quot" ? '"'
        : String.fromCodePoint(e.startsWith("#x") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      i += entity[0].length;
      continue;
    }
    shown += text[i++];
  }
  if (open.length) throw new Error(`Can't find end tag corresponding to start tag "${open.pop()}"`);
  return shown;
}

/** The text a Telegram user sees for a message the bot sent. */
export function shownText(m: SentMessage): string {
  return m.parse_mode === "HTML" ? parseTelegramHtml(m.text) : m.text;
}

const BOT_USER = {
  id: 123456,
  is_bot: true,
  first_name: "Auth Bot",
  username: "auth_test_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

function chatMember(status: MemberStatus, user: TgUser) {
  switch (status) {
    case "creator":
      return { status, user, is_anonymous: false };
    case "administrator":
      return {
        status,
        user,
        can_be_edited: false,
        is_anonymous: false,
        can_manage_chat: true,
        can_delete_messages: true,
        can_manage_video_chats: true,
        can_restrict_members: true,
        can_promote_members: false,
        can_change_info: true,
        can_invite_users: true,
        can_post_stories: false,
        can_edit_stories: false,
        can_delete_stories: false,
      };
    case "restricted":
      return {
        status,
        user,
        is_member: true,
        can_send_messages: true,
        can_send_audios: false,
        can_send_documents: false,
        can_send_photos: false,
        can_send_videos: false,
        can_send_video_notes: false,
        can_send_voice_notes: false,
        can_send_polls: false,
        can_send_other_messages: false,
        can_add_web_page_previews: false,
        can_change_info: false,
        can_invite_users: false,
        can_pin_messages: false,
        can_manage_topics: false,
        until_date: 0,
      };
    case "kicked":
      return { status, user, until_date: 0 };
    case "member":
    case "left":
      return { status, user };
  }
}

/** Fake Telegram Bot API: long polling, sendMessage and getChatMember. */
export class FakeTelegram {
  readonly server: ReturnType<typeof Bun.serve>;
  readonly calls: string[] = [];
  sent: SentMessage[] = [];
  private members = new Map<string, MemberStatus>();
  private failures = new Map<string, string>();
  private users = new Map<number, TgUser>();
  private chats = new Map<number, TgChat>();
  private updates: { update_id: number }[] = [];
  private wake: (() => void)[] = [];
  private nextUpdateId = 1;
  private nextMessageId = 1;

  constructor() {
    this.server = Bun.serve({ port: 0, fetch: (req) => this.handle(req) });
  }

  get apiRoot() {
    return `http://127.0.0.1:${this.server.port}`;
  }

  reset() {
    this.members.clear();
    this.failures.clear();
    this.sent = [];
  }

  setMember(chat: TgChat, user: TgUser, status: MemberStatus) {
    this.members.set(`${chat.id}:${user.id}`, status);
  }

  failMemberLookup(chat: TgChat, user: TgUser, description: string) {
    this.failures.set(`${chat.id}:${user.id}`, description);
  }

  /** Delivers a text message to the bot. */
  send(from: TgUser, chat: TgChat, text: string) {
    this.users.set(from.id, from);
    this.chats.set(chat.id, chat);
    const command = text.split(" ")[0];
    this.updates.push({
      update_id: this.nextUpdateId++,
      message: {
        message_id: this.nextMessageId++,
        date: now(),
        chat,
        from,
        text,
        ...(command.startsWith("/")
          ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] }
          : {}),
      },
    } as { update_id: number });
    for (const w of this.wake.splice(0)) w();
  }

  /**
   * Sends a message, waits for the bot to send `expected` messages, then waits
   * a little longer so any unexpected extra message is caught too.
   */
  async exchange(
    from: TgUser,
    chat: TgChat,
    text: string,
    expected: number,
  ): Promise<SentMessage[]> {
    const start = this.sent.length;
    this.send(from, chat, text);
    await waitUntil(
      () => this.sent.length - start >= expected,
      8000,
      () =>
        `bot sent ${this.sent.length - start} of ${expected} messages for "${text}": ` +
        JSON.stringify(this.sent.slice(start)),
    );
    await Bun.sleep(300);
    return this.sent.slice(start);
  }

  stop() {
    for (const w of this.wake.splice(0)) w();
    this.server.stop(true);
  }

  private async handle(req: Request): Promise<Response> {
    const m = new URL(req.url).pathname.match(/^\/bot([^/]+)\/(\w+)$/);
    if (!m) return json({ ok: false, error_code: 404, description: "Not Found" }, 404);
    if (m[1] !== BOT_TOKEN) {
      return json({ ok: false, error_code: 401, description: "Unauthorized" }, 401);
    }
    const method = m[2];
    const body = await req.text();
    const params = body ? JSON.parse(body) : {};
    this.calls.push(method);
    const ok = (result: unknown) => json({ ok: true, result });
    switch (method) {
      case "getMe":
        return ok(BOT_USER);
      case "deleteWebhook":
        return ok(true);
      case "getUpdates": {
        const offset = typeof params.offset === "number" ? params.offset : 0;
        this.updates = this.updates.filter((u) => u.update_id >= offset);
        if (this.updates.length === 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 500);
            this.wake.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        return ok(this.updates.slice());
      }
      case "sendMessage": {
        const chatId = Number(params.chat_id);
        const message: SentMessage = { chat_id: chatId, text: params.text, parse_mode: params.parse_mode };
        try {
          shownText(message);
        } catch (err) {
          const description = `Bad Request: can't parse entities: ${(err as Error).message}`;
          return json({ ok: false, error_code: 400, description }, 400);
        }
        this.sent.push(message);
        return ok({
          message_id: this.nextMessageId++,
          date: now(),
          chat: this.chats.get(chatId) ?? { id: chatId, type: "supergroup", title: "Log" },
          from: BOT_USER,
          text: params.text,
        });
      }
      case "getChatMember": {
        const key = `${params.chat_id}:${params.user_id}`;
        const failure = this.failures.get(key);
        if (failure) return json({ ok: false, error_code: 400, description: failure }, 400);
        const user = this.users.get(Number(params.user_id)) ??
          { id: Number(params.user_id), is_bot: false, first_name: "Unknown" };
        return ok(chatMember(this.members.get(key) ?? "left", user));
      }
      default:
        return json({ ok: false, error_code: 404, description: "Not Found: method not found" }, 404);
    }
  }
}

type LldapUser = {
  id: string;
  email: string;
  displayName: string;
  firstName: string;
  lastName: string;
  avatar: null;
  creationDate: string;
  uuid: string;
  attributes: Map<string, string[]>;
  groups: Set<number>;
};

class GraphQLFieldError extends Error {}

/** Fake LLDAP: password login with expiring tokens, and the GraphQL API. */
export class FakeLldap {
  readonly server: ReturnType<typeof Bun.serve>;
  logins = 0;
  lastLoginAt = 0;
  failCreateUser: string | null = null;
  private users = new Map<string, LldapUser>();
  private groups = new Map<number, string>([[7, "members"], [9, "admins"], [11, "fans"]]);
  private tokens = new Map<string, number>();

  constructor(
    readonly username: string,
    readonly password: string,
    readonly tokenTtlMs = 24 * 3600 * 1000,
  ) {
    this.server = Bun.serve({ port: 0, fetch: (req) => this.handle(req) });
  }

  get url() {
    return `http://127.0.0.1:${this.server.port}/`;
  }

  reset() {
    this.users.clear();
    this.failCreateUser = null;
  }

  addUser(u: { id: string; email: string; telegram_id?: string }) {
    const attributes = new Map<string, string[]>();
    if (u.telegram_id !== undefined) attributes.set("telegram_id", [u.telegram_id]);
    this.users.set(u.id, this.newUser(u.id, u.email, attributes));
  }

  /** What LLDAP now holds for a user, or undefined if there is no such user. */
  user(id: string) {
    const u = this.users.get(id);
    if (!u) return undefined;
    return {
      id: u.id,
      email: u.email,
      telegram_id: u.attributes.get("telegram_id"),
      groups: [...u.groups].sort((a, b) => a - b),
    };
  }

  userIds() {
    return [...this.users.keys()].sort();
  }

  stop() {
    this.server.stop(true);
  }

  private newUser(id: string, email: string, attributes: Map<string, string[]>): LldapUser {
    return {
      id,
      email,
      displayName: "",
      firstName: "",
      lastName: "",
      avatar: null,
      creationDate: new Date().toISOString(),
      uuid: crypto.randomUUID(),
      attributes,
      groups: new Set(),
    };
  }

  private async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path === "/auth/simple/login") {
      const { username, password } = await req.json() as Record<string, unknown>;
      if (username !== this.username || password !== this.password) {
        return new Response("Invalid credentials", { status: 401 });
      }
      this.logins++;
      this.lastLoginAt = Date.now();
      const token = `token-${this.logins}`;
      this.tokens.set(token, Date.now() + this.tokenTtlMs);
      return json({ token, refreshToken: `refresh-${this.logins}` });
    }
    if (req.method === "POST" && path === "/api/graphql") {
      const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
      const expiresAt = token === undefined ? undefined : this.tokens.get(token);
      if (expiresAt === undefined || Date.now() > expiresAt) {
        return new Response("Unauthorized", { status: 401 });
      }
      const { query, variables } = await req.json() as {
        query: string;
        variables?: Record<string, unknown>;
      };
      return json(this.execute(query, variables ?? {}));
    }
    return new Response("Not Found", { status: 404 });
  }

  private execute(query: string, variables: Record<string, unknown>) {
    const op = parse(query).definitions.find((d) => d.kind === Kind.OPERATION_DEFINITION);
    if (!op || op.kind !== Kind.OPERATION_DEFINITION) throw new Error("no operation");
    const data: Record<string, unknown> = {};
    for (const field of op.selectionSet.selections) {
      if (field.kind !== Kind.FIELD) throw new Error("fake LLDAP supports plain fields only");
      const args: Record<string, any> = {};
      for (const arg of field.arguments ?? []) {
        args[arg.name.value] = valueFromASTUntyped(arg.value, variables);
      }
      try {
        const value = this.resolve(`${op.operation}.${field.name.value}`, args);
        data[field.alias?.value ?? field.name.value] = project(value, field.selectionSet);
      } catch (err) {
        if (!(err instanceof GraphQLFieldError)) throw err;
        return {
          data: null,
          errors: [{
            message: err.message,
            locations: [{ line: field.loc?.startToken.line ?? 1, column: field.loc?.startToken.column ?? 1 }],
            path: [field.name.value],
          }],
        };
      }
    }
    return { data };
  }

  private resolve(field: string, args: Record<string, any>): unknown {
    switch (field) {
      case "query.user": {
        const u = this.users.get(args.userId);
        if (!u) throw new GraphQLFieldError(`Entity not found: No such user: '${args.userId}'`);
        return this.view(u);
      }
      case "query.users": {
        const eq = args.filters?.eq;
        if (!eq || Object.keys(args.filters).length !== 1) {
          throw new Error(`fake LLDAP: unsupported filter ${JSON.stringify(args.filters)}`);
        }
        return [...this.users.values()]
          .filter((u) => (u.attributes.get(eq.field) ?? []).includes(eq.value))
          .map((u) => this.view(u));
      }
      case "mutation.createUser": {
        const input = args.user;
        if (this.failCreateUser !== null) throw new GraphQLFieldError(this.failCreateUser);
        if (this.users.has(input.id)) throw new GraphQLFieldError(`Entity already exists: ${input.id}`);
        // GraphQL input coercion: a single value is accepted where a list is expected.
        const list = <T>(v: T | T[]) => (Array.isArray(v) ? v : [v]);
        const attributes = new Map<string, string[]>();
        for (const a of list(input.attributes ?? [])) attributes.set(a.name, list(a.value));
        const u = this.newUser(input.id, input.email, attributes);
        this.users.set(u.id, u);
        return this.view(u);
      }
      case "mutation.addUserToGroup": {
        const u = this.users.get(args.userId);
        if (!u) throw new GraphQLFieldError(`Entity not found: No such user: '${args.userId}'`);
        if (!this.groups.has(args.groupId)) {
          throw new GraphQLFieldError(`Entity not found: No such group: '${args.groupId}'`);
        }
        u.groups.add(args.groupId);
        return { ok: true };
      }
      default:
        throw new GraphQLFieldError(`Unknown field "${field}"`);
    }
  }

  private view(u: LldapUser) {
    return {
      ...u,
      groups: [...u.groups].map((id) => ({ id, displayName: this.groups.get(id) })),
      attributes: [...u.attributes].map(([name, value]) => ({ name, value })),
    };
  }
}

/** Returns only the fields the query selected, as a GraphQL server would. */
function project(value: unknown, selectionSet: SelectionSetNode | undefined): unknown {
  if (!selectionSet || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => project(v, selectionSet));
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const s of selectionSet.selections) {
    if (s.kind !== Kind.FIELD) throw new Error("fake LLDAP supports plain fields only");
    if (!(s.name.value in source)) throw new Error(`fake LLDAP: no field "${s.name.value}"`);
    out[s.alias?.value ?? s.name.value] = project(source[s.name.value], s.selectionSet);
  }
  return out;
}

/** Runs the bot as its own process, with `config` as its config.yaml. */
export async function startBot(config: unknown) {
  const dir = await mkdtemp(join(tmpdir(), "tg-lldap-auth-bot-"));
  // JSON is valid YAML, so the test doesn't depend on the bot's YAML library.
  await writeFile(join(dir, "config.yaml"), JSON.stringify(config));
  const proc = Bun.spawn([process.execPath, MAIN], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  let output = "";
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) output += decoder.decode(chunk, { stream: true });
  };
  const drained = Promise.all([collect(proc.stdout), collect(proc.stderr)]);
  let exitCode: number | null = null;
  proc.exited.then((code) => (exitCode = code));

  return {
    output: () => output,
    /** Resolves with the exit code, or rejects if the bot is still running after `ms`. */
    async exit(ms: number) {
      await waitUntil(() => exitCode !== null, ms, () => `bot still running. Output:\n${output}`);
      await drained;
      return exitCode as number;
    },
    /** Waits until the bot has logged in to LLDAP and is polling Telegram. */
    async ready(tg: FakeTelegram, lldap: FakeLldap) {
      await waitUntil(
        () => exitCode !== null || (tg.calls.includes("getUpdates") && lldap.logins > 0),
        10000,
        () => `bot never started polling. Output:\n${output}`,
      );
      if (exitCode !== null) {
        await drained;
        throw new Error(`bot exited with code ${exitCode}. Output:\n${output}`);
      }
    },
    async stop() {
      proc.kill();
      await proc.exited;
      await rm(dir, { recursive: true, force: true });
    },
  };
}
