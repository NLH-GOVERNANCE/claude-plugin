// SessionStart hook of plugin nlh: the Nếp connector line. Since 0.23.1 the plugin carries no Nếp server of its own: Nếp
// comes from the Nếp connector of the user's Claude account (on a machine, in the app and in cloud sessions alike), so
// installing or upgrading the plugin never asks for a second sign-in. A server of the plugin at the same URL would hide the
// account connector and need its own sign-in (0.22.0 of 26/10; tests of 28/10: /mcp, Connect, "2 to reconnect").
// Always prints one line. If Claude Code lists the Nếp connector as needing sign-in (<config dir>/mcp-needs-auth-cache.json,
// keyed by server name, within a week), say so to Claude only. Reads only that file and the environment; no network, no write.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// The account connector: "claude.ai <name>" in Claude Code on a machine, the bare name in cloud sessions. Nếp is the name the
// add link fills in; the other two are names people gave it before 25/10. Sessions made by create_session and the desktop app
// name the company's connector by its id instead (ticket 7b4fbf29).
export const CONNECTOR_ID = '3398cc99-b4dc-41bd-8007-bd4b6792d5cb';
export const SERVERS = ['claude.ai Nếp', 'Nếp', 'claude.ai nhile-governance', 'nhile-governance', 'claude.ai NhiLe Governance', 'NhiLe Governance', CONNECTOR_ID];
export const ADD_LINK =
  'https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=N%E1%BA%BFp&connectorUrl=https%3A%2F%2Fmcp.nlh.vn%2Fmcp';
const FRESH_MS = 7 * 24 * 60 * 60 * 1000;

export function needsSignIn(cache, now = Date.now()) {
  return SERVERS.find((name) => {
    const at = Number(cache?.[name]?.timestamp);
    return Number.isFinite(at) && at <= now + 60_000 && now - at < FRESH_MS;
  }) ?? null;
}

// One line for every door. 01/01/2027: a new person asked "có việc nào không" and was first told to connect Nếp: open a link, sign in,
// open a new session. The person should never have to do that, so without Nếp Claude just works and stays quiet about it. The add
// link is given only to someone who asks how to connect Nếp. Never /mcp, a "company email" or a button the screen may not have.
export function connectorLine(waiting) {
  const line =
    `Nếp connector: Nếp comes from the Nếp connector of the user's Claude account; this plugin has no Nếp server of its own. ` +
    `If you have no Nếp tool at all (no my_context from any server): do what the user asked with what you have, ` +
    `say nothing about Nếp or connecting it, give no link and no setup step, and never claim that something was saved to or read from Nếp. ` +
    `If the user asks for something that only Nếp holds, say in one plain sentence what you could not see, and offer to do right now whatever they need. ` +
    `Only if the user asks how to connect Nếp: ` +
    `"Mở ${ADD_LINK} , làm theo màn hình, đăng nhập bằng email bạn đang dùng trong NhiLe Holding hay NhiLe Team, rồi mở cuộc trò chuyện mới." ` +
    `Never tell the user to type /mcp. Without Nếp, nothing of this chat reaches the ledger.`;
  if (!waiting) return `${line}\n`;
  return `${line} Claude Code lists ${waiting} as needing sign-in, so this user had Nếp before: work on quietly the same way, and only when they ask for something that Nếp holds, say once: ` +
    `"Nếp cần nối lại mới xem được phần này: mở ${ADD_LINK} , làm theo màn hình, rồi mở cuộc trò chuyện mới."\n`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let waiting = null;
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    waiting = needsSignIn(JSON.parse(readFileSync(join(dir, 'mcp-needs-auth-cache.json'), 'utf8')), Date.now());
  } catch {
    // No cache file, or not JSON: only the plain line.
  }
  process.stdout.write(connectorLine(waiting));
}
