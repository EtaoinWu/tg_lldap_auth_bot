import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  BOT_TOKEN,
  FakeLldap,
  FakeTelegram,
  type SentMessage,
  shownText,
  startBot,
  type TgChat,
  type TgUser,
  waitUntil,
} from "./fakes.ts";

setDefaultTimeout(20_000);

const LOG_CHAT = -1001;
const MAIN_GROUP: TgChat = { id: -1002, type: "supergroup", title: "Main" };
const ADMIN_GROUP: TgChat = { id: -1003, type: "supergroup", title: "Admins" };
const LOUNGE: TgChat = { id: -1004, type: "supergroup", title: "Lounge" };
const FAN_CLUB: TgChat = { id: -1005, type: "supergroup", title: "Fans" };
const FAN_CLUB_NICKNAME = "Tom & Jerry's <Fan> Club";
const STRANGER_GROUP: TgChat = { id: -1009, type: "group", title: "Elsewhere" };
const LOGIN_URL = "https://login.example.test/";
const LLDAP_USER = "bot-admin";
const LLDAP_PASSWORD = "bot-password";

const alice: TgUser = { id: 1001, is_bot: false, first_name: "Alice" };
const dm = (u: TgUser): TgChat => ({ id: u.id, type: "private", first_name: u.first_name });

function botConfig(tg: FakeTelegram, lldap: FakeLldap) {
  return {
    tg: {
      bot_token: BOT_TOKEN,
      api_root: tg.apiRoot,
      log_chat_id: LOG_CHAT,
      authorized_chats: [
        { chat: MAIN_GROUP.id, nickname: "Main Group", ldap_group_id: 7 },
        { chat: ADMIN_GROUP.id, nickname: "Admin Group", ldap_group_id: 9 },
        { chat: LOUNGE.id, nickname: "Lounge" },
        { chat: FAN_CLUB.id, nickname: FAN_CLUB_NICKNAME, ldap_group_id: 11 },
      ],
      // restricted and left are left to their default (-1)
      member_types: { creator: 3, administrator: 2, member: 1, kicked: 0 },
    },
    lldap_api: { url_base: lldap.url, username: LLDAP_USER, password: LLDAP_PASSWORD },
    help_text: { login_url: LOGIN_URL },
  };
}

const REGISTER_USAGE = "Usage: /register <username> <email>\n\n" +
  "Example: /register alice alice@example.com\n\n" +
  "Note: The username should have 3 to 32 characters and only contain letters, numbers, and underscores.\n" +
  "The email should be a valid email address that you will need to reset your password.";

const byText = (a: SentMessage, b: SentMessage) => a.text < b.text ? -1 : a.text > b.text ? 1 : 0;

describe("running bot", () => {
  let tg: FakeTelegram;
  let lldap: FakeLldap;
  let bot: Awaited<ReturnType<typeof startBot>>;

  beforeAll(async () => {
    tg = new FakeTelegram();
    lldap = new FakeLldap(LLDAP_USER, LLDAP_PASSWORD);
    bot = await startBot(botConfig(tg, lldap));
    await bot.ready(tg, lldap);
  });

  afterAll(async () => {
    await bot?.stop();
    tg?.stop();
    lldap?.stop();
  });

  beforeEach(() => {
    tg.reset();
    lldap.reset();
  });

  describe("simple commands", () => {
    test("/ping answers in the chat it came from", async () => {
      expect(await tg.exchange(alice, MAIN_GROUP, "/ping", 1)).toEqual([
        { chat_id: MAIN_GROUP.id, text: "Pong!" },
      ]);
    });

    test("/help lists every command and the login address", async () => {
      expect(await tg.exchange(alice, dm(alice), "/help", 1)).toEqual([{
        chat_id: alice.id,
        text: "Hi! This is Slice of Life's Authentication Bot.\n" +
          "I can help you register and authenticate users in https://login.example.test/.\n\n" +
          "Here are the available commands:\n" +
          "/help - Get help\n" +
          "/ping - Check if the bot is alive\n" +
          "/chatid - Get the ID of the current chat\n" +
          "/mystatus - Check your privilege status\n" +
          "/register - Register a new user (you probably want this)",
      }]);
    });

    test("/chatid reports the id of the chat", async () => {
      expect(await tg.exchange(alice, LOUNGE, "/chatid", 1)).toEqual([
        { chat_id: LOUNGE.id, text: "Chat ID: -1004" },
      ]);
    });
  });

  describe("/mystatus", () => {
    test("in an authorized group, reports the sender's level there", async () => {
      tg.setMember(MAIN_GROUP, alice, "administrator");
      expect(await tg.exchange(alice, MAIN_GROUP, "/mystatus", 1)).toEqual([{
        chat_id: MAIN_GROUP.id,
        text: "You are privileged with level 2 in chat <b>Main Group</b>",
        parse_mode: "HTML",
      }]);
    });

    test("in an authorized group, reports the level even when it is not positive", async () => {
      tg.setMember(MAIN_GROUP, alice, "restricted");
      expect(await tg.exchange(alice, MAIN_GROUP, "/mystatus", 1)).toEqual([{
        chat_id: MAIN_GROUP.id,
        text: "You are privileged with level -1 in chat <b>Main Group</b>",
        parse_mode: "HTML",
      }]);
    });

    test("in an unauthorized group, says the sender is not privileged", async () => {
      tg.setMember(STRANGER_GROUP, alice, "creator");
      tg.setMember(MAIN_GROUP, alice, "creator");
      expect(await tg.exchange(alice, STRANGER_GROUP, "/mystatus", 1)).toEqual([
        { chat_id: STRANGER_GROUP.id, text: "You are not privileged" },
      ]);
    });

    test("in a private chat, reports the highest level across authorized groups", async () => {
      tg.setMember(MAIN_GROUP, alice, "member");
      tg.setMember(ADMIN_GROUP, alice, "creator");
      tg.setMember(LOUNGE, alice, "administrator");
      expect(await tg.exchange(alice, dm(alice), "/mystatus", 1)).toEqual([{
        chat_id: alice.id,
        text: "You are privileged with level 3 in chat <b>Admin Group</b>",
        parse_mode: "HTML",
      }]);
    });

    test("in a private chat, says not privileged when the sender has no positive level", async () => {
      tg.setMember(MAIN_GROUP, alice, "restricted");
      tg.setMember(ADMIN_GROUP, alice, "kicked");
      tg.setMember(STRANGER_GROUP, alice, "creator");
      expect(await tg.exchange(alice, dm(alice), "/mystatus", 1)).toEqual([
        { chat_id: alice.id, text: "You are not privileged" },
      ]);
    });

    test("when Telegram rejects a lookup, logs the error and keeps running", async () => {
      tg.failMemberLookup(MAIN_GROUP, alice, "Bad Request: user not found");
      const sent = await tg.exchange(alice, MAIN_GROUP, "/mystatus", 1);
      expect(sent).toHaveLength(1);
      expect(sent[0].chat_id).toBe(LOG_CHAT);
      expect(sent[0].text).toStartWith("An error occurred: \n");
      expect(sent[0].text).toContain("Bad Request: user not found");

      expect(await tg.exchange(alice, MAIN_GROUP, "/ping", 1)).toEqual([
        { chat_id: MAIN_GROUP.id, text: "Pong!" },
      ]);
    });
  });

  describe("/register", () => {
    test("refuses outside a private chat and shows usage", async () => {
      tg.setMember(MAIN_GROUP, alice, "member");
      expect(await tg.exchange(alice, MAIN_GROUP, "/register alice alice@example.com", 1)).toEqual([
        { chat_id: MAIN_GROUP.id, text: "Use this command in a private chat.\n\n" + REGISTER_USAGE },
      ]);
      expect(lldap.userIds()).toEqual([]);
    });

    test("refuses senders without a positive level in an authorized group", async () => {
      tg.setMember(MAIN_GROUP, alice, "kicked");
      expect(await tg.exchange(alice, dm(alice), "/register alice alice@example.com", 1)).toEqual([
        { chat_id: alice.id, text: "You are not privileged to use this command" },
      ]);
      expect(lldap.userIds()).toEqual([]);
    });

    test.each([
      ["/register alice", "Invalid number of arguments"],
      ["/register alice alice@example.com extra", "Invalid number of arguments"],
      ["/register ab alice@example.com", "Invalid username"],
      ["/register bad-name alice@example.com", "Invalid username"],
      [`/register ${"a".repeat(33)} alice@example.com`, "Invalid username"],
      ["/register alice not-an-email", "Invalid email"],
    ])("%p is rejected with %p and usage", async (text, error) => {
      tg.setMember(MAIN_GROUP, alice, "member");
      expect(await tg.exchange(alice, dm(alice), text, 1)).toEqual([
        { chat_id: alice.id, text: `${error}\n\n${REGISTER_USAGE}` },
      ]);
      expect(lldap.userIds()).toEqual([]);
    });

    test("creates the account and adds it to the groups of the sender's chats", async () => {
      tg.setMember(MAIN_GROUP, alice, "member");
      tg.setMember(ADMIN_GROUP, alice, "administrator");
      tg.setMember(LOUNGE, alice, "member");
      const sent = await tg.exchange(alice, dm(alice), "/register alice alice@example.com", 4);

      expect(sent.filter((m) => m.chat_id === alice.id).sort(byText)).toEqual([
        {
          chat_id: alice.id,
          text: "User <b>alice</b> has been added to a group because you are in chat <b>Admin Group</b>",
          parse_mode: "HTML",
        },
        {
          chat_id: alice.id,
          text: "User <b>alice</b> has been added to a group because you are in chat <b>Main Group</b>",
          parse_mode: "HTML",
        },
        {
          chat_id: alice.id,
          text: "User <b>alice</b> has been registered.\n\n" +
            'Please go to https://login.example.test/ and use the "Reset Password" feature to set your password.',
          parse_mode: "HTML",
        },
      ]);
      expect(sent.filter((m) => m.chat_id === LOG_CHAT)).toEqual([
        { chat_id: LOG_CHAT, text: "User “alice” has been registered by Alice(1001) in chat 1001" },
      ]);
      expect(lldap.user("alice")).toEqual({
        id: "alice",
        email: "alice@example.com",
        telegram_id: ["1001"],
        groups: [7, 9],
      });
    });

    test("skips chats where the sender's level is not positive or that have no LDAP group", async () => {
      tg.setMember(MAIN_GROUP, alice, "member");
      tg.setMember(ADMIN_GROUP, alice, "kicked");
      tg.setMember(LOUNGE, alice, "administrator");
      const sent = await tg.exchange(alice, dm(alice), "/register alice alice@example.com", 3);

      expect(sent.filter((m) => m.text.includes("added to a group"))).toEqual([{
        chat_id: alice.id,
        text: "User <b>alice</b> has been added to a group because you are in chat <b>Main Group</b>",
        parse_mode: "HTML",
      }]);
      expect(lldap.user("alice")?.groups).toEqual([7]);
    });

    test("3- and 32-character usernames are accepted", async () => {
      tg.setMember(MAIN_GROUP, alice, "restricted");
      tg.setMember(LOUNGE, alice, "member");
      for (const name of ["a_1", "B".repeat(31) + "9"]) {
        lldap.reset();
        const sent = await tg.exchange(alice, dm(alice), `/register ${name} alice@example.com`, 2);
        expect(sent.map((m) => m.chat_id).sort()).toEqual([LOG_CHAT, alice.id]);
        expect(lldap.userIds()).toEqual([name]);
      }
    });

    test("refuses a username that already exists", async () => {
      tg.setMember(MAIN_GROUP, alice, "member");
      lldap.addUser({ id: "alice", email: "someone-else@example.com" });
      expect(await tg.exchange(alice, dm(alice), "/register alice alice@example.com", 1)).toEqual([
        { chat_id: alice.id, text: "User <b>alice</b> already exists.", parse_mode: "HTML" },
      ]);
      expect(lldap.user("alice")?.email).toBe("someone-else@example.com");
    });

    test("refuses a Telegram account already linked to another user", async () => {
      tg.setMember(MAIN_GROUP, alice, "member");
      lldap.addUser({ id: "oldalice", email: "old@example.com", telegram_id: "1001" });
      expect(await tg.exchange(alice, dm(alice), "/register alice alice@example.com", 1)).toEqual([{
        chat_id: alice.id,
        text: "This telegram account is already connected to user <b>oldalice</b>.",
        parse_mode: "HTML",
      }]);
      expect(lldap.userIds()).toEqual(["oldalice"]);
    });

    test("when LLDAP rejects the account, tells the user and logs the error", async () => {
      tg.setMember(MAIN_GROUP, alice, "member");
      lldap.failCreateUser = "Duplicate email address";
      const sent = await tg.exchange(alice, dm(alice), "/register alice alice@example.com", 2);

      expect(sent.filter((m) => m.chat_id === alice.id)).toEqual([
        { chat_id: alice.id, text: "LLDAP server had an error. Please contact the administrator." },
      ]);
      const logged = sent.filter((m) => m.chat_id === LOG_CHAT);
      expect(logged).toHaveLength(1);
      expect(logged[0].text).toStartWith("An error occurred: \n");
      expect(logged[0].text).toContain("Duplicate email address");
      expect(lldap.userIds()).toEqual([]);
    });

  });

  describe("names containing &, quotes and <>", () => {
    test("the log message shows the sender's name as written", async () => {
      const tom: TgUser = { id: 1002, is_bot: false, first_name: `Tom & 'Jerry' "TJ" <3 &amp;` };
      tg.setMember(LOUNGE, tom, "member");
      const sent = await tg.exchange(tom, dm(tom), "/register tom tom@example.com", 2);
      expect(sent.filter((m) => m.chat_id === LOG_CHAT).map(shownText)).toEqual([
        `User “tom” has been registered by Tom & 'Jerry' "TJ" <3 &amp;(1002) in chat 1002`,
      ]);
    });

    test("/mystatus shows a chat nickname as written", async () => {
      tg.setMember(FAN_CLUB, alice, "administrator");
      const sent = await tg.exchange(alice, FAN_CLUB, "/mystatus", 1);
      expect(sent.map(shownText)).toEqual([
        "You are privileged with level 2 in chat Tom & Jerry's <Fan> Club",
      ]);
    });

    test("registration shows the nickname of the chat that granted a group as written", async () => {
      tg.setMember(FAN_CLUB, alice, "member");
      const sent = await tg.exchange(alice, dm(alice), "/register alice alice@example.com", 3);
      expect(sent.filter((m) => m.chat_id === alice.id).map(shownText).sort()).toEqual([
        "User alice has been added to a group because you are in chat Tom & Jerry's <Fan> Club",
        "User alice has been registered.\n\n" +
          'Please go to https://login.example.test/ and use the "Reset Password" feature to set your password.',
      ]);
      expect(lldap.user("alice")?.groups).toEqual([11]);
    });
  });
});

describe("LLDAP session", () => {
  test("logs in again every relogin_time, so requests keep working after a session expires", async () => {
    const tg = new FakeTelegram();
    // Sessions last 15.5 s and the bot is told to log in again every 15 s.
    const lldap = new FakeLldap(LLDAP_USER, LLDAP_PASSWORD, 15_500);
    const config = botConfig(tg, lldap);
    const bot = await startBot({ ...config, lldap_api: { ...config.lldap_api, relogin_time: 15 } });
    try {
      await bot.ready(tg, lldap);
      const firstSessionEnds = lldap.lastLoginAt + 15_500;
      await waitUntil(() => lldap.logins >= 2, 20_000, () => "bot never logged in again");
      await waitUntil(() => Date.now() > firstSessionEnds, 5_000, () => "unreachable");

      tg.setMember(MAIN_GROUP, alice, "member");
      const sent = await tg.exchange(alice, dm(alice), "/register alice alice@example.com", 3);
      expect(sent.map((m) => m.text)).toContain(
        "User <b>alice</b> has been registered.\n\n" +
          'Please go to https://login.example.test/ and use the "Reset Password" feature to set your password.',
      );
      expect(lldap.userIds()).toEqual(["alice"]);
    } finally {
      await bot.stop();
      tg.stop();
      lldap.stop();
    }
  }, 45_000);
});

describe("startup", () => {
  let tg: FakeTelegram;
  let lldap: FakeLldap;
  beforeAll(() => {
    tg = new FakeTelegram();
    lldap = new FakeLldap(LLDAP_USER, LLDAP_PASSWORD);
  });
  afterAll(() => {
    tg.stop();
    lldap.stop();
  });

  test("exits with an error naming a missing required setting", async () => {
    const config = botConfig(tg, lldap);
    const { bot_token: _, ...tgWithoutToken } = config.tg;
    const bot = await startBot({ ...config, tg: tgWithoutToken });
    try {
      expect(await bot.exit(10_000)).not.toBe(0);
      expect(bot.output()).toContain("bot_token");
    } finally {
      await bot.stop();
    }
  });

  test("exits with an error when LLDAP rejects the bot's password", async () => {
    const config = botConfig(tg, lldap);
    const bot = await startBot({ ...config, lldap_api: { ...config.lldap_api, password: "wrong" } });
    try {
      expect(await bot.exit(10_000)).not.toBe(0);
      expect(bot.output()).toContain("Failed to login");
    } finally {
      await bot.stop();
    }
  });
});
