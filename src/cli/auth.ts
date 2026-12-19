/**
 * `abg auth issue / login` — the cross-network onboarding primitives (§2.2, §6).
 *
 * The broker verifies a presented token against ITS OWN Store (StorePskIdentityProvider),
 * so a token only works if it was issued by the broker's Store. Two roles:
 *
 * - `auth issue --id --name` (run ON the broker): register + issueToken in the broker's
 *   collab.db and PRINT the token for the operator to carry out-of-band. Does NOT write a
 *   local auth-token (the token is for someone else).
 * - `auth login --token <PSK>` (run on the EDGE): install the broker-issued token into
 *   `<state>/auth-token` (0600). No register / no issue — the binding already lives in the
 *   broker's Store.
 * - `auth login --id --name` (legacy self-sign): register + issue + install locally, for the
 *   single-machine case where the same Store is both issuer and verifier.
 */

import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteText } from "../atomic-json";
import { IdentityService } from "../backbone/identity-service";
import { SqliteStore } from "../backbone/store/sqlite-store";
import { StateDirResolver } from "../state-dir";

export interface AuthLoginOptions {
  id: string;
  name: string;
  dbPath?: string;
}

export interface AuthLoginResult {
  token: string;
  identity: { id: string; displayName: string };
  tokenFile: string;
}

export interface AuthIssueResult {
  token: string;
  identity: { id: string; displayName: string };
}

/** Resolve the collab DB path: explicit > env override > `<state>/collab.db`. */
function resolveDbPath(dbPath?: string): string {
  if (dbPath) return dbPath;
  const env = process.env.AGENTBRIDGE_COLLAB_DB;
  if (env && env.length > 0) return env;
  return join(new StateDirResolver().dir, "collab.db");
}

/**
 * Lock the collab dir to 0700. The collab DB holds PSK tokens (auth_tokens — hashed at rest §11.3) +
 * identity emails/PII (identities, still plaintext). bun:sqlite creates the DB file 0644, and its WAL/SHM sidecars are
 * recreated 0644 on every reopen, so file-level chmod is not durable — lock the CONTAINING
 * directory instead (matches codex-transport.ts), blocking any other local user from
 * traversing in to read the secrets (CWE-732). chmodSync covers a pre-existing looser dir.
 */
function lockCollabDir(dbPath: string): string {
  const dir = dirname(dbPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

/** Lock the dir, register the identity, and issue a token in this Store. Shared by login + issue. */
async function registerAndIssue(
  dbPath: string,
  id: string,
  name: string,
): Promise<{ token: string; identity: { id: string; displayName: string }; dir: string }> {
  const dir = lockCollabDir(dbPath);
  const store = new SqliteStore(dbPath);
  try {
    const svc = new IdentityService(store);
    const identity = await svc.registerIdentity(id, name);
    const token = await svc.issueToken(identity.id);
    return { token, identity, dir };
  } finally {
    await store.close();
  }
}

/**
 * Self-sign: register the identity, issue a token, and persist it next to the collab DB.
 * Single-machine path — the same Store both issues and (as the broker) verifies. Directly
 * unit-testable: pass an explicit `dbPath` to a temp dir.
 */
export async function authLogin(opts: AuthLoginOptions): Promise<AuthLoginResult> {
  const dbPath = resolveDbPath(opts.dbPath);
  const { token, identity, dir } = await registerAndIssue(dbPath, opts.id, opts.name);
  const tokenFile = join(dir, "auth-token");
  // 0600 from creation (CWE-732): the token is a local secret.
  atomicWriteText(tokenFile, token, { mode: 0o600 });
  return { token, identity, tokenFile };
}

/**
 * Issue a token FROM the broker's Store for someone else to install (`abg auth issue`).
 * Register + issue into this machine's collab.db, then return the token to PRINT. Deliberately
 * does NOT write a local auth-token — this token belongs to the invitee, not the operator.
 */
export async function authIssue(opts: AuthLoginOptions): Promise<AuthIssueResult> {
  const dbPath = resolveDbPath(opts.dbPath);
  const { token, identity } = await registerAndIssue(dbPath, opts.id, opts.name);
  return { token, identity };
}

/**
 * Install a broker-issued token on the edge (`abg auth login --token <PSK>`). Writes the
 * out-of-band token to `<state>/auth-token` (0600) and locks the dir — NO register / NO issue,
 * because the (token → identity) binding already lives in the broker's Store. An empty token is
 * rejected (it would silently disable auth).
 */
export async function installToken(opts: { token: string; dbPath?: string }): Promise<{ tokenFile: string }> {
  const token = opts.token.trim();
  if (token === "") throw new Error("Token cannot be empty. Pass a broker-issued token to abg auth login --token <PSK>.");
  const dbPath = resolveDbPath(opts.dbPath);
  const dir = lockCollabDir(dbPath);
  const tokenFile = join(dir, "auth-token");
  atomicWriteText(tokenFile, token, { mode: 0o600 });
  return { tokenFile };
}

const LOGIN_USAGE =
  "Usage: abg auth login --token <PSK> (install a broker-issued token) | abg auth login --id <email|github> --name <displayName> (issue locally)";
const ISSUE_USAGE = "Usage: abg auth issue --id <email|github> --name <displayName> (run on the broker, then share privately)";

/** Parse `--id`/`--name`/`--token` (space- or `=`-separated). Empty values become "". */
function parseAuthArgs(argv: string[]): { id?: string; name?: string; token?: string } {
  let id: string | undefined;
  let name: string | undefined;
  let token: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--id") id = argv[++i] ?? "";
    else if (a.startsWith("--id=")) id = a.slice("--id=".length);
    else if (a === "--name") name = argv[++i] ?? "";
    else if (a.startsWith("--name=")) name = a.slice("--name=".length);
    else if (a === "--token") token = argv[++i] ?? "";
    else if (a.startsWith("--token=")) token = a.slice("--token=".length);
  }
  return { id, name, token };
}

/** Run `abg auth login`: `--token` installs a broker token; `--id --name` self-signs. */
export async function runAuthLoginCli(argv: string[]): Promise<void> {
  const { id, name, token } = parseAuthArgs(argv);

  // --token mode: install the broker-issued token (an empty value is caught by installToken).
  if (token !== undefined) {
    const { tokenFile } = await installToken({ token });
    console.log(`Installed broker-issued token in ${tokenFile}`);
    console.log("Run abg join <roomId> to join a room.");
    return;
  }

  if (!id || !name) {
    console.error("Provide either --token <PSK> or both --id and --name.");
    console.error(LOGIN_USAGE);
    process.exit(1);
    return;
  }

  const result = await authLogin({ id, name });
  console.log(`Issued token for ${result.identity.id} (${result.identity.displayName}) — ${result.token}`);
  console.log(`Saved token in ${result.tokenFile}`);
}

/** Run `abg auth issue`: sign a token on the broker for an invitee to install out-of-band. */
export async function runAuthIssueCli(argv: string[]): Promise<void> {
  const { id, name } = parseAuthArgs(argv);
  if (!id || !name) {
    console.error("Both --id and --name are required.");
    console.error(ISSUE_USAGE);
    process.exit(1);
    return;
  }
  const result = await authIssue({ id, name });
  console.log(`Issued broker token for ${result.identity.id} (${result.identity.displayName}).`);
  console.log("Send the next command privately to the recipient to run on their machine.");
  console.log(`  abg auth login --token ${result.token}`);
  console.log("Earlier tokens remain valid. To revoke all tokens for this identity, run abg auth revoke --id <id>.");
}

const REVOKE_USAGE = "Usage: abg auth revoke --id <email|github> (revoke all tokens on the broker)";

/**
 * Revoke ALL tokens bound to an identity (`abg auth revoke`, §11.3) — run on the broker machine where
 * the collab DB lives. The identity must `auth login`/be re-invited to get a fresh token; old tokens
 * are rejected at the broker's next authenticate. Directly unit-testable via an explicit `dbPath`.
 */
export async function authRevoke(opts: { id: string; dbPath?: string }): Promise<{ revoked: number }> {
  const dbPath = resolveDbPath(opts.dbPath);
  lockCollabDir(dbPath);
  const store = new SqliteStore(dbPath);
  try {
    return { revoked: await new IdentityService(store).revokeTokens(opts.id) };
  } finally {
    await store.close();
  }
}

/** Run `abg auth revoke --id <id>`: delete the identity's tokens so old ones can't reconnect. */
export async function runAuthRevokeCli(argv: string[]): Promise<void> {
  const { id } = parseAuthArgs(argv);
  if (!id) {
    console.error("The --id argument is required.");
    console.error(REVOKE_USAGE);
    process.exit(1);
    return;
  }
  const { revoked } = await authRevoke({ id });
  console.log(`Revoked ${revoked} token(s) for ${id}. The broker rejects reconnects with revoked tokens (4401).`);
  console.log(`Existing connections stay open. To revoke room access immediately, run abg room remove <roomId> ${id}.`);
}

/** Dispatch `abg auth <subcommand>`: `login` (install/self-sign) / `issue` (broker-side sign) / `revoke`. */
export async function runAuth(args: string[]): Promise<void> {
  const sub = args[0];
  switch (sub) {
    case "login":
      await runAuthLoginCli(args.slice(1));
      break;
    case "issue":
      await runAuthIssueCli(args.slice(1));
      break;
    case "revoke":
      await runAuthRevokeCli(args.slice(1));
      break;
    default:
      console.error(`Unknown auth subcommand “${sub ?? "(missing)"}”`);
      console.error(LOGIN_USAGE);
      console.error(ISSUE_USAGE);
      console.error(REVOKE_USAGE);
      process.exit(1);
  }
}
